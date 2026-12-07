'use strict'
/**
 * Crea o actualiza un usuario admin para IT Ops Hub (Firebase Auth – BacarPass).
 * Uso: ITOPS_ADMIN_PASS=<contraseña> node scripts/create-admin-user.cjs
 * Variables: ITOPS_ADMIN_PASS (obligatoria), ITOPS_ADMIN_EMAIL (opcional)
 */

const admin = require('../functions/node_modules/firebase-admin')
const path = require('path')

const MIN_PASS_LENGTH = 12

const KEY_PATH = path.resolve(__dirname, '../secrets/legajosonline-959f6-firebase-adminsdk-fbsvc-ebe8b1c8ea.json')
const EMAIL = (process.env.ITOPS_ADMIN_EMAIL || 'admin@admin.com').trim().toLowerCase()
const PASS = process.env.ITOPS_ADMIN_PASS

if (typeof PASS !== 'string' || PASS.trim().length < MIN_PASS_LENGTH) {
  console.error(
    `❌ Definí ITOPS_ADMIN_PASS con una contraseña propia de al menos ${MIN_PASS_LENGTH} caracteres.\n` +
      '   Ejemplo: ITOPS_ADMIN_PASS=<contraseña> node scripts/create-admin-user.cjs',
  )
  process.exit(1)
}

admin.initializeApp({ credential: admin.credential.cert(KEY_PATH) })

async function main() {
  const auth = admin.auth()
  try {
    const user = await auth.createUser({
      email: EMAIL,
      password: PASS,
      displayName: 'Admin IT Ops',
    })
    console.log(`✅ Usuario creado: ${EMAIL} (uid: ${user.uid})`)
  } catch (e) {
    if (e.code === 'auth/email-already-exists') {
      const existing = await auth.getUserByEmail(EMAIL)
      await auth.updateUser(existing.uid, { password: PASS })
      console.log(`✅ Usuario existente — contraseña actualizada: ${EMAIL}`)
    } else {
      throw e
    }
  }
  console.log(`\n   Ingresá en http://localhost:5173/login`)
  console.log(`   Email: ${EMAIL}\n`)
}

main().catch(err => {
  console.error('❌ Error:', err.message)
  process.exit(1)
})
