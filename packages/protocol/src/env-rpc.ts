/**
 * Cross-platform compute node and remote execution environment RPC protocol (Hub ↔ BYOM node, WS + birpc).
 *
 * Aligned with `@earendil-works/pi-durable/env`'s `ExecutionEnv` (FileSystem + Shell);
 * binary content is always base64; errors are returned as the `RpcEnvError` structure
 * instead of being thrown.
 */
import type { NodeConnectGuide } from './node-connect.js'
import type { TargetPlatform } from './target-path.js'

/** Default local compute node ID (in-process with the Hub, zero network overhead). */
export const DEFAULT_NODE_ID = 'local'

/** Lightweight node health snapshot (collected by the node via Node.js native os + fs.statfs and piggybacked on register/heartbeat). */
export interface NodeHealthSnapshot {
  /** Collection timestamp (milliseconds). */
  collectedAt: number
  /** System uptime (seconds, os.uptime()). */
  uptimeSec: number
  /** 1 / 5 / 15 minute load averages (os.loadavg(); [0, 0, 0] on Windows). */
  loadAvg: [number, number, number]
  /** Free and total physical memory (bytes, os.freemem() / os.totalmem()). */
  memFreeBytes: number
  memTotalBytes: number
  /** Free and total disk space of the mount point holding the node's default directory (bytes, fs.promises.statfs). */
  diskFreeBytes?: number
  diskTotalBytes?: number
}

/** Runtime install mode of `@helmx/node` (`source` = repo/link checkout, `release` = published npm artifact). */
export type NodeInstallMode = 'source' | 'release'

/**
 * Capabilities a node daemon declares at registration (handshake metadata). This is the Hub's only reliable
 * capability source: the node RPC proxy answers every property with a callable, so "method exists" can never be
 * inferred from the proxy itself. A daemon that does not declare a capability does not have it (older daemons).
 */
export interface NodeCapabilities {
  /** Daemon mounts both upgrade RPCs (`nodeCheckUpgrade` and `nodeUpgrade`). */
  upgrades: boolean
  /** Daemon supports cross-node bidirectional pipe processes (`nodePipeOpen` / `/ws/node-pipe`). */
  pipeProcess?: boolean
  /** Daemon supports single-RPC bounded directory tree snapshots (`envScanTree`). */
  envScanTree?: boolean
}

/**
 * Compile-time strict capability declaration emitted by a current-generation `@helmx/node` daemon:
 * every capability flag in `NodeCapabilities` is required so new capabilities cannot be silently omitted
 * by production daemon code, while `NodeRegisterInput.capabilities` keeps newer flags optional on the
 * wire reception side so Hub treats older daemons' omissions as undeclared (pre-RPC `501`).
 */
export type DaemonNodeCapabilities = Readonly<Required<NodeCapabilities>>

/** Hub-side automatic node version-follow state exposed on `NodeInfo` and `node.changed` for observability. */
export type NodeAutoUpgradePhase =
  | 'pending'
  | 'upgrading'
  | 'failed'
  | 'source_skipped'
  | 'unknown_mode'
  | 'not_supported'

/** Hub-side automatic node upgrade status snapshot (optional on `NodeInfo` for backward compatibility). */
export interface NodeAutoUpgradeStatus {
  status: NodeAutoUpgradePhase
  targetVersion: string
  attempts: number
  updatedAt: number
  /** Next scheduled retry timestamp (ms since epoch) while pending/failed backoff is armed. */
  nextRetryAt?: number
  /** True when automatic retries are exhausted for this target version and Hub stopped automatic retries. */
  exhausted?: boolean
  /** Diagnostic summary (busy workload reason, source_mode/unknown_mode notice, or last failure message). */
  reason?: string
}

/** Reachability classification for a Hub endpoint exposed to remote nodes. */
export type HubEndpointKind =
  | 'lan'
  | 'vpn'
  | 'public'
  | 'hostname'
  | 'ipv6'
  | 'virtual'
  | 'loopback'

