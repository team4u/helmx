/**
 * Public exports of `@helmx/envfabric`: cross-platform node connection pool and execution environment
 * orchestration. Pure mechanism — depends only on the `@helmx/protocol` / `@helmx/env-io` contracts and
 * never on the kernel runtime or the composition root (the kernel consumes `EnvFabric`, the Hub wires it).
 *
 * `local` always runs in-process via `NodeExecutionEnv`; remote targets invoke the node daemon's
 * `NodeEnvRpcFunctions` over `/ws/node` WS+birpc and never fall back silently to local.
 */

export { createEnvFabric } from './fabric.js'
export type { EnvFabric, ExecutionPort, NodeControlPort, NodeGatewayHandle, NodeUpgradeCallOutcome } from './fabric.js'
export type { EnvOptionsComposer } from './env-types.js'
export { createScopedExecutionEnv, composeExecutionEnv, MANAGED_EXEC_ENV_VARS } from './scoped-env.js'
export type { EnvTarget, ScopedExecutionEnv } from './scoped-env.js'
export { createLocalExecutionEnv } from './local-host-env.js'
export { envWithFileMutationQueue, localWithFileMutationQueue } from './file-mutation-queue.js'
export { NodeRegistry, tokenAuthenticator, sha256hex, sanitizeNodeHealth, normalizeTunnelTarget, HelmxUpgradeBusyError, HelmxUpgradeTimeoutError, HelmxUpgradeCancelledError } from './registry.js'
export type { NodeRegistryOptions, NodeConnection, NodeMetadata, RegisterOutcome, HubConnectionLocal, NodeSideFunctions, NormalizedTunnelTarget, UpgradeWaiterHandle } from './registry.js'
export { RemoteExecutionEnv } from './remote-env.js'
export type { NodeRpcResolver, RemoteExecutionEnvOptions } from './remote-env.js'
export { ExecOutputHub } from './exec-output.js'
export { attachNodeWsGateway, NodeTransportClosedError } from './ws-gateway.js'
export type { NodeWsGateway, NodeWsGatewayOptions } from './ws-gateway.js'
export { attachNodeTunnelGateway } from './ws-tunnel-gateway.js'
export type { NodeTunnelGateway, NodeTunnelGatewayOptions } from './ws-tunnel-gateway.js'
export { attachNodePipeGateway } from './ws-pipe-gateway.js'
export type { NodePipeGateway, NodePipeGatewayOptions } from './ws-pipe-gateway.js'
export { PipeFrameDecoder, encodePipeFrame, encodePipeFramesChunked, isValidPipeFrameType } from './pipe-framing.js'
export type { DecodedPipeFrame } from './pipe-framing.js'
export { normalizeOpenPipeProcessInput, openLocalPipeProcess } from './local-pipe.js'
export type { NormalizedOpenPipeProcessInput, OpenLocalPipeOptions } from './local-pipe.js'
export { createRemotePipeHandle } from './remote-pipe.js'
export type { CreateRemotePipeHandleOptions } from './remote-pipe.js'
export { NodeForwardService } from './forward.js'
export type { NodeForwardInput, NodeForwardSession, NodeForwardEvent } from './forward.js'
export { scanNodeTree } from './scan-tree.js'
export type { ScanNodeTreeDeps } from './scan-tree.js'
export { createScopedNodeFs, createTargetLock } from './scoped-fs.js'
export type { ScopedFsHostDeps, TargetLockFn, TargetLockHostDeps } from './scoped-fs.js'
export { createReadOnlyGitHistory } from './readonly-git.js'
export type { ReadOnlyGitHistoryHostDeps } from './readonly-git.js'
