import { getBacarPassFirebase } from '@/config/bacarpassFirebase'

/**
 * fetch al proxy local (server/nvr-proxy.cjs) con el ID token de Firebase
 * del usuario logueado; el proxy rechaza cualquier request sin token válido.
 */
export async function proxyFetch(input: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers)
  const user = getBacarPassFirebase().auth.currentUser
  if (user) headers.set('Authorization', `Bearer ${await user.getIdToken()}`)
  return fetch(input, { ...init, headers })
}
