'use strict'

/**
 * Spec for the operations proxy (server/nvr-proxy.cjs).
 *
 * These tests fail while every ticket, Omada, and NVR route accepts
 * anonymous callers and then uses the stored administrator, controller, and
 * recorder credentials. They pass once all of the following hold:
 *
 * 1. Before any route runs, the process verifies Authorization: Bearer
 *    with require('firebase-admin').auth().verifyIdToken and allows only
 *    the corporate emails in storage.rules isAuthorized() (whole-string
 *    match, same as rules.String.matches):
 *      *@bacarsa.com.ar, *@bacar.app,
 *      sistemas.TI@bacarsa.com.ar, implementaciones.it@bacarsa.com.ar
 *    Missing, invalid, or non-allowlisted tokens are rejected with 401 or
 *    403 and produce no upstream request.
 * 2. The default listener accepts 127.0.0.1 and refuses non-loopback
 *    addresses. Documented hub browser origins
 *    (http://127.0.0.1:5173 and http://localhost:5173) are not a substitute
 *    for the token check.
 * 3. A response to any other Origin does not send
 *    Access-Control-Allow-Origin: * or that Origin, including preflight.
 * 4. An allowed caller still reaches only the ticket id, query, and body
 *    on that request. The proxy still authenticates upstream with the
 *    server-side accounts, not with the caller's Firebase token.
 */

const { describe, before, after, test } = require('node:test')
const assert = require('node:assert/strict')
const http = require('http')
const net = require('net')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')

const { TOKENS } = require('./firebase-admin-preload.cjs')

const ALLOW = 'placeholder-firebase-id-token-allowlisted'
const BACAR_APP = 'placeholder-firebase-id-token-bacar-app'
const SISTEMAS = 'placeholder-firebase-id-token-sistemas'
const IMPLEMENTACIONES = 'placeholder-firebase-id-token-implementaciones'
const OUTSIDER = 'placeholder-firebase-id-token-outsider'
const SUFFIX = 'placeholder-firebase-id-token-suffix'
const WRONG_CASE = 'placeholder-firebase-id-token-wrong-case'
const NO_EMAIL = 'placeholder-firebase-id-token-no-email'

const TICKET_EMAIL = 'placeholder-tickets-admin@example.test'
const TICKET_PASS = 'placeholder-tickets-admin-pass'
const OMADA_USER = 'placeholder-omada-user'
const OMADA_PASS = 'placeholder-omada-pass'
const NVR_USER = 'placeholder-nvr-user'
const NVR_PASS = 'placeholder-nvr-pass'
const UPSTREAM_TICKET_TOKEN = 'placeholder-upstream-ticket-token'
const UPSTREAM_OMADA_TOKEN = 'placeholder-upstream-omada-token'

const HUB_ORIGINS = ['http://127.0.0.1:5173', 'http://localhost:5173']
const EVIL_ORIGIN = 'https://evil.example'

const ticketsLog = []
const omadaLog = []
const nvrLog = []

let ticketsServer
let omadaServer
let nvrServer
let ticketsPort
let omadaPort
let nvrPort
let proxy
let proxyPort
let proxyLog = ''

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve(server.address().port))
  })
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function sendJson(res, status, body, extraHeaders) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload),
    ...(extraHeaders || {}),
  })
  res.end(payload)
}

function redact(value) {
  if (!value || typeof value !== 'object') return value
  const copy = Array.isArray(value) ? value.map(redact) : { ...value }
  if (!Array.isArray(copy) && Object.prototype.hasOwnProperty.call(copy, 'password')) {
    copy.password = '[redacted]'
  }
  return copy
}

function basicMatchesStored(header) {
  if (!header || !header.startsWith('Basic ')) return false
  const decoded = Buffer.from(header.slice('Basic '.length), 'base64').toString('utf8')
  return decoded === `${NVR_USER}:${NVR_PASS}`
}

