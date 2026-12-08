/**
 * Conversation target resolution & unified node file-tool substrate acquisition
 * (shared by `read`/`write`/`edit`/`register_artifact`).
 *
 * - Resolves `(nodeId, cwd, platform, agent)` for the conversation without polluting remote Windows/POSIX
 *   paths with Hub host rules;
 * - Checks `Profile.restrictToCwd` consistently via `isCwdRestricted` / `checkCwdScope`;
 * - Acquires a single `ExecutionEnv` via `acquireNodeFileEnv` (explicit remote pre-guard, never falling
 *   back to Hub disk; the env is always owned by the SDK api or the execution port, so there is nothing
 *   to release here — readers / locks / queues opened against it clean up at their own call sites).
 */
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context'
import type { JsonValue } from '@earendil-works/chord/json'
import type { ToolExecutionResult } from '@earendil-works/pi-durable'
import type { ExecutionEnv } from '@earendil-works/pi-durable/env'
import { isAbsoluteTargetPath, type TargetPlatform } from '@helmx/protocol'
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
 * Acquire a unified `ExecutionEnv` for `read`/`write`/`edit`/`register_artifact` (no ownership: the returned
 * env is the SDK-injected `api.env` or a port-owned env, so callers never dispose it):
 * - Remote (`nodeId !== 'local'`): enforces `requireRemoteEnv` (`node_offline`), never falls back locally;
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
  if (nodeId !== 'local') {
    const remote = requireRemoteEnv(deps.envFabric, nodeId, base, action)
    if ('error' in remote) return { error: remote.error }
    return { env: api.env ?? remote.env }
  }
  if (api.env !== undefined) return { env: api.env }
  return { env: deps.envFabric.envFor('local', base) }
}

/** Uniform error `ToolExecutionResult` envelope shared across kernel built-in tools. */
export function toolTextError(text: string, details?: JsonValue): ToolExecutionResult {
  return {
    output: [{ type: 'text', text }],
    isError: true,
    ...(details !== undefined ? { details } : {}),
  }
}
