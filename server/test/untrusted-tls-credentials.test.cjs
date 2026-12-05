'use strict'

/**
 * Spec: the operations proxy must not deliver Omada or recorder credentials
 * to a TLS peer whose certificate is not trusted.
 *
 * These tests fail while server/nvr-proxy.cjs accepts any certificate
 * (https.Agent rejectUnauthorized: false) and pass once those clients
 * reject an untrusted certificate before the HTTP request is sent.
 *
 * Not covered here:
 * - functions/src/nvrService.ts (separate test; not imported by the deployed functions entry)
 * - ticketsLogin / ticketsRequest, which use axios defaults and do not disable verification
 * - /api/omada/sites, /site, /clients, /stat, /devices/full, and /switch/:mac/ports,
 *   which share the same omadaHttp client exercised by /api/omada/health, /devices, and /probe
 */

const assert = require('node:assert/strict')
const { spawn, spawnSync } = require('node:child_process')
const fs = require('node:fs')
const http = require('node:http')
const https = require('node:https')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')

const OMADA_USER = 'placeholder-omada-user'
const OMADA_PASS = 'placeholder-omada-pass'
const NVR_USER = 'placeholder-nvr-user'
const NVR_PASS = 'placeholder-nvr-pass'

const PROXY_ENTRY = path.join(__dirname, '..', 'nvr-proxy.cjs')

function freePort() {
  return new Promise((resolve, reject) => {
    const server = http.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close((err) => (err ? reject(err) : resolve(port)))
    })
  })
}

function makeUntrustedCert(dir) {
  const key = path.join(dir, 'key.pem')
  const cert = path.join(dir, 'cert.pem')
  const result = spawnSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-days', '1', '-nodes',
    '-keyout', key, '-out', cert,
    '-subj', '/CN=untrusted.invalid',
  ], { encoding: 'utf8' })
  if (result.status !== 0) {
    throw new Error(result.stderr || 'openssl failed to create a certificate')
  }
  return {
    key: fs.readFileSync(key),
    cert: fs.readFileSync(cert),
  }
}

function proxyEnv(attackerPort, proxyPort) {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (
      key.startsWith('NVR_') ||
      key.startsWith('OMADA_') ||
      key.startsWith('TICKETS_') ||
      key === 'NODE_TLS_REJECT_UNAUTHORIZED' ||
      key === 'NODE_EXTRA_CA_CERTS' ||
      key === 'SSL_CERT_FILE' ||
      key === 'HTTP_PROXY' ||
      key === 'HTTPS_PROXY' ||
      key === 'ALL_PROXY' ||
      key === 'http_proxy' ||
      key === 'https_proxy' ||
      key === 'all_proxy'
    ) {
      delete env[key]
    }
  }
  const origin = `https://127.0.0.1:${attackerPort}`
  return {
    ...env,
    NVR_PROXY_PORT: String(proxyPort),
    OMADA_URL: origin,
    OMADA_USER,
    OMADA_PASS,
    OMADA_SITE_ID: 'Default',
    NVR_1_NAME: 'placeholder-hikvision',
    NVR_1_BASE_URL: origin,
    NVR_1_USERNAME: NVR_USER,
    NVR_1_PASSWORD: NVR_PASS,
    NVR_1_BRAND: 'hikvision',
    NVR_1_CHANNELS: '1',
    NVR_2_NAME: 'placeholder-dahua',
    NVR_2_BASE_URL: origin,
    NVR_2_USERNAME: NVR_USER,
    NVR_2_PASSWORD: NVR_PASS,
    NVR_2_BRAND: 'dahua',
    NVR_2_CHANNELS: '1',
    TICKETS_API_URL: '',
    TICKETS_ADMIN_EMAIL: '',
    TICKETS_ADMIN_PASS: '',
  }
}

