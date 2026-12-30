/**
 * Conversation-scoped execution environment: freshly composes bound identity & secret env vars
 * per `exec` call without caching across conversations or leaking managed `HELMX_*` vars.
 */
import type { ExecutionError, ExecutionEnv, Result, ShellExecOptions, ShellExecResult } from '@earendil-works/pi-durable/env'
import type { Context } from '@earendil-works/chord/context'
import { prependEnvPath, setEnvEntry } from '@helmx/env-io'
import type { EnvOptionsComposer } from './env-types.js'

export interface EnvTarget {
  conversationId?: number
  nodeId: string
  cwd: string
}

export interface ScopedExecutionEnv extends ExecutionEnv {
  readonly target: { conversationId?: number; nodeId: string; cwd: string }
}

export const MANAGED_EXEC_ENV_VARS = [
  'HELMX_ENV', 'HELMX_HUB_URL', 'HELMX_CONVERSATION_ID', 'HELMX_CWD',
  'HELMX_DATA_DIR', 'HELMX_NODE_ID', 'HELMX_EXECUTION_SCOPE', 'HELMX_TOKEN',
] as const

const MANAGED_ENV_NAMES = new Set<string>(MANAGED_EXEC_ENV_VARS)

export function composeExecutionEnv(
  nodeId: string,
  composed: Record<string, string>,
  perCall: Record<string, string> = {},
  options: { inheritEnv?: boolean; cliBinDir?: string; hostEnv?: Readonly<Record<string, string | undefined>>; platform?: NodeJS.Platform } = {},
): Record<string, string> {
  const platform = options.platform ?? process.platform
  const env: Record<string, string> = {}
  if (nodeId === 'local' && options.inheritEnv !== false) {
    for (const [k, v] of Object.entries(options.hostEnv ?? process.env)) {
      if (v !== undefined && !MANAGED_ENV_NAMES.has(k.toUpperCase())) setEnvEntry(env, k, v, platform)
    }
  }
  const bound = new Set([...MANAGED_ENV_NAMES, ...Object.keys(composed).map((k) => k.toUpperCase())])
  for (const [k, v] of Object.entries(perCall)) if (!bound.has(k.toUpperCase())) setEnvEntry(env, k, v, platform)
  for (const [k, v] of Object.entries(composed)) setEnvEntry(env, k, v, platform)
  if (nodeId === 'local' && options.cliBinDir) prependEnvPath(env, options.cliBinDir, platform)
  return env
}

export function createScopedExecutionEnv(
  owner: ExecutionEnv,
  input: EnvTarget,
  composer: EnvOptionsComposer | undefined,
  options: { cliBinDir?: () => string | undefined; filesForCwd?: (cwd: string, previous?: ExecutionEnv) => ExecutionEnv } = {},
): ScopedExecutionEnv {
  // A cached directory can serve file operations, but leases and commands belong to the creating scope.
  let files = options.filesForCwd?.(owner.cwd) ?? owner
  const target = {
    ...input,
    get cwd() { return owner.cwd },
    set cwd(cwd: string) {
      if (options.filesForCwd) files = options.filesForCwd(cwd, files)
      owner.cwd = cwd
    },
  }
  const exec = async (
    command: string | readonly string[],
    execOpts: ShellExecOptions | undefined,
    context: Context,
  ): Promise<Result<ShellExecResult, ExecutionError>> => {
    const cwd = owner.cwd
    const composed = composer === undefined ? {} : await composer({
      nodeId: target.nodeId,
      cwd,
      ...(target.conversationId === undefined ? {} : { conversationId: target.conversationId }),
    })
    const env = composeExecutionEnv(target.nodeId, composed, execOpts?.env, {
      inheritEnv: execOpts?.inheritEnv,
      cliBinDir: options.cliBinDir?.(),
    })
    return owner.exec(command, { ...execOpts, cwd: execOpts?.cwd ?? cwd, ...(target.nodeId === 'local' ? { inheritEnv: false } : {}), env }, context)
  }

  return new Proxy(owner, {
    get(_, prop) {
      if (prop === 'target') return target
      if (prop === 'exec') return exec
      const source = prop === 'watch' || prop === 'cleanup' || prop === 'outputHub' || prop === 'onEnvExecOutput' ? owner : files
      const value = Reflect.get(source, prop)
      return typeof value === 'function' ? value.bind(source) : value
    },
    set(_, prop, value) {
      return Reflect.set(prop === 'cwd' ? target : owner, prop, value)
    },
  }) as ScopedExecutionEnv
}