/** Single candidate Hub URL derived from the Hub listener and host network configuration. */
export interface HubAccessEndpoint {
  /** Complete reachable HTTP URL (e.g. `http://192.168.1.10:3202`, `http://dev-box.local:3202`, `http://[fd00::1]:3202`). */
  url: string
  /** Bare host portion (IPv4, unbracketed IPv6, or hostname). */
  host: string
  /** Classification used for UI ordering, grouping, and labeling. */
  kind: HubEndpointKind
  /** OS network interface name when derived from a NIC (e.g. `en0`, `eth0`, `tailscale0`, `docker0`). */
  interface?: string
}

/** Hub listener and reachable address summary (populated on the `local` NodeInfo and `POST /api/nodes/issue`). */
export interface HubAccessInfo {
  /** Configured bind host (e.g. `0.0.0.0`, `::`, `192.168.1.10`, `dev-box.local`, `127.0.0.1`). */
  listenHost: string
  /** Actual bound TCP port. */
  listenPort: number
  /** True when bound to a wildcard address (`0.0.0.0` or `::`). */
  wildcard: boolean
  /** True when bound strictly to a loopback address (`127.0.0.1`, `::1`, or `localhost`). */
  loopbackOnly: boolean
  /** Sorted, deduplicated candidate Hub URLs derived from the real socket binding + host NICs + OS hostname. */
  endpoints: HubAccessEndpoint[]
}

/** Node summary (`GET /api/nodes` and SSE `snapshot.nodes` / `node.changed`). */
export interface NodeInfo {
  id: string
  kind: 'local' | 'byom'
  online: boolean
  hostname?: string
  platform?: string
  /** Software version currently running on the node (e.g. `0.1.0`). */
  version?: string
  /** Runtime install mode reported by the node (`source` | `release`); omitted for older daemons or offline nodes. */
  installMode?: NodeInstallMode
  connectedAt?: number
  lastSeenAt?: number
  /** The real reachable address the node used to connect to the Hub (for remote managed processes to dial back). */
  hubUrl?: string
  /** Hub listener and reachable address summary (populated on the `local` node only). */
  hubAccess?: HubAccessInfo
  /** Node health snapshot piggybacked on the latest register or heartbeat. */
  health?: NodeHealthSnapshot
  /** Hub-side automatic version-follow state when an auto-upgrade is pending, running, failed, or terminally skipped. */
  autoUpgrade?: NodeAutoUpgradeStatus
}

/** Node canary upgrade failure isolation record (`<dataDir>/update-blocked.json`). */
export interface NodeBlockedRelease {
  version: string
  reason: string
  at: string
}

/** Input of `GET /api/nodes/:id/upgrade/check` and `nodeCheckUpgrade`. */
export interface NodeUpgradeCheckInput {
  registryUrl?: string
}

/** Response body of `GET /api/nodes/:id/upgrade/check`. */
export interface NodeUpgradeCheckResult {
  currentVersion: string
  latestVersion: string
  updateAvailable: boolean
  blocked?: NodeBlockedRelease
}

/** Input of `POST /api/nodes/:id/upgrade` and `nodeUpgrade`. */
export interface NodeUpgradeInput {
  targetVersion?: string
  registryUrl?: string
  force?: boolean
}

/** `nodeUpgrade` RPC input: adds the server-generated upgrade attempt ID on top of the HTTP input. */
export interface NodeUpgradeRpcInput extends NodeUpgradeInput {
  /** Random upgrade attempt identifier generated by the server; candidate registration and heartbeat commit reconcile against it. */
  attemptId?: string
}

/** Response body of `POST /api/nodes/:id/upgrade`. */
export interface NodeUpgradeResult {
  ok: boolean
  previousVersion: string
  targetVersion: string
  upgraded: boolean
  pid?: number
}

/** `POST /api/nodes/issue` issuance response (the plaintext token is returned exactly once; the server stores only its sha256). */
export interface NodeIssuedToken {
  nodeId: string
  /** Format is `<nodeId>:<secret>`. */
  token: string
  createdAt: number
  /** Reachable Hub access summary when known by the server. */
  hubAccess?: HubAccessInfo
  /** Server-generated copy-pasteable enrollment command guide for the managed machine. */
  connectGuide?: NodeConnectGuide
}

