'use strict'

/**
 * Spec for cleartext upstream credentials in server/nvr-proxy.cjs.
 *
 * These tests fail while the proxy still sends operator credentials on a
 * non-HTTPS connection, or still answers a Basic challenge with the recorder
 * password. They pass once those sends are gone.
 *
 * Run from the repository root:
 *   node --test server/cleartext-upstream-credentials.test.cjs
 */

const assert = require('node:assert/strict')
const { spawn, execFileSync } = require('node:child_process')
const fs = require('fs')
const net = require('net')
const os = require('os')
const path = require('path')
const tls = require('tls')
const { test } = require('node:test')

const PROXY = path.join(__dirname, 'nvr-proxy.cjs')
const ENV_EXAMPLE = path.join(__dirname, '..', '.env.example')

const TICKET_SECRET = 'PLACEHOLDER_TICKET_SECRET'
const RECORDER_1 = 'PLACEHOLDER_RECORDER_1'
const RECORDER_7 = 'PLACEHOLDER_RECORDER_7'
const OMADA_SECRET = 'PLACEHOLDER_OMADA_SECRET'

function credentialOnWire (requests, secret) {
  for (const raw of requests) {
    const text = raw.toString('latin1')
    if (text.includes(secret)) return true
    const matches = text.matchAll(/Authorization:\s*Basic\s+([A-Za-z0-9+/=]+)/gi)
    for (const match of matches) {
      let decoded = ''
      try { decoded = Buffer.from(match[1], 'base64').toString('utf8') } catch { decoded = '' }
      if (decoded.includes(secret)) return true
    }
  }
  return false
}

function httpResponse (status, reason, extraHeaders, body) {
  const payload = Buffer.from(body || '')
  const head = [
    `HTTP/1.1 ${status} ${reason}`,
    `Content-Length: ${payload.length}`,
    'Connection: close',
    ...extraHeaders,
    '',
    '',
  ].join('\r\n')
  return Buffer.concat([Buffer.from(head), payload])
}

function consumeHttp (socket, requests, respond) {
  let buf = Buffer.alloc(0)
  socket.on('data', chunk => {
    buf = Buffer.concat([buf, chunk])
    for (;;) {
      const headerEnd = buf.indexOf('\r\n\r\n')
      if (headerEnd === -1) return
      const header = buf.subarray(0, headerEnd).toString('latin1')
      const lengthMatch = header.match(/(?:^|\r\n)Content-Length:\s*(\d+)/i)
      const length = lengthMatch ? Number(lengthMatch[1]) : 0
      if (!Number.isInteger(length) || length < 0) return
      const total = headerEnd + 4 + length
      if (buf.length < total) return
      const raw = Buffer.from(buf.subarray(0, total))
      buf = buf.subarray(total)
      requests.push(raw)
      const response = respond(raw)
      if (response) socket.write(response)
    }
  })
}

function listen (server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      resolve(address.port)
    })
  })
}

function startCleartextServer (respond) {
  const requests = []
  const server = net.createServer(socket => consumeHttp(socket, requests, respond))
  return listen(server).then(port => ({ port, requests, server, encrypted: false }))
}

function startTlsServer (respond) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'appsis-upstream-'))
  const key = path.join(dir, 'key.pem')
  const cert = path.join(dir, 'cert.pem')
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048',
    '-keyout', key, '-out', cert,
    '-days', '1', '-nodes', '-subj', '/CN=localhost',
  ], { stdio: 'ignore' })
  const requests = []
  const server = tls.createServer(
    { key: fs.readFileSync(key), cert: fs.readFileSync(cert) },
    socket => consumeHttp(socket, requests, respond),
  )
  return listen(server).then(port => ({ port, requests, server, encrypted: true, dir }))
}

function ticketResponse () {
  return httpResponse(200, 'OK', ['Content-Type: application/json'], JSON.stringify({ token: 'placeholder-token' }))
}

function basicChallenge (raw) {
  const text = raw.toString('latin1')
  if (/Authorization:\s*Basic\s+/i.test(text)) {
    return httpResponse(200, 'OK', ['Content-Type: text/plain'], 'ok')
  }
  return httpResponse(401, 'Unauthorized', ['WWW-Authenticate: Basic realm="recorder"'], '')
}

function omadaResponse (raw) {
  const text = raw.toString('latin1')
  if (text.startsWith('POST') && text.includes('/login')) {
    return httpResponse(
      200,
      'OK',
      ['Content-Type: application/json', 'Set-Cookie: TPOMADA_SESSION=placeholder; Path=/'],
      JSON.stringify({ errorCode: 0, result: { token: 'placeholder-token' } }),
    )
  }
  return httpResponse(
    200,
    'OK',
    ['Content-Type: application/json'],
    JSON.stringify({ errorCode: 0, result: { omadacId: 'placeholder', data: [], totalRows: 0 } }),
  )
}

