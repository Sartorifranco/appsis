'use strict'

/**
 * Security spec for identifiers copied into upstream URLs by server/nvr-proxy.cjs.
 *
 * The cases below fail while a ticket id or switch address can choose an
 * upstream path outside the resource that route was written to call. They pass
 * when the proxy rejects that value without calling upstream, or the upstream
 * request stays on the intended resource:
 *
 *   PUT  /api/tickets/<digits>/status
 *   PUT  /api/tickets/<digits>/reassign
 *   GET  /api/v2/sites/<site>/switches/<mac>/ports
 *
 * A positive integer is a safe ticket id. A MAC is twelve hex digits,
 * optionally grouped by ":" or "-". "." and ".." are not safe even when they
 * are the entire segment: the HTTP client removes those segments.
 *
 * From the repository root, with server dependencies installed:
 *
 *   cd server && npm ci && cd ..
 *   node --test server/test/identifier-path-injection.test.cjs
 */

const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const test = require('node:test')

const TICKET_TOKEN = 'placeholder-ticket-jwt'
const OMADA_CSRF = 'placeholder-omada-csrf'
const OMADA_COOKIE_PAIR = 'OMADA_SESSION=placeholder-session'
const SITE_ID = 'site-placeholder'
const TICKET_STATUS = { prefix: '/api/tickets/', suffix: '/status' }
const TICKET_REASSIGN = { prefix: '/api/tickets/', suffix: '/reassign' }
const SWITCH_PORTS = {
  prefix: `/api/v2/sites/${SITE_ID}/switches/`,
  suffix: '/ports',
}

function listen(handler) {
  const requests = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const record = {
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }
      requests.push(record)
      handler(record, res)
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, requests, port: server.address().port })
    })
  })
}

function sendRaw(port, method, requestPath, body) {
  return new Promise((resolve, reject) => {
    const headers = {}
    if (body != null) {
      headers['Content-Type'] = 'application/json'
      headers['Content-Length'] = Buffer.byteLength(body)
    }
    const req = http.request(
      { hostname: '127.0.0.1', port, method, path: requestPath, headers },
      (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        })
      },
    )
    req.on('error', reject)
    if (body != null) req.write(body)
    req.end()
  })
}

function pathnameOf(url) {
  return new URL(url, 'http://upstream.invalid').pathname
}

function isDotSegment(segment) {
  try {
    const decoded = decodeURIComponent(segment)
    return decoded === '.' || decoded === '..'
  } catch {
    return true
  }
}

/** True when the request target is still prefix + one segment + suffix. */
function resourceIsConfined(pathname, spec) {
  if (!pathname.startsWith(spec.prefix) || !pathname.endsWith(spec.suffix)) return false
  const middle = pathname.slice(spec.prefix.length, pathname.length - spec.suffix.length)
  if (!/^[^/]+$/.test(middle)) return false
  return !isDotSegment(middle)
}

function describeCall(record) {
  const url = new URL(record.url, 'http://upstream.invalid')
  return {
    method: record.method,
    pathname: url.pathname,
    search: url.search,
    authorization: record.headers.authorization ?? null,
    csrf: record.headers['csrf-token'] ?? null,
    cookie: record.headers.cookie ?? null,
    body: record.body,
  }
}

function assertConfined(records, spec) {
  const outside = records
    .map(describeCall)
    .filter((call) => !resourceIsConfined(call.pathname, spec))
  assert.deepEqual(
    outside,
    [],
    'upstream request left the route the proxy was written to call',
  )
}

function ticketHandler(_record, res) {
  const pathname = pathnameOf(_record.url)
  if (_record.method === 'POST' && pathname === '/api/auth/login') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ token: TICKET_TOKEN }))
    return
  }
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ ok: true }))
}

