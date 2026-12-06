/**
 * The external password client must not ship its bearer token to the browser.
 *
 * These tests fail while VITE_CREDENTIALS_API_TOKEN is compiled into the
 * JavaScript that the public login document loads, and while fetchCredentials
 * sends that value to the external API. They pass once the token stays on
 * the server.
 *
 * Run from the repository root, after installing dependencies:
 *   node --test tests/credentials-api-token-disclosure.test.mjs
 *
 * The only client that reads VITE_CREDENTIALS_API_TOKEN is
 * src/services/credentialsApi.ts (getApiToken / fetchCredentials).
 * src/services/index.ts re-exports that same function. The production scan
 * covers every emitted asset, so another module that inlines the same
 * variable fails the build test as well.
 */
import assert from 'node:assert/strict'
import { createServer as createHttpServer } from 'node:http'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'
import { build, createServer, preview } from 'vite'

const ROOT = path.resolve(import.meta.dirname, '..')
const TOKEN_ENV = 'VITE_CREDENTIALS_API_TOKEN'
const URL_ENV = 'VITE_CREDENTIALS_API_URL'
const TOKEN_PLACEHOLDER = 'placeholder-credentials-api-token'
const CREDENTIALS_MODULE = 'src/services/credentialsApi.ts'

describe('credentials API token disclosure', { concurrency: 1 }, () => {

function configureToken(apiUrl) {
  process.env[URL_ENV] = apiUrl
  process.env[TOKEN_ENV] = TOKEN_PLACEHOLDER
}

async function readSource(relativePath) {
  return readFile(path.join(ROOT, relativePath), 'utf8')
}

async function clientStillReadsToken() {
  try {
    const source = await readSource(CREDENTIALS_MODULE)
    return source.includes(`import.meta.env.${TOKEN_ENV}`)
  } catch (error) {
    if (error && error.code === 'ENOENT') return false
    throw error
  }
}

async function credentialsScreenIsOnThePublicEntry() {
  const app = await readSource('src/App.tsx')
  return app.includes("from '@/modules/Credenciales'")
}

function presentedPlaceholder(authorization) {
  return authorization === `Bearer ${TOKEN_PLACEHOLDER}`
}

test(
  'fetchCredentials does not send the configured bearer token to the external API',
  async () => {
    const requests = []
    const mock = createHttpServer((req, res) => {
      requests.push({
        url: req.url ?? '',
        authorization: req.headers.authorization ?? '',
      })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"credentials":[]}')
    })
    await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve))
    const { port } = mock.address()
    configureToken(`http://127.0.0.1:${port}/external-credentials`)

    const viteServer = await createServer({
      root: ROOT,
      configFile: path.join(ROOT, 'vite.config.ts'),
      logLevel: 'error',
      clearScreen: false,
      server: { middlewareMode: true, hmr: false },
      appType: 'custom',
    })

    try {
      const mod = await viteServer.ssrLoadModule(`/${CREDENTIALS_MODULE}`)
      if (typeof mod.fetchCredentials === 'function') {
        await mod.fetchCredentials()
      }
    } catch {
      // A client that no longer calls the external API may throw. The
      // assertion below still fails if a request carried the bearer token.
    } finally {
      await viteServer.close()
      await new Promise((resolve, reject) =>
        mock.close((error) => (error ? reject(error) : resolve())),
      )
    }

    const stillReadsToken = await clientStillReadsToken()
    if (stillReadsToken && requests.length === 0) {
      throw new Error(
        'credentials client still reads the token from import.meta.env but did not call the configured API',
      )
    }

    const presented = requests.some((request) =>
      presentedPlaceholder(request.authorization),
    )
    assert.equal(
      presented,
      false,
      `${TOKEN_ENV} was sent as a bearer token by fetchCredentials`,
    )
  },
)

