/** Compute node and remote execution environment RPC protocol (Hub <-> BYOM node, WS + birpc). */
import { isJsonObject } from './utils.js'
import type { RequestBody } from './request-schemas.js'
import type { EnvWatchOpen, EnvWatchHandle, EnvWatchEvent } from './env-watch.js'
import type { NodeConnectGuide } from './node-connect.js'
import type { TargetPlatform } from './target-path.js'
import type { ResourceRef } from './resource-contract.js'

export * from './env-watch.js'

export function nodeResource(id: string): ResourceRef {
  return { provider: 'core:nodes', kind: 'node', id }
}

export const DEFAULT_NODE_ID = 'local'
export const ENV_EXEC_MAX_TIMEOUT_MS = 1_800_000
export const NODE_PIPE_FRAME_HEADER_BYTES = 5
export const NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES = 256 * 1024
export const NODE_PIPE_HELLO_MAX_BYTES = 4096

export const NODE_PIPE_FRAME = {
  STDIN: 0x01,
  STDIN_EOF: 0x02,
  STDOUT: 0x03,
  STDERR: 0x04,
  KILL: 0x05,
  EXIT: 0x06,
} as const

export type NodePipeFrameType = (typeof NODE_PIPE_FRAME)[keyof typeof NODE_PIPE_FRAME]
export type NodeInstallMode = 'source' | 'release'
export type NodeAutoUpgradePhase = 'pending' | 'upgrading' | 'failed' | 'source_skipped' | 'unknown_mode' | 'not_supported'
export type HubEndpointKind = 'lan' | 'vpn' | 'public' | 'hostname' | 'ipv6' | 'virtual' | 'loopback'
export type RpcFileKind = 'file' | 'directory' | 'symlink'
export type NodeUpgradeErrorCode = 'source_mode' | 'cooldown'

export type RpcFileErrorCode =
  | 'aborted' | 'not_found' | 'permission_denied' | 'not_directory'
  | 'is_directory' | 'invalid' | 'not_supported' | 'unknown'

export type RpcExecutionErrorCode =
  | 'aborted' | 'node_draining' | 'timeout' | 'shell_unavailable'
  | 'spawn_error' | 'callback_error' | 'unknown'

export type NodeTunnelErrorCode =
  | 'aborted' | 'node_draining' | 'connect_failed' | 'not_found'
  | 'permission_denied' | 'timeout' | 'invalid' | 'unknown'

export type NodePipeErrorCode =
  | 'aborted' | 'node_draining' | 'spawn_error' | 'permission_denied'
  | 'timeout' | 'invalid' | 'not_supported' | 'unknown'

export interface NodeHealthSnapshot {
  collectedAt: number
  uptimeSec: number
  loadAvg: [number, number, number]
  memFreeBytes: number
  memTotalBytes: number
  diskFreeBytes?: number
  diskTotalBytes?: number
}

export interface NodeRpcRange {
  readonly min: number
  readonly max: number
}

/** Package SemVer is deployment metadata. Neither wire version is inferred from it. */
export const NODE_RPC_OFFER = Object.freeze({
  rpcRange: Object.freeze({ min: 1, max: 1 }),
  upgradeRange: Object.freeze({ min: 1, max: 1 }),
  capabilities: Object.freeze({ upgrades: true, pipeProcess: true, envScanTree: true, envWatch: true, tunnel: true, pathUsage: true }),
})

export type NodeCapabilities = { readonly [K in keyof typeof NODE_RPC_OFFER.capabilities]: boolean }
export interface NodeRpcOffer {
  readonly rpcRange: NodeRpcRange
  readonly upgradeRange: NodeRpcRange | null
  readonly capabilities: NodeCapabilities
}

export interface NodeProtocol {
  readonly rpcVersion: number | null
  readonly upgradeVersion: number | null
  readonly capabilities: NodeCapabilities
}

export interface NodeUpgradeProbe {
  version: number
  nonce: string
}

export const MANUAL_NODE_UPGRADE = 'Upgrade @helmx/node manually on the remote host and restart helmx-node.'

export function isNodeRpcRange(value: unknown): value is NodeRpcRange {
  return isJsonObject(value) && typeof value.min === 'number' && Number.isSafeInteger(value.min) && value.min > 0 &&
    typeof value.max === 'number' && Number.isSafeInteger(value.max) && value.max >= value.min
}