function startUntrustedPeer(material) {
  const seen = {
    tcpConnections: 0,
    httpRequests: 0,
    requestsWithAuthorization: 0,
    requestsWithOmadaPassword: 0,
    requestsWithNvrPassword: 0,
  }

  const server = https.createServer(material, (req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      seen.httpRequests += 1
      if (req.headers.authorization) seen.requestsWithAuthorization += 1
      if (body.includes(OMADA_PASS)) seen.requestsWithOmadaPassword += 1
      if (body.includes(NVR_PASS)) seen.requestsWithNvrPassword += 1

      const url = req.url || '/'
      const authorized = Boolean(req.headers.authorization)

      if (url.startsWith('/ISAPI/')) {
        if (!authorized) {
          res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="placeholder"' })
          res.end()
          return
        }
        const xml = url.includes('InputProxy')
          ? '<InputProxyChannelStatus><id>1</id><online>true</online><recording>false</recording></InputProxyChannelStatus>'
          : '<hdd><id>1</id><status>ok</status><capacity>1</capacity><freeSpace>1</freeSpace></hdd>'
        res.writeHead(200, { 'Content-Type': 'application/xml' })
        res.end(xml)
        return
      }

      if (url.startsWith('/cgi-bin/') || url.startsWith('/RPC2')) {
        if (!authorized && req.method !== 'POST') {
          res.writeHead(401, {
            'WWW-Authenticate': 'Digest realm="placeholder", nonce="placeholder-nonce", qop="auth", algorithm=MD5',
          })
          res.end()
          return
        }
        res.writeHead(200, { 'Content-Type': 'text/plain' })
        res.end('result=true')
        return
      }

      if (req.method === 'POST' && url.includes('/api/v2/login')) {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Set-Cookie': 'TPLINK_SESSIONID=placeholder-session; Path=/',
        })
        res.end(JSON.stringify({ errorCode: 0, result: { token: 'placeholder-token' } }))
        return
      }

      if (url.startsWith('/api/info')) {
        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end('{}')
        return
      }

      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ errorCode: 0, result: { data: [], totalRows: 0 } }))
    })
  })

  server.on('connection', () => {
    seen.tcpConnections += 1
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port, seen })
    })
  })
}

function startProxy(env) {
  const child = spawn(process.execPath, [PROXY_ENTRY], {
    cwd: path.dirname(PROXY_ENTRY),
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let logs = ''
  child.stdout.on('data', (chunk) => { logs += chunk })
  child.stderr.on('data', (chunk) => { logs += chunk })
  return { child, logs: () => logs }
}

async function waitForProxy(port, child) {
  const deadline = Date.now() + 8000
  let lastError
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`proxy exited early with code ${child.exitCode}`)
    }
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/nvrs`)
      if (response.ok) return
    } catch (err) {
      lastError = err
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw lastError || new Error('proxy did not accept connections')
}

async function callProxy(port, routePath) {
  const response = await fetch(`http://127.0.0.1:${port}${routePath}`)
  await response.text()
  return response.status
}

test('untrusted TLS peer does not receive Omada or recorder credentials', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nvr-proxy-tls-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))

  const material = makeUntrustedCert(dir)
  const peer = await startUntrustedPeer(material)
  t.after(() => new Promise((resolve) => peer.server.close(() => resolve())))

  const proxyPort = await freePort()
  const proxy = startProxy(proxyEnv(peer.port, proxyPort))
  t.after(() => {
    proxy.child.kill('SIGTERM')
  })

  await waitForProxy(proxyPort, proxy.child)

  const routes = [
    '/api/omada/health',
    '/api/omada/devices',
    '/api/omada/probe',
    '/api/nvr/1/status',
    '/api/nvr/1/health',
    '/api/nvr/2/health',
    '/api/nvr/2/status',
  ]
  const statuses = []
  for (const routePath of routes) {
    statuses.push(await callProxy(proxyPort, routePath))
  }
  await new Promise((resolve) => setTimeout(resolve, 200))

  assert.ok(
    peer.seen.tcpConnections > 0,
    `proxy never connected to the configured HTTPS origin (route statuses ${statuses.join(',')})`,
  )
  assert.equal(
    peer.seen.httpRequests,
    0,
    `untrusted certificate received ${peer.seen.httpRequests} HTTP requests from the proxy`,
  )
  assert.equal(
    peer.seen.requestsWithOmadaPassword,
    0,
    'untrusted certificate received the Omada login password',
  )
  assert.equal(
    peer.seen.requestsWithAuthorization,
    0,
    'untrusted certificate received a recorder Authorization header',
  )
  assert.equal(
    peer.seen.requestsWithNvrPassword,
    0,
    'untrusted certificate received a recorder password',
  )
})
