/**
 * Narrow runtime execution port (kernel consumer side).
 *
 * The session runtime, tools, spawn and workspace file access consume only this surface; the node control
 * plane (`NodeControlPort`) and the connection registry stay inside `@helmx/envfabric`. The port is satisfied
 * structurally by `EnvFabric.execution` of the fabric created through `KernelRuntimeOptions.execution`, so the
 * kernel depends on the mechanism package for the `EnvTarget` / `ScopedExecutionEnv` contracts only and never
 * imports the concrete `createEnvFabric`.
 */
import type { Context } from '@earendil-works/chord/context'
import type { ExecutionEnv } from '@earendil-works/pi-durable/env'
import type { Duplex } from 'node:stream'
import type {
  EnvScanTreeOptions,
  EnvScanTreeResult,
  HelmxHostReadOnlyGitHistoryApi,
  NodePathUsage,
  NodeTunnelTarget,
  OpenPipeProcessInput,
  PipeProcessHandle,
  ScopedFsTarget,
  ScopedNodeFs,
  TargetPathRef,
} from '@helmx/protocol'
import type { EnvTarget, ScopedExecutionEnv } from '@helmx/envfabric'

export interface ExecutionTargetPort {
  /** Unscoped, short-lived execution environment (gates / unscoped HTTP exec); never cached, never falls back to local. */
  envFor(nodeId: string, cwd: string): ExecutionEnv
  /**
   * Conversation-scoped execution environment: per-command env options are composed freshly per conversation
   * (managed token / conversation id / secrets) while transport stays shared; cached per conversation and
   * released through `evictConversation`.
   */
  envForTarget(target: EnvTarget): ScopedExecutionEnv
  /** Whether a remote node is online (`local` is always true). */
  isOnline(nodeId: string): boolean
  /** Wait for a remote node to come online (cancellable); `local` is always true. */
  waitForOnline(nodeId: string, context: Context): Promise<boolean>
  /** Hub URL reported by a node at registration (kept current for remote spawned processes connecting back). */
  getNodeHubUrl(nodeId: string): string | undefined
  /** Hub host platform fact (`process.platform` format), injected by tests / controlled hosts; never fabricated here. */
  hubPlatform(): string
  /**
   * Node platform reported at registration (`undefined` if unreported or offline). Callers use it for
   * target-platform-aware path normalization and treat `undefined` as unknown (never guess).
   */
  nodePlatformOf(nodeId: string): string | undefined
  /** TCP passthrough tunnel to `host:port` on the target node; offline nodes throw `node_offline`, never local fallback. */
  openTunnel(nodeId: string, target: NodeTunnelTarget, signal?: AbortSignal): Promise<Duplex>
  /** Bidirectional stdio pipe process on the target node; offline -> `409`, draining -> `503`, unsupported -> `501`. */
  openPipeProcess(nodeId: string, input: OpenPipeProcessInput, signal?: AbortSignal): Promise<PipeProcessHandle>
  /** Processes occupying a path on the target node (pre-deletion diagnostics); remote scans never fall back to local. */
  inspectPathUsage(nodeId: string, path: string, signal?: AbortSignal): Promise<NodePathUsage>
  /** Single-RPC bounded directory tree snapshot on `nodeId` (0ms `409 node_offline` when offline). */
  scanTree(nodeId: string, rootPath: string, opts?: EnvScanTreeOptions, signal?: AbortSignal): Promise<EnvScanTreeResult>
  /** Cross-node logical resource lock keyed by `(nodeId, canonical-or-normalized-path)`. */
  withTargetLock<T>(target: TargetPathRef, fn: () => Promise<T>, opts?: { signal?: AbortSignal }): Promise<T>
  /** Construct a generic cross-node `ScopedNodeFs` handle rooted at `(nodeId, rootPath)`. */
  scopedFs(target: ScopedFsTarget): ScopedNodeFs
  /** Generic cross-node read-only Git history inspection + safe opt-in `initRepo`. */
  readonly readOnlyGitHistory: HelmxHostReadOnlyGitHistoryApi
  /** Drop cached conversation targets (entries only; in-flight commands keep their references and finish). */
  evictConversation(conversationId: number): void
}