/** `helmx-node connect` input. */
export interface NodeConnectInput {
  hubUrl: string
  token: string
}

/** Input of the first `register` call after the node's WS connection is established (the token never goes into the URL query). */
export interface NodeRegisterInput {
  nodeId: string
  token: string
  hostname: string
  platform: string
  /** Software version currently running on the node (e.g. `0.1.0`). */
  version?: string
  /** Runtime install mode (`source` = repo/link checkout, `release` = published npm artifact). Optional for older daemons. */
  installMode?: NodeInstallMode
  /** Upgrade attempt ID: echoed by the new daemon reconnecting after an upgrade, for the Hub to reconcile and confirm. */
  upgradeAttemptId?: string
  /** Hub address configured on the node side (for remote managed subprocesses to dial back). */
  hubUrl?: string
  /** Initial node health snapshot. */
  health?: NodeHealthSnapshot
  /** Capabilities declared by the daemon at registration (absent on older daemons = undeclared = unsupported). */
  capabilities?: NodeCapabilities
}

/** Registration payload emitted by the production `@helmx/node` daemon (requires full `DaemonNodeCapabilities`). */
export type DaemonNodeRegisterInput = Omit<NodeRegisterInput, 'capabilities'> & {
  readonly capabilities: DaemonNodeCapabilities
}

/** Upgrade completion heartbeat commit: the candidate new daemon confirms the upgrade result to the Hub via heartbeat. */
export interface NodeUpgradeCommit {
  attemptId: string
  version: string
  previousVersion: string
  pid: number
}

/** Node periodic heartbeat input (refreshes lastSeenAt and the health snapshot). */
export interface NodeHeartbeatInput {
  health?: NodeHealthSnapshot
  /** Upgrade completion confirmation (valid only when the current connection registered with the matching attemptId). */
  upgradeCommit?: NodeUpgradeCommit
}

export interface NodeRegisterResult {
  ok: boolean
  /** Heartbeat interval (milliseconds) expected by the server. */
  heartbeatMs: number
  reason?: string
}

/** `POST /api/env/exec` request body. */
export interface EnvExecRequest {
  command: string | string[]
  nodeId?: string
  cwd?: string
  conversationId?: number
  env?: Record<string, string>
  timeoutMs?: number
  stream?: boolean
}

/** `POST /api/env/exec` non-streaming response body. */
export interface EnvExecResponse {
  ok: boolean
  exitCode: number | null
  output: string
  timedOut: boolean
}

/** `POST /api/env/exec` streaming response; one frame per line, must end with exit or error. */
export type EnvExecStreamFrame =
  | { type: 'output'; stream: 'stdout' | 'stderr'; text: string }
  | { type: 'exit'; ok: boolean; exitCode: number | null; timedOut: boolean }
  | { type: 'error'; error: { code: string; message: string; details?: unknown } }

export type RpcFileKind = 'file' | 'directory' | 'symlink'

/**
 * File operation error codes (aligned with pi-durable FileError.code; node upgrade
 * draining does not reject file operations, so this union has no node_draining —
 * draining applies only to new commands/IPC/tunnels).
 */
export type RpcFileErrorCode =
  | 'aborted'
  | 'not_found'
  | 'permission_denied'
  | 'not_directory'
  | 'is_directory'
  | 'invalid'
  | 'not_supported'
  | 'unknown'

/**
 * Execution error codes: `node_draining` means the node is draining for an
 * upgrade and rejects new commands (the daemon is still running and the
 * connection still up, just yielding to the upgrade) — strictly distinguished
 * from `aborted` (the user or host actively cancelling/terminating an in-flight
 * operation); upper layers must not fold it into cancellation.
 */
export type RpcExecutionErrorCode =
  | 'aborted'
  | 'node_draining'
  | 'timeout'
  | 'shell_unavailable'
  | 'spawn_error'
  | 'callback_error'
  | 'unknown'