export function commonNodeRpcVersion(a: NodeRpcRange, b: NodeRpcRange): number | null {
  const max = Math.min(a.max, b.max)
  return max >= Math.max(a.min, b.min) ? max : null
}

const capabilityKeys = Object.keys(NODE_RPC_OFFER.capabilities) as (keyof NodeCapabilities)[]
export function isNodeCapabilities(value: unknown): value is NodeCapabilities {
  return isJsonObject(value) && capabilityKeys.every(key => typeof value[key] === 'boolean')
}

/** The upgrade intersection remains provisional until the peer answers the per-socket probe. */
export function negotiateNodeProtocol(peer: NodeRpcOffer, local: NodeRpcOffer = NODE_RPC_OFFER): NodeProtocol {
  const rpcVersion = commonNodeRpcVersion(peer.rpcRange, local.rpcRange)
  const upgradeVersion = peer.capabilities.upgrades && local.capabilities.upgrades && peer.upgradeRange && local.upgradeRange
    ? commonNodeRpcVersion(peer.upgradeRange, local.upgradeRange) : null
  const capabilities = Object.fromEntries(capabilityKeys.map(key => [key, key === 'upgrades'
    ? upgradeVersion !== null : rpcVersion !== null && peer.capabilities[key] && local.capabilities[key]])) as NodeCapabilities
  return Object.freeze({ rpcVersion, upgradeVersion, capabilities: Object.freeze(capabilities) })
}

export function isNodeProtocol(value: unknown, offer: NodeRpcOffer, probedVersion: number | null): value is NodeProtocol {
  if (!isJsonObject(value)) return false
  const { rpcVersion, upgradeVersion, capabilities } = value
  const within = (v: unknown, range: NodeRpcRange | null) => v === null || (range !== null && typeof v === 'number' && Number.isSafeInteger(v) && v >= range.min && v <= range.max)
  return within(rpcVersion, offer.rpcRange) && within(upgradeVersion, offer.upgradeRange) &&
    (upgradeVersion === null || upgradeVersion === probedVersion) && isNodeCapabilities(capabilities) &&
    capabilities.upgrades === (upgradeVersion !== null) && capabilityKeys.every(key => !capabilities[key] ||
      (offer.capabilities[key] && (key === 'upgrades' || rpcVersion !== null)))
}

export function nodeProtocolDiagnostic(protocol: NodeProtocol): string | undefined {
  if (protocol.rpcVersion === null) return `No common business RPC version. ${protocol.upgradeVersion === null ? MANUAL_NODE_UPGRADE : 'Only the verified upgrade channel is available.'}`
  if (protocol.upgradeVersion === null) return `No verified upgrade channel. ${MANUAL_NODE_UPGRADE}`
  return undefined
}

export function nodeRpcAllowed(protocol: NodeProtocol, method: string): boolean {
  if (typeof method !== 'string') return false
  if (method === 'nodeCheckUpgrade' || method === 'nodeUpgrade') return protocol.upgradeVersion !== null
  if (protocol.rpcVersion === null) return false
  switch (method) {
    case 'nodeTunnelOpen': case 'nodeTunnelAbort': return protocol.capabilities.tunnel
    case 'nodePipeOpen': case 'nodePipeAbort': return protocol.capabilities.pipeProcess
    case 'envWatchOpen': case 'envWatchStop': return protocol.capabilities.envWatch
    case 'envScanTree': return protocol.capabilities.envScanTree
    case 'envPathUsage': return protocol.capabilities.pathUsage
    default: return method.startsWith('env')
  }
}

export interface NodeAutoUpgradeStatus {
  status: NodeAutoUpgradePhase
  targetVersion: string
  attempts: number
  updatedAt: number
  nextRetryAt?: number
  exhausted?: boolean
  reason?: string
}

export interface HubAccessEndpoint {
  url: string
  host: string
  kind: HubEndpointKind
  interface?: string
}

export interface HubAccessInfo {
  listenHost: string
  listenPort: number
  wildcard: boolean
  loopbackOnly: boolean
  endpoints: HubAccessEndpoint[]
}

