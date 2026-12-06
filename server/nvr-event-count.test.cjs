'use strict'

/**
 * Spec for the Dahua motion-event count handled by server/nvr-proxy.cjs.
 *
 * These tests exercise the real proxy process. A local recorder answers the
 * motion-event request; the tests do not replace the proxy's parser or loop.
 *
 * They fail while a motion-event `count` can stall the proxy process, and
 * they pass once that count is capped at the configured channel total,
 * non-finite counts are ignored, and the loop stops when a result field is
 * absent. Legitimate indexes inside that cap must still be reported.
 *
 * Run from the repository root:
 *   node --test --test-concurrency=1 server/nvr-event-count.test.cjs
 */

const assert = require('node:assert/strict')
const http = require('node:http')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { describe, test } = require('node:test')

const SERVER_DIR = __dirname
const PROXY_ENTRY = path.join(SERVER_DIR, 'nvr-proxy.cjs')

/** Large enough that an uncapped main-thread loop outlasts the budgets below. */
const HUGE_COUNT = 30_000_000
/** Digit string whose integer value is not finite (parseInt overflows). */
const NON_FINITE_COUNT = '9'.repeat(400)

const STATUS_BUDGET_MS = 2500
const PROBE_BUDGET_MS = 500
const LOOP_SETTLE_MS = 40

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve(server.address()))
  })
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server.listening) return resolve()
    server.close(() => resolve())
  })
}

/**
 * Recorder stand-in. Only the motion-event body is attacker-controlled;
 * the other CGI replies are empty or rejected so the proxy still reaches
 * dahuaGetActiveMotionChannels on the real status and recording routes.
 */
async function startRecorder(eventBody) {
  const hits = []
  const server = http.createServer((req, res) => {
    const url = req.url || ''
    hits.push(url)
    if (url.includes('getEventIndexes')) {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end(eventBody)
      return
    }
    if (url.includes('name=ChannelTitle')) {
      const lines = []
      for (let i = 0; i < 16; i++) lines.push(`table.ChannelTitle[${i}].Name=Cam${i + 1}`)
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end(lines.join('\r\n'))
      return
    }
    if (url.startsWith('/RPC2') || url.includes('recordManager.cgi')) {
      res.writeHead(400, { 'Content-Type': 'text/plain' })
      res.end('unsupported')
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('')
  })
  const addr = await listen(server)
  return { server, hits, url: `http://127.0.0.1:${addr.port}` }
}

async function startProxy(recorderUrl, channels) {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (key.startsWith('NVR_') || key.startsWith('TICKETS_') || key.startsWith('OMADA_')) {
      delete env[key]
    }
  }
  // Empty values stay set so a developer .env cannot redirect this process
  // at a real recorder, ticket API, or network controller.
  env.TICKETS_API_URL = ''
  env.TICKETS_ADMIN_EMAIL = ''
  env.TICKETS_ADMIN_PASS = ''
  env.OMADA_URL = ''
  env.OMADA_USER = ''
  env.OMADA_PASS = ''
  env.OMADA_SITE_ID = ''
  for (let n = 2; n <= 7; n++) env[`NVR_${n}_BASE_URL`] = ''

  const probe = http.createServer()
  const reserved = await listen(probe)
  const port = reserved.port
  await closeServer(probe)

  env.NVR_PROXY_PORT = String(port)
  env.NVR_1_NAME = 'Test NVR'
  env.NVR_1_BASE_URL = recorderUrl
  env.NVR_1_USERNAME = 'placeholder-user'
  env.NVR_1_PASSWORD = 'placeholder-not-a-secret'
  env.NVR_1_BRAND = 'dahua'
  env.NVR_1_CHANNELS = channels

  const child = spawn(process.execPath, [PROXY_ENTRY], {
    cwd: SERVER_DIR,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let logs = ''
  child.stdout.on('data', (chunk) => { logs += chunk.toString() })
  child.stderr.on('data', (chunk) => { logs += chunk.toString() })

  let onExit
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error(`proxy did not listen\n${logs.slice(-2000)}`))
    }, 8000)
    onExit = (code, signal) => {
      cleanup()
      reject(new Error(`proxy exited ${code} ${signal || ''}\n${logs.slice(-2000)}`))
    }
    const watch = () => {
      if (logs.includes('NVR Proxy')) {
        cleanup()
        resolve()
      }
    }
    function cleanup() {
      clearTimeout(timer)
      child.off('exit', onExit)
      child.stdout.off('data', watch)
      child.stderr.off('data', watch)
    }
    child.on('exit', onExit)
    child.stdout.on('data', watch)
    child.stderr.on('data', watch)
  })
  try {
    await ready
  } catch (err) {
    child.kill('SIGKILL')
    throw err
  }
  return {
    port,
    child,
    logTail() { return logs.slice(-2000) },
  }
}

async function stopProxy(proxy) {
  if (!proxy) return
  const { child } = proxy
  if (child.exitCode !== null || child.signalCode) return
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 1000)
    child.once('exit', () => {
      clearTimeout(timer)
      resolve()
    })
    child.kill('SIGKILL')
  })
}

async function fetchWithin(url, ms) {
  const started = Date.now()
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(ms) })
    const text = await res.text()
    return { ok: res.ok, status: res.status, ms: Date.now() - started, text }
  } catch (err) {
    return {
      ok: false,
      status: 0,
      ms: Date.now() - started,
      text: '',
      error: err && err.name ? err.name : String(err),
    }
  }
}

async function waitForHit(hits, ms) {
  const started = Date.now()
  while (Date.now() - started < ms) {
    if (hits.some((url) => url.includes('getEventIndexes'))) return
    await delay(10)
  }
  throw new Error(`recorder never saw getEventIndexes (saw ${hits.join(', ') || 'nothing'})`)
}