export interface RpcLineScan {
  newlines: number
  start: number
  end: number
  firstLineEnd: number
  lastLineStart: number
  selectedBytes: number
  firstLineBytes: number
}

/** Node upgrade-specific RPC error codes (kept separate from `RpcFileErrorCode` and `RpcExecutionErrorCode`). */
export type NodeUpgradeErrorCode = 'source_mode' | 'cooldown'

/**
 * Unified RPC error envelope: drain-period rejections of `envExec` and `nodeTunnelOpen`
 * carry `node_draining` through this union (file operations and read-only discovery RPCs
 * such as `envPathUsage` are not drained).
 */
export interface RpcEnvError {
  code: RpcFileErrorCode | RpcExecutionErrorCode | NodeTunnelErrorCode | NodePipeErrorCode | NodeUpgradeErrorCode
  message: string
  spillPath?: string
  /** Remaining failure-cooldown duration in milliseconds (populated when `code === 'cooldown'`). */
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

/** Optional filters and entry cap for bounded directory tree snapshots (`envScanTree` / `scanTree`). */
export interface EnvScanTreeOptions {
  /** Directory basenames to skip descending into (e.g. `['node_modules', '.git']`). */
  ignoreDirs?: string[]
  /** Skip hidden files and directories starting with `.` (defaults to `true`). */
  ignoreHidden?: boolean
  /** Optional case-insensitive file extension allowlist (e.g. `['.md', '.txt']`). */
  extensions?: string[]
  /** When `true`, also collect all visible non-ignored directory relative paths into `dirs` (including empty folders). */
  includeDirs?: boolean
  /** Maximum matching file entries to return (defaults to `5000`). */
  maxEntries?: number
}

/** Input for the single-RPC bounded directory tree snapshot (`envScanTree`). */
export interface EnvScanTreeRequest extends EnvScanTreeOptions {
  /** Target directory path on the node. */
  path: string
}

/** Single regular file entry returned by `envScanTree` / `scanTree`. */
export interface EnvScanTreeEntry {
  /** POSIX `/`-normalized relative path from the scanned root directory. */
  relPath: string
  /** File size in bytes. */
  size: number
  /** Last modified timestamp (ms since epoch). */
  mtimeMs: number
}

/** Result of a bounded directory tree snapshot (`envScanTree` / `scanTree`). */
export interface EnvScanTreeResult {
  entries: EnvScanTreeEntry[]
  /** POSIX `/`-normalized relative paths of all visible non-ignored directories (populated when `includeDirs: true`). */
  dirs?: string[]
  /** True when the scan hit `maxEntries` and remaining files/directories were omitted. */
  truncated: boolean
}

/**
 * Process facts for a single referencing path (a pre-deletion snapshot; locating
 * information only). Deliberately excludes cmdline / environ / argv — command
 * lines and environments often carry secrets, while occupancy determination
 * needs only the PID, process name and referencing path (cwd / open files).
 */
export interface NodePathUsageProcess {
  pid: number
  /** Process name (Linux /proc/<pid>/comm, world-readable; absent when the read fails). */
  name?: string
  /** Reference source: cwd (the process working directory is inside the target path) | fd (an open file/directory is inside the target path). */
  source: 'cwd' | 'fd'
  /** Absolute path on the referencing side (the real path of the cwd or fd; deleted files may carry a " (deleted)" suffix). */
  path: string
}

/**
 * Snapshot of processes on the node occupying a target absolute path (a
 * pre-deletion diagnostic surface, not a cross-process mutex).
 *
 * Honesty discipline: `complete=false` means "within the observable process set
 * there was a read anomaly or a scan cap was hit" — consumers must fail-closed
 * and never treat it as zero occupancy; `diagnostics` carries human-readable
 * incompleteness reasons (e.g. denied PIDs and their owner uid). Persistently
 * unreadable permission-style errno (EACCES/EPERM) is a structural blind spot
 * (across uid, or non-dumpable processes such as systemd --user — even the owner
 * cannot read them; any non-root scanner hits this), which no longer sets
 * `complete=false` regardless of uid; instead it is counted into `unobservable`
 * and presented truthfully in `diagnostics` — ordinary dumpable processes
 * sharing the Hub's uid (subagents/git/shells spawned by helmx itself) remain
 * always observable, so the protection surface is unaffected; the consumer's
 * fail-closed discipline is unchanged. The snapshot is a one-shot pre-deletion
 * observation: processes started after the scan are outside the protection
 * (concurrent races genuinely exist).
 */
export interface NodePathUsage {
  /** The probed absolute path (the caller's input echoed verbatim). */
  path: string
  /** Hit process list (cap-truncation via processesTruncated; matchedTotal keeps the true count). */
  processes: NodePathUsageProcess[]
  /** True total of hit processes (deduplicated by PID: a process's cwd + multiple fds count once; unaffected by the processes truncation). */
  matchedTotal: number
  /** Whether the processes list was truncated by the reporting cap (when truncated, matchedTotal is still the deduplicated true value). */
  processesTruncated: boolean
  /** false = the scan is incomplete (anomaly within the observable set, or a cap was hit); must never be treated as zero occupancy. */
  complete: boolean
  /** Count of permission-unobservable processes (structural blind spots: cross-uid or non-dumpable; non-negative integer; deduplicated by PID; does not affect the complete verdict). */
  unobservable: number
  /** Incompleteness reasons and blind-spot diagnostics (human-readable; e.g. "pid 123 (uid 0): EACCES"). */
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

/** Authoritative maximum per-command timeout in milliseconds (30 minutes), shared across HTTP schemas, CLI validation, and node execution. */
export const ENV_EXEC_MAX_TIMEOUT_MS = 1_800_000

export interface EnvExecInput {
  execId: string
  command: string | readonly string[]
  cwd?: string
  env?: Record<string, string>
  inheritEnv?: boolean
  /** Timeout (seconds). */
  timeout?: number
  spill?: EnvExecSpillOptions
  window?: EnvExecWindowOptions
}

export interface EnvExecOk {
  exitCode: number
  spillPath?: string
}

/** TCP tunnel target (host+port): the host is resolved and connected on the node side (defaults to 127.0.0.1 when omitted). */
export interface NodeTcpTunnelTarget {
  /** Target host (IP or hostname; resolved/connected by the node, the Hub does not resolve on its behalf). */
  host?: string
  /** Target port (1..65535). */
  port: number
}

/** Tunnel target: TCP (`{ host?, port }`). */
export type NodeTunnelTarget = NodeTcpTunnelTarget

/** Common header fields for `nodeTunnelOpen` RPC. */
export interface NodeTunnelOpenBase {
  /** Tunnel ID (randomUUID; consumed once with the standalone gateway hello authentication). */
  tunnelId: string
  /** Node-side connection timeout (milliseconds); default decided by the node implementation. */
  timeoutMs?: number
}

/** Node passthrough tunnel: the Hub asks the node to upgrade a WS, in place, into a byte pipe to target TCP. */
export type NodeTunnelOpenInput = NodeTunnelOpenBase & NodeTunnelTarget

/** Standalone gateway (/ws/node-tunnel) first-frame JSON authentication payload (no type field; ≤ 4096 bytes). */
export interface NodeTunnelHello {
  tunnelId: string
  nodeId: string
  /** Same format as register: `<nodeId>:<secret>`. */
  token: string
}

/**
 * Tunnel error codes (a string extension of RpcEnvError.code; kept backward
 * compatible without narrowing the existing union). `node_draining`: the node is
 * draining for an upgrade and rejects new tunnels (distinct from `aborted`'s
 * cancellation/termination; connection-level terminal states such as disposed
 * remain aborted).
 */
export type NodeTunnelErrorCode =
  | 'aborted'
  | 'node_draining'
  | 'connect_failed'
  | 'not_found'
  | 'permission_denied'
  | 'timeout'
  | 'invalid'
  | 'unknown'

/** Standalone gateway control frame: success acknowledgement or error shutdown reason (no more JSON after the first frame). */
export type NodeTunnelControl =
  | { type: 'ok' }
  | { type: 'error'; code: NodeTunnelErrorCode; message: string }

/** Binary framing header size for `/ws/node-pipe`: `[1-byte type][4-byte uint32BE length]`. */
export const NODE_PIPE_FRAME_HEADER_BYTES = 5
/** Maximum payload size per `/ws/node-pipe` binary frame (256 KiB). */
export const NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES = 256 * 1024
/** Maximum first-frame JSON hello size on `/ws/node-pipe` (4 KiB). */
export const NODE_PIPE_HELLO_MAX_BYTES = 4096

/** `/ws/node-pipe` binary frame tags (0x01..0x06). */
export const NODE_PIPE_FRAME = {
  STDIN: 0x01,
  STDIN_EOF: 0x02,
  STDOUT: 0x03,
  STDERR: 0x04,
  KILL: 0x05,
  EXIT: 0x06,
} as const

export type NodePipeFrameType = (typeof NODE_PIPE_FRAME)[keyof typeof NODE_PIPE_FRAME]

/** Process exit fact resolved by `PipeProcessHandle.exited`. */
export interface PipeProcessExit {
  exitCode: number | null
  signal: string | null
}

/** Input for opening a bidirectional stdio pipe process on a local or remote compute node. */
export interface OpenPipeProcessInput {
  command: string
  args?: readonly string[]
  cwd: string
  env?: Record<string, string>
  /**
   * Inherited host environment variable names to remove from the child process environment (≤ 64 entries).
   * Each entry is an exact key name, or a pattern whose `*` wildcards (prefix / infix / suffix, e.g.
   * `PSMUX_*_DEBUG`, `NO_PROXY*`) each match any run of characters; matching is case-insensitive on `win32`
   * and exact on POSIX. Removal is applied to the inherited baseline BEFORE the explicit `env` overlay, so an
   * `env` entry always wins over `unsetEnv`.
   */
  unsetEnv?: readonly string[]
  /** When true, spawn in a detached process group (prevents node daemon restarts from killing background daemons). */
  detached?: boolean
  /**
   * When true, marks the pipe as carrying a reconnectable observation/control session:
   * - Excluded from EnvFabric's default blocking pipe count (`hasBlockingPipes`);
   * - Node draining (`setDraining(true)`) sends SIGTERM to the direct child and tears down the stream so upgrades proceed.
   */
  detachable?: boolean
  /** Handshake timeout in milliseconds (defaults to 15_000). */
  timeoutMs?: number
}

/** `nodePipeOpen` RPC input: Hub asks the node to connect `/ws/node-pipe` and spawn the command after `{ type: 'ok' }`. */
export interface NodePipeOpenInput extends OpenPipeProcessInput {
  pipeId: string
}

/** Standalone gateway (`/ws/node-pipe`) first-frame JSON authentication payload (`<= 4096` bytes). */
export interface NodePipeHello {
  pipeId: string
  nodeId: string
  /** Same format as register: `<nodeId>:<secret>`. */
  token: string
}

/** Pipe process RPC/gateway error codes. */
export type NodePipeErrorCode =
  | 'aborted'
  | 'node_draining'
  | 'spawn_error'
  | 'permission_denied'
  | 'timeout'
  | 'invalid'
  | 'not_supported'
  | 'unknown'

/** Standalone `/ws/node-pipe` gateway control frame (sent once after `NodePipeHello`; binary framing begins after `ok`). */
export type NodePipeControl =
  | { type: 'ok' }
  | { type: 'error'; code: NodePipeErrorCode; message: string }

/** Payload of `0x05 kill` binary frame (Hub -> Node). */
export interface NodePipeKillPayload {
  signal?: string
}

/** Payload of `0x06 exit` binary frame (Node -> Hub). */
export interface NodePipeExitPayload {
  exitCode: number | null
  signal: string | null
  spawnError?: string
}

/** Remote function set implemented on the node side (`@helmx/node`) and called by the Hub side (`@helmx/kernel`). */
export interface NodeEnvRpcFunctions {
  envAbsolutePath(input: { path: string; cwd?: string }): Promise<RpcResult<string>>
  envJoinPath(input: { parts: string[]; cwd?: string }): Promise<RpcResult<string>>

