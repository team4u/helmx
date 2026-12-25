/**
 * Narrow runtime execution port (kernel consumer side).
 *
 * The session runtime, tools, spawn and workspace file access consume only this surface; the node control
 * plane (`NodeControlPort`) and the connection registry stay inside `@helmx/envfabric`. The port is satisfied
 * structurally by `EnvFabric.execution` of the fabric created through `KernelRuntimeOptions.execution`, so the
 * kernel imports the execution contract without importing the concrete `createEnvFabric`.
 * Keep an explicit allowlist so new fabric operations do not automatically become kernel ports.
 *
 * `envFor` is short-lived and uncached (gates / unscoped HTTP exec). `envForTarget` shares transport
 * and caches the conversation target but refreshes token, id and secrets per command. Eviction drops
 * the cache entry only, allowing in-flight operations to finish.
 *
 * Local is always online. Remote operations never fall back to Hub disk. `waitForOnline` is cancellable.
 * `getNodeHubUrl` is the registered endpoint for remote child processes. `hubPlatform` is injected,
 * while `nodePlatformOf` can be unknown for unreported or offline nodes and must never be guessed.
 *
 * Tunnels, stdio pipes, path-usage diagnostics and bounded single-RPC tree scans reject offline nodes
 * (409). Pipes also reject draining (503) and unsupported (501) nodes. `withTargetLock` serializes by
 * node and canonical or normalized path. Scoped filesystems stay rooted at the requested target.
 * Git history is read-only except for explicit opt-in `initRepo`.
 */
import type { ExecutionPort } from '@helmx/envfabric'

export interface ExecutionTargetPort extends Pick<ExecutionPort,
  | 'envFor' | 'envForTarget' | 'evictConversation'
  | 'isOnline' | 'waitForOnline' | 'getNodeHubUrl' | 'hubPlatform' | 'nodePlatformOf'
  | 'openTunnel' | 'openPipeProcess' | 'inspectPathUsage' | 'scanTree'
  | 'withTargetLock' | 'scopedFs' | 'readOnlyGitHistory'
> {}
