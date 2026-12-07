'use strict'
/**
 * Stand-in for firebase-admin@12.7.0 auth writes.
 *
 * The setup script calls createUser / updateUser. Those methods deep-copy the
 * properties and POST them to Identity Toolkit (`/accounts` or
 * `/accounts:update`) after dropping keys outside the whitelist. `password`
 * and `emailVerified` are on that whitelist. A password must be a string of
 * at least 6 characters or the SDK throws auth/invalid-password before the
 * request is sent. Duplicate emails come back as auth/email-already-exists.
 *
 * This module records the request body that would be sent and does not
 * contact Firebase. Set ADMIN_SETUP_EXISTING=1 to simulate a duplicate email.
 * Each attempt is appended to ADMIN_SETUP_AUDIT_PATH.
 */

const fs = require('fs')
const Module = require('module')

const WRITE_KEYS = {
  displayName: true,
  localId: true,
  email: true,
  password: true,
  rawPassword: true,
  emailVerified: true,
  photoUrl: true,
  disabled: true,
  disableUser: true,
  phoneNumber: true,
}

function authError(code, message) {
  const err = new Error(message)
  err.code = `auth/${code}`
  return err
}

function requestBody(properties) {
  const request = { ...properties }
  for (const key of Object.keys(request)) {
    if (!WRITE_KEYS[key]) delete request[key]
  }
  if (typeof request.password !== 'undefined') {
    if (typeof request.password !== 'string' || request.password.length < 6) {
      throw authError(
        'invalid-password',
        'The password must be a string with at least 6 characters.',
      )
    }
  }
  if (
    typeof request.emailVerified !== 'undefined' &&
    typeof request.emailVerified !== 'boolean'
  ) {
    throw authError('invalid-email-verified', 'emailVerified must be a boolean.')
  }
  return request
}

function record(entry) {
  const file = process.env.ADMIN_SETUP_AUDIT_PATH
  if (!file) return
  fs.appendFileSync(file, `${JSON.stringify(entry)}\n`)
}

const users = new Map()

const admin = {
  initializeApp() {
    return admin
  },
  credential: {
    cert(serviceAccountPathOrObject) {
      return { serviceAccountPathOrObject }
    },
  },
  auth() {
    return {
      async createUser(properties) {
        const request = requestBody(properties)
        record({ op: 'createUser', request })
        if (process.env.ADMIN_SETUP_EXISTING === '1' || users.has(request.email)) {
          throw authError(
            'email-already-exists',
            'The email address is already in use by another account.',
          )
        }
        const user = { uid: 'uid-created', email: request.email }
        users.set(request.email, user)
        return user
      },
      async getUserByEmail(email) {
        record({ op: 'getUserByEmail', email })
        const existing = users.get(email)
        if (process.env.ADMIN_SETUP_EXISTING === '1') {
          return existing || { uid: 'uid-existing', email }
        }
        if (!existing) {
          throw authError('user-not-found', 'There is no user record corresponding to the provided email.')
        }
        return existing
      },
      async updateUser(uid, properties) {
        const request = requestBody(properties)
        request.localId = uid
        record({ op: 'updateUser', request })
        return { uid }
      },
    }
  },
}

const originalLoad = Module._load
Module._load = function load(request, parent, isMain) {
  if (request === 'firebase-admin' || String(request).includes('firebase-admin')) {
    return admin
  }
  return originalLoad.apply(this, arguments)
}