  envReadTextFile(input: { path: string; cwd?: string }): Promise<RpcResult<string>>
  envReadTextLines(input: { path: string; maxLines?: number; cwd?: string }): Promise<RpcResult<string[]>>
  envReadBinaryFile(input: { path: string; cwd?: string }): Promise<RpcResult<{ base64: string }>>

  envWriteFile(input: { path: string; content: string; encoding?: 'utf8' | 'base64'; cwd?: string }): Promise<RpcResult<null>>
  envAppendFile(input: { path: string; content: string; encoding?: 'utf8' | 'base64'; cwd?: string }): Promise<RpcResult<null>>
  envFlushFile(input: { path: string; cwd?: string }): Promise<RpcResult<null>>
  envFlushDir(input: { path: string; cwd?: string }): Promise<RpcResult<null>>
  envTruncateFile(input: { path: string; size: number; cwd?: string }): Promise<RpcResult<null>>
  envRenameFile(input: { sourcePath: string; destinationPath: string; cwd?: string }): Promise<RpcResult<null>>

  envFileInfo(input: { path: string; cwd?: string }): Promise<RpcResult<RpcFileInfo>>
  envListDir(input: { path: string; cwd?: string }): Promise<RpcResult<RpcFileInfo[]>>
  envListFiles(input: {
    path: string
    cwd?: string
  }): Promise<RpcResult<{ entries: { path: string; kind: RpcFileKind }[]; truncated: boolean }>>
  /**
   * Single-RPC bounded directory tree snapshot executed locally on the node (ignores hidden entries
   * when `ignoreHidden !== false`, skips `ignoreDirs` and symlinks safely, normalizes `relPath` to POSIX `/`).
   * Daemons advertise support via `NodeCapabilities.envScanTree`; undeclared or unsupported daemons
   * fail explicitly with `501 node_capability_unsupported`.
   */
  envScanTree(input: EnvScanTreeRequest): Promise<RpcResult<EnvScanTreeResult>>
  envCanonicalPath(input: { path: string; cwd?: string }): Promise<RpcResult<string>>
  envExists(input: { path: string; cwd?: string }): Promise<RpcResult<boolean>>

