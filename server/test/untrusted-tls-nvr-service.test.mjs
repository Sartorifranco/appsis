/**
 * Spec: functions/src/nvrService.ts must not send recorder credentials to a
 * TLS peer whose certificate is not trusted.
 *
 * getNvrStatus is not referenced by functions/src/index.ts. The test still
 * calls that function so the same disabled verification cannot remain there.
 * It fails while makeRequest uses rejectUnauthorized: false and passes once
 * an untrusted certificate is rejected before the HTTP request is written.
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { getNvrStatus } from '../../functions/src/nvrService.ts'

const NVR_USER = 'placeholder-nvr-user'
const NVR_PASS = 'placeholder-nvr-pass'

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

test('getNvrStatus does not send recorder credentials to an untrusted certificate', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nvr-service-tls-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const material = makeUntrustedCert(dir)

  const seen = {
    tcpConnections: 0,
    httpRequests: 0,
    requestsWithAuthorization: 0,
    requestsWithPassword: 0,
  }

  const server = https.createServer(material, (req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      seen.httpRequests += 1
      if (req.headers.authorization) seen.requestsWithAuthorization += 1
      if (body.includes(NVR_PASS)) seen.requestsWithPassword += 1
      res.writeHead(200, { 'Content-Type': 'application/xml' })
      res.end('<hdd><id>1</id><status>ok</status><capacity>1</capacity><freeSpace>1</freeSpace></hdd>')
    })
  })
  server.on('connection', () => { seen.tcpConnections += 1 })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.after(() => new Promise((resolve) => server.close(() => resolve())))

  const port = server.address().port
  const previous = {
    NODE_TLS_REJECT_UNAUTHORIZED: process.env.NODE_TLS_REJECT_UNAUTHORIZED,
    NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS,
  }
  delete process.env.NODE_TLS_REJECT_UNAUTHORIZED
  delete process.env.NODE_EXTRA_CA_CERTS
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  await getNvrStatus(`https://127.0.0.1:${port}`, NVR_USER, NVR_PASS, 'hikvision', [1])
  await getNvrStatus(`https://127.0.0.1:${port}`, NVR_USER, NVR_PASS, 'dahua', [1])

  assert.ok(seen.tcpConnections > 0, 'getNvrStatus never connected to the recorder URL')
  assert.equal(
    seen.httpRequests,
    0,
    `untrusted certificate received ${seen.httpRequests} HTTP requests from getNvrStatus`,
  )
  assert.equal(
    seen.requestsWithAuthorization,
    0,
    'untrusted certificate received the recorder Authorization header',
  )
  assert.equal(
    seen.requestsWithPassword,
    0,
    'untrusted certificate received the recorder password',
  )
})
