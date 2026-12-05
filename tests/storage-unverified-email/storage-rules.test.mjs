/**
 * Spec for storage.rules on it-ops/files.
 *
 * Signs up with email and password, then calls the Storage operations the app
 * uses (uploadBytesResumable and deleteObject) plus metadata update, which
 * the write rule also allows. The unverified-domain cases fail until
 * isAuthorized requires request.auth.token.email_verified.
 *
 * Run from this directory: npm test
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { after, before, describe, test } from 'node:test'
import { deleteApp, initializeApp } from 'firebase/app'
import {
  connectAuthEmulator,
  createUserWithEmailAndPassword,
  getAuth,
  getIdTokenResult,
} from 'firebase/auth'
import {
  connectStorageEmulator,
  deleteObject,
  getBytes,
  getMetadata,
  getStorage,
  listAll,
  ref,
  updateMetadata,
  uploadBytesResumable,
} from 'firebase/storage'
import { assertFails } from '@firebase/rules-unit-testing'

const PROJECT_ID = 'demo-appsis-storage'
const API_KEY = 'placeholder-api-key'
const PASSWORD = 'placeholder-password'
const BUCKET = 'demo-appsis-storage.appspot.com'

const STAFF_BYTES = Uint8Array.from([0x73, 0x74, 0x61, 0x66, 0x66])
const ATTACKER_BYTES = Uint8Array.from([0x61, 0x74, 0x74, 0x61, 0x63, 0x6b])

const apps = []

function emulatorHost(name) {
  const value = process.env[name]
  if (!value) {
    throw new Error(`${name} is not set. Run via npm test so the emulators are up.`)
  }
  const [host, port] = value.split(':')
  return { host, port: Number(port) }
}

function client(name) {
  const app = initializeApp(
    {
      apiKey: API_KEY,
      authDomain: 'localhost',
      projectId: PROJECT_ID,
      storageBucket: BUCKET,
    },
    name,
  )
  apps.push(app)
  const auth = getAuth(app)
  const storage = getStorage(app)
  const authHost = emulatorHost('FIREBASE_AUTH_EMULATOR_HOST')
  const storageHost = emulatorHost('FIREBASE_STORAGE_EMULATOR_HOST')
  connectAuthEmulator(auth, `http://${authHost.host}:${authHost.port}`, {
    disableWarnings: true,
  })
  connectStorageEmulator(storage, storageHost.host, storageHost.port)
  return { app, auth, storage }
}

async function signUp(name, email) {
  const { auth, storage } = client(name)
  const credential = await createUserWithEmailAndPassword(auth, email, PASSWORD)
  const token = await getIdTokenResult(credential.user)
  return { auth, storage, user: credential.user, token }
}

async function markEmailVerified(localId) {
  const authHost = emulatorHost('FIREBASE_AUTH_EMULATOR_HOST')
  const response = await fetch(
    `http://${authHost.host}:${authHost.port}/identitytoolkit.googleapis.com/v1/accounts:update`,
    {
      method: 'POST',
      headers: {
        Authorization: 'Bearer owner',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ localId, emailVerified: true }),
    },
  )
  if (!response.ok) {
    throw new Error(
      `Could not mark the test user verified: ${response.status} ${await response.text()}`,
    )
  }
}

function upload(storage, objectPath, bytes, metadata) {
  return uploadBytesResumable(ref(storage, objectPath), bytes, metadata)
}

describe('it-ops/files storage rules', { concurrency: false }, () => {
  before(() => {
    const repoRules = readFileSync(new URL('../../storage.rules', import.meta.url), 'utf8')
    const loadedRules = readFileSync(new URL('./storage.rules', import.meta.url), 'utf8')
    assert.equal(loadedRules, repoRules)
  })

  after(async () => {
    await Promise.all(apps.map((app) => deleteApp(app).catch(() => {})))
  })

  test('a verified corporate account can upload, and anyone can download that object', async () => {
    const staff = await signUp('verified-staff', 'verified-staff@bacarsa.com.ar')
    assert.equal(staff.token.claims.email_verified, false)
    await markEmailVerified(staff.user.uid)
    const verified = await getIdTokenResult(staff.user, true)
    assert.equal(verified.claims.email, 'verified-staff@bacarsa.com.ar')
    assert.equal(verified.claims.email_verified, true)
    assert.equal(verified.claims.firebase.sign_in_provider, 'password')

    const objectPath = 'it-ops/files/staff-tool.bin'
    await upload(staff.storage, objectPath, STAFF_BYTES, {
      contentType: 'application/octet-stream',
    })

    const anon = client('anon-read-staff')
    const downloaded = await getBytes(ref(anon.storage, objectPath))
    assert.deepEqual(Buffer.from(downloaded), Buffer.from(STAFF_BYTES))

    const listed = await listAll(ref(anon.storage, 'it-ops/files'))
    assert.ok(listed.items.some((item) => item.fullPath === objectPath))
  })

  test('an unverified @bacarsa.com.ar account cannot create an object', async () => {
    const attacker = await signUp('create-bacarsa', 'unverified-create@bacarsa.com.ar')
    assert.equal(attacker.token.claims.email, 'unverified-create@bacarsa.com.ar')
    assert.equal(attacker.token.claims.email_verified, false)
    assert.equal(attacker.token.claims.firebase.sign_in_provider, 'password')

    const objectPath = 'it-ops/files/unverified-create.bin'
    await assertFails(upload(attacker.storage, objectPath, ATTACKER_BYTES))

    const anon = client('anon-after-create')
    await assert.rejects(
      getBytes(ref(anon.storage, objectPath)),
      (err) => err?.code === 'storage/object-not-found',
    )
  })

  test('an unverified @bacar.app account cannot create an object', async () => {
    const attacker = await signUp('create-bacar-app', 'unverified-create@bacar.app')
    assert.equal(attacker.token.claims.email, 'unverified-create@bacar.app')
    assert.equal(attacker.token.claims.email_verified, false)

    const objectPath = 'it-ops/files/unverified-bacar-app.bin'
    await assertFails(upload(attacker.storage, objectPath, ATTACKER_BYTES))

    const anon = client('anon-after-bacar-app')
    await assert.rejects(
      getBytes(ref(anon.storage, objectPath)),
      (err) => err?.code === 'storage/object-not-found',
    )
  })

  test('an unverified allowlisted corporate address cannot create an object', async () => {
    const attacker = await signUp('create-allowlist', 'sistemas.TI@bacarsa.com.ar')
    assert.equal(attacker.token.claims.email_verified, false)
    assert.match(String(attacker.token.claims.email), /@bacarsa\.com\.ar$/)

    const objectPath = 'it-ops/files/unverified-allowlist.bin'
    await assertFails(upload(attacker.storage, objectPath, ATTACKER_BYTES))

    const anon = client('anon-after-allowlist')
    await assert.rejects(
      getBytes(ref(anon.storage, objectPath)),
      (err) => err?.code === 'storage/object-not-found',
    )
  })

  test('an unverified corporate account cannot replace an existing object', async () => {
    const staff = await signUp('overwrite-staff', 'overwrite-staff@bacarsa.com.ar')
    await markEmailVerified(staff.user.uid)
    const verified = await getIdTokenResult(staff.user, true)
    assert.equal(verified.claims.email_verified, true)

    const objectPath = 'it-ops/files/replace-me.bin'
    await upload(staff.storage, objectPath, STAFF_BYTES, {
      contentType: 'application/octet-stream',
    })

    const attacker = await signUp('overwrite-attacker', 'overwrite-attacker@bacarsa.com.ar')
    assert.equal(attacker.token.claims.email_verified, false)
    await assertFails(upload(attacker.storage, objectPath, ATTACKER_BYTES, {
      contentType: 'application/x-msdownload',
    }))

    const anon = client('anon-after-overwrite')
    const downloaded = await getBytes(ref(anon.storage, objectPath))
    assert.deepEqual(Buffer.from(downloaded), Buffer.from(STAFF_BYTES))
    const metadata = await getMetadata(ref(anon.storage, objectPath))
    assert.equal(metadata.contentType, 'application/octet-stream')
  })

  test('an unverified corporate account cannot delete an existing object', async () => {
    const staff = await signUp('delete-staff', 'delete-staff@bacarsa.com.ar')
    await markEmailVerified(staff.user.uid)
    await getIdTokenResult(staff.user, true)

    const objectPath = 'it-ops/files/delete-me.bin'
    await upload(staff.storage, objectPath, STAFF_BYTES)

    const attacker = await signUp('delete-attacker', 'delete-attacker@bacar.app')
    assert.equal(attacker.token.claims.email_verified, false)
    await assertFails(deleteObject(ref(attacker.storage, objectPath)))

    const anon = client('anon-after-delete')
    const downloaded = await getBytes(ref(anon.storage, objectPath))
    assert.deepEqual(Buffer.from(downloaded), Buffer.from(STAFF_BYTES))
  })

  test('an unverified corporate account cannot update metadata on an existing object', async () => {
    const staff = await signUp('meta-staff', 'meta-staff@bacarsa.com.ar')
    await markEmailVerified(staff.user.uid)
    await getIdTokenResult(staff.user, true)

    const objectPath = 'it-ops/files/meta.bin'
    await upload(staff.storage, objectPath, STAFF_BYTES, {
      contentType: 'application/octet-stream',
      customMetadata: { owner: 'staff' },
    })

    const attacker = await signUp('meta-attacker', 'meta-attacker@bacarsa.com.ar')
    assert.equal(attacker.token.claims.email_verified, false)
    await assertFails(updateMetadata(ref(attacker.storage, objectPath), {
      contentType: 'application/x-msdownload',
      customMetadata: { owner: 'attacker' },
    }))

    const anon = client('anon-after-meta')
    const metadata = await getMetadata(ref(anon.storage, objectPath))
    assert.equal(metadata.contentType, 'application/octet-stream')
    assert.equal(metadata.customMetadata?.owner, 'staff')
    const downloaded = await getBytes(ref(anon.storage, objectPath))
    assert.deepEqual(Buffer.from(downloaded), Buffer.from(STAFF_BYTES))
  })

  test('an unverified non-corporate account cannot create an object', async () => {
    const attacker = await signUp('outsider', 'outsider@example.com')
    assert.equal(attacker.token.claims.email_verified, false)
    await assertFails(upload(attacker.storage, 'it-ops/files/outsider.bin', ATTACKER_BYTES))
  })

  test('an unauthenticated client cannot create an object', async () => {
    const anon = client('anon-write')
    await assertFails(upload(anon.storage, 'it-ops/files/anon.bin', ATTACKER_BYTES))
  })

  test('a verified corporate account cannot write outside it-ops/files', async () => {
    const staff = await signUp('verified-other', 'verified-other@bacarsa.com.ar')
    await markEmailVerified(staff.user.uid)
    const verified = await getIdTokenResult(staff.user, true)
    assert.equal(verified.claims.email_verified, true)
    await assertFails(upload(staff.storage, 'other/secret.bin', STAFF_BYTES))
  })
})