function childEnv (extra) {
  const env = { ...process.env, ...extra }
  for (const key of [
    'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY',
    'http_proxy', 'https_proxy', 'all_proxy',
    'NPM_CONFIG_HTTP_PROXY', 'NPM_CONFIG_HTTPS_PROXY',
  ]) {
    delete env[key]
  }
  return env
}

function spawnProxy (extra) {
  const child = spawn(process.execPath, [PROXY], {
    cwd: __dirname,
    env: childEnv(extra),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  child.output = () => output
  return child
}

function stopChild (child) {
  if (!child || child.exitCode != null) return Promise.resolve()
  child.kill('SIGTERM')
  return Promise.race([
    new Promise(resolve => child.once('exit', resolve)),
    new Promise(resolve => setTimeout(resolve, 400)),
  ]).then(() => {
    if (child.exitCode == null) child.kill('SIGKILL')
  })
}

async function waitForProxy (child, port) {
  const started = Date.now()
  while (Date.now() - started < 5000) {
    if (child.exitCode != null) return
    if (child.output().includes('NVR Proxy')) return
    try {
      await fetch(`http://127.0.0.1:${port}/api/nvrs`, { signal: AbortSignal.timeout(200) })
      return
    } catch {
      await new Promise(resolve => setTimeout(resolve, 40))
    }
  }
}

async function callProxy (port, routes) {
  for (const route of routes) {
    try {
      await fetch(`http://127.0.0.1:${port}${route.path}`, {
        method: route.method || 'GET',
        headers: route.body ? { 'Content-Type': 'application/json' } : undefined,
        body: route.body,
        signal: AbortSignal.timeout(5000),
      })
    } catch {
      // The proxy may reject the upstream or exit. The wire capture is the assertion.
    }
  }
}

async function freePort () {
  const server = net.createServer()
  const port = await listen(server)
  await new Promise(resolve => server.close(resolve))
  return port
}

function closeSink (sink) {
  return new Promise(resolve => {
    sink.server.close(() => resolve())
    if (sink.dir) fs.rmSync(sink.dir, { recursive: true, force: true })
  })
}

test('detector reads a cleartext body and a Basic header as the credential', () => {
  const body = Buffer.from(
    `POST /api/auth/login HTTP/1.1\r\nContent-Length: 13\r\n\r\n${TICKET_SECRET}`,
  )
  assert.equal(credentialOnWire([body], TICKET_SECRET), true)
  const basic = Buffer.from(
    'GET /ISAPI/System/deviceInfo HTTP/1.1\r\nAuthorization: Basic ' +
      Buffer.from(`placeholder-recorder:${RECORDER_1}`).toString('base64') +
      '\r\n\r\n',
  )
  assert.equal(credentialOnWire([basic], RECORDER_1), true)
  assert.equal(credentialOnWire([Buffer.from('GET / HTTP/1.1\r\n\r\n')], TICKET_SECRET), false)
})

test('ticket login does not place the admin credential on a cleartext HTTP connection', async () => {
  const sink = await startCleartextServer(() => ticketResponse())
  const proxyPort = await freePort()
  const child = spawnProxy({
    NVR_PROXY_PORT: String(proxyPort),
    TICKETS_API_URL: `http://127.0.0.1:${sink.port}`,
    TICKETS_ADMIN_EMAIL: 'ticket-admin@example.test',
    TICKETS_ADMIN_PASS: TICKET_SECRET,
    NVR_1_BASE_URL: '',
    NVR_7_BASE_URL: '',
    OMADA_URL: '',
    OMADA_USER: '',
    OMADA_PASS: '',
  })
  try {
    await waitForProxy(child, proxyPort)
    await callProxy(proxyPort, [
      { path: '/api/tickets-proxy/health' },
      { path: '/api/tickets-proxy/dashboard' },
      { path: '/api/tickets-proxy/tickets' },
      { path: '/api/tickets-proxy/tickets/placeholder-id/status', method: 'PUT', body: '{}' },
      { path: '/api/tickets-proxy/tickets/placeholder-id/reassign', method: 'PUT', body: '{}' },
    ])
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.equal(
      credentialOnWire(sink.requests, TICKET_SECRET),
      false,
      'ticket admin credential was readable on the plain TCP login request',
    )
    assert.equal(sink.encrypted, false)
    assert.doesNotMatch(child.output(), /Cannot find module|SyntaxError/)
  } finally {
    await stopChild(child)
    await closeSink(sink)
  }
})

test('recorder status calls do not send the recorder credential with Basic on HTTP', async () => {
  const sink = await startCleartextServer(basicChallenge)
  const proxyPort = await freePort()
  const child = spawnProxy({
    NVR_PROXY_PORT: String(proxyPort),
    TICKETS_API_URL: '',
    TICKETS_ADMIN_EMAIL: '',
    TICKETS_ADMIN_PASS: '',
    OMADA_URL: '',
    OMADA_USER: '',
    OMADA_PASS: '',
    NVR_1_NAME: 'Recorder 1',
    NVR_1_BASE_URL: `http://127.0.0.1:${sink.port}`,
    NVR_1_USERNAME: 'placeholder-recorder',
    NVR_1_PASSWORD: RECORDER_1,
    NVR_1_BRAND: 'dahua',
    NVR_1_CHANNELS: '1',
    NVR_7_NAME: 'Recorder 7',
    NVR_7_BASE_URL: `http://127.0.0.1:${sink.port}`,
    NVR_7_USERNAME: 'placeholder-recorder',
    NVR_7_PASSWORD: RECORDER_7,
    NVR_7_BRAND: 'hikvision',
    NVR_7_CHANNELS: '1',
  })
  try {
    await waitForProxy(child, proxyPort)
    await callProxy(proxyPort, [
      { path: '/api/nvr/1/health' },
      { path: '/api/nvr/1/hdd' },
      { path: '/api/nvr/1/status' },
      { path: '/api/nvr/1/recording' },
      { path: '/api/nvr/7/health' },
      { path: '/api/nvr/7/hdd' },
      { path: '/api/nvr/7/status' },
      { path: '/api/nvr/all/status' },
    ])
    await new Promise(resolve => setTimeout(resolve, 400))
    assert.deepEqual(
      {
        dahua: credentialOnWire(sink.requests, RECORDER_1),
        hikvision: credentialOnWire(sink.requests, RECORDER_7),
      },
      { dahua: false, hikvision: false },
      'recorder credential was sent with Basic on cleartext HTTP',
    )
    assert.equal(sink.encrypted, false)
    assert.doesNotMatch(child.output(), /Cannot find module|SyntaxError/)
  } finally {
    await stopChild(child)
    await closeSink(sink)
  }
})

test('a recorder that asks for Basic does not receive the recorder credential, even over TLS', async () => {
  const sink = await startTlsServer(basicChallenge)
  const proxyPort = await freePort()
  const child = spawnProxy({
    NVR_PROXY_PORT: String(proxyPort),
    TICKETS_API_URL: '',
    TICKETS_ADMIN_EMAIL: '',
    TICKETS_ADMIN_PASS: '',
    OMADA_URL: '',
    OMADA_USER: '',
    OMADA_PASS: '',
    NVR_1_BASE_URL: `https://127.0.0.1:${sink.port}`,
    NVR_1_USERNAME: 'placeholder-recorder',
    NVR_1_PASSWORD: RECORDER_1,
    NVR_1_BRAND: 'dahua',
    NVR_1_CHANNELS: '1',
  })
  try {
    await waitForProxy(child, proxyPort)
    await callProxy(proxyPort, [
      { path: '/api/nvr/1/health' },
      { path: '/api/nvr/1/hdd' },
    ])
    await new Promise(resolve => setTimeout(resolve, 400))
    assert.equal(
      credentialOnWire(sink.requests, RECORDER_1),
      false,
      'recorder credential was sent because the peer asked for Basic',
    )
    assert.equal(sink.encrypted, true)
    assert.doesNotMatch(child.output(), /Cannot find module|SyntaxError/)
  } finally {
    await stopChild(child)
    await closeSink(sink)
  }
})

test('Omada login does not place the controller credential on a cleartext HTTP connection', async () => {
  const sink = await startCleartextServer(omadaResponse)
  const proxyPort = await freePort()
  const child = spawnProxy({
    NVR_PROXY_PORT: String(proxyPort),
    TICKETS_API_URL: '',
    TICKETS_ADMIN_EMAIL: '',
    TICKETS_ADMIN_PASS: '',
    NVR_1_BASE_URL: '',
    OMADA_URL: `http://127.0.0.1:${sink.port}`,
    OMADA_USER: 'placeholder-omada',
    OMADA_PASS: OMADA_SECRET,
    OMADA_SITE_ID: 'Default',
  })
  try {
    await waitForProxy(child, proxyPort)
    await callProxy(proxyPort, [
      { path: '/api/omada/health' },
      { path: '/api/omada/devices' },
    ])
    await new Promise(resolve => setTimeout(resolve, 400))
    assert.equal(
      credentialOnWire(sink.requests, OMADA_SECRET),
      false,
      'Omada credential was readable on the plain TCP login request',
    )
    assert.equal(sink.encrypted, false)
    assert.doesNotMatch(child.output(), /Cannot find module|SyntaxError/)
  } finally {
    await stopChild(child)
    await closeSink(sink)
  }
})

test('published environment template uses https for ticket, recorder, and controller URLs', () => {
  const text = fs.readFileSync(ENV_EXAMPLE, 'utf8')
  const lines = text.split(/\n/).filter(line =>
    /^\s*(?:NVR_\d+_BASE_URL|TICKETS_API_URL|OMADA_URL)\s*=/.test(line),
  )
  assert.ok(lines.length >= 3, 'template is missing the upstream URL settings')
  for (const line of lines) {
    const value = line.slice(line.indexOf('=') + 1).trim()
    assert.equal(value.startsWith('https://'), true, `${line} is not an https address`)
  }
})
