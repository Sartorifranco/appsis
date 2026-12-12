'use strict'

/**
 * Spec for uncapped upstream replies in server/nvr-proxy.cjs.
 *
 * The proxy must stop reading a recorder, Omada controller, or tickets
 * response once the body exceeds 1 MiB, and it must abort that socket.
 * These tests fail while the client buffers the whole reply.
 *
 * Run from the repository root, after installing server dependencies:
 *   cd server && npm install
 *   node --test --test-concurrency=1 server/test/upstream-body-limit.test.cjs
 *
 * Paths covered here:
 *   NVR client (axios.create in createNvrInstance): status, all/status,
 *   recording, hdd, health, the storageDevice fallback, a 401 body, and RPC2.
 *   Both Dahua and Hikvision brands use that client.
 *   Omada client (omadaHttp): /api/info, login POST, and a device list GET.
 *   The other /api/omada/* routes call that same client.
 *   Tickets client (the shared axios instance): login POST and ticket list GET.
 *   Dashboard, status, and reassign use that same ticketsRequest helper.
 */

const assert = require('node:assert/strict')
const http = require('http')
const { once } = require('node:events')
const { spawn } = require('node:child_process')
const path = require('path')
const { test } = require('node:test')

const MAX_BODY = 1024 * 1024
const SLACK = 512 * 1024
const HUGE = 4 * 1024 * 1024
const serverDir = path.join(__dirname, '..')

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = http.createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address()
      probe.close(() => resolve(port))
    })
  })
}

function readRequest(req) {
  return new Promise((resolve) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', () => resolve(Buffer.alloc(0)))
  })
}

function serveHuge(req, res, total, extraHeaders) {
  const chunk = Buffer.alloc(16 * 1024, 0x58)
  let sent = 0
  let stopped = false
  res.writeHead(extraHeaders.status || 200, {
    'Content-Type': 'text/plain',
    'Content-Length': String(total),
    Connection: 'close',
    ...(extraHeaders.headers || {}),
  })
  const finished = new Promise((resolve) => {
    const stop = () => {
      if (stopped) return
      stopped = true
      resolve()
    }
    req.on('close', stop)
    res.on('close', stop)
    res.on('error', stop)
    const pump = () => {
      if (stopped) return
      if (sent >= total) {
        if (!res.writableEnded) res.end()
        stop()
        return
      }
      const n = Math.min(chunk.length, total - sent)
      if (req.destroyed || res.destroyed || res.writableEnded) {
        stop()
        return
      }
      try {
        const ok = res.write(chunk.subarray(0, n))
        sent += n
        if (!ok) res.once('drain', pump)
        else setImmediate(pump)
      } catch {
        stop()
      }
    }
    pump()
  })
  return {
    sent: () => sent,
    finished,
    aborted: () => stopped && sent < total,
  }
}

function createUpstream() {
  const records = []
  let decide = () => ({ text: 'ok=1\n' })
  const server = http.createServer(async (req, res) => {
    await readRequest(req)
    const pathOnly = req.url.split('?')[0]
    const choice = decide(req, pathOnly) || { text: 'ok=1\n' }
    if (choice.huge) {
      const record = serveHuge(req, res, choice.huge, choice)
      records.push({
        method: req.method,
        path: pathOnly,
        authorization: req.headers.authorization || '',
        record,
      })
      return
    }
    const body = choice.json !== undefined
      ? JSON.stringify(choice.json)
      : (choice.text || 'ok=1\n')
    res.writeHead(choice.status || 200, {
      'Content-Type': choice.json !== undefined ? 'application/json' : 'text/plain',
      'Content-Length': Buffer.byteLength(body),
    })
    res.end(body)
  })
  return {
    records,
    setDecide(fn) { decide = fn },
    listen() {
      return new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', () => {
          resolve(`http://127.0.0.1:${server.address().port}`)
        })
      })
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()))
    },
  }
}

function fetchProxy(port, requestPath, { method = 'GET', body, timeout = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body ? Buffer.from(body) : null
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: requestPath,
      method,
      headers: payload
        ? {
            'Content-Type': 'application/json',
            'Content-Length': payload.length,
          }
        : {},
    }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json = null
        try { json = JSON.parse(text) } catch { json = null }
        resolve({ status: res.statusCode, text, json })
      })
    })
    req.setTimeout(timeout, () => req.destroy(new Error(`proxy timeout ${method} ${requestPath}`)))
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