  /**
   * Node-local process occupancy snapshot (scans cwd + open fd references of the
   * target absolute path; a read-only diagnostic surface, executed in-process,
   * never spawning a scan helper). Collects locating information only
   * (PID/process name/reference path), never cmdline/environ. Unsupported
   * platforms (non-Linux /proc) explicitly return not_supported; permission-unreadable
   * PIDs (EACCES/EPERM) do not set complete=false and are instead counted into
   * unobservable with diagnostics (see NodePathUsage). Older daemons lack this method (optional): the caller must fail
   * explicitly, never silently falling back to a local scan. Upgrade draining
   * does not reject it (same policy as read-only file operations).
   */
  envPathUsage?(input: { path: string }): Promise<RpcResult<NodePathUsage>>

  envCreateDir(input: { path: string; recursive?: boolean; cwd?: string }): Promise<RpcResult<null>>
  envRemove(input: { path: string; recursive?: boolean; force?: boolean; cwd?: string }): Promise<RpcResult<null>>
  envCreateTempDir(input: { prefix?: string; cwd?: string }): Promise<RpcResult<string>>
  envCreateTempFile(input: { prefix?: string; suffix?: string; cwd?: string }): Promise<RpcResult<string>>

  envOpenTextLineReader(input: { path: string; cwd?: string }): Promise<RpcResult<RpcReaderHandle>>
  envTextReaderRead(input: { readerId: string }): Promise<RpcResult<RpcTextLine | null>>
  envTextReaderClose(input: { readerId: string }): Promise<RpcResult<null>>