function motionIds(text) {
  const data = JSON.parse(text)
  const channels = Array.isArray(data.channels)
    ? data.channels
    : data.nvrs && data.nvrs[0] && data.nvrs[0].channels
  assert.ok(Array.isArray(channels), 'response did not include channels')
  return channels.filter((ch) => ch.videoStatus === 'motion').map((ch) => ch.id).sort((a, b) => a - b)
}

/**
 * Issue a camera route with no credentials, then require the same process
 * to still answer ticket, Omada, and NVR-list requests while that route runs.
 */
async function assertRouteStaysResponsive(route, eventBody, channels) {
  const recorder = await startRecorder(eventBody)
  let proxy
  let camera
  try {
    proxy = await startProxy(recorder.url, channels)
    const base = `http://127.0.0.1:${proxy.port}`
    camera = fetchWithin(`${base}${route}`, STATUS_BUDGET_MS)
    await waitForHit(recorder.hits, STATUS_BUDGET_MS)
    await delay(LOOP_SETTLE_MS)
    const [tickets, omada, nvrs] = await Promise.all([
      fetchWithin(`${base}/api/tickets-proxy/health`, PROBE_BUDGET_MS),
      fetchWithin(`${base}/api/omada/health`, PROBE_BUDGET_MS),
      fetchWithin(`${base}/api/nvrs`, PROBE_BUDGET_MS),
    ])
    for (const [name, probe] of [['tickets', tickets], ['omada', omada], ['nvrs', nvrs]]) {
      assert.ok(
        probe.ok,
        `${route} left /api/${name} unanswered (${probe.error || probe.status} after ${probe.ms}ms)`,
      )
      assert.ok(probe.ms < PROBE_BUDGET_MS, `${route} stalled /api/${name} for ${probe.ms}ms`)
    }
    const status = await camera
    camera = null
    assert.ok(
      status.ok,
      `${route} did not finish within ${STATUS_BUDGET_MS}ms (${status.error || status.status}). ${proxy.logTail()}`,
    )
    assert.equal(status.status, 200, `${route} rejected an unauthenticated poll`)
    return status.text
  } finally {
    if (camera) await camera
    await stopProxy(proxy)
    await closeServer(recorder.server)
  }
}

describe('Dahua motion-event count', { concurrency: 1 }, () => {
  test('status poll with a huge count keeps ticket, network, and camera routes responsive', async () => {
    await assertRouteStaysResponsive(
      '/api/nvr/1/status',
      `count=${HUGE_COUNT}\r\n`,
      '1-16',
    )
  })

  test('recording poll with a huge count keeps ticket, network, and camera routes responsive', async () => {
    await assertRouteStaysResponsive(
      '/api/nvr/1/recording',
      `count=${HUGE_COUNT}\r\n`,
      '1-16',
    )
  })

  test('all-NVR status poll with a huge count keeps ticket, network, and camera routes responsive', async () => {
    await assertRouteStaysResponsive(
      '/api/nvr/all/status',
      `count=${HUGE_COUNT}\r\n`,
      '1-16',
    )
  })

  test('a non-finite count is ignored and does not mark channels or stall the process', async () => {
    const text = await assertRouteStaysResponsive(
      '/api/nvr/1/status',
      `count=${NON_FINITE_COUNT}\r\nresult[0].Channel=0\r\n`,
      '1-16',
    )
    assert.deepEqual(motionIds(text), [])
  })

  test('count is capped at the configured channel total', async () => {
    // Channels 1-4, so the cap is 4. Indexes 0..3 are in range; index 4 is not.
    // Every index is present, so stopping only on a missing field would still
    // read index 4 and mark channel 4.
    const lines = ['count=8']
    for (let i = 0; i < 4; i++) lines.push(`result[${i}].Channel=0`)
    lines.push('result[4].Channel=3')
    const text = await assertRouteStaysResponsive(
      '/api/nvr/1/status',
      lines.join('\r\n'),
      '1-4',
    )
    assert.deepEqual(motionIds(text), [1])
  })

  test('the last in-range index is still applied when count equals the channel total', async () => {
    const lines = ['count=4']
    for (let i = 0; i < 3; i++) lines.push(`result[${i}].Channel=0`)
    lines.push('result[3].Channel=2')
    const text = await assertRouteStaysResponsive(
      '/api/nvr/1/status',
      lines.join('\r\n'),
      '1-4',
    )
    assert.deepEqual(motionIds(text), [1, 3])
  })

  test('the loop stops when a result field is absent, even if a later index exists', async () => {
    // Channel total is 8, which is above index 2, so a cap alone would still
    // apply result[2]. The missing result[1] must end the loop.
    const text = await assertRouteStaysResponsive(
      '/api/nvr/1/status',
      'count=5\r\nresult[0].Channel=0\r\nresult[2].Channel=4\r\n',
      '1-8',
    )
    assert.deepEqual(motionIds(text), [1])
  })

  test('EventIndex entries inside the cap are reported', async () => {
    const text = await assertRouteStaysResponsive(
      '/api/nvr/1/status',
      'count=1\r\nEventIndex[0].Channel=1\r\n',
      '1-8',
    )
    assert.deepEqual(motionIds(text), [2])
  })

  test('the channels[] motion format is still reported', async () => {
    const text = await assertRouteStaysResponsive(
      '/api/nvr/1/recording',
      'channels[0]=2\r\n',
      '1-8',
    )
    assert.deepEqual(motionIds(text), [3])
  })

  test('a non-numeric count does not mark channels', async () => {
    const text = await assertRouteStaysResponsive(
      '/api/nvr/1/status',
      'count=nope\r\nresult[0].Channel=0\r\n',
      '1-8',
    )
    assert.deepEqual(motionIds(text), [])
  })
})
