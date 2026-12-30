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
import type { ScopedExecutionEnv } from '@helmx/envfabric'
import { HelmxError } from '@helmx/protocol'
import type { ExecutionTargetPort } from '../execution-ports.js'

/** An SDK environment may predate a conversation rebind, even with the same cwd. */
export function assertToolEnvTarget(env: ExecutionEnv | undefined, nodeId: string, conversationId: number): void {
  const target = (env as Partial<ScopedExecutionEnv> | undefined)?.target
  if (target === undefined) return
  if (target.nodeId !== nodeId || (target.conversationId !== undefined && target.conversationId !== conversationId)) {
    throw new HelmxError('resource_changed', 'Execution environment no longer matches the conversation target', 409)
  }
}

export function nodeAccessErrorText(error: unknown): string | undefined {
  if (error instanceof HelmxError && ['resource_forbidden', 'resource_changed', 'invalid_resource', 'config_corrupt', 'platform_unavailable'].includes(error.code)) {
    return `${error.code}: ${error.message}`
  }
}

/** File tool action verb (used in guard messages for consistency across file tools). */
export type FileOpAction = 'read' | 'write' | 'edit'

/** Fail fast for known offline targets. The remote environment handles drops after this check,
 * waiting for reconnection while honoring cancellation. */
export function remoteGuardText(env: ExecutionTargetPort, nodeId: string, action: FileOpAction | 'shell'): string | undefined {
  if (nodeId === 'local' || env.isOnline(nodeId)) return undefined
  const reason = action === 'shell'
    ? 'offline or unreachable; cannot run command remotely'
    : `offline; cannot ${action} remote file`
  return `node_offline: node '${nodeId}' is ${reason} (refusing to fall back to local)`
}