function moduleScriptSrcs(html) {
  const srcs = []
  const scriptRe = /<script\b[^>]*>/gi
  for (const tag of html.match(scriptRe) ?? []) {
    if (!/\btype\s*=\s*["']module["']/i.test(tag)) continue
    const src = tag.match(/\bsrc\s*=\s*["']([^"']+)["']/i)
    if (src) srcs.push(src[1])
  }
  const preloadRe = /<link\b[^>]*>/gi
  for (const tag of html.match(preloadRe) ?? []) {
    if (!/\brel\s*=\s*["']modulepreload["']/i.test(tag)) continue
    const href = tag.match(/\bhref\s*=\s*["']([^"']+)["']/i)
    if (href) srcs.push(href[1])
  }
  return srcs
}

async function filesContaining(dir, needle) {
  const hits = []
  const encoded = Buffer.from(needle)
  async function walk(current) {
    const entries = await readdir(current, { withFileTypes: true })
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name)
      if (entry.isDirectory()) {
        await walk(fullPath)
        continue
      }
      if (!entry.isFile()) continue
      const body = await readFile(fullPath)
      if (body.includes(encoded)) hits.push(path.relative(dir, fullPath))
    }
  }
  await walk(dir)
  return hits
}

test(
  'the production document served for /login does not contain the credentials API token',
  async () => {
    const outDir = await mkdtemp(path.join(tmpdir(), 'appsis-credentials-token-'))
    configureToken('http://127.0.0.1:9/external-credentials')
    let previewServer
    try {
      await build({
        root: ROOT,
        configFile: path.join(ROOT, 'vite.config.ts'),
        logLevel: 'error',
        clearScreen: false,
        build: { outDir, emptyOutDir: true },
      })
      previewServer = await preview({
        root: ROOT,
        configFile: path.join(ROOT, 'vite.config.ts'),
        logLevel: 'error',
        preview: { port: 0, host: '127.0.0.1', strictPort: true },
        build: { outDir },
      })
      const address = previewServer.httpServer.address()
      assert.ok(address && typeof address === 'object')
      const origin = `http://127.0.0.1:${address.port}`
      const login = await fetch(`${origin}/login`, {
        headers: { accept: 'text/html' },
      })
      const html = await login.text()
      assert.equal(login.status, 200)
      assert.equal(
        html.includes(TOKEN_PLACEHOLDER),
        false,
        `${TOKEN_ENV} was written into the /login HTML document`,
      )
      const srcs = moduleScriptSrcs(html)
      assert.ok(srcs.length > 0, '/login did not load a module script')

      const scripts = []
      for (const src of srcs) {
        const response = await fetch(new URL(src, origin))
        assert.equal(response.status, 200, `failed to download ${src}`)
        scripts.push(await response.text())
      }
      assert.ok(
        scripts.some((script) => script.includes('/login')),
        'the script loaded by /login is not the application bundle',
      )
      assert.equal(
        scripts.some((script) => script.includes(TOKEN_PLACEHOLDER)),
        false,
        `${TOKEN_ENV} was inlined into a script loaded by the public /login document`,
      )

      const leaked = await filesContaining(outDir, TOKEN_PLACEHOLDER)
      assert.deepEqual(
        leaked,
        [],
        `${TOKEN_ENV} was written into the production client assets`,
      )
    } finally {
      await previewServer?.close()
      await rm(outDir, { recursive: true, force: true })
    }
  },
)

function importedSpecifiers(source) {
  const specs = []
  const re = /(?:from\s*|import\s*\(\s*|import\s+)["']([^"']+)["']/g
  for (const match of source.matchAll(re)) specs.push(match[1])
  return specs
}

test(
  'the dev server module graph for /login does not contain the credentials API token',
  async () => {
    configureToken('http://127.0.0.1:9/external-credentials')
    const devServer = await createServer({
      root: ROOT,
      configFile: path.join(ROOT, 'vite.config.ts'),
      logLevel: 'error',
      clearScreen: false,
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    })
    const httpServer = createHttpServer(devServer.middlewares)
    try {
      await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
      const address = httpServer.address()
      assert.ok(address && typeof address === 'object')
      const origin = `http://127.0.0.1:${address.port}`
      const seen = new Set()
      const bodies = []

      async function visit(urlPath) {
        const url = new URL(urlPath, origin)
        const key = url.pathname
        if (seen.has(key) || seen.size > 400) return
        seen.add(key)
        const response = await fetch(url, {
          headers: { accept: key.endsWith('.html') || key === '/login' || key === '/' ? 'text/html' : '*/*' },
        })
        const text = await response.text()
        bodies.push({ path: key, status: response.status, text })
        if (!response.ok) return
        const next = key === '/login' || key === '/' || key.endsWith('.html')
          ? moduleScriptSrcs(text)
          : importedSpecifiers(text)
        for (const spec of next) {
          if (spec.startsWith('data:') || spec.startsWith('http:') || spec.startsWith('https:')) continue
          const nextUrl = new URL(spec, url)
          if (!nextUrl.pathname.startsWith('/src/')) continue
          if (!/\.(tsx?|jsx?|mjs)(\?|$)/.test(nextUrl.pathname + nextUrl.search)) continue
          await visit(`${nextUrl.pathname}${nextUrl.search}`)
        }
      }

      await visit('/login')
      const login = bodies.find((body) => body.path === '/login')
      assert.ok(login, 'dev server did not return /login')
      assert.equal(login.status, 200)
      assert.equal(
        bodies.some((body) => body.text.includes(TOKEN_PLACEHOLDER)),
        false,
        `${TOKEN_ENV} was served in the module graph of the public /login page`,
      )

      if ((await clientStillReadsToken()) && (await credentialsScreenIsOnThePublicEntry())) {
        assert.ok(
          bodies.some((body) => body.path.includes('credentialsApi')),
          'the public /login module graph did not reach the credentials client',
        )
      }
    } finally {
      httpServer.closeAllConnections?.()
      await new Promise((resolve) => httpServer.close(() => resolve()))
      // The dev optimizer's shutdown does not always settle under the test
      // runner. Racing it still closes the server the test opened.
      await Promise.race([
        devServer.close(),
        new Promise((resolve) => setTimeout(resolve, 1000)),
      ])
    }
  },
)
})