export interface NodeInfo {
  id: string
  kind: 'local' | 'byom'
  online: boolean
  protocol?: NodeProtocol
  protocolDiagnostic?: string
  hostname?: string
  platform?: string
  version?: string
  installMode?: NodeInstallMode
  connectedAt?: number
  lastSeenAt?: number
  hubUrl?: string
  hubAccess?: HubAccessInfo
  health?: NodeHealthSnapshot
  autoUpgrade?: NodeAutoUpgradeStatus
}

export interface NodeBlockedRelease {
  version: string
  reason: string
  at: string
}

export interface NodeUpgradeCheckInput {
  registryUrl?: string
}

export interface NodeUpgradeCheckResult {
  currentVersion: string
  latestVersion: string
  updateAvailable: boolean
  blocked?: NodeBlockedRelease
}

export interface NodeUpgradeInput extends RequestBody<'nodeUpgrade'> {}

export interface NodeUpgradeRpcInput extends NodeUpgradeInput {
  attemptId?: string
}

export interface NodeUpgradeResult {
  ok: boolean
  previousVersion: string
  targetVersion: string
  upgraded: boolean
  pid?: number
}

export interface NodeIssuedToken {
  nodeId: string
  token: string
  createdAt: number
  hubAccess?: HubAccessInfo
  connectGuide?: NodeConnectGuide
}

export interface NodeConnectInput {
  hubUrl: string
  token: string
}

export interface NodeRegisterInput extends NodeRpcOffer {
  nodeId: string
  token: string
  hostname: string
  platform: string
  version?: string
  installMode?: NodeInstallMode
  upgradeAttemptId?: string
  pendingActivation?: true
  hubUrl?: string
  health?: NodeHealthSnapshot
}

export interface NodeUpgradeCommit {
  attemptId: string
  version: string
  previousVersion: string
  pid: number
}

export interface NodeHeartbeatInput {
  health?: NodeHealthSnapshot
  upgradeCommit?: NodeUpgradeCommit
}

export type NodeRegisterResult =
  | { ok: true; heartbeatMs: number; protocol: NodeProtocol; reason?: never }
  | { ok: false; heartbeatMs: 0; reason: string }

export interface EnvExecRequest {
  command: string | string[]
  nodeId?: string
  cwd?: string
  conversationId?: number
  env?: Record<string, string>
  timeoutMs?: number
  stream?: boolean
}

export interface EnvExecResponse {
  ok: boolean
  exitCode: number | null
  output: string
  timedOut: boolean
}

export type EnvExecStreamFrame =
  | { type: 'output'; stream: 'stdout' | 'stderr'; text: string }
  | { type: 'exit'; ok: boolean; exitCode: number | null; timedOut: boolean }
  | { type: 'error'; error: { code: string; message: string; details?: unknown } }

export interface RpcLineScan {
  newlines: number
  start: number
  end: number
  firstLineEnd: number
  lastLineStart: number
  selectedBytes: number
  firstLineBytes: number
}

export interface RpcEnvError {
  code: RpcFileErrorCode | RpcExecutionErrorCode | NodeTunnelErrorCode | NodePipeErrorCode | NodeUpgradeErrorCode
  message: string
  spillPath?: string
  retryAfterMs?: number
}

export type RpcResult<T> = { ok: true; value: T } | { ok: false; error: RpcEnvError }

export interface RpcFileInfo {
  name: string
  path: string
  kind: RpcFileKind
  size: number
  mtimeMs: number
}

export interface EnvScanTreeOptions {
  ignoreDirs?: string[]
  ignoreHidden?: boolean
  extensions?: string[]
  includeDirs?: boolean
  maxEntries?: number
}

export interface EnvScanTreeRequest extends EnvScanTreeOptions {
  path: string
}

export interface EnvScanTreeEntry {
  relPath: string
  size: number
  mtimeMs: number
}

export interface EnvScanTreeResult {
  entries: EnvScanTreeEntry[]
  dirs?: string[]
  truncated: boolean
}

export interface NodePathUsageProcess {
  pid: number
  name?: string
  source: 'cwd' | 'fd'
  path: string
}

/** Pre-deletion node process occupancy snapshot (`complete=false` must fail closed). */
export interface NodePathUsage {
  path: string
  processes: NodePathUsageProcess[]
  matchedTotal: number
  processesTruncated: boolean
  complete: boolean
  unobservable: number
  diagnostics: string[]
}