async function waitForProxy(port) {
  const deadline = Date.now() + 8000
  let lastError
  while (Date.now() < deadline) {
    try {
      const res = await fetchProxy(port, '/api/nvrs', { timeout: 1000 })
      if (res.status === 200) return
    } catch (error) {
      lastError = error
    }
    await new Promise((resolve) => setTimeout(resolve, 40))
  }
  throw lastError || new Error('proxy did not start')
}

async function withProxy(extraEnv, fn) {
  const upstream = createUpstream()
  const baseUrl = await upstream.listen()
  const port = await freePort()
  const prepare = extraEnv.prepare
  const envExtra = { ...extraEnv }
  delete envExtra.prepare
  if (typeof prepare === 'function') prepare(upstream)
  if (Object.prototype.hasOwnProperty.call(envExtra, 'OMADA_USER')) {
    envExtra.OMADA_URL = baseUrl
  }
  if (Object.prototype.hasOwnProperty.call(envExtra, 'TICKETS_ADMIN_EMAIL')) {
    envExtra.TICKETS_API_URL = baseUrl
  }
  const child = spawn(process.execPath, ['nvr-proxy.cjs'], {
    cwd: serverDir,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME || '/tmp',
      NVR_PROXY_PORT: String(port),
      NVR_1_NAME: 'Test NVR',
      NVR_1_BASE_URL: baseUrl,
      NVR_1_USERNAME: 'admin',
      NVR_1_PASSWORD: 'placeholder',
      NVR_1_BRAND: 'dahua',
      NVR_1_CHANNELS: '1',
      ...envExtra,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let logs = ''
  child.stdout.on('data', (chunk) => { logs += chunk })
  child.stderr.on('data', (chunk) => { logs += chunk })
  try {
    await waitForProxy(port)
    await fn({ port, upstream, baseUrl, logs: () => logs, pid: child.pid })
  } finally {
    child.kill('SIGTERM')
    const exited = once(child, 'exit')
    const timer = setTimeout(() => child.kill('SIGKILL'), 2000)
    await exited
    clearTimeout(timer)
    await upstream.close()
  }
}

function assertCapped(record, label) {
  assert.ok(record, `${label}: upstream request was not made`)
  const sent = record.record.sent()
  assert.ok(
    sent <= MAX_BODY + SLACK,
    `${label}: client buffered ${sent} bytes; the cap is ${MAX_BODY} bytes`,
  )
  assert.ok(
    record.record.aborted(),
    `${label}: connection stayed open until the full ${HUGE}-byte body was sent (${sent} bytes)`,
  )
}

async function settle(record) {
  await Promise.race([
    record.record.finished,
    new Promise((_, reject) => {
      setTimeout(() => reject(new Error(`upstream ${record.method} ${record.path} did not finish`)), 15000)
    }),
  ])
}

test('small Dahua storage reply still returns disk status', { timeout: 20000 }, async () => {
  await withProxy({}, async ({ port, upstream }) => {
    upstream.setDecide((_req, pathOnly) => {
      if (pathOnly === '/cgi-bin/storageDevice.cgi') {
        return {
          text: [
            'list.info[0].Detail[0].TotalBytes=1048576',
            'list.info[0].Detail[0].UsedBytes=1024',
            'list.info[0].Detail[0].IsError=false',
            'list.info[0].Detail[0].Path=/dev/sda',
            '',
          ].join('\n'),
        }
      }
      return { text: 'ok=1\n' }
    })
    const res = await fetchProxy(port, '/api/nvr/1/status')
    assert.equal(res.status, 200)
    assert.equal(res.json.configured, true)
    assert.ok(res.json.hdds.length >= 1)
  })
})

test('status route aborts an oversized Dahua recorder body without a session', { timeout: 30000 }, async () => {
  await withProxy({}, async ({ port, upstream }) => {
    upstream.setDecide((_req, pathOnly) => {
      if (pathOnly === '/cgi-bin/storageDevice.cgi') return { huge: HUGE }
      return { text: 'ok=1\n' }
    })
    const res = await fetchProxy(port, '/api/nvr/1/status')
    const hit = upstream.records.find((row) => row.path === '/cgi-bin/storageDevice.cgi')
    await settle(hit)
    assert.equal(hit.authorization, '')
    assertCapped(hit, 'GET /api/nvr/1/status storageDevice')
    const alive = await fetchProxy(port, '/api/nvrs')
    assert.equal(alive.status, 200)
    assert.notEqual(res.status, undefined)
  })
})

async function expectRouteCapped(route, pathOnly, extraEnv = {}) {
  await withProxy(extraEnv, async ({ port, upstream }) => {
    upstream.setDecide((_req, candidate) => {
      if (candidate === pathOnly) return { huge: HUGE }
      return { text: pathOnly.startsWith('/ISAPI') ? '<ok>1</ok>' : 'ok=1\n' }
    })
    await fetchProxy(port, route)
    const hits = upstream.records.filter((row) => row.path === pathOnly)
    assert.ok(hits.length >= 1, `${route} did not request ${pathOnly}`)
    for (const hit of hits) {
      await settle(hit)
      assertCapped(hit, `${route} ${pathOnly}`)
    }
  })
}

test('all-status aborts an oversized Dahua recorder body', { timeout: 30000 }, async () => {
  await expectRouteCapped('/api/nvr/all/status', '/cgi-bin/storageDevice.cgi')
})

test('recording aborts an oversized Dahua config body', { timeout: 30000 }, async () => {
  await expectRouteCapped('/api/nvr/1/recording', '/cgi-bin/configManager.cgi')
})

test('hdd aborts an oversized Dahua sysInfo body', { timeout: 30000 }, async () => {
  await expectRouteCapped('/api/nvr/1/hdd', '/cgi-bin/sysInfo.cgi')
})

test('health aborts an oversized Dahua magicBox body', { timeout: 30000 }, async () => {
  await expectRouteCapped('/api/nvr/1/health', '/cgi-bin/magicBox.cgi')
})

test('hdd fallback and a 401 recorder body are capped on the same client', { timeout: 30000 }, async () => {
  await withProxy({}, async ({ port, upstream }) => {
    upstream.setDecide((_req, pathOnly) => {
      if (pathOnly === '/cgi-bin/storageDevice.cgi') {
        return {
          huge: HUGE,
          status: 401,
          headers: { 'WWW-Authenticate': 'Basic realm="nvr"' },
        }
      }
      if (pathOnly === '/cgi-bin/sysInfo.cgi') return { huge: HUGE }
      return { text: 'ok=1\n' }
    })
    await fetchProxy(port, '/api/nvr/1/hdd')
    const hits = upstream.records.filter((row) =>
      row.path === '/cgi-bin/storageDevice.cgi' || row.path === '/cgi-bin/sysInfo.cgi')
    assert.ok(hits.some((row) => row.path === '/cgi-bin/storageDevice.cgi'), '401 storage body was not requested')
    assert.ok(hits.some((row) => row.path === '/cgi-bin/sysInfo.cgi'), 'sysInfo fallback was not requested')
    for (const hit of hits) {
      await settle(hit)
      assertCapped(hit, `hdd ${hit.path}`)
    }
  })
})

test('recording RPC2 post body is capped', { timeout: 30000 }, async () => {
  await withProxy({}, async ({ port, upstream }) => {
    upstream.setDecide((req, pathOnly) => {
      if (req.method === 'POST' && pathOnly === '/RPC2') return { huge: HUGE }
      return { text: 'ok=1\n' }
    })
    await fetchProxy(port, '/api/nvr/1/recording')
    const hits = upstream.records.filter((row) => row.path === '/RPC2')
    assert.ok(hits.length >= 1, 'RPC2 was not called')
    for (const hit of hits) {
      await settle(hit)
      assertCapped(hit, 'POST /RPC2')
    }
  })
})

test('Hikvision disk status aborts an oversized recorder body', { timeout: 30000 }, async () => {
  await expectRouteCapped('/api/nvr/1/status', '/ISAPI/System/storage/hdd', { NVR_1_BRAND: 'hikvision' })
})

test('Hikvision channel status aborts an oversized recorder body', { timeout: 30000 }, async () => {
  await expectRouteCapped(
    '/api/nvr/1/status',
    '/ISAPI/ContentMgmt/InputProxy/channels/status',
    { NVR_1_BRAND: 'hikvision' },
  )
})

test('Hikvision health aborts an oversized recorder body', { timeout: 30000 }, async () => {
  await expectRouteCapped('/api/nvr/1/health', '/ISAPI/System/deviceInfo', { NVR_1_BRAND: 'hikvision' })
})

const omadaUser = {
  OMADA_USER: 'operator',
  OMADA_PASS: 'placeholder',
  OMADA_SITE_ID: 'Default',
}
const infoBody = { json: { result: { omadacId: 'ctl' } } }
const loginOkBody = { json: { errorCode: 0, result: { token: 'placeholder-token' } } }
const sitesOkBody = { json: { errorCode: 0, result: { data: [{ id: 'site1', name: 'Default' }] } } }

test('Omada discover aborts an oversized controller body', { timeout: 30000 }, async () => {
  await withProxy({
    ...omadaUser,
    prepare(upstream) {
      upstream.setDecide((_req, pathOnly) => {
        if (pathOnly === '/api/info') return { huge: HUGE }
        return { text: 'ok=1\n' }
      })
    },
  }, async ({ port, upstream }) => {
    await fetchProxy(port, '/api/omada/health')
    const hits = upstream.records.filter((row) => row.path === '/api/info')
    assert.ok(hits.length >= 1, 'Omada /api/info was not requested')
    for (const hit of hits) {
      await settle(hit)
      assertCapped(hit, 'GET /api/omada/health /api/info')
    }
  })
})

test('Omada login aborts an oversized controller body', { timeout: 30000 }, async () => {
  await withProxy({
    ...omadaUser,
    prepare(upstream) {
      upstream.setDecide((req, pathOnly) => {
        if (pathOnly === '/api/info') return infoBody
        if (req.method === 'POST' && pathOnly === '/ctl/api/v2/login') return { huge: HUGE }
        return sitesOkBody
      })
    },
  }, async ({ port, upstream }) => {
    await fetchProxy(port, '/api/omada/health')
    const hits = upstream.records.filter((row) => row.path === '/ctl/api/v2/login')
    assert.ok(hits.length >= 1, 'Omada login was not requested')
    for (const hit of hits) {
      await settle(hit)
      assertCapped(hit, 'POST /ctl/api/v2/login')
    }
  })
})

test('Omada device list aborts an oversized controller body', { timeout: 30000 }, async () => {
  await withProxy({
    ...omadaUser,
    prepare(upstream) {
      upstream.setDecide((req, pathOnly) => {
        if (pathOnly === '/api/info') return infoBody
        if (req.method === 'POST' && pathOnly === '/ctl/api/v2/login') return loginOkBody
        if (pathOnly === '/ctl/api/v2/sites') return sitesOkBody
        if (pathOnly === '/ctl/api/v2/sites/site1/devices') return { huge: HUGE }
        return { json: { errorCode: 0, result: { data: [] } } }
      })
    },
  }, async ({ port, upstream }) => {
    await fetchProxy(port, '/api/omada/devices')
    const hits = upstream.records.filter((row) => row.path === '/ctl/api/v2/sites/site1/devices')
    assert.ok(hits.length >= 1, 'Omada device list was not requested')
    for (const hit of hits) {
      await settle(hit)
      assertCapped(hit, 'GET /api/omada/devices')
    }
  })
})

test('tickets login and ticket list abort oversized backend bodies', { timeout: 30000 }, async () => {
  await withProxy({
    TICKETS_ADMIN_EMAIL: 'operator@example.com',
    TICKETS_ADMIN_PASS: 'placeholder',
    prepare(upstream) {
      upstream.setDecide((_req, pathOnly) => {
        if (pathOnly === '/api/auth/login') return { huge: HUGE }
        return { text: 'ok=1\n' }
      })
    },
  }, async ({ port, upstream }) => {
    await fetchProxy(port, '/api/tickets-proxy/health')
    const loginHits = upstream.records.filter((row) => row.path === '/api/auth/login')
    assert.ok(loginHits.length >= 1, 'tickets login was not requested')
    for (const hit of loginHits) {
      await settle(hit)
      assertCapped(hit, 'tickets login')
    }
  })
})

test('tickets list aborts an oversized backend body', { timeout: 30000 }, async () => {
  await withProxy({
    TICKETS_ADMIN_EMAIL: 'operator@example.com',
    TICKETS_ADMIN_PASS: 'placeholder',
    prepare(upstream) {
      upstream.setDecide((_req, pathOnly) => {
        if (pathOnly === '/api/auth/login') return { json: { token: 'placeholder-token' } }
        if (pathOnly === '/api/tickets') return { huge: HUGE }
        return { text: 'ok=1\n' }
      })
    },
  }, async ({ port, upstream }) => {
    await fetchProxy(port, '/api/tickets-proxy/tickets')
    const listHits = upstream.records.filter((row) => row.path === '/api/tickets')
    assert.ok(listHits.length >= 1, 'ticket list was not requested')
    for (const hit of listHits) {
      await settle(hit)
      assertCapped(hit, 'tickets list')
    }
  })
})