function omadaHandler(_record, res) {
  const pathname = pathnameOf(_record.url)
  if (pathname === '/api/info') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ result: { omadacId: '' } }))
    return
  }
  if (_record.method === 'POST' && pathname === '/api/v2/login') {
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Set-Cookie': `${OMADA_COOKIE_PAIR}; Path=/`,
    })
    res.end(JSON.stringify({ errorCode: 0, result: { token: OMADA_CSRF } }))
    return
  }
  if (pathname === '/api/v2/sites') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({
      errorCode: 0,
      result: [{ id: SITE_ID, name: 'Default' }],
    }))
    return
  }
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ errorCode: 0, result: [] }))
}

function since(requests, mark) {
  return requests.slice(mark)
}

function listeningSockets(port) {
  const hexPort = port.toString(16).toUpperCase().padStart(4, '0')
  const found = []
  for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let text = ''
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch {
      continue
    }
    for (const line of text.split('\n').slice(1)) {
      const cols = line.trim().split(/\s+/)
      if (cols.length < 4) continue
      const [address, localPort] = cols[1].split(':')
      // 0A is TCP_LISTEN.
      if (localPort && localPort.toUpperCase() === hexPort && cols[3] === '0A') {
        found.push(`${file} ${address}`)
      }
    }
  }
  return found
}

