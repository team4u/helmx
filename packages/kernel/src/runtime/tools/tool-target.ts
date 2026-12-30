/**
 * Conversation target resolution & unified node file-tool substrate acquisition
 * (shared by `read`/`write`/`edit`/`register_artifact`).
 *
 * - Resolves `(nodeId, cwd, platform, agent)` for the conversation without polluting remote Windows/POSIX
 *   paths with Hub host rules;
 * - Checks `Profile.restrictToCwd` consistently via `fileAccess`;
 * - Acquires a single `ExecutionEnv` via `acquireNodeFileEnv` (explicit remote pre-guard, never falling
 *   back to Hub disk; the env is always owned by the SDK api or the execution port, so there is nothing
 *   to release here — readers / locks / queues opened against it clean up at their own call sites).
 */
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context'
import type { JsonValue } from '@earendil-works/chord/json'
import type { ToolExecutionApi, ToolExecutionResult } from '@earendil-works/pi-durable'
import type { ExecutionEnv } from '@earendil-works/pi-durable/env'
import { isAbsoluteTargetPath, type TargetPlatform } from '@helmx/protocol'
import { targetPlatformForNode } from '../target-platform.js'
import { throwIfToolAborted, type HelmxToolDeps } from '../tool-deps.js'
import { cwdScopeViolationText } from './cwd-scope.js'
import { assertToolEnvTarget, remoteGuardText, type FileOpAction } from './guards.js'
import { resolveTargetPath } from './target-path.js'

/** Resolve the conversation using the SDK context so cancellation and trace values propagate. */
export async function resolveToolTarget(
  deps: HelmxToolDeps, api: Pick<ToolExecutionApi, 'agent' | 'conversationId'>, context: Context = BACKGROUND_CONTEXT,
) {
  const agent = await api.agent(context)
  const base = agent.cwd ?? deps.defaultCwd
  if (!isAbsoluteTargetPath(base)) {
    return { error: `Conversation cwd is not an absolute path (${base}); file operation rejected` } as const
  }
  const nodeId = deps.nodeIdOf?.(api.conversationId) ?? 'local'
  const platformInfo = targetPlatformForNode(deps.envFabric, nodeId)
  return {
    nodeId,
    base,
    platform: platformInfo.known ? platformInfo.platform : undefined,
    agent,
  }
}

/** Keep the verb-specific precedence: invalid read paths fail before profile lookup,
 * while writes check the profile and remote availability before reporting an invalid path. */
export async function fileAccess(
  deps: HelmxToolDeps, api: { conversationId: number; readonly env?: ExecutionEnv },
  target: { nodeId: string; base: string; platform?: TargetPlatform }, raw: string, action: FileOpAction, signal?: AbortSignal,
) {
  const { nodeId, base, platform } = target
  const path = resolveTargetPath(raw, base, platform)
  if (!path.ok && action === 'read') return { error: `invalid_path: ${path.reason}` }
  const restricted = await deps.restrictToCwdOf?.(api.conversationId) === true
  if (restricted && path.ok) {
    const error = cwdScopeViolationText(raw, base, platform, { resolved: path })
    if (error) return { error }
  }
  deps.assertNodeAccess(nodeId, action === 'read' ? 'read' : 'write', api.conversationId)
  const acquired = acquireNodeFileEnv(deps, api, nodeId, base, action)
  if ('error' in acquired) {
    throwIfToolAborted(signal)
    return acquired
  }
  if (!path.ok) return { error: `invalid_path: ${path.reason}` }
  assertToolEnvTarget(acquired.env, nodeId, api.conversationId)
  return { env: acquired.env, path, restricted }
}

/**
 * Acquire a unified `ExecutionEnv` for `read`/`write`/`edit`/`register_artifact` (no ownership: the returned
 * env is the SDK-injected `api.env` or a port-owned env, so callers never dispose it):
 * - Remote (`nodeId !== 'local'`): enforces `remoteGuardText` (`node_offline`), never falls back locally;
 * - Local (`nodeId === 'local'`): prefers injected `api.env`, then the execution port's `envFor('local', base)`
 *   (the substrate is always injected; no ephemeral fallback).
 */
export function acquireNodeFileEnv(
  deps: HelmxToolDeps,
  api: { readonly env?: ExecutionEnv },
  nodeId: string,
  base: string,
  action: FileOpAction,
): { error: string } | { env: ExecutionEnv } {
  if (nodeId === 'local') return { env: api.env ?? deps.envFabric.envFor(nodeId, base) }
  const error = remoteGuardText(deps.envFabric, nodeId, action)
  if (error) return { error }
  const env = deps.envFabric.envFor(nodeId, base)
  return { env: api.env ?? env }
}

/** Uniform error `ToolExecutionResult` envelope shared across kernel built-in tools. */
export function toolTextError(text: string, details?: JsonValue): ToolExecutionResult {
  return {
    output: [{ type: 'text', text }],
    isError: true,
    ...(details !== undefined ? { details } : {}),
  }
}