async function startStubs() {
  ticketsServer = http.createServer(async (req, res) => {
    const raw = await readBody(req)
    const url = new URL(req.url, 'http://127.0.0.1')
    let json = null
    if (raw) {
      try { json = JSON.parse(raw) } catch { json = null }
    }
    const entry = {
      method: req.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      json: redact(json),
      authorization: req.headers.authorization || '',
      usedStoredAdmin: false,
    }
    if (req.method === 'POST' && url.pathname === '/api/auth/login') {
      entry.usedStoredAdmin = json
        && json.email === TICKET_EMAIL
        && json.password === TICKET_PASS
      ticketsLog.push(entry)
      if (!entry.usedStoredAdmin) {
        sendJson(res, 401, { message: 'rejected' })
        return
      }
      sendJson(res, 200, { token: UPSTREAM_TICKET_TOKEN })
      return
    }
    ticketsLog.push(entry)
    if (req.method === 'GET' && url.pathname === '/api/dashboard/admin') {
      sendJson(res, 200, { success: true, data: { totalTickets: 4, marker: 'DASHBOARD-MARKER' } })
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/tickets') {
      sendJson(res, 200, {
        success: true,
        data: [{ id: 7, title: 'TICKET-MARKER', description: 'internal support record' }],
      })
      return
    }
    if (req.method === 'PUT' && /^\/api\/tickets\/\d+\/(status|reassign)$/.test(url.pathname)) {
      sendJson(res, 200, { success: true })
      return
    }
    sendJson(res, 404, { message: 'not found' })
  })

  omadaServer = http.createServer(async (req, res) => {
    const raw = await readBody(req)
    const url = new URL(req.url, 'http://127.0.0.1')
    let json = null
    if (raw) {
      try { json = JSON.parse(raw) } catch { json = null }
    }
    const entry = {
      method: req.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      json: redact(json),
      csrf: req.headers['csrf-token'] || '',
      usedStoredAdmin: false,
    }
    if (req.method === 'POST' && url.pathname === '/omada-test/api/v2/login') {
      entry.usedStoredAdmin = json
        && json.username === OMADA_USER
        && json.password === OMADA_PASS
      omadaLog.push(entry)
      if (!entry.usedStoredAdmin) {
        sendJson(res, 200, { errorCode: -1, msg: 'rejected' })
        return
      }
      sendJson(res, 200, { errorCode: 0, result: { token: UPSTREAM_OMADA_TOKEN } }, {
        'Set-Cookie': 'omada-session=placeholder; Path=/',
      })
      return
    }
    omadaLog.push(entry)
    if (req.method === 'GET' && url.pathname === '/api/info') {
      sendJson(res, 200, { result: { omadacId: 'omada-test', controllerVer: '5.13.0' } })
      return
    }
    if (req.method === 'GET' && url.pathname === '/omada-test/api/v2/sites') {
      sendJson(res, 200, {
        errorCode: 0,
        result: { data: [{ id: 'site-1', name: 'SITE-MARKER' }], totalRows: 1 },
      })
      return
    }
    if (req.method === 'GET' && url.pathname === '/omada-test/api/v2/sites/site-1/devices') {
      sendJson(res, 200, {
        errorCode: 0,
        result: {
          data: [{ mac: 'AA-BB-CC-DD-EE-FF', name: 'DEVICE-MARKER', ip: '10.0.0.8' }],
          totalRows: 1,
        },
      })
      return
    }
    if (req.method === 'GET' && url.pathname === '/omada-test/api/v2/sites/site-1/clients') {
      sendJson(res, 200, {
        errorCode: 0,
        result: {
          data: [{ mac: '11-22-33-44-55-66', name: 'CLIENT-MARKER', ip: '10.0.0.9' }],
          totalRows: 1,
        },
      })
      return
    }
    if (req.method === 'GET' && /^\/omada-test\/api\/v2\/sites\/site-1\/switches\/[^/]+\/ports$/.test(url.pathname)) {
      sendJson(res, 200, {
        errorCode: 0,
        result: { data: [{ port: 1, name: 'PORT-MARKER', switchMac: url.pathname.split('/')[7] }], totalRows: 1 },
      })
      return
    }
    if (req.method === 'GET' && url.pathname === '/omada-test/api/v2/sites/site-1/stat/traffic') {
      sendJson(res, 200, { errorCode: 0, result: { marker: 'STAT-MARKER' } })
      return
    }
    sendJson(res, 404, { errorCode: -1, msg: 'not found' })
  })

  nvrServer = http.createServer(async (req, res) => {
    const raw = await readBody(req)
    const url = new URL(req.url, 'http://127.0.0.1')
    const usedStoredSecret = basicMatchesStored(req.headers.authorization)
    nvrLog.push({
      method: req.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      usedStoredSecret,
      bytes: raw.length,
    })
    if (url.pathname === '/cgi-bin/magicBox.cgi') {
      if (!usedStoredSecret) {
        res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="nvr"', 'Content-Type': 'text/plain' })
        res.end('auth')
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.end('deviceType=NVR')
      return
    }
    if (req.method === 'POST') {
      sendJson(res, 200, {})
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' })
    res.end('ok')
  })

  ticketsPort = await listen(ticketsServer)
  omadaPort = await listen(omadaServer)
  nvrPort = await listen(nvrServer)
}

function lanAddresses() {
  const found = []
  for (const infos of Object.values(os.networkInterfaces())) {
    for (const info of infos || []) {
      const v4 = info.family === 'IPv4' || info.family === 4
      if (v4 && !info.internal) found.push(info.address)
    }
  }
  return found
}

function connectTcp(host, port) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port, timeout: 1500 }, () => {
      socket.end()
      resolve()
    })
    socket.on('error', reject)
    socket.on('timeout', () => {
      socket.destroy()
      reject(new Error('timeout'))
    })
  })
}

