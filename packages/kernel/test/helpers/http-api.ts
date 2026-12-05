/**
 * In-process API call for kernel route suites: drives `@helmx/hub-http` `handleApi` against a real
 * `KernelRuntime` without a socket and normalizes the outcome to `{ status, code, body }` — an HTTP
 * response is parsed as JSON (`code` = `body.error.code`), while a `HelmxError` thrown before any
 * response exists is mapped to the same shape so callers assert one way for both paths.
 */
import { HelmxError } from '@helmx/protocol'
import { handleApi } from '@helmx/hub-http'
import type { KernelRuntime } from '../../src/runtime/index.js'

export interface ApiCallResult {
  status: number
  code?: string
  body: any
}

export async function apiCall(
  kernel: KernelRuntime,
  method: string,
  path: string,
  body?: unknown,
): Promise<ApiCallResult> {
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
      kernel as never,
    )
    const parsed = (await response.json().catch(() => undefined)) as any
    return { status: response.status, code: parsed?.error?.code, body: parsed }
  } catch (error) {
    if (error instanceof HelmxError) {
      return {
        status: error.status,
        code: error.code,
        body: { error: { code: error.code, message: error.message, details: error.details } },
      }
    }
    throw error
  }
}
