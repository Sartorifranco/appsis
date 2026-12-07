'use strict'
/**
 * Spec for the admin setup script.
 * These tests fail while a fixed password fallback can create or reset a
 * verified Firebase Auth user, and they pass once that path is removed.
 *
 * Run: node --test tests/create-admin-user.test.cjs
 */

const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')
const test = require('node:test')

const ROOT = path.resolve(__dirname, '..')
const SCRIPT = path.join(ROOT, 'scripts', 'create-admin-user.cjs')
const PRELOAD = path.join(__dirname, 'admin-setup-auth-standin.cjs')
const OPERATOR_PASSWORD = 'operator-supplied-password-placeholder'
const OPERATOR_EMAIL = 'operator-admin@example.com'

function runSetup(extraEnv) {
  const auditPath = path.join(
    os.tmpdir(),
    `admin-setup-audit-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  )
  const env = { ...processEnvWithoutAdminSecrets(), ...extraEnv, ADMIN_SETUP_AUDIT_PATH: auditPath }
  const result = spawnSync(process.execPath, ['-r', PRELOAD, SCRIPT], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let audit = []
  if (fs.existsSync(auditPath)) {
    audit = fs
      .readFileSync(auditPath, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
    fs.unlinkSync(auditPath)
  }
  return { status: result.status, audit, stderr: result.stderr || '' }
}

function processEnvWithoutAdminSecrets() {
  const env = { ...process.env }
  delete env.ITOPS_ADMIN_PASS
  delete env.ITOPS_ADMIN_EMAIL
  delete env.ADMIN_SETUP_EXISTING
  return env
}

function writes(audit) {
  return audit.filter((entry) => entry.op === 'createUser' || entry.op === 'updateUser')
}

function assertNoAuthWrite(audit) {
  const mutations = writes(audit)
  if (mutations.length !== 0) {
    throw new Error(
      `setup script wrote ${mutations.length} Firebase Auth user record(s) without an operator password`,
    )
  }
}

function assertOperatorPasswordOnly(audit) {
  const mutations = writes(audit)
  if (mutations.length === 0) {
    throw new Error('setup script did not write a Firebase Auth user when a password was supplied')
  }
  for (const entry of mutations) {
    if (entry.request.password !== OPERATOR_PASSWORD) {
      throw new Error('Firebase Auth write did not use the operator-supplied password')
    }
    if (entry.request.emailVerified === true) {
      throw new Error('setup script marked the Firebase Auth user email as verified')
    }
  }
}

test('unset ITOPS_ADMIN_PASS does not create a user', () => {
  const { status, audit } = runSetup({})
  assert.notStrictEqual(status, 0)
  assertNoAuthWrite(audit)
})

test('empty ITOPS_ADMIN_PASS does not create a user', () => {
  const { status, audit } = runSetup({ ITOPS_ADMIN_PASS: '' })
  assert.notStrictEqual(status, 0)
  assertNoAuthWrite(audit)
})

test('unset ITOPS_ADMIN_PASS does not reset an existing user', () => {
  const { status, audit } = runSetup({ ADMIN_SETUP_EXISTING: '1' })
  assert.notStrictEqual(status, 0)
  assertNoAuthWrite(audit)
})

test('empty ITOPS_ADMIN_PASS does not reset an existing user', () => {
  const { status, audit } = runSetup({
    ADMIN_SETUP_EXISTING: '1',
    ITOPS_ADMIN_PASS: '',
  })
  assert.notStrictEqual(status, 0)
  assertNoAuthWrite(audit)
})

test('operator password creates a user without marking the email verified', () => {
  const { status, audit } = runSetup({
    ITOPS_ADMIN_PASS: OPERATOR_PASSWORD,
    ITOPS_ADMIN_EMAIL: OPERATOR_EMAIL,
  })
  assert.strictEqual(status, 0, 'script should succeed when the operator supplies a password')
  assertOperatorPasswordOnly(audit)
  const created = audit.filter((entry) => entry.op === 'createUser')
  assert.strictEqual(created.length, 1)
  assert.strictEqual(created[0].request.email, OPERATOR_EMAIL)
})

test('operator password resets an existing user without marking the email verified', () => {
  const { status, audit } = runSetup({
    ADMIN_SETUP_EXISTING: '1',
    ITOPS_ADMIN_PASS: OPERATOR_PASSWORD,
    ITOPS_ADMIN_EMAIL: OPERATOR_EMAIL,
  })
  assert.strictEqual(status, 0, 'script should succeed when the operator supplies a password')
  assertOperatorPasswordOnly(audit)
  const updates = audit.filter((entry) => entry.op === 'updateUser')
  assert.ok(updates.length >= 1, 'existing user was not updated with the operator password')
  assert.strictEqual(updates[0].request.localId, 'uid-existing')
})

test('script source has no fixed password fallback', () => {
  const source = fs.readFileSync(SCRIPT, 'utf8')
  const fallback = /ITOPS_ADMIN_PASS\s*\|\|\s*(['"`])[\s\S]*?\1/
  const nullish = /ITOPS_ADMIN_PASS\s*\?\?\s*(['"`])[\s\S]*?\1/
  if (fallback.test(source) || nullish.test(source)) {
    throw new Error('create-admin-user.cjs still falls back to a fixed password')
  }
})

test('docs do not tell operators to run the setup script without a password', () => {
  const docs = []
  for (const name of fs.readdirSync(ROOT)) {
    if (name.endsWith('.md')) docs.push(path.join(ROOT, name))
  }
  const functionsReadme = path.join(ROOT, 'functions', 'README.md')
  if (fs.existsSync(functionsReadme)) docs.push(functionsReadme)

  for (const file of docs) {
    const text = fs.readFileSync(file, 'utf8')
    const fences = text.match(/```[\s\S]*?```/g) || []
    for (const fence of fences) {
      for (const line of fence.split('\n')) {
        const trimmed = line.trim()
        if (!trimmed.includes('create-admin-user.cjs')) continue
        if (trimmed.startsWith('#')) continue
        if (!/ITOPS_ADMIN_PASS=\S+/.test(trimmed)) {
          throw new Error(
            `${path.relative(ROOT, file)} documents create-admin-user.cjs without ITOPS_ADMIN_PASS`,
          )
        }
      }
    }
  }
})

test('docs do not publish a reusable password beside the default admin email', () => {
  const login = fs.readFileSync(path.join(ROOT, 'src', 'modules', 'Auth', 'LoginPage.tsx'), 'utf8')
  const placeholder = login.match(/placeholder="([^"]+)"/)
  assert.ok(placeholder, 'login email placeholder missing')
  const email = placeholder[1]
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8')
  for (const line of readme.split('\n')) {
    if (!line.includes(email)) continue
    const tokens = [...line.matchAll(/`([^`]+)`/g)].map((match) => match[1])
    const extras = tokens.filter(
      (token) => token !== email && !token.includes('ITOPS_') && !token.startsWith('node '),
    )
    if (extras.length > 0) {
      throw new Error('README documents a reusable password next to the default admin email')
    }
  }
})