export interface RpcTextLine {
  text: string
  terminated: boolean
}

export interface RpcReaderHandle {
  readerId: string
}

export interface EnvExecOutputEvent {
  execId: string
  text: string
  stream: 'stdout' | 'stderr'
  skipped?: { bytes: number; newlines: number; endsWithNewline: boolean }
}

export interface EnvExecSpillOptions {
  afterBytes: number
  afterLines: number
}

export interface EnvExecWindowOptions {
  maxBytes: number
  maxLines: number
  minIntervalMs: number
  bytesPerSecond: number
}

export interface EnvExecInput {
  execId: string
  command: string | readonly string[]
  cwd?: string
  env?: Record<string, string>
  inheritEnv?: boolean
  timeout?: number
  spill?: EnvExecSpillOptions
  window?: EnvExecWindowOptions
}

export interface EnvExecOk {
  exitCode: number
  spillPath?: string
}

export interface NodeTcpTunnelTarget {
  host?: string
  port: number
}

export type NodeTunnelTarget = NodeTcpTunnelTarget

export interface NodeTunnelOpenBase {
  tunnelId: string
  timeoutMs?: number
}

export type NodeTunnelOpenInput = NodeTunnelOpenBase & NodeTunnelTarget

export interface NodeTunnelHello {
  tunnelId: string
  nodeId: string
  token: string
}

export type NodeTunnelControl =
  | { type: 'ok' }
  | { type: 'error'; code: NodeTunnelErrorCode; message: string }

export interface PipeProcessExit {
  exitCode: number | null
  signal: string | null
}

export interface OpenPipeProcessInput {
  command: string
  args?: readonly string[]
  cwd: string
  env?: Record<string, string>
  unsetEnv?: readonly string[]
  detached?: boolean
  detachable?: boolean
  timeoutMs?: number
}

export interface NodePipeOpenInput extends OpenPipeProcessInput {
  pipeId: string
}

export interface NodePipeHello {
  pipeId: string
  nodeId: string
  token: string
}

export type NodePipeControl =
  | { type: 'ok' }
  | { type: 'error'; code: NodePipeErrorCode; message: string }

export interface NodePipeKillPayload {
  signal?: string
}

export interface NodePipeExitPayload {
  exitCode: number | null
  signal: string | null
  spawnError?: string
}

export interface ScopedFileReadOptions {
  withinDir: string
  maxBytes: number
  requireCanonicalRoot?: boolean
  rejectSymlinks?: boolean
  rejectBinary?: boolean
}

export type BoundedReadFailure =
  | { stage: 'canonical' | 'open' | 'info' | 'read' | 'after_info'; code: string; message: string }
  | { stage: 'outside_dir' }
  | { stage: 'not_regular_file'; fileKind: string }
  | { stage: 'size_exceeded'; size: number; maxBytes: number }
  | { stage: 'binary_file'; size: number }
  | { stage: 'read_exceeded'; bytesRead: number; maxBytes: number }
  | { stage: 'file_changed'; beforeSize: number; afterSize: number; beforeMtime: number; afterMtime: number }
  | { stage: 'size_mismatch'; bytesRead: number; stableSize: number }

export type BoundedFileReadResult =
  | { kind: 'absent' }
  | { kind: 'refused'; failure: BoundedReadFailure }
  | { kind: 'content'; text: string }

type PathCwd = { path: string; cwd?: string }
export type FileCasResult = { written: true } | { written: false; actualSha256: string | null }
type WriteInput = { path: string; content: string; encoding?: 'utf8' | 'base64'; cwd?: string }
type ReaderId = { readerId: string }
type Rpc<T> = Promise<RpcResult<T>>

