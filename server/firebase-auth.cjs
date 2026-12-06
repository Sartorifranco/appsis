'use strict'

/**
 * Verificación de ID tokens de Firebase Auth (proyecto BacarPass) sin firebase-admin.
 * Sigue https://firebase.google.com/docs/auth/admin/verify-id-tokens#verify_id_tokens_using_a_third-party_jwt_library
 */

const crypto = require('crypto')
const axios  = require('axios')

const SIGNING_CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com'

/** Tolerancia de reloj para iat/auth_time (segundos) */
const CLOCK_SKEW_S = 60

let _certs    = null
let _certsExp = 0

async function getSigningCerts() {
  if (_certs && Date.now() < _certsExp) return _certs
  const res = await axios.get(SIGNING_CERTS_URL, { timeout: 8000 })
  const maxAge = /max-age=(\d+)/.exec(String(res.headers['cache-control'] || ''))
  _certs    = res.data
  _certsExp = Date.now() + (maxAge ? parseInt(maxAge[1], 10) * 1000 : 60 * 60 * 1000)
  return _certs
}

function decodeJson(segment) {
  return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'))
}

/**
 * Verifica firma y claims de un ID token. Devuelve el payload o lanza Error.
 * @param {string} idToken
 * @param {string} projectId
 * @param {{ getCerts?: () => Promise<Record<string,string>>, now?: () => number }} [opts]
 */
async function verifyFirebaseIdToken(idToken, projectId, opts = {}) {
  const getCerts = opts.getCerts || getSigningCerts
  const now      = opts.now || Date.now
  if (!projectId) throw new Error('Proyecto Firebase de autenticación no configurado')

  const parts = String(idToken || '').split('.')
  if (parts.length !== 3 || parts.some(p => !/^[A-Za-z0-9_-]+$/.test(p))) {
    throw new Error('ID token mal formado')
  }
  const [h, p, s] = parts

  let header, payload
  try {
    header  = decodeJson(h)
    payload = decodeJson(p)
  } catch {
    throw new Error('ID token mal formado')
  }
  if (!header || header.alg !== 'RS256' || typeof header.kid !== 'string') {
    throw new Error('ID token con algoritmo o kid inválido')
  }
  if (!payload || typeof payload !== 'object') throw new Error('ID token mal formado')

  const certs = await getCerts()
  const pem = certs && Object.prototype.hasOwnProperty.call(certs, header.kid) ? certs[header.kid] : null
  if (typeof pem !== 'string') throw new Error('ID token firmado con clave desconocida')

  const valid = crypto.verify(
    'RSA-SHA256',
    Buffer.from(`${h}.${p}`),
    new crypto.X509Certificate(pem).publicKey,
    Buffer.from(s, 'base64url'),
  )
  if (!valid) throw new Error('Firma del ID token inválida')

  const t = Math.floor(now() / 1000)
  if (payload.aud !== projectId) throw new Error('ID token de otro proyecto')
  if (payload.iss !== `https://securetoken.google.com/${projectId}`) throw new Error('Emisor del ID token inválido')
  if (typeof payload.sub !== 'string' || payload.sub.length === 0 || payload.sub.length > 128) {
    throw new Error('ID token sin sujeto válido')
  }
  if (typeof payload.exp !== 'number' || payload.exp <= t) throw new Error('ID token expirado')
  if (typeof payload.iat !== 'number' || payload.iat > t + CLOCK_SKEW_S) throw new Error('ID token emitido en el futuro')
  if (typeof payload.auth_time !== 'number' || payload.auth_time > t + CLOCK_SKEW_S) {
    throw new Error('ID token con auth_time inválido')
  }
  return payload
}

module.exports = { verifyFirebaseIdToken }