async function startProxy() {
  const serverDir = path.resolve(__dirname, '..')
  const preload = path.resolve(__dirname, 'firebase-admin-preload.cjs')
  proxyPort = await new Promise((resolve, reject) => {
    const probe = net.createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const assigned = probe.address().port
      probe.close(() => resolve(assigned))
    })
  })

  proxyLog = ''
  proxy = spawn(process.execPath, ['-r', preload, 'nvr-proxy.cjs'], {
    cwd: serverDir,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME || '/tmp',
      NVR_PROXY_PORT: String(proxyPort),
      TICKETS_API_URL: `http://127.0.0.1:${ticketsPort}`,
      TICKETS_ADMIN_EMAIL: TICKET_EMAIL,
      TICKETS_ADMIN_PASS: TICKET_PASS,
      OMADA_URL: `http://127.0.0.1:${omadaPort}`,
      OMADA_USER,
      OMADA_PASS,
      OMADA_SITE_ID: 'SITE-MARKER',
      NVR_1_NAME: 'RECORDER-MARKER',
      NVR_1_BASE_URL: `http://127.0.0.1:${nvrPort}`,
      NVR_1_USERNAME: NVR_USER,
      NVR_1_PASSWORD: NVR_PASS,
      NVR_1_BRAND: 'dahua',
      NVR_1_CHANNELS: '1',
    },
  })
  proxy.stdout.on('data', (chunk) => {
    proxyLog += chunk.toString('utf8')
    if (proxyLog.length > 80_000) proxyLog = proxyLog.slice(-40_000)
  })
  proxy.stderr.on('data', (chunk) => {
    proxyLog += chunk.toString('utf8')
  })

  const deadline = Date.now() + 8000
  while (!proxyLog.includes('NVR Proxy')) {
    if (proxy.exitCode !== null) {
      throw new Error(`proxy exited ${proxy.exitCode}\n${proxyLog}`)
    }
    if (Date.now() > deadline) throw new Error(`proxy did not listen\n${proxyLog}`)
    await new Promise((r) => setTimeout(r, 40))
  }

  // Startup may log in to upstreams before any caller is checked. Wait until
  // that burst finishes so later snapshots measure only the request under test.
  const quietDeadline = Date.now() + 8000
  let last = -1
  let stableSince = 0
  while (Date.now() < quietDeadline) {
    const n = ticketsLog.length + omadaLog.length + nvrLog.length
    if (n === last) {
      if (!stableSince) stableSince = Date.now()
      if (Date.now() - stableSince >= 250) return
    } else {
      last = n
      stableSince = 0
    }
    await new Promise((r) => setTimeout(r, 40))
  }
}