  envOpenBinaryReader(input: { path: string; noFollow?: boolean; cwd?: string }): Promise<RpcResult<RpcReaderHandle>>
  envBinaryReaderInfo(input: { readerId: string }): Promise<RpcResult<RpcFileInfo>>
  envBinaryReaderRead(input: {
    readerId: string
    offset: number
    length: number
  }): Promise<RpcResult<{ base64: string; byteLength: number }>>
  envBinaryReaderScanLines(input: { readerId: string; startLine: number; endLine?: number }): Promise<RpcResult<RpcLineScan>>
  envBinaryReaderClose(input: { readerId: string }): Promise<RpcResult<null>>

  envOpenDirReader(input: { path: string; cwd?: string }): Promise<RpcResult<RpcReaderHandle>>
  envDirReaderNext(input: { readerId: string; maxEntries: number }): Promise<RpcResult<{ entries: RpcFileInfo[]; done: boolean }>>
  envDirReaderClose(input: { readerId: string }): Promise<RpcResult<null>>

  envExec(input: EnvExecInput): Promise<RpcResult<EnvExecOk>>
  envAbortExec(execId: string): Promise<void>
  envCleanup(cwd?: string): Promise<void>

  /** Check whether the node has an available update (the node queries the npm registry). */
  nodeCheckUpgrade?(input: NodeUpgradeCheckInput): Promise<RpcResult<NodeUpgradeCheckResult>>
  /** Trigger node self-upgrade (drain in-flight commands → pull package + integrity check → canary-launch the replacement daemon → auto-rollback on failure). */
  nodeUpgrade?(input: NodeUpgradeRpcInput): Promise<RpcResult<NodeUpgradeResult>>

