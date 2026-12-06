/**
 * Cliente para la API externa de contraseñas/credenciales.
 * El browser consulta el proxy (server/nvr-proxy.cjs) con el ID token del usuario;
 * la URL y el token de la API externa (CREDENTIALS_API_*) viven solo en el servidor.
 */

import type { User } from 'firebase/auth'

const ENDPOINT = '/api/credentials'

export interface CredentialItem {
  id?: string
  name?: string
  service?: string
  type?: string
  updatedAt?: string
  [key: string]: unknown
}

export interface CredentialsApiResponse {
  success?: boolean
  data?: CredentialItem[]
  credentials?: CredentialItem[]
  [key: string]: unknown
}

/** El proxy responde que CREDENTIALS_API_URL no está configurada. */
export class CredentialsApiNotConfiguredError extends Error {
  constructor() {
    super('API de credenciales no configurada')
    this.name = 'CredentialsApiNotConfiguredError'
  }
}

/**
 * Obtiene la lista de credenciales desde la API externa vía proxy.
 */
export async function fetchCredentials(user: User): Promise<CredentialsApiResponse> {
  const idToken = await user.getIdToken()
  const res = await fetch(ENDPOINT, {
    method: 'GET',
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${idToken}`,
    },
  })
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { configured?: boolean; error?: string } | null
    if (body?.configured === false) throw new CredentialsApiNotConfiguredError()
    throw new Error(body?.error ?? `Credenciales API: ${res.status} ${res.statusText}`)
  }
  return res.json() as Promise<CredentialsApiResponse>
}