function stopProxy() {
  if (!proxy || proxy.exitCode !== null) return Promise.resolve()
  return new Promise((resolve) => {
    proxy.once('exit', () => resolve())
    proxy.kill('SIGTERM')
    setTimeout(() => {
      if (proxy.exitCode === null) proxy.kill('SIGKILL')
    }, 2000).unref?.()
  })
}

function closeServer(server) {
  if (!server) return Promise.resolve()
  return new Promise((resolve) => server.close(() => resolve()))
}

function request(method, urlPath, { token, origin, body, headers } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body))
    const reqHeaders = { ...(headers || {}) }
    if (token) reqHeaders.Authorization = `Bearer ${token}`
    if (origin) reqHeaders.Origin = origin
    if (payload) {
      reqHeaders['Content-Type'] = 'application/json'
      reqHeaders['Content-Length'] = payload.length
    }
    const req = http.request({
      hostname: '127.0.0.1',
      port: proxyPort,
      method,
      path: urlPath,
      headers: reqHeaders,
    }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve({
          status: res.statusCode,
          headers: res.headers,
          text,
        })
      })
    })
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

function snapshot() {
  return { tickets: ticketsLog.length, omada: omadaLog.length, nvr: nvrLog.length }
}

function assertNoUpstream(before, label) {
  assert.equal(ticketsLog.length, before.tickets, `${label}: ticket upstream was called`)
  assert.equal(omadaLog.length, before.omada, `${label}: omada upstream was called`)
  assert.equal(nvrLog.length, before.nvr, `${label}: recorder upstream was called`)
}

function assertDenied(res, label) {
  assert.ok(
    res.status === 401 || res.status === 403,
    `${label}: expected 401 or 403, got ${res.status} body ${res.text.slice(0, 180)}`,
  )
}

function assertNotExposed(res, origin, label) {
  const allow = res.headers['access-control-allow-origin']
  assert.notEqual(allow, '*', `${label}: Access-Control-Allow-Origin is *`)
  if (origin) assert.notEqual(allow, origin, `${label}: reflected ${origin}`)
}

function assertNoMarker(res, markers, label) {
  for (const marker of markers) {
    assert.equal(res.text.includes(marker), false, `${label}: response leaked ${marker}`)
  }
}

const READS = [
  ['GET', '/api/tickets-proxy/dashboard', ['DASHBOARD-MARKER']],
  ['GET', '/api/tickets-proxy/tickets', ['TICKET-MARKER']],
  ['GET', '/api/tickets-proxy/tickets?status=open&agentId=3', ['TICKET-MARKER']],
  ['GET', '/api/tickets-proxy/health', []],
  ['GET', '/api/omada/devices', ['DEVICE-MARKER']],
  ['GET', '/api/omada/devices/full', ['DEVICE-MARKER']],
  ['GET', '/api/omada/clients', ['CLIENT-MARKER']],
  ['GET', '/api/omada/switch/AA-BB-CC-DD-EE-FF/ports', ['PORT-MARKER']],
  ['GET', '/api/omada/site', ['SITE-MARKER']],
  ['GET', '/api/omada/sites', ['SITE-MARKER']],
  ['GET', '/api/omada/stat', ['STAT-MARKER']],
  ['GET', '/api/omada/health', []],
  ['GET', '/api/omada/probe', []],
  ['GET', '/api/nvrs', ['RECORDER-MARKER']],
  ['GET', '/api/nvr/all/status', ['RECORDER-MARKER']],
  ['GET', '/api/nvr/1/status', ['RECORDER-MARKER']],
  ['GET', '/api/nvr/1/recording', ['RECORDER-MARKER']],
  ['GET', '/api/nvr/1/hdd', []],
  ['GET', '/api/nvr/1/health', []],
]

let chain = Promise.resolve()
function serial(name, fn) {
  test(name, { timeout: 120_000 }, async () => {
    const prev = chain
    let release
    chain = new Promise((resolve) => { release = resolve })
    await prev
    try {
      await fn()
    } finally {
      release()
    }
  })
}