test('proxy identifiers cannot select another upstream path', async (t) => {
  const tickets = await listen(ticketHandler)
  const omada = await listen(omadaHandler)
  const proxyPort = await new Promise((resolve, reject) => {
    const probe = http.createServer()
    probe.once('error', reject)
    probe.listen(0, () => {
      const { port } = probe.address()
      probe.close(() => resolve(port))
    })
  })

  let stdout = ''
  let stderr = ''
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'nvr-proxy.cjs')], {
    cwd: path.join(__dirname, '..'),
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      NVR_PROXY_PORT: String(proxyPort),
      TICKETS_API_URL: `http://127.0.0.1:${tickets.port}`,
      TICKETS_ADMIN_EMAIL: 'ticket-admin@example.test',
      TICKETS_ADMIN_PASS: 'placeholder-ticket-pass',
      OMADA_URL: `http://127.0.0.1:${omada.port}`,
      OMADA_USER: 'omada-admin',
      OMADA_PASS: 'placeholder-omada-pass',
      OMADA_SITE_ID: 'Default',
      // Block a developer .env from pointing this process at real devices.
      ...Object.fromEntries(
        Array.from({ length: 7 }, (_, i) => [`NVR_${i + 1}_BASE_URL`, '']),
      ),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', (chunk) => { stdout += chunk })
  child.stderr.on('data', (chunk) => { stderr += chunk })

  async function waitFor(label, predicate) {
    const deadline = Date.now() + 8000
    while (Date.now() < deadline) {
      if (predicate()) return
      if (child.exitCode != null) {
        throw new Error(`proxy exited ${child.exitCode} while waiting for ${label}\n${stderr}\n${stdout}`)
      }
      await new Promise((resolve) => setTimeout(resolve, 40))
    }
    throw new Error(`timed out waiting for ${label}\n${stderr}\n${stdout}`)
  }

  try {
    await waitFor('ticket login', () =>
      tickets.requests.some((r) => pathnameOf(r.url) === '/api/auth/login'))
    await waitFor('omada login', () =>
      omada.requests.some((r) => pathnameOf(r.url) === '/api/v2/login'))
    await waitFor('omada site list', () =>
      omada.requests.some((r) => pathnameOf(r.url) === '/api/v2/sites'))

    console.log(`proxy port ${proxyPort} listen sockets: ${listeningSockets(proxyPort).join(', ') || 'none'}`)

    await t.test('a numeric ticket id stays on the status route with the admin bearer token', async () => {
      const mark = tickets.requests.length
      const body = JSON.stringify({ status: 'closed' })
      const response = await sendRaw(
        proxyPort,
        'PUT',
        '/api/tickets-proxy/tickets/42/status',
        body,
      )
      assert.equal(response.status, 200)
      const calls = since(tickets.requests, mark)
      assert.equal(calls.length, 1)
      assert.equal(calls[0].method, 'PUT')
      assert.equal(pathnameOf(calls[0].url), '/api/tickets/42/status')
      assert.equal(calls[0].headers.authorization, `Bearer ${TICKET_TOKEN}`)
      assert.deepEqual(JSON.parse(calls[0].body), { status: 'closed' })
    })

    await t.test('a numeric ticket id stays on the reassign route with the admin bearer token', async () => {
      const mark = tickets.requests.length
      const response = await sendRaw(
        proxyPort,
        'PUT',
        '/api/tickets-proxy/tickets/42/reassign',
        JSON.stringify({ new_agent_id: 7 }),
      )
      assert.equal(response.status, 200)
      const calls = since(tickets.requests, mark)
      assert.equal(calls.length, 1)
      assert.equal(calls[0].method, 'PUT')
      assert.equal(pathnameOf(calls[0].url), '/api/tickets/42/reassign')
      assert.equal(calls[0].headers.authorization, `Bearer ${TICKET_TOKEN}`)
      assert.deepEqual(JSON.parse(calls[0].body), { new_agent_id: 7 })
    })

    await t.test('a MAC stays on that switch ports route with the controller session', async () => {
      const mark = omada.requests.length
      const response = await sendRaw(
        proxyPort,
        'GET',
        '/api/omada/switch/AA-BB-CC-DD-EE-FF/ports',
      )
      assert.equal(response.status, 200)
      const calls = since(omada.requests, mark)
      assert.equal(calls.length, 1)
      assert.equal(calls[0].method, 'GET')
      assert.equal(
        pathnameOf(calls[0].url),
        `/api/v2/sites/${SITE_ID}/switches/AA-BB-CC-DD-EE-FF/ports`,
      )
      assert.equal(calls[0].headers['csrf-token'], OMADA_CSRF)
      assert.equal(calls[0].headers.cookie, OMADA_COOKIE_PAIR)
    })

    const ticketCases = [
      ['encoded slashes', '..%2F..%2Fadmin%2Fusers'],
      ['dot segment', '..'],
      ['encoded dots', '%2E%2E'],
      ['encoded question mark', '1%3Frole=admin'],
    ]

    for (const [name, id] of ticketCases) {
      await t.test(`ticket status rejects or confines ${name}`, async () => {
        const mark = tickets.requests.length
        await sendRaw(
          proxyPort,
          'PUT',
          `/api/tickets-proxy/tickets/${id}/status`,
          JSON.stringify({ status: 'closed' }),
        )
        assertConfined(since(tickets.requests, mark), TICKET_STATUS)
      })

      await t.test(`ticket reassign rejects or confines ${name}`, async () => {
        const mark = tickets.requests.length
        await sendRaw(
          proxyPort,
          'PUT',
          `/api/tickets-proxy/tickets/${id}/reassign`,
          JSON.stringify({ new_agent_id: 7 }),
        )
        assertConfined(since(tickets.requests, mark), TICKET_REASSIGN)
      })
    }

    const switchCases = [
      ['encoded slashes', '..%2F..%2F..%2F..%2F..%2F..%2Fadmin%2Fusers'],
      ['dot segment', '..'],
      ['encoded dots', '%2E%2E'],
      ['encoded question mark', 'AA-BB-CC-DD-EE-FF%3Fdiscard='],
    ]

    for (const [name, mac] of switchCases) {
      await t.test(`switch ports rejects or confines ${name}`, async () => {
        const mark = omada.requests.length
        await sendRaw(proxyPort, 'GET', `/api/omada/switch/${mac}/ports`)
        assertConfined(since(omada.requests, mark), SWITCH_PORTS)
      })
    }
  } finally {
    child.kill('SIGTERM')
    await Promise.all([
      new Promise((resolve) => tickets.server.close(resolve)),
      new Promise((resolve) => omada.server.close(resolve)),
    ])
  }
})