/** Remote function set implemented by `@helmx/node` and called by `@helmx/kernel`. */
export interface NodeEnvRpcFunctions {
  envAbsolutePath(input: PathCwd): Rpc<string>
  envJoinPath(input: { parts: string[]; cwd?: string }): Rpc<string>
  envReadTextFile(input: PathCwd): Rpc<string>
  envReadScopedFile(input: ScopedFileReadOptions & { path: string }): Rpc<BoundedFileReadResult>
  envReadTextLines(input: PathCwd & { maxLines?: number }): Rpc<string[]>
  envReadBinaryFile(input: PathCwd): Rpc<{ base64: string }>
  envWriteFile(input: WriteInput): Rpc<null>
  envWriteFileCas(input: WriteInput & { expectedSha256: string }): Rpc<FileCasResult>
  envAppendFile(input: WriteInput): Rpc<null>
  envFlushFile(input: PathCwd): Rpc<null>
  envFlushDir(input: PathCwd): Rpc<null>
  envTruncateFile(input: PathCwd & { size: number }): Rpc<null>
  envRenameFile(input: { sourcePath: string; destinationPath: string; cwd?: string }): Rpc<null>
  envFileInfo(input: PathCwd): Rpc<RpcFileInfo>
  envListDir(input: PathCwd): Rpc<RpcFileInfo[]>
  envListFiles(input: PathCwd): Rpc<{ entries: { path: string; kind: RpcFileKind }[]; truncated: boolean }>
  envWatchOpen?(input: EnvWatchOpen): Rpc<EnvWatchHandle>
  envWatchStop?(input: { watchId: string }): Rpc<null>
  envScanTree(input: EnvScanTreeRequest): Rpc<EnvScanTreeResult>
  envCanonicalPath(input: PathCwd): Rpc<string>
  envExists(input: PathCwd): Rpc<boolean>
  envPathUsage?(input: { path: string }): Rpc<NodePathUsage>
  envCreateDir(input: PathCwd & { recursive?: boolean }): Rpc<null>
  envRemove(input: PathCwd & { recursive?: boolean; force?: boolean }): Rpc<null>
  envCreateTempDir(input: { prefix?: string; cwd?: string }): Rpc<string>
  envCreateTempFile(input: { prefix?: string; suffix?: string; cwd?: string }): Rpc<string>
  envOpenTextLineReader(input: PathCwd): Rpc<RpcReaderHandle>
  envTextReaderRead(input: ReaderId): Rpc<RpcTextLine | null>
  envTextReaderClose(input: ReaderId): Rpc<null>
  envOpenBinaryReader(input: PathCwd & { noFollow?: boolean }): Rpc<RpcReaderHandle>
  envBinaryReaderInfo(input: ReaderId): Rpc<RpcFileInfo>
  envBinaryReaderRead(input: ReaderId & { offset: number; length: number }): Rpc<{ base64: string; byteLength: number }>
  envBinaryReaderScanLines(input: ReaderId & { startLine: number; endLine?: number }): Rpc<RpcLineScan>
  envBinaryReaderClose(input: ReaderId): Rpc<null>
  envOpenDirReader(input: PathCwd): Rpc<RpcReaderHandle>
  envDirReaderNext(input: ReaderId & { maxEntries: number }): Rpc<{ entries: RpcFileInfo[]; done: boolean }>
  envDirReaderClose(input: ReaderId): Rpc<null>
  envExec(input: EnvExecInput): Rpc<EnvExecOk>
  envAbortExec(execId: string): Promise<void>
  envCleanup(cwd?: string): Promise<void>
  nodeProbeUpgrade?(input: NodeUpgradeProbe): Promise<NodeUpgradeProbe>
  nodeCheckUpgrade?(input: NodeUpgradeCheckInput): Rpc<NodeUpgradeCheckResult>
  nodeUpgrade?(input: NodeUpgradeRpcInput): Rpc<NodeUpgradeResult>
  nodeTunnelOpen?(input: NodeTunnelOpenInput): Rpc<null>
  nodeTunnelAbort?(tunnelId: string): Promise<void>
  nodePipeOpen?(input: NodePipeOpenInput): Rpc<null>
  nodePipeAbort?(pipeId: string): Promise<void>
}

/** Streaming event callbacks implemented on the Hub side and called by the node. */
export interface HubEnvStreamFunctions {
  onEnvWatchEvent?(event: EnvWatchEvent): void
  onEnvExecOutput(event: EnvExecOutputEvent): void
}

export interface NodeDirectoryEntry {
  name: string
  path: string
  kind?: 'directory' | 'file'
  isSymlink?: boolean
}

export interface NodeDirectoryListing {
  nodeId: string
  platform?: TargetPlatform
  path: string
  parent: string | null
  home?: string
  entries: NodeDirectoryEntry[]
  truncated: boolean
}
