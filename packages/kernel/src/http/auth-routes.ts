/**
 * Auth domain routes driven by `AUTH_CORE_OPERATIONS` via `createCoreOperationRouter`:
 * GET /api/auth/status, POST /api/auth/setup, POST /api/auth/login (all three endpoints are public
 * and pre-allowed in hub.ts; all other auth subpaths return 404).
 *
 * Bearer verification for the HTTP gate (`verifyBearerToken`) composes two independent token classes without
 * mixing them: the kernel-owned managed process tokens (`ProcessTokenAuthority`, in-memory, verified first and
 * never falling back when a managed-format token fails) and persisted account tokens through the explicit
 * platform `AccountPort` (Hub-injected `@helmx/platform` default). A host without an account binding answers
 * `501 platform_unavailable` — the kernel never constructs a local account service.
 */
import { AUTH_CORE_OPERATIONS, HelmxError, type ProcessTokenScope } from '@helmx/protocol'
import type { AccountPort } from '../platform-ports.js'
import type { ProcessTokenAuthority } from '../shared/process-token-authority.js'
import { createCoreOperationRouter } from './core-operation-router.js'
import { bearerToken, errorResponse, isSetupOriginAllowed, type JsonRedactor } from './http-utils.js'
import type { RouteContext } from './route-context.js'

export type VerifiedTokenAuth =
  | { readonly kind: 'user'; readonly scope?: undefined }
  | { readonly kind: 'process'; readonly scope?: ProcessTokenScope }

export interface AuthRoutesTarget {
  /**
   * Platform account policy (`@helmx/platform` `AccountService`, injected through `KernelRuntimeOptions.platform`).
   * Absent = every `auth.*` route and every non-process Bearer token answers `501 platform_unavailable`
   * (never a kernel-local fallback).
   */
  readonly auth?: AccountPort
  /**
   * Kernel-owned managed process token authority. Absent in minimal fixtures = managed process tokens are
   * not recognized (fail-closed `401`); the kernel runtime always supplies it.
   */
  readonly processTokens?: Pick<ProcessTokenAuthority, 'verify'>
}

const PLATFORM_UNAVAILABLE_MESSAGE =
  'account service is not bound on this host; inject the default platform implementation (createPlatform) through KernelRuntimeOptions.platform'

function requireAccount(kernel: AuthRoutesTarget): AccountPort {
  if (kernel.auth === undefined) {
    throw new HelmxError('platform_unavailable', PLATFORM_UNAVAILABLE_MESSAGE, 501)
  }
  return kernel.auth
}

/**
 * Classify a Bearer token for the HTTP gate: managed process tokens first (`process` + verified `scope`, or
 * `null` when a managed-format token fails verification — no fallback), then persisted account tokens through
 * the platform `AccountPort` (`user`). `null` when invalid, expired, empty, or unconfigured.
 */
export async function verifyBearerToken(kernel: AuthRoutesTarget, token: string): Promise<VerifiedTokenAuth | null> {
  if (typeof token !== 'string' || token === '') return null
  const managed = kernel.processTokens?.verify(token) ?? { kind: 'not_process' }
  if (managed.kind === 'invalid') return null
  if (managed.kind === 'process') {
    return managed.scope === undefined ? { kind: 'process' } : { kind: 'process', scope: managed.scope }
  }
  return (await requireAccount(kernel).verifyToken(token)) === true ? { kind: 'user' } : null
}

function dispatchAuthRoutes(
  kernel: AuthRoutesTarget,
): (ctx: RouteContext, redactor: JsonRedactor | undefined) => Promise<Response | undefined> {
  return createCoreOperationRouter(AUTH_CORE_OPERATIONS, {
    'auth.status': async (_input, { route }) => {
      const status = await requireAccount(kernel).status()
      // authenticated reflects the Bearer token check on this request (account or managed process token);
      // unconfigured, missing, or invalid tokens all report false while configured is reported independently.
      const token = bearerToken(route.request)
      const authenticated = token !== undefined && (await verifyBearerToken(kernel, token)) !== null
      return { configured: status.configured, authenticated }
    },

    'auth.setup': async (input, { route }) => {
      const origin = route.request.headers.get('origin')
      if (!isSetupOriginAllowed(route.request, origin)) {
        throw new HelmxError(
          'origin_not_allowed',
          'cross-site Origin is not allowed on /api/auth/setup',
          403,
        )
      }
      const issued = await requireAccount(kernel).setup(input.password as string)
      return { token: issued.token }
    },

    'auth.login': async (input) => {
      const issued = await requireAccount(kernel).login(input.password as string)
      return { token: issued.token }
    },
  })
}

export async function handleAuthDomain(
  ctx: RouteContext,
  kernel: AuthRoutesTarget,
  redactor: JsonRedactor | undefined,
): Promise<Response> {
  const matched = await dispatchAuthRoutes(kernel)(ctx, redactor)
  if (matched !== undefined) return matched
  return errorResponse(redactor, 404, 'not_found', 'route not found')
}