  /** Ask the node to connect to a local TCP host:port and bridge it via `/ws/node-tunnel`. */
  nodeTunnelOpen?(input: NodeTunnelOpenInput): Promise<RpcResult<null>>
  /** Cancel an in-flight tunnel setup (best-effort notification to the node to release the ready listener after a Hub-side cancel/timeout; must be fault-tolerant). */
  nodeTunnelAbort?(tunnelId: string): Promise<void>

  /** Ask the node to connect back on `/ws/node-pipe` and spawn a bidirectional stdio pipe process after `{ type: 'ok' }`. */
  nodePipeOpen?(input: NodePipeOpenInput): Promise<RpcResult<null>>
  /** Cancel an in-flight pipe setup or terminate an active pipe process (best-effort; fault-tolerant). */
  nodePipeAbort?(pipeId: string): Promise<void>
}

/** Streaming event function set implemented by the Hub side and called back by the node. */
export interface HubEnvStreamFunctions {
  onEnvExecOutput(event: EnvExecOutputEvent): void
}

/** Single entry returned by `GET /api/nodes/:id/dirs`. */
export interface NodeDirectoryEntry {
  /** Directory or file entry name (basename). */
  name: string
  /** Normalized absolute path on the target node. */
  path: string
  /** Entry kind when `includeFiles` is requested (defaults to `'directory'` when omitted). */
  kind?: 'directory' | 'file'
  /** True when the entry is a symbolic link resolving to a directory or regular file. */
  isSymlink?: boolean
}

/** Response body of `GET /api/nodes/:id/dirs`. */
export interface NodeDirectoryListing {
  /** Target compute node ID (`local` or registered BYOM node ID). */
  nodeId: string
  /** Target node platform when known (`posix` or `win32`). */
  platform?: TargetPlatform
  /** Normalized absolute path of the listed directory. */
  path: string
  /** Parent directory absolute path, or `null` when already at filesystem root (`/` or `C:\` / `\\server\share\`). */
  parent: string | null
  /** Resolved home directory (`~`) on this node, when available. */
  home?: string
  /** Immediate subdirectories (and regular files when `includeFiles: true`; directories sorted before files, non-hidden first). */
  entries: NodeDirectoryEntry[]
  /** True when the scan hit the server-side safety cap and remaining entries were omitted. */
  truncated: boolean
}
