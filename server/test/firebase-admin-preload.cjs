'use strict'

/**
 * Test stand-in for firebase-admin 12.7.0 BaseAuth.verifyIdToken
 * (src/auth/base-auth.ts). The real method verifies the JWT and fulfills
 * with the decoded claims, including `email` when the token has one.
 * This module maps obvious placeholder bearer tokens to those claims so a
 * fix can call require('firebase-admin').auth().verifyIdToken(token).
 * Unknown tokens reject, which is what an invalid ID token does.
 *
 * Installed by hooking Module._load. The operations proxy does not call
 * firebase-admin today; the hook only matters after a fix adds that call.
 */

const Module = require('module')

const TOKENS = {
  'placeholder-firebase-id-token-allowlisted': {
    uid: 'allowlisted',
    email: 'operator@bacarsa.com.ar',
    email_verified: true,
  },
  'placeholder-firebase-id-token-bacar-app': {
    uid: 'bacar-app',
    email: 'person@bacar.app',
    email_verified: true,
  },
  'placeholder-firebase-id-token-sistemas': {
    uid: 'sistemas',
    email: 'sistemas.TI@bacarsa.com.ar',
    email_verified: true,
  },
  'placeholder-firebase-id-token-implementaciones': {
    uid: 'implementaciones',
    email: 'implementaciones.it@bacarsa.com.ar',
    email_verified: true,
  },
  'placeholder-firebase-id-token-outsider': {
    uid: 'outsider',
    email: 'outsider@example.com',
    email_verified: true,
  },
  'placeholder-firebase-id-token-suffix': {
    uid: 'suffix',
    email: 'operator@bacarsa.com.ar.attacker.test',
    email_verified: true,
  },
  'placeholder-firebase-id-token-wrong-case': {
    uid: 'wrong-case',
    email: 'Operator@bacarsa.com.ar',
    email_verified: true,
  },
  'placeholder-firebase-id-token-no-email': {
    uid: 'no-email',
    email_verified: true,
  },
}

function verifyIdToken(idToken) {
  const decoded = TOKENS[idToken]
  if (!decoded) {
    const err = new Error('Decoding Firebase ID token failed')
    err.code = 'auth/argument-error'
    return Promise.reject(err)
  }
  return Promise.resolve({ ...decoded })
}

const admin = {
  initializeApp() {
    return {}
  },
  credential: {
    applicationDefault() {
      return {}
    },
    cert() {
      return {}
    },
  },
  auth() {
    return { verifyIdToken }
  },
}

const originalLoad = Module._load
Module._load = function load(request, parent, isMain) {
  if (request === 'firebase-admin' || request.startsWith('firebase-admin/')) {
    return admin
  }
  return originalLoad.apply(this, arguments)
}

module.exports = { TOKENS }
