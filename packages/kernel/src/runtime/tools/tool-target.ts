/**
 * Conversation target resolution & unified node file-tool substrate acquisition
 * (shared by `read`/`write`/`edit`/`register_artifact`).
 *
 * - Resolves `(nodeId, cwd, platform, agent)` for the conversation without polluting remote Windows/POSIX
 *   paths with Hub host rules;
 * - Checks `Profile.restrictToCwd` consistently via `isCwdRestricted` / `checkCwdScope`;
 * - Acquires a single `ExecutionEnv` via `acquireNodeFileEnv` (explicit remote pre-guard, never falling
 *   back to Hub disk; local reuses `api.env`, `envFabric.envFor('local', base)`, or an ephemeral
 *   `LocalHostExecutionEnv` cleaned up via `dispose()`).
 */
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context'
import type { ExecutionEnv } from '@earendil-works/pi-durable/env'
import { isAbsoluteTargetPath, type TargetPlatform } from '@helmx/protocol'
import { createLocalExecutionEnv } from '../../env/local-host-env.js'
import { targetPlatformForNode } from '../target-platform.js'
import type { HelmxToolDeps } from '../tool-deps.js'
import { cwdScopeViolationText } from './cwd-scope.js'
import { requireRemoteEnv, type FileOpAction } from './guards.js'

/** Minimal SDK `ToolApi` subset needed by node file tools (satisfied structurally by both
 * test `makeApi` fakes and real SDK APIs; agent and tool share the same SDK `Context` so cancellation propagates). */
interface ToolTargetApi<TAgent extends { cwd?: string } = { cwd?: string }> {
  agent(context: Context): Promise<TAgent>
  conversationId: number | string
  readonly env?: ExecutionEnv
}

/** Resolved conversation target. */
interface ToolTarget<TAgent extends { cwd?: string } = { cwd?: string }> {
  nodeId: string
  base: string
  platform: TargetPlatform | undefined
  agent: TAgent
}

/** Acquired `ExecutionEnv` for node file operations with lifecycle cleanup for ephemeral local envs. */
export interface AcquiredNodeFileEnv {
  readonly env: ExecutionEnv
  dispose(): Promise<void>
}

/** Resolve conversation target; returns `{ error }` when `cwd` is not absolute (tools surface this with `*_failed`). */
export async function resolveToolTarget<TAgent extends { cwd?: string }>(
  deps: HelmxToolDeps,
  api: ToolTargetApi<TAgent>,
  context: Context = BACKGROUND_CONTEXT,
): Promise<ToolTarget<TAgent> | { error: string }> {
  const agent = await api.agent(context)
  const base = agent.cwd ?? deps.defaultCwd
  if (!isAbsoluteTargetPath(base)) {
    return { error: `Conversation cwd is not an absolute path (${base}); file operation rejected` }
  }
  const nodeId = deps.nodeIdOf?.(api.conversationId as number) ?? 'local'
  const platformInfo = targetPlatformForNode(deps.envFabric, nodeId)
  return {
    nodeId,
    base,
    platform: platformInfo.known ? platformInfo.platform : undefined,
    agent,
  }
}

/** Whether `Profile.restrictToCwd` is enabled for the conversation. */
export async function isCwdRestricted(deps: HelmxToolDeps, conversationId: number): Promise<boolean> {
  return deps.restrictToCwdOf !== undefined && (await deps.restrictToCwdOf(conversationId)) === true
}

/** Enforce `Profile.restrictToCwd` guardrail against `rawPath`; returns violation text or `undefined`. */
export async function checkCwdScope(
  deps: HelmxToolDeps,
  conversationId: number,
  rawPath: string,
  base: string,
  platform: TargetPlatform | undefined,
): Promise<string | undefined> {
  if (!(await isCwdRestricted(deps, conversationId))) return undefined
  return cwdScopeViolationText(rawPath, base, platform)
}

/**
 * Acquire a unified `ExecutionEnv` for `read`/`write`/`edit`/`register_artifact`:
 * - Remote (`nodeId !== 'local'`): enforces `requireRemoteEnv` (`env_fabric_missing`/`node_offline`), never falls back locally;
 * - Local (`nodeId === 'local'`): prefers injected `api.env`, then `envFabric.envFor('local', base)`, else an ephemeral
 *   `LocalHostExecutionEnv` disposed by the returned `dispose()`.
 */
export function acquireNodeFileEnv(
  deps: HelmxToolDeps,
  api: { readonly env?: ExecutionEnv },
  nodeId: string,
  base: string,
  action: FileOpAction,
): { error: string } | AcquiredNodeFileEnv {
  if (nodeId !== 'local') {
    const remote = requireRemoteEnv(deps.envFabric, nodeId, base, action)
    if ('error' in remote) return { error: remote.error }
    return {
      env: api.env ?? remote.env,
      dispose: async () => undefined,
    }
  }
  if (api.env !== undefined) {
    return {
      env: api.env,
      dispose: async () => undefined,
    }
  }
  if (deps.envFabric !== undefined) {
    return {
      env: deps.envFabric.envFor('local', base),
      dispose: async () => undefined,
    }
  }
  const ephemeral = createLocalExecutionEnv({ cwd: base })
  return {
    env: ephemeral,
    dispose: async () => {
      await ephemeral.cleanup(BACKGROUND_CONTEXT).catch(() => undefined)
    },
  }
}