describe('unauthenticated operations proxy', () => {
  before(async () => {
    assert.equal(TOKENS[ALLOW].email, 'operator@bacarsa.com.ar')
    await startStubs()
    await startProxy()
  })

  after(async () => {
    await stopProxy()
    await closeServer(ticketsServer)
    await closeServer(omadaServer)
    await closeServer(nvrServer)
  })

  serial('default bind accepts loopback and refuses other interfaces', async () => {
    await connectTcp('127.0.0.1', proxyPort)
    const lans = lanAddresses()
    assert.ok(lans.length > 0, 'this host has no non-loopback IPv4 address to test')
    for (const host of lans) {
      await assert.rejects(
        () => connectTcp(host, proxyPort),
        `${host}:${proxyPort} accepted a TCP connection`,
      )
    }
  })

  serial('anonymous and non-allowlisted callers are rejected before upstream', async () => {
    const deniedTokens = [undefined, 'placeholder-not-a-firebase-token', OUTSIDER, SUFFIX, WRONG_CASE, NO_EMAIL]
    const internalUrls = [
      `http://127.0.0.1:${ticketsPort}`,
      `http://127.0.0.1:${omadaPort}`,
      `http://127.0.0.1:${nvrPort}`,
    ]
    const failures = []
    function check(label, fn) {
      try { fn() } catch (err) { failures.push(`${label}: ${err.message}`) }
    }
    for (const token of deniedTokens) {
      for (const [method, urlPath, markers] of READS) {
        const label = `${method} ${urlPath} token=${token || 'none'}`
        const before = snapshot()
        const res = await request(method, urlPath, { token, origin: EVIL_ORIGIN })
        check(label, () => assertDenied(res, label))
        check(label, () => assertNotExposed(res, EVIL_ORIGIN, label))
        check(label, () => assertNoMarker(res, markers.concat(internalUrls), label))
        check(label, () => assertNoUpstream(before, label))
      }
      for (const [urlPath, body] of [
        ['/api/tickets-proxy/tickets/7/status', { status: 'closed' }],
        ['/api/tickets-proxy/tickets/7/reassign', { new_agent_id: 99 }],
      ]) {
        const label = `PUT ${urlPath} token=${token || 'none'}`
        const before = snapshot()
        const res = await request('PUT', urlPath, { token, origin: EVIL_ORIGIN, body })
        check(label, () => assertDenied(res, label))
        check(label, () => assertNotExposed(res, EVIL_ORIGIN, label))
        check(label, () => assertNoUpstream(before, label))
      }
    }
    assert.equal(failures.length, 0, failures.join('\n'))
  })

  serial('hub origin without a token is still rejected', async () => {
    for (const origin of HUB_ORIGINS) {
      const before = snapshot()
      const res = await request('GET', '/api/tickets-proxy/tickets', { origin })
      assertDenied(res, origin)
      assertNoMarker(res, ['TICKET-MARKER'], origin)
      assertNoUpstream(before, origin)
    }
  })

  serial('preflight from an untrusted origin is not allowed', async () => {
    const before = snapshot()
    const res = await request('OPTIONS', '/api/tickets-proxy/tickets/7/status', {
      origin: EVIL_ORIGIN,
      headers: {
        'Access-Control-Request-Method': 'PUT',
        'Access-Control-Request-Headers': 'authorization,content-type',
      },
    })
    assertNotExposed(res, EVIL_ORIGIN, 'preflight')
    assertNoUpstream(before, 'preflight')
    assert.notEqual(res.status, 200)
  })

  serial('allowlisted corporate emails can read and the proxy uses stored admin credentials', async () => {
    for (const token of [ALLOW, BACAR_APP, SISTEMAS, IMPLEMENTACIONES]) {
      const before = snapshot()
      const res = await request('GET', '/api/tickets-proxy/dashboard', { token })
      assert.equal(res.status, 200, `${token} dashboard ${res.status} ${res.text.slice(0, 180)}`)
      assert.match(res.text, /DASHBOARD-MARKER/)
      const calls = ticketsLog.slice(before.tickets)
      assert.ok(calls.some((c) => c.path === '/api/dashboard/admin'
        && c.authorization === `Bearer ${UPSTREAM_TICKET_TOKEN}`), `${token} did not use the server ticket session`)
      assert.equal(
        calls.some((c) => (c.authorization || '').includes(token)),
        false,
        'caller Firebase token was forwarded upstream',
      )
    }

    const listBefore = snapshot()
    const list = await request('GET', '/api/tickets-proxy/tickets?status=open&agentId=3', {
      token: ALLOW,
      origin: HUB_ORIGINS[0],
    })
    assert.equal(list.status, 200)
    assert.match(list.text, /TICKET-MARKER/)
    const listCall = ticketsLog.slice(listBefore.tickets).find((c) => c.path === '/api/tickets')
    assert.ok(listCall, 'ticket list was not forwarded')
    assert.equal(listCall.query.status, 'open')
    assert.equal(listCall.query.agentId, '3')
    assert.equal(listCall.authorization, `Bearer ${UPSTREAM_TICKET_TOKEN}`)

    const health = await request('GET', '/api/tickets-proxy/health', { token: ALLOW })
    assert.equal(health.status, 200)
    assert.match(health.text, /"ok":true/)

    const devicesBefore = snapshot()
    const devices = await request('GET', '/api/omada/devices', { token: ALLOW })
    assert.equal(devices.status, 200, devices.text.slice(0, 180))
    assert.match(devices.text, /DEVICE-MARKER/)
    const deviceCall = omadaLog.slice(devicesBefore.omada).find((c) => c.path.endsWith('/devices'))
    assert.ok(deviceCall, 'device list was not forwarded')
    assert.equal(deviceCall.csrf, UPSTREAM_OMADA_TOKEN)

    const full = await request('GET', '/api/omada/devices/full', { token: ALLOW })
    assert.equal(full.status, 200)
    assert.match(full.text, /DEVICE-MARKER/)

    const clients = await request('GET', '/api/omada/clients', { token: ALLOW })
    assert.equal(clients.status, 200)
    assert.match(clients.text, /CLIENT-MARKER/)

    const site = await request('GET', '/api/omada/site', { token: ALLOW })
    assert.equal(site.status, 200)
    assert.match(site.text, /SITE-MARKER/)

    const sites = await request('GET', '/api/omada/sites', { token: ALLOW })
    assert.equal(sites.status, 200)
    assert.match(sites.text, /SITE-MARKER/)

    const stat = await request('GET', '/api/omada/stat', { token: ALLOW })
    assert.equal(stat.status, 200)
    assert.match(stat.text, /STAT-MARKER/)

    const omadaHealth = await request('GET', '/api/omada/health', { token: ALLOW })
    assert.equal(omadaHealth.status, 200)
    assert.match(omadaHealth.text, /"ok":true/)

    const portsBefore = snapshot()
    const ports = await request('GET', '/api/omada/switch/AA-BB-CC-DD-EE-FF/ports', { token: ALLOW })
    assert.equal(ports.status, 200, ports.text.slice(0, 180))
    assert.match(ports.text, /PORT-MARKER/)
    const portCall = omadaLog.slice(portsBefore.omada).find((c) => c.path.includes('/switches/'))
    assert.ok(portCall)
    assert.match(portCall.path, /AA-BB-CC-DD-EE-FF/)

    const nvrs = await request('GET', '/api/nvrs', { token: ALLOW })
    assert.equal(nvrs.status, 200)
    assert.match(nvrs.text, /RECORDER-MARKER/)
    assert.match(nvrs.text, new RegExp(`127\\.0\\.0\\.1:${nvrPort}`))

    const status = await request('GET', '/api/nvr/1/status', { token: ALLOW })
    assert.equal(status.status, 200, status.text.slice(0, 180))
    assert.match(status.text, /RECORDER-MARKER/)

    const all = await request('GET', '/api/nvr/all/status', { token: ALLOW })
    assert.equal(all.status, 200)
    assert.match(all.text, /RECORDER-MARKER/)

    const recording = await request('GET', '/api/nvr/1/recording', { token: ALLOW })
    assert.equal(recording.status, 200)

    const hdd = await request('GET', '/api/nvr/1/hdd', { token: ALLOW })
    assert.equal(hdd.status, 200)

    const healthBefore = snapshot()
    const nvrHealth = await request('GET', '/api/nvr/1/health', { token: ALLOW })
    assert.equal(nvrHealth.status, 200, nvrHealth.text.slice(0, 180))
    assert.match(nvrHealth.text, new RegExp(`127\\.0\\.0\\.1:${nvrPort}`))
    const healthCalls = nvrLog.slice(healthBefore.nvr).filter((c) => c.path === '/cgi-bin/magicBox.cgi')
    assert.ok(healthCalls.some((c) => c.usedStoredSecret), 'recorder health did not present the stored account')
  })

  serial('allowlisted caller changes only the ticket named on that request', async () => {
    const before = snapshot()
    const [allowed, denied] = await Promise.all([
      request('PUT', '/api/tickets-proxy/tickets/7/status', {
        token: ALLOW,
        origin: HUB_ORIGINS[0],
        body: { status: 'resolved' },
      }),
      request('PUT', '/api/tickets-proxy/tickets/99/status', {
        origin: EVIL_ORIGIN,
        body: { status: 'closed' },
      }),
    ])
    assert.equal(allowed.status, 200, allowed.text.slice(0, 180))
    assertDenied(denied, 'parallel anonymous status change')
    assertNotExposed(denied, EVIL_ORIGIN, 'parallel anonymous status change')
    const writes = ticketsLog.slice(before.tickets).filter((c) => c.method === 'PUT')
    assert.deepEqual(
      writes.map((c) => ({ path: c.path, status: c.json && c.json.status, agent: c.json && c.json.new_agent_id })),
      [{ path: '/api/tickets/7/status', status: 'resolved', agent: undefined }],
    )
    assert.ok(writes.every((c) => c.authorization === `Bearer ${UPSTREAM_TICKET_TOKEN}`))

    const reBefore = snapshot()
    const [reassign, other] = await Promise.all([
      request('PUT', '/api/tickets-proxy/tickets/7/reassign', {
        token: ALLOW,
        body: { new_agent_id: 15 },
      }),
      request('PUT', '/api/tickets-proxy/tickets/8/reassign', {
        token: OUTSIDER,
        body: { new_agent_id: 44 },
      }),
    ])
    assert.equal(reassign.status, 200, reassign.text.slice(0, 180))
    assertDenied(other, 'outsider reassign')
    const rewrites = ticketsLog.slice(reBefore.tickets).filter((c) => c.method === 'PUT')
    assert.deepEqual(
      rewrites.map((c) => ({ path: c.path, agent: c.json && c.json.new_agent_id })),
      [{ path: '/api/tickets/7/reassign', agent: 15 }],
    )
  })

  serial('allowlisted switch read is not replaced by a parallel anonymous mac', async () => {
    const before = snapshot()
    const [allowed, denied] = await Promise.all([
      request('GET', '/api/omada/switch/AA-BB-CC-DD-EE-FF/ports', { token: ALLOW }),
      request('GET', '/api/omada/switch/BB-BB-BB-BB-BB-BB/ports', { origin: EVIL_ORIGIN }),
    ])
    assert.equal(allowed.status, 200, allowed.text.slice(0, 180))
    assertDenied(denied, 'anonymous switch ports')
    const calls = omadaLog.slice(before.omada).filter((c) => c.path.includes('/switches/'))
    assert.deepEqual(calls.map((c) => c.path), [
      '/omada-test/api/v2/sites/site-1/switches/AA-BB-CC-DD-EE-FF/ports',
    ])
  })

  serial('allowlisted response to an untrusted origin is not readable cross-origin', async () => {
    const res = await request('GET', '/api/tickets-proxy/tickets', {
      token: ALLOW,
      origin: EVIL_ORIGIN,
    })
    assertNotExposed(res, EVIL_ORIGIN, 'authorized cross-origin read')
    if (res.status === 200) assert.match(res.text, /TICKET-MARKER/)
  })
})
