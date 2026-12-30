/**
 * In-process API call for kernel route suites: drives `@helmx/hub-http` `handleApi` against a real
 * `KernelRuntime` without a socket and normalizes the outcome to `{ status, code, body }` — an HTTP
 * response is parsed as JSON (`code` = `body.error.code`), while a `HelmxError` thrown before any
 * response exists is mapped to the same shape so callers assert one way for both paths.
 */
import assert from 'node:assert/strict'
import { AccountService } from '@helmx/platform'
import { ProcessTokenAuthority } from '../../src/shared/process-token-authority.js'
import type { SecretStash } from '../../src/services/index.js'
import type { PluginHost } from '../../src/plugins/index.js'
import { HelmxError } from '@helmx/protocol'
import { createHubHandler, handleApi, startHub, type KernelHttpTarget } from '@helmx/hub-http'
import type { CleanupRegistrar } from '../helpers.js'
import type { KernelRuntime } from '../../src/runtime/index.js'

interface ApiCallResult<T> {
  status: number
  code?: string
  body: T
}

export async function apiCall<T = any>(
  kernel: KernelRuntime,
  method: string,
  path: string,
  body?: unknown,
): Promise<ApiCallResult<T>> {
  try {
    const response = await handleApi(
      new Request(`http://hub${path}`, {
        method,
        ...(body === undefined
          ? {}
          : {
              body: JSON.stringify(body),
              headers: { 'content-type': 'application/json' },
            }),
      }),
      kernel, undefined, { authKind: 'user' },
    )
    const parsed = (await response.json().catch(() => undefined)) as any
    return { status: response.status, code: parsed?.error?.code, body: parsed }
  } catch (error) {
    if (error instanceof HelmxError) {
      return {
        status: error.status,
        code: error.code,
        body: { error: { code: error.code, message: error.message, details: error.details } } as T,
      }
    }
    throw error
  }
}

export async function expectApi(
  kernel: KernelRuntime, method: string, path: string, body?: unknown, status = 200, code?: string,
) {
  const response = await apiCall(kernel, method, path, body)
  assert.equal(response.status, status, `${method} ${path} -> ${response.status}: ${JSON.stringify(response.body)}`)
  if (code !== undefined) assert.equal(response.code, code, `${method} ${path} expected ${code}, got ${response.code}`)
  return response.body
}

/** Real listener and HTTP setup, with the same teardown order as the owning runtime. */
export async function openAuthenticatedHub(
  t: CleanupRegistrar, kernel: KernelRuntime, password: string,
): Promise<{ hub: Awaited<ReturnType<typeof startHub>>; token: string }> {
  const hub = await startHub({ kernel, port: 0 })
  t.onTestFinished(() => hub.close().catch(() => {}))
  const response = await fetch(`${hub.url}/api/auth/setup`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password }),
  })
  assert.equal(response.status, 200)
  const { token } = await response.json() as { token: string }
  return { hub, token }
}

export async function setupAuthedHandler(
  dataDir: string, plugins: PluginHost, password: string, eventStatus: number, stash?: SecretStash,
) {
  const kernel = {
    dataDir,
    auth: new AccountService(dataDir),
    processTokens: new ProcessTokenAuthority(dataDir),
    events: { response: () => new Response(null, { status: eventStatus }) },
    plugins,
    ...(stash ? { stash } : {}),
  } as unknown as KernelHttpTarget
  const handler = createHubHandler(kernel)
  const setup = await handler(new Request('http://127.0.0.1:3202/api/auth/setup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password }),
  }))
  assert.equal(setup.status, 200)
  const { token } = (await setup.json()) as { token: string }
  return { handler, token, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } }
}
