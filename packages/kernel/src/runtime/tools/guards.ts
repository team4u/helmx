/**
 * Pre-flight guards for remote execution (unified helpers): `node_offline` was duplicated across 6 sites in
 * `runShell` and `read`/`write`/`edit`/`register_artifact`. Consolidated here into message families + guard
 * helpers so explicit failures (never falling back silently to local) share one source.
 *
 * The execution substrate is a required `ExecutionTargetPort` on the tool deps (the kernel injects the fabric's
 * `execution` port), so "missing fabric" is not a runtime state; the only remote pre-guard is node reachability.
 *
 * Both message families differ intentionally:
 * - Shell family (`runShell` / `bash` / `runGate`): command execution wording;
 * - File family (`read`/`write`/`edit`/`register_artifact`): action-parameterized (`read`/`write`/`edit`);
 *   both families are asserted verbatim by the tool tests, so their wording is part of the tool result surface.
 */
import type { ExecutionEnv } from '@earendil-works/pi-durable/env'
import type { ExecutionTargetPort } from '../execution-ports.js'

/** File tool action verb (used in guard messages for consistency across file tools). */
export type FileOpAction = 'read' | 'write' | 'edit'

/** Shell family: node offline or unreachable. */
function shellNodeOfflineText(nodeId: string): string {
  return `node_offline: node '${nodeId}' is offline or unreachable; cannot run command remotely (refusing to fall back to local)`
}

/**
 * Remote pre-guard for `runShell`: returns an explicit error message if the node is known offline at invocation
 * time; returns `undefined` to proceed.
 *
 * `isOnline` fails fast only when the node is already known offline; post-check in-flight connection drops during
 * RPC are governed by `RemoteExecutionEnv` (awaits reconnection while honoring context cancellation — see
 * `@helmx/envfabric` `remote-env.ts` offline resilience semantics). These two paths intentionally differ.
 */
export function remoteShellGuardText(envFabric: ExecutionTargetPort, nodeId: string): string | undefined {
  if (!envFabric.isOnline(nodeId)) return shellNodeOfflineText(nodeId)
  return undefined
}

/** File family: node offline (parameterized by action verb). */
function nodeOfflineFileText(nodeId: string, action: FileOpAction): string {
  return `node_offline: node '${nodeId}' is offline; cannot ${action} remote file (refusing to fall back to local)`
}

/**
 * Remote pre-guard for file tools: returns an explicit error message when the node is offline; returns
 * `undefined` to proceed. Never silently falls back to Hub's local disk.
 */
function remoteFileGuardText(
  envFabric: ExecutionTargetPort,
  nodeId: string,
  action: FileOpAction,
): string | undefined {
  if (!envFabric.isOnline(nodeId)) return nodeOfflineFileText(nodeId, action)
  return undefined
}

/**
 * Combined remote guard + substrate lookup (shared by `read`/`write`/`edit`/`register_artifact`):
 * returns explicit error text if the node is offline, else returns the `(nodeId, base)` `ExecutionEnv`.
 * Never silently falls back to local.
 */
export function requireRemoteEnv(
  envFabric: ExecutionTargetPort,
  nodeId: string,
  base: string,
  action: FileOpAction,
): { error: string } | { env: ExecutionEnv } {
  const guard = remoteFileGuardText(envFabric, nodeId, action)
  if (guard !== undefined) return { error: guard }
  return { env: envFabric.envFor(nodeId, base) }
}
