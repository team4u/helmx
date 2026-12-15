/**
 * `TerminalManager`: coordinates durable docs, singleton `TerminalActor`s,
 * all terminal actions, owner-verified `reconcile()`, `nodeBusyReason`/`inUse`,
 * `SendDedupCache` (`requestId` dedup), `expectedGeneration` CAS 409, and
 * lossless 5-step `stop()` (NEVER kills any node `tmux`/`psmux` server or session).
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { HelmxError, normalizeTargetPath, type PluginInUseItem } from '@helmx/protocol'
import { createKeyedQueue, errorMessageOf } from '../shared-helpers.js'
import {
  ACTIVE_INTERACTION_BUSY_WINDOW_MS,
  DEFAULT_TERMINAL_COLS,
  DEFAULT_TERMINAL_ROWS,
  DEFAULT_WAIT_TIMEOUT_MS,
  MAX_ENTER_DELAY_MS,
  MAX_SEND_KEYS,
  MAX_SEND_STEPS,
  MAX_SEND_STEPS_TOTAL_DELAY_MS,
  MAX_SEND_STEP_TEXT_BYTES,
  MAX_SEND_TEXT_BYTES,
  MAX_STEP_DELAY_MS,
  MAX_TERMINALS,
  MAX_WAIT_MATCH_TEXT_LENGTH,
  MAX_WAIT_TIMEOUT_MS,
  PRESET_MODELS_CACHE_TTL_MS,
  PRESET_MODELS_PROBE_TIMEOUT_MS,
  SEND_DEDUP_MAX_ENTRIES,
  SEND_DEDUP_TTL_MS,
  TERMINAL_PLUGIN_ID,
  TERMINAL_SCREEN_ID,
  isAllowedNamedKey,
  toPublicSession,
  type CreateTerminalInput,
  type DuplicateTerminalInput,
  type NodeTmuxCapabilities,
  type ReadTerminalInput,
  type SendTerminalInput,
  type TerminalClearResult,
  type TerminalCompletionItem,
  type TerminalDetailedRuntime,
  type TerminalIdentityDoc,
  type TerminalLaunchConfig,
  type TerminalLaunchDoc,
  type TerminalPreset,
  type TerminalPresetModelItem,
  type TerminalPresetModelOption,
  type TerminalPresetModelsResult,
  type TerminalPresetsDoc,
  type TerminalProbeNodeResult,
  type TerminalPruneExitedResult,
  type TerminalPublicPreset,
  type TerminalReadResult,
  type TerminalSession,
  type TerminalSessionsDoc,
  type TerminalSummaryDoc,
  type TerminalViewItem,
  type TerminalWaitMatchedTarget,
  type TerminalWaitResult,
  type TerminalWaitTarget,
  type WaitTerminalInput,
} from './contracts.js'
import {
  allocateUniqueAutoTerminalTitle,
  assertAbsoluteWindowsPathInput,
  assertCreateAllowedByScope,
  assertTerminalAccessAllowedByScope,
  deletePresetFromDoc,
  filterTerminalsByScope,
  injectModelFlagArgs,
  mergePresets,
  normalizeWindowsRealPath,
  pruneSessionLaunch,
  savePresetInDoc,
  toPublicPreset,
  validateCommandAndArgs,
  validateEnvMap,
  validateTerminalModel,
  validateTerminalTitle,
  type PresetSaveInput,
  type ScopeCreateResolution,
  type TerminalScopeGuardContext,
} from './presets.js'
import { PSMUX_DEFAULT_UNSET_ENV, getAdapter, type MultiplexerAdapter, type NodeTerminalRuntimeContext } from './multiplexer-adapter.js'
import { buildWindowsProbeScript, parseWindowsProbeJson, type WindowsProbeResult } from './windows-probe.js'
import { NodeProbeCache, buildNodeBackendUnavailableError, makeStaleProbeCapabilities } from './node-probe-cache.js'
import {
  areTerminalSummariesEqual,
  normalizeCommandName,
  projectTerminalSummary,
  sanitizeSignalSummary,
  type StateMachineTimers,
  type TerminalPresetPolicy,
} from './state-machine.js'
import {
  assertValidOwnerId,
  assertValidSessionName,
  buildProbeCommandArgs,
  clampCols,
  clampRows,
  hasProbeOutputMarker,
  parseListSessionsOutput,
  parseProbeOutput,
  tmuxSocketName,
  type ListedTmuxSession,
} from './tmux-commands.js'
import {
  findMatchingTextLine,
  identityRedact,
  linkAbortSignals,
  mergePresetModelItems,
  parseAgyModelsOutput,
  utf8Encoder,
  type TerminalChannelClient,
  type TerminalDocStore,
  type TerminalNodeDescriptor,
  type TerminalPipeProvider,
  type TerminalRedact,
} from './actor.js'
import { TerminalActor } from './actor-session.js'

export type { CreateTerminalInput, DuplicateTerminalInput, ReadTerminalInput, SendTerminalInput, WaitTerminalInput } from './contracts.js'

const DEFAULT_WAIT_TARGETS: readonly TerminalWaitTarget[] = ['needs_attention', 'idle_hint', 'exited', 'offline']
const MATCH_TEXT_DEFAULT_WAIT_TARGETS: readonly TerminalWaitTarget[] = ['exited', 'offline']

class SendDedupCache {
  readonly #ttlMs: number
  readonly #maxEntries: number
  readonly #now: () => number
  readonly #entries = new Map<string, number>()

  constructor(ttlMs = SEND_DEDUP_TTL_MS, maxEntries = SEND_DEDUP_MAX_ENTRIES, now: () => number = () => Date.now()) {
    this.#ttlMs = ttlMs; this.#maxEntries = maxEntries; this.#now = now
  }

  has(key: string): boolean {
    const ts = this.#entries.get(key)
    if (ts === undefined) return false
    if (this.#now() - ts > this.#ttlMs) { this.#entries.delete(key); return false }
    this.#entries.delete(key); this.#entries.set(key, ts)
    return true
  }

  record(key: string): void {
    const now = this.#now()
    for (const [k, ts] of this.#entries) if (now - ts > this.#ttlMs) this.#entries.delete(k)
    this.#entries.delete(key); this.#entries.set(key, now)
    while (this.#entries.size > this.#maxEntries) {
      const oldest = this.#entries.keys().next().value
      if (oldest === undefined) break
      this.#entries.delete(oldest)
    }
  }

  clear(): void { this.#entries.clear() }
}

export interface TerminalManagerOptions {
  provider: TerminalPipeProvider
  identityDoc: TerminalDocStore<TerminalIdentityDoc>
  sessionsDoc: TerminalDocStore<TerminalSessionsDoc>
  presetsDoc: TerminalDocStore<TerminalPresetsDoc>
  launchDoc: TerminalDocStore<TerminalLaunchDoc>
  summaryDoc: TerminalDocStore<TerminalSummaryDoc>
  debounceMs?: number
  pendingIdleMs?: number
  sendGraceMs?: number
  silenceMs?: number
  resizeDebounceMs?: number
  bgProcessWatchIntervalMs?: number
  controlCommandTimeoutMs?: number
  reconnectBackoffMs?: readonly number[]
  timers?: Partial<StateMachineTimers>
  redact?: TerminalRedact
  onRevokeChannels?: () => void
  onSessionsRemoved?: (removed: ReadonlyArray<TerminalSession>) => Promise<void> | void
}

interface ActiveWaitRecord { waitId: string; terminalId: string; nodeId: string }
interface ActiveSendRecord { sendId: string; terminalId: string }
interface SendResult { id: string; accepted: boolean; deduplicated: boolean; generation: number }
interface CreatePreflightReady {
  kind: 'ready'; nodeId: string; cwd: string; preset: TerminalPreset
  scopeVerdict: ScopeCreateResolution | undefined
  memoizedCanonicalize: ((nodeId: string, targetPath: string) => Promise<string>) | undefined
  validatedCmd: { command?: string; args?: string[] }
  selectedModel: string | undefined; mergedEnv: Record<string, string> | undefined; explicitTitle: string | undefined
}
interface SpawnedTerminalSession { sessionName: string; ownerId: string; adapter: MultiplexerAdapter; runtimeContext: NodeTerminalRuntimeContext }
type RemoteKillStatus = 'killed' | 'absent' | 'unconfirmed'

function toWindowsCapabilities(r: WindowsProbeResult): NodeTmuxCapabilities {
  return {
    platform: 'win32', supported: r.errorCode !== 'terminal_platform_unsupported', backend: 'psmux', status: r.status, available: r.available,
    ...(r.version !== undefined ? { version: r.version } : {}),
    ...(r.arch !== undefined ? { arch: r.arch } : {}),
    ...(r.buildCommit !== undefined ? { buildCommit: r.buildCommit } : {}),
    ...(r.buildDate !== undefined ? { buildDate: r.buildDate } : {}),
    ...(r.defaultShell !== undefined ? { defaultShell: r.defaultShell } : {}),
    ...(r.managedBinDir !== undefined ? { managedBinDir: r.managedBinDir } : {}),
    ...(r.installHint !== undefined ? { installHint: r.installHint } : {}),
    supportsControlMode: r.available, supportsExtendedKeys: false, supportsAllowPassthrough: false,
    supportsSubscription: false, supportsPauseAfter: false, supportsSendKeysHexUtf8: r.available,
    installedBinaries: r.installedBinaries, probedAt: r.probedAt,
    ...(r.errorCode !== undefined ? { errorCode: r.errorCode } : {}),
    ...(r.errorMessage !== undefined ? { errorMessage: r.errorMessage } : {}),
  }
}

const generateOwnerId = () => randomBytes(6).toString('hex')
const generateTmuxSessionName = (terminalId: string) => `term_${terminalId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24)}`

function assertIntRange(value: number, min: number, max: number, label: string, details?: Record<string, unknown>): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new HelmxError('validation_error', `${label} must be an integer between ${min} and ${max}`, 400, details)
  }
}

function validateSendInput(input: SendTerminalInput): void {
  if (input.bracketedPaste !== undefined && input.bracketedPaste !== 'auto' && typeof input.bracketedPaste !== 'boolean') {
    throw new HelmxError('validation_error', "bracketedPaste must be 'auto', true, or false", 400)
  }
  if (input.enterDelayMs !== undefined) assertIntRange(input.enterDelayMs, 0, MAX_ENTER_DELAY_MS, 'enterDelayMs', { enterDelayMs: input.enterDelayMs })
  if (input.text !== undefined && utf8Encoder.encode(input.text).length > MAX_SEND_TEXT_BYTES) {
    throw new HelmxError('validation_error', `text exceeds maximum limit of ${MAX_SEND_TEXT_BYTES} bytes`, 400)
  }
  if (input.keys !== undefined) {
    if (input.keys.length > MAX_SEND_KEYS) throw new HelmxError('validation_error', `keys exceeds maximum count of ${MAX_SEND_KEYS}`, 400)
    for (const key of input.keys) {
      if (!isAllowedNamedKey(key)) throw new HelmxError('validation_error', `Key '${key}' is not in the allowed named-key allowlist`, 400, { key })
    }
  }
  if (input.steps !== undefined) {
    if (!Array.isArray(input.steps) || input.steps.length < 1 || input.steps.length > MAX_SEND_STEPS) {
      throw new HelmxError('validation_error', `steps must contain between 1 and ${MAX_SEND_STEPS} items`, 400)
    }
    let totalDelayMs = 0
    for (let i = 0; i < input.steps.length; i += 1) {
      const step = input.steps[i]
      if (!step || typeof step !== 'object' || Array.isArray(step)) throw new HelmxError('validation_error', `steps[${i}] must be an object`, 400)
      if (!(typeof step.text === 'string' && step.text.length > 0) && !(typeof step.key === 'string' && step.key.length > 0) && step.delayMs === undefined) {
        throw new HelmxError('validation_error', `steps[${i}] must specify at least one of text, key, or delayMs`, 400, { index: i })
      }
      if (step.text !== undefined) {
        if (typeof step.text !== 'string') throw new HelmxError('validation_error', `steps[${i}].text must be a string`, 400)
        if (utf8Encoder.encode(step.text).length > MAX_SEND_STEP_TEXT_BYTES) {
          throw new HelmxError('validation_error', `steps[${i}].text exceeds maximum limit of ${MAX_SEND_STEP_TEXT_BYTES} bytes`, 400, { index: i })
        }
      }
      if (step.key !== undefined && (typeof step.key !== 'string' || !isAllowedNamedKey(step.key))) {
        throw new HelmxError('validation_error', `steps[${i}].key '${String(step.key)}' is not in the allowed named-key allowlist`, 400, { index: i, key: step.key })
      }
      if (step.delayMs !== undefined) {
        assertIntRange(step.delayMs, 0, MAX_STEP_DELAY_MS, `steps[${i}].delayMs`, { index: i, delayMs: step.delayMs })
        totalDelayMs += step.delayMs
      }
    }
    if (totalDelayMs > MAX_SEND_STEPS_TOTAL_DELAY_MS) {
      throw new HelmxError('validation_error', `Total delay across steps (${totalDelayMs}ms) exceeds maximum limit of ${MAX_SEND_STEPS_TOTAL_DELAY_MS}ms`, 400, { totalDelayMs, maxTotalDelayMs: MAX_SEND_STEPS_TOTAL_DELAY_MS })
    }
  }
  if (!input.text?.length && input.enter !== true && !input.keys?.length && !input.steps?.length) {
    throw new HelmxError('validation_error', 'At least one of text, enter, keys, or steps must be provided', 400)
  }
}

export class TerminalManager {
  readonly #opts: TerminalManagerOptions
  readonly #now: () => number
  readonly #redact: TerminalRedact
  readonly #actors = new Map<string, TerminalActor>()
  readonly #nodeProbes = new NodeProbeCache()
  readonly #modelProbeCache = new Map<string, { items: TerminalPresetModelItem[]; expiresAt: number }>()
  readonly #modelProbeInFlight = new Map<string, Promise<{ items: TerminalPresetModelItem[]; probed: boolean; probeReason?: string }>>()
  readonly #activeWaits = new Map<string, ActiveWaitRecord>()
  readonly #activeSends = new Map<string, ActiveSendRecord>()
  readonly #inFlightSends = new Map<string, Promise<SendResult>>()
  readonly #sendDedup: SendDedupCache
  readonly #locks = createKeyedQueue<string>()
  readonly #unsubscribes: Array<() => void> = []

  #provisioning = 0
  #ownerId!: string
  #stopController = new AbortController()
  #lastPublishedSummary: TerminalSummaryDoc | undefined
  #stopped = false

  constructor(options: TerminalManagerOptions) {
    this.#opts = options
    this.#now = options.timers?.now ?? (() => Date.now())
    this.#redact = options.redact ?? identityRedact
    this.#sendDedup = new SendDedupCache(SEND_DEDUP_TTL_MS, SEND_DEDUP_MAX_ENTRIES, this.#now)
  }

  async start(): Promise<void> {
    this.#stopped = false
    this.#stopController = new AbortController()
    const existing = this.#opts.identityDoc.get()
    if (existing && typeof existing.ownerId === 'string' && existing.ownerId.length >= 8) {
      this.#ownerId = existing.ownerId
    } else {
      this.#ownerId = generateOwnerId()
      this.#opts.identityDoc.set({ ownerId: this.#ownerId, createdAt: this.#now() })
      await this.#opts.identityDoc.flush()
    }
    this.#publishSummary(true)
    await this.#normalizeSessionsDoc()
  }

  get ownerId(): string {
    if (!this.#ownerId) this.#ownerId = this.#opts.identityDoc.get()?.ownerId || generateOwnerId()
    return this.#ownerId
  }

  trackUnsubscribe(unsub: () => void): void { this.#unsubscribes.push(unsub) }

  async onNodeChanged(nodeId: string, online: boolean): Promise<void> {
    this.#invalidateNodeRuntimeContext(nodeId)
    for (const k of [...this.#modelProbeCache.keys()]) if (k.startsWith(`${nodeId}:`)) this.#modelProbeCache.delete(k)
    if (!online) {
      for (const actor of this.#actors.values()) {
        if (actor.session.nodeId === nodeId) { actor.detach(); actor.markProcessState('offline') }
      }
      this.#publishSummary()
      return
    }
    if (!this.#stopped) await this.reconcile(nodeId)
  }

  authorizeTerminalChannel(terminalId: string, scope?: TerminalScopeGuardContext): { terminalId: string } {
    return { terminalId: this.#resolveOpenSession(terminalId, scope).id }
  }

  attachClient(terminalId: string, conn: TerminalChannelClient, initialSize?: { cols: number; rows: number }): string {
    return this.#ensureActor(this.#requireOpenSession(terminalId)).attachClient(conn, initialSize)
  }

  list(input?: { nodeId?: string; conversationId?: number }, scope?: TerminalScopeGuardContext): { items: TerminalViewItem[] } {
    let sessions = this.#getSessions().filter((s) => s.desiredState === 'open')
    const filterNode = input?.nodeId?.trim()
    if (filterNode) sessions = sessions.filter((s) => s.nodeId === filterNode)
    if (input?.conversationId !== undefined) sessions = sessions.filter((s) => s.conversationId === input.conversationId)
    return { items: filterTerminalsByScope(scope, sessions).map((s) => this.#toViewItem(s)) }
  }

  async probeNode(input: { nodeId: string; refresh?: boolean }): Promise<TerminalProbeNodeResult> {
    const nodeId = input.nodeId.trim()
    const node = this.#opts.provider.getNodeInfo(nodeId)
    if (!node) throw new HelmxError('not_found', `Compute node '${nodeId}' not found`, 404, { nodeId })
    if (!node.online) throw new HelmxError('node_offline', `Compute node '${nodeId}' is offline`, 409, { nodeId })
    const presets = this.presetsList().items
    const cached = input.refresh ? undefined : this.#nodeProbes.getCapabilities(nodeId)
    if (cached !== undefined) return this.#buildProbeNodeResult(nodeId, true, cached, presets)

    const probeBinaries = presets.map((p) => p.probeBinary).filter((b): b is string => typeof b === 'string' && b.length > 0)
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const probeEpoch = attempt === 0 && input.refresh ? this.#invalidateNodeRuntimeContext(nodeId) : this.#nodeProbes.epochOf(nodeId)
      const { capabilities: parsedCaps, runtimeContext } = await this.#execNodeProbe(nodeId, node, probeBinaries)
      if (!this.#nodeProbes.isFresh(nodeId, probeEpoch, this.#stopped)) {
        const superseded = this.#resolveSupersededProbe(nodeId, node, presets, attempt)
        if (superseded === 'retry') continue
        return superseded
      }
      if (parsedCaps.status === 'ready' && runtimeContext !== undefined) this.#syncNodeRuntimeContext(nodeId, parsedCaps, runtimeContext)
      else this.#invalidateNodeRuntimeContext(nodeId, parsedCaps)
      return this.#buildProbeNodeResult(nodeId, true, parsedCaps, presets)
    }
    return this.#buildProbeNodeResult(nodeId, true, makeStaleProbeCapabilities(nodeId, node.platform, this.#now()), presets)
  }

  #buildProbeNodeResult(nodeId: string, online: boolean, capabilities: NodeTmuxCapabilities, presets: ReadonlyArray<TerminalPublicPreset>): TerminalProbeNodeResult {
    return {
      nodeId, online, capabilities,
      presets: presets.map((p) => ({
        id: p.id, name: p.name, ...(p.probeBinary ? { probeBinary: p.probeBinary } : {}),
        available: capabilities.available && (!p.probeBinary || capabilities.installedBinaries[p.probeBinary] === true),
        builtin: p.builtin === true,
      })),
    }
  }

  async #execNodeProbe(nodeId: string, node: TerminalNodeDescriptor, probeBinaries: readonly string[]): Promise<{ capabilities: NodeTmuxCapabilities; runtimeContext?: NodeTerminalRuntimeContext }> {
    const fail = (msg: string, exitCode: number | null): never => { throw new HelmxError('terminal_probe_failed', msg, 502, { nodeId, exitCode }) }
    if (node.platform === 'win32') {
      const { args } = buildWindowsProbeScript(probeBinaries)
      const res = await this.#opts.provider.exec(nodeId, 'powershell.exe', args, { timeoutMs: 10_000, unsetEnv: PSMUX_DEFAULT_UNSET_ENV })
      const detail = res.stderr.trim()
      if (res.exitCode === null || (res.exitCode !== 0 && !res.stdout.includes('{'))) {
        fail(`Failed to probe Windows node '${nodeId}' (exitCode=${res.exitCode ?? 'null'})${detail ? `: ${detail}` : ''}`, res.exitCode)
      }
      const parsed = parseWindowsProbeJson(res.stdout, this.#now())
      if (parsed.status === 'error' && parsed.errorCode === 'terminal_probe_failed') {
        fail(`${parsed.errorMessage ?? `Failed to probe Windows node '${nodeId}'`}${detail ? ` (${detail})` : ''}`, res.exitCode)
      }
      return { capabilities: toWindowsCapabilities(parsed), runtimeContext: parsed.runtimeContext }
    }
    const { command, args } = buildProbeCommandArgs(probeBinaries)
    const res = await this.#opts.provider.exec(nodeId, command, args, { timeoutMs: 10_000 })
    if (res.exitCode !== 0 || !hasProbeOutputMarker(res.stdout)) {
      const detail = res.stderr.trim()
      fail(`Failed to probe node '${nodeId}' (exitCode=${res.exitCode ?? 'null'})${detail ? `: ${detail}` : ''}`, res.exitCode)
    }
    const platform = (node.platform ?? 'linux') as NodeJS.Platform
    const capabilities = parseProbeOutput(res.stdout, platform, this.#now())
    return { capabilities, ...(capabilities.status === 'ready' ? { runtimeContext: { platform, backend: 'tmux' as const, binaryPath: 'tmux' } } : {}) }
  }

  #resolveSupersededProbe(nodeId: string, node: TerminalNodeDescriptor, presets: ReadonlyArray<TerminalPublicPreset>, attempt: number): TerminalProbeNodeResult | 'retry' {
    if (this.#stopped) throw new HelmxError('aborted', `Terminal manager stopped while probing node '${nodeId}'`, 499, { nodeId })
    const latestReady = this.#nodeProbes.getCapabilities(nodeId)
    if (latestReady) return this.#buildProbeNodeResult(nodeId, true, latestReady, presets)
    const latestInvalid = this.#nodeProbes.getLatestInvalid(nodeId)
    if (latestInvalid) return this.#buildProbeNodeResult(nodeId, this.#opts.provider.getNodeInfo(nodeId)?.online === true, latestInvalid, presets)
    if (!this.#opts.provider.getNodeInfo(nodeId)?.online) throw new HelmxError('node_offline', `Compute node '${nodeId}' went offline during probe`, 409, { nodeId })
    return attempt === 0 ? 'retry' : this.#buildProbeNodeResult(nodeId, true, makeStaleProbeCapabilities(nodeId, node.platform, this.#now()), presets)
  }

  async create(input: CreateTerminalInput, scope?: TerminalScopeGuardContext): Promise<{ item: TerminalViewItem; deduplicated: boolean }> {
    const requestId = input.requestId?.trim() ?? ''
    return this.#locks.enqueue(requestId ? `create:${requestId}` : 'create:__global__', async () => {
      const preflight = await this.#prepareCreatePreflight(input, requestId, scope)
      if (preflight.kind === 'deduplicated') return { item: preflight.item, deduplicated: true }
      const openCount = this.#getSessions().filter((s) => s.desiredState === 'open').length
      if (openCount + this.#provisioning >= MAX_TERMINALS) throw new HelmxError('validation_error', `Maximum of ${MAX_TERMINALS} active terminals reached`, 400)
      this.#provisioning += 1
      let spawned: SpawnedTerminalSession | undefined
      try {
        const { capabilities: caps, runtimeContext, adapter, probeEpoch } = await this.#requireOnlineTerminalNode(preflight.nodeId, true)
        const { sessionCwd, spawnCwd } = await this.#resolveCreateCwd(preflight, input.cwd, runtimeContext)
        this.#assertProbeEpochFresh(preflight.nodeId, probeEpoch, 'session creation')
        const id = `term_${randomBytes(6).toString('hex')}`
        const ownerId = assertValidOwnerId(this.ownerId)
        const tmuxSessionName = assertValidSessionName(generateTmuxSessionName(id))
        spawned = await this.#spawnAndStampSession({ id, ownerId, tmuxSessionName, spawnCwd, cols: input.cols, rows: input.rows }, preflight, { caps, adapter, runtimeContext })
        const committed = await this.#commitAndAttachSession({ id, ownerId, tmuxSessionName, sessionCwd, requestId, conversationId: input.conversationId }, preflight, { adapter, runtimeContext })
        return { item: this.#toViewItem(committed), deduplicated: false }
      } catch (err) {
        if (spawned) await this.#rollbackSpawnedSession(preflight.nodeId, spawned)
        throw err
      } finally {
        this.#provisioning -= 1
      }
    })
  }

  #createMemoizedCanonicalizer(scope?: TerminalScopeGuardContext): ((nodeId: string, targetPath: string) => Promise<string>) | undefined {
    const raw = scope?.canonicalizePath ?? this.#opts.provider.canonicalizePath
    if (!raw) return undefined
    const cache = new Map<string, Promise<string>>()
    return (nodeId: string, targetPath: string) => {
      const k = `${nodeId}\0${targetPath}`
      let p = cache.get(k)
      if (!p) { p = raw(nodeId, targetPath); cache.set(k, p) }
      return p
    }
  }

  #requireWindowsCanonicalizer(nodeId: string, action: 'creation' | 'restart', fn?: (n: string, p: string) => Promise<string>) {
    if (fn) return fn
    throw new HelmxError('not_supported', `Windows terminal ${action} requires canonical directory verification (canonicalizePath) on node '${nodeId}'`, 501, { nodeId })
  }

  async #formatWithStartupLog(base: string, nodeId: string, ctx: NodeTerminalRuntimeContext): Promise<{ message: string; startupLog?: string }> {
    const log = await this.#readWindowsStartupLogTail(nodeId, ctx)
    return { message: log !== undefined ? `${base}\nserver-startup.log:\n${log}` : base, ...(log !== undefined ? { startupLog: log } : {}) }
  }

  async #prepareCreatePreflight(input: CreateTerminalInput, requestId: string, scope?: TerminalScopeGuardContext): Promise<{ kind: 'deduplicated'; item: TerminalViewItem } | CreatePreflightReady> {
    const nodeId = input.nodeId.trim(), cwd = input.cwd.trim()
    if (!nodeId || !cwd) throw new HelmxError('validation_error', 'nodeId and cwd are required', 400)
    const presets = this.#effectivePresets()
    const presetId = (input.presetId ?? 'shell').trim()
    const preset = presets.find((p) => p.id === presetId)
    if (!preset) throw new HelmxError('not_found', `Terminal preset '${presetId}' not found`, 404, { presetId })

    const targetNode = this.#opts.provider.getNodeInfo(nodeId)
    const memoizedCanonicalize = this.#createMemoizedCanonicalizer(scope)
    const effectiveScope: TerminalScopeGuardContext | undefined = scope
      ? { ...scope, ...(scope.platform === undefined && targetNode?.platform === 'win32' ? { platform: 'win32' as const } : {}), ...(memoizedCanonicalize ? { canonicalizePath: memoizedCanonicalize } : {}) }
      : undefined
    const scopeVerdict = await assertCreateAllowedByScope({ scope: effectiveScope, nodeId, cwd: input.cwd, commandOverride: input.command, presets })
    if (targetNode?.platform === 'win32') {
      if (!scopeVerdict) assertAbsoluteWindowsPathInput(input.cwd)
      this.#requireWindowsCanonicalizer(nodeId, 'creation', memoizedCanonicalize)
    }
    if (requestId) {
      const existing = this.#getSessions().find((s) => s.desiredState === 'open' && s.requestId === requestId)
      if (existing) { assertTerminalAccessAllowedByScope(scope, existing); return { kind: 'deduplicated', item: this.#toViewItem(existing) } }
    }
    const validatedCmd = validateCommandAndArgs(input.command ?? preset.command, input.args ?? preset.args)
    let selectedModel: string | undefined
    if (input.model !== undefined) {
      selectedModel = validateTerminalModel(input.model)
      if (!preset.modelFlag) throw new HelmxError('validation_error', `Preset '${preset.id}' does not support model selection (no modelFlag configured)`, 400, { presetId: preset.id, model: selectedModel })
      validatedCmd.args = injectModelFlagArgs(validatedCmd.args, preset.modelFlag, selectedModel)
    }
    const mergedEnv = validateEnvMap({ ...(preset.env ?? {}), ...(input.env ?? {}) })
    const explicitTitle = input.title !== undefined ? validateTerminalTitle(input.title) : undefined
    return { kind: 'ready', nodeId, cwd, preset, scopeVerdict, memoizedCanonicalize, validatedCmd, selectedModel, mergedEnv, explicitTitle }
  }

  async #canonicalizeUnrestrictedWindowsCwd(nodeId: string, rawCwd: string, canonicalize: (n: string, p: string) => Promise<string>): Promise<string> {
    const validated = assertAbsoluteWindowsPathInput(rawCwd)
    const normalized = normalizeTargetPath(validated, 'win32')
    const target = normalized.ok ? normalized.path : validated
    try { return normalizeWindowsRealPath(await canonicalize(nodeId, target)) } catch (err) {
      if (err instanceof HelmxError) throw err
      throw new HelmxError('validation_error', `Failed to verify Windows working directory '${target}' on node '${nodeId}': ${errorMessageOf(err)}`, 400, { nodeId, cwd: target })
    }
  }

  async #resolveCreateCwd(preflight: CreatePreflightReady, rawCwd: string, ctx: NodeTerminalRuntimeContext): Promise<{ sessionCwd: string; spawnCwd: string }> {
    const base = preflight.scopeVerdict?.normalizedTarget ?? preflight.cwd
    if (ctx.platform !== 'win32') return { sessionCwd: base, spawnCwd: preflight.scopeVerdict?.canonicalTarget ?? base }
    const canonicalize = this.#requireWindowsCanonicalizer(preflight.nodeId, 'creation', preflight.memoizedCanonicalize)
    if (preflight.scopeVerdict) {
      if (!preflight.scopeVerdict.canonicalTarget) this.#requireWindowsCanonicalizer(preflight.nodeId, 'creation', undefined)
      return { sessionCwd: preflight.scopeVerdict.normalizedTarget, spawnCwd: preflight.scopeVerdict.canonicalTarget! }
    }
    const resolved = await this.#canonicalizeUnrestrictedWindowsCwd(preflight.nodeId, rawCwd, canonicalize)
    return { sessionCwd: resolved, spawnCwd: resolved }
  }

  async #spawnAndStampSession(
    meta: { id: string; ownerId: string; tmuxSessionName: string; spawnCwd: string; cols?: number; rows?: number },
    preflight: CreatePreflightReady,
    backend: { caps: NodeTmuxCapabilities; adapter: MultiplexerAdapter; runtimeContext: NodeTerminalRuntimeContext },
  ): Promise<SpawnedTerminalSession> {
    const { id, ownerId, tmuxSessionName, spawnCwd, cols, rows } = meta
    const { nodeId, mergedEnv, validatedCmd } = preflight
    const { caps, adapter, runtimeContext } = backend
    const spawnRes = await this.#execAdapter(nodeId, adapter, runtimeContext, adapter.buildNewSessionArgs(runtimeContext, {
      ownerId, sessionName: tmuxSessionName, cwd: spawnCwd, cols: clampCols(cols), rows: clampRows(rows),
      env: this.#buildLaunchEnv(id, ownerId, mergedEnv), command: validatedCmd.command, args: validatedCmd.args,
    }), { cwd: spawnCwd, env: mergedEnv, detached: true, timeoutMs: 15_000 })
    if (spawnRes.exitCode !== 0) {
      const { message, startupLog } = await this.#formatWithStartupLog(`Failed to start ${adapter.kind} session on node '${nodeId}': ${spawnRes.stderr.trim() || `exit ${spawnRes.exitCode}`}`, nodeId, runtimeContext)
      throw new HelmxError('terminal_create_failed', message, 500, { nodeId, stderr: spawnRes.stderr, ...(startupLog ? { startupLog } : {}) })
    }
    const spawned: SpawnedTerminalSession = { sessionName: tmuxSessionName, ownerId, adapter, runtimeContext }
    try { await this.#stampSessionOptions(nodeId, tmuxSessionName, id, ownerId, caps, adapter, runtimeContext) } catch (err) {
      await this.#rollbackSpawnedSession(nodeId, spawned); throw err
    }
    return spawned
  }

  async #rollbackSpawnedSession(nodeId: string, s: SpawnedTerminalSession): Promise<void> {
    await this.#execAdapter(nodeId, s.adapter, s.runtimeContext, s.adapter.buildKillSessionArgs(s.runtimeContext, s.ownerId, s.sessionName), { timeoutMs: 10_000 }).catch(() => undefined)
  }

  async #commitAndAttachSession(
    meta: { id: string; ownerId: string; tmuxSessionName: string; sessionCwd: string; requestId: string; conversationId?: number },
    preflight: CreatePreflightReady,
    backend: { adapter: MultiplexerAdapter; runtimeContext: NodeTerminalRuntimeContext },
  ): Promise<TerminalSession> {
    const { id, ownerId, tmuxSessionName, sessionCwd, requestId, conversationId } = meta
    const { nodeId, preset, explicitTitle, selectedModel, validatedCmd, mergedEnv } = preflight
    const launch: TerminalLaunchConfig = {
      ...(validatedCmd.command !== undefined ? { command: validatedCmd.command } : {}),
      ...(validatedCmd.args !== undefined ? { args: validatedCmd.args } : {}),
      ...(mergedEnv && Object.keys(mergedEnv).length > 0 ? { env: mergedEnv } : {}),
    }
    let committed!: TerminalSession
    await this.#mutateSessions(
      (current) => {
        const title = explicitTitle ?? allocateUniqueAutoTerminalTitle({ presetName: preset.name, cwd: sessionCwd, existingTitles: new Set(current.filter((s) => s.desiredState === 'open').map((s) => s.title)) })
        committed = {
          id, nodeId, cwd: sessionCwd, title, presetId: preset.id, tmuxSessionName, ownerId, generation: 1,
          ...(requestId ? { requestId } : {}), ...(conversationId !== undefined ? { conversationId } : {}),
          createdAt: this.#now(), desiredState: 'open', ...(selectedModel ? { model: selectedModel } : {}),
        }
        return [...current, committed]
      },
      (curLaunch) => ({ ...curLaunch, sessions: { ...curLaunch.sessions, [id]: launch } }),
    )
    const actor = this.#ensureActor(committed, launch)
    const confirmedBefore = actor.attachConfirmedCount
    await actor.attach().catch(async (err) => {
      const { message } = await this.#formatWithStartupLog(`Failed to attach ${backend.adapter.kind} control pipe: ${errorMessageOf(err)}`, nodeId, backend.runtimeContext)
      if ((err instanceof HelmxError && err.code === 'node_offline') || this.#actors.get(committed.id) !== actor || actor.isPipeAttached || actor.attachConfirmedCount > confirmedBefore) return
      actor.markProcessState('error', { errorMessage: this.#redactText(message) })
    })
    this.#publishSummary()
    return committed
  }

  async duplicate(input: DuplicateTerminalInput, scope?: TerminalScopeGuardContext, conversationIdOverride?: number): Promise<{ item: TerminalViewItem; deduplicated: boolean }> {
    const requestId = input.requestId?.trim() ?? ''
    if (requestId) {
      const existing = this.#getSessions().find((s) => s.desiredState === 'open' && s.requestId === requestId)
      if (existing) { assertTerminalAccessAllowedByScope(scope, existing); return { item: this.#toViewItem(existing), deduplicated: true } }
    }
    if (input.title !== undefined) validateTerminalTitle(input.title)
    const src = this.#resolveOpenSession(input.id, scope)
    const launch = this.#getLaunch().sessions[src.id]
    const rt = this.#actors.get(src.id)?.getDetailedRuntime()
    const conversationId = conversationIdOverride ?? src.conversationId
    return this.create({
      nodeId: src.nodeId, cwd: src.cwd, presetId: src.presetId,
      ...(src.model !== undefined ? { model: src.model } : {}),
      ...(launch?.command !== undefined ? { command: launch.command } : {}),
      ...(launch?.args !== undefined ? { args: [...launch.args] } : {}),
      ...(launch?.env !== undefined ? { env: { ...launch.env } } : {}),
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.cols !== undefined ? { cols: input.cols } : rt ? { cols: rt.cols } : {}),
      ...(input.rows !== undefined ? { rows: input.rows } : rt ? { rows: rt.rows } : {}),
      ...(requestId ? { requestId } : {}),
      ...(conversationId !== undefined ? { conversationId } : {}),
    }, scope)
  }

  async read(input: ReadTerminalInput, scope?: TerminalScopeGuardContext): Promise<TerminalReadResult> {
    return this.#ensureActor(this.#resolveOpenSession(input.id, scope)).readOutput(input)
  }

  async send(input: SendTerminalInput, scope?: TerminalScopeGuardContext, callerSignal?: AbortSignal): Promise<SendResult> {
    const trimmedId = input.id.trim()
    const dedupKey = input.requestId?.trim() ? `${trimmedId}:${input.requestId.trim()}` : undefined
    if (dedupKey) {
      const inFlight = this.#inFlightSends.get(dedupKey)
      if (inFlight) { try { return { ...(await inFlight), deduplicated: true } } catch { /* retry on failure */ } }
    }
    const sendId = randomUUID()
    this.#activeSends.set(sendId, { sendId, terminalId: trimmedId })
    const run = this.#locks.enqueue(`term:${trimmedId}`, async () => {
      const session = this.#resolveOpenSession(input.id, scope)
      this.#assertGeneration(session, input.expectedGeneration)
      validateSendInput(input)
      const settledKey = dedupKey ? `${dedupKey}:${session.generation}` : undefined
      if (settledKey && this.#sendDedup.has(settledKey)) return { id: session.id, accepted: true, deduplicated: true, generation: session.generation }
      const linked = linkAbortSignals([callerSignal, this.#stopController.signal])
      try {
        await this.#ensureActor(session).sendInput({
          text: input.text, enter: input.enter, keys: input.keys, bracketedPaste: input.bracketedPaste,
          enterDelayMs: input.enterDelayMs, steps: input.steps, humanInteraction: false, signal: linked.signal,
        })
      } finally { linked.cleanup() }
      if (settledKey) this.#sendDedup.record(settledKey)
      return { id: session.id, accepted: true, deduplicated: false, generation: session.generation }
    })
    if (dedupKey) this.#inFlightSends.set(dedupKey, run)
    try { return await run } finally {
      this.#activeSends.delete(sendId)
      if (dedupKey && this.#inFlightSends.get(dedupKey) === run) this.#inFlightSends.delete(dedupKey)
    }
  }

  async wait(input: WaitTerminalInput, scope?: TerminalScopeGuardContext, callerSignal?: AbortSignal): Promise<TerminalWaitResult> {
    const session = this.#resolveOpenSession(input.id, scope)
    const timeoutMs = input.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS
    if (!Number.isFinite(timeoutMs) || timeoutMs < 100 || timeoutMs > MAX_WAIT_TIMEOUT_MS) {
      throw new HelmxError('validation_error', `wait timeoutMs must be between 100 and ${MAX_WAIT_TIMEOUT_MS}`, 400, { timeoutMs })
    }
    let matchText: string | undefined
    if (input.matchText !== undefined) {
      if (typeof input.matchText !== 'string' || input.matchText.length < 1 || input.matchText.length > MAX_WAIT_MATCH_TEXT_LENGTH) {
        throw new HelmxError('validation_error', `wait matchText must be between 1 and ${MAX_WAIT_MATCH_TEXT_LENGTH} characters`, 400)
      }
      matchText = input.matchText
    }
    const caseSens = input.matchCaseSensitive === true
    const targets = new Set<TerminalWaitTarget>(input.targets?.length ? input.targets : matchText ? MATCH_TEXT_DEFAULT_WAIT_TARGETS : DEFAULT_WAIT_TARGETS)
    const actor = this.#ensureActor(session)
    const includeTail = input.includeTailLines ?? 0

    const buildRes = (status: TerminalWaitResult['status'], matchedTarget?: TerminalWaitMatchedTarget, matchedLine?: string): TerminalWaitResult => {
      const rt = actor.getDetailedRuntime()
      const tail = includeTail > 0 ? this.#redact(actor.getRingBufferCompletedText(includeTail).content) : undefined
      return {
        id: session.id, status, ...(matchedTarget ? { matchedTarget } : {}), ...(matchedLine !== undefined ? { matchedLine } : {}),
        processState: rt.processState, agentSignal: rt.agentSignal, generation: actor.session.generation, ...(tail !== undefined ? { tail } : {}),
      }
    }
    const checkMatch = (): TerminalWaitTarget | undefined => {
      const rt = actor.getDetailedRuntime()
      if (targets.has('exited') && rt.processState === 'exited') return 'exited'
      if (targets.has('offline') && rt.processState === 'offline') return 'offline'
      if (targets.has('needs_attention') && rt.agentSignal.kind === 'needs_attention') return 'needs_attention'
      if (targets.has('idle_hint') && rt.agentSignal.kind === 'idle_hint' && !actor.isInSendGrace()) return 'idle_hint'
      return undefined
    }
    const matchLines = (lines: readonly string[]) => (matchText !== undefined ? findMatchingTextLine(lines, matchText, caseSens, this.#redact) : undefined)

    if (callerSignal?.aborted || this.#stopController.signal.aborted) return buildRes('cancelled')
    if (actor.isPipeAttached) await actor.refreshMetadata().catch(() => undefined)
    if (matchText !== undefined) {
      const ringHit = matchLines(actor.getRingBufferCompletedLines(50))
      if (ringHit !== undefined) return buildRes('matched', 'match_text', ringHit)
      if (actor.isPipeAttached) {
        const screenHit = matchLines(await actor.captureVisibleScreenLines().catch(() => []))
        if (screenHit !== undefined) return buildRes('matched', 'match_text', screenHit)
      }
    }
    const immediate = checkMatch()
    if (immediate !== undefined) return buildRes('matched', immediate)

    const waitId = randomUUID()
    this.#activeWaits.set(waitId, { waitId, terminalId: session.id, nodeId: session.nodeId })
    return new Promise<TerminalWaitResult>((resolve) => {
      let settled = false, refreshInFlight = false
      const finish = (status: TerminalWaitResult['status'], matchedTarget?: TerminalWaitMatchedTarget, matchedLine?: string): void => {
        if (settled) return
        settled = true
        clearTimeout(timer); clearInterval(metaTimer); unsubState(); unsubOutput?.()
        callerSignal?.removeEventListener('abort', onAbort)
        this.#stopController.signal.removeEventListener('abort', onAbort)
        this.#activeWaits.delete(waitId)
        resolve(buildRes(status, matchedTarget, matchedLine))
      }
      const onAbort = () => finish('cancelled')
      const unsubState = actor.subscribeState(() => { const hit = checkMatch(); if (hit) finish('matched', hit) })
      const unsubOutput = matchText !== undefined ? actor.subscribeOutput((lines) => { const h = matchLines(lines); if (h !== undefined) finish('matched', 'match_text', h) }) : undefined
      const metaTimer = setInterval(() => {
        if (settled || refreshInFlight || !actor.isPipeAttached) return
        refreshInFlight = true
        void (async () => {
          try {
            await actor.refreshMetadata().catch(() => undefined)
            if (!settled && matchText !== undefined && actor.isPipeAttached) {
              const h = matchLines(await actor.captureVisibleScreenLines().catch(() => []))
              if (h !== undefined) { finish('matched', 'match_text', h); return }
            }
          } finally {
            refreshInFlight = false
            if (!settled) { const hit = checkMatch(); if (hit) finish('matched', hit) }
          }
        })()
      }, 250)
      metaTimer.unref?.()
      const timer = setTimeout(() => finish('timeout'), timeoutMs)
      timer.unref?.()
      callerSignal?.addEventListener('abort', onAbort, { once: true })
      this.#stopController.signal.addEventListener('abort', onAbort, { once: true })
      if (callerSignal?.aborted || this.#stopController.signal.aborted) { finish('cancelled'); return }
      const postRing = matchLines(actor.getRingBufferCompletedLines(50))
      if (postRing !== undefined) { finish('matched', 'match_text', postRing); return }
      const postHit = checkMatch()
      if (postHit) finish('matched', postHit)
    })
  }

  async restart(input: { id: string; expectedGeneration?: number }, scope?: TerminalScopeGuardContext): Promise<{ item: TerminalViewItem }> {
    return this.#locks.enqueue(`term:${input.id}`, async () => {
      const session = this.#resolveOpenSession(input.id, scope)
      this.#assertGeneration(session, input.expectedGeneration)
      const { capabilities: caps, runtimeContext, adapter, probeEpoch } = await this.#requireOnlineTerminalNode(session.nodeId, false)
      const launch = this.#getLaunch().sessions[session.id]
      const launchEnv = this.#buildLaunchEnv(session.id, session.ownerId, launch?.env)
      const restartCwd = await this.#resolveRestartCwd(session, runtimeContext, scope)
      this.#assertProbeEpochFresh(session.nodeId, probeEpoch, 'terminal restart')

      const execOpts = { cwd: restartCwd, env: launch?.env, detached: true, timeoutMs: 15_000 }
      const respawnRes = await this.#execAdapter(session.nodeId, adapter, runtimeContext, adapter.buildRespawnPaneArgs(runtimeContext, {
        ownerId: session.ownerId, target: session.tmuxSessionName, cwd: restartCwd, env: launchEnv, command: launch?.command, args: launch?.args,
      }), execOpts)
      if (respawnRes.exitCode !== 0) {
        this.#assertProbeEpochFresh(session.nodeId, probeEpoch, 'terminal restart fallback')
        const recreateRes = await this.#execAdapter(session.nodeId, adapter, runtimeContext, adapter.buildNewSessionArgs(runtimeContext, {
          ownerId: session.ownerId, sessionName: session.tmuxSessionName, cwd: restartCwd, env: launchEnv, command: launch?.command, args: launch?.args,
        }), execOpts)
        if (recreateRes.exitCode !== 0) {
          const { message } = await this.#formatWithStartupLog(`Failed to restart terminal '${session.id}': ${recreateRes.stderr.trim() || `exit ${recreateRes.exitCode}`}`, session.nodeId, runtimeContext)
          throw new HelmxError('terminal_restart_failed', message, 500)
        }
        await this.#stampSessionOptions(session.nodeId, session.tmuxSessionName, session.id, session.ownerId, caps, adapter, runtimeContext)
      }

      const updated: TerminalSession = { ...session, generation: session.generation + 1 }
      await this.#mutateSessions((cur) => cur.map((s) => (s.id === session.id ? updated : s)))
      const actor = this.#ensureActor(updated, launch)
      actor.updateSession(updated)
      actor.markProcessState('running', { exitCode: null })
      if (!actor.isPipeAttached) await actor.attach()
      else await actor.refreshMetadata().catch(() => undefined)
      this.#publishSummary()
      return { item: this.#toViewItem(updated) }
    })
  }

  async #resolveRestartCwd(session: TerminalSession, ctx: NodeTerminalRuntimeContext, scope?: TerminalScopeGuardContext): Promise<string> {
    if (ctx.platform !== 'win32') return session.cwd
    const canonicalize = this.#requireWindowsCanonicalizer(session.nodeId, 'restart', scope?.canonicalizePath ?? this.#opts.provider.canonicalizePath)
    if (scope?.restricted) {
      const v = await assertCreateAllowedByScope({ scope: { ...scope, platform: 'win32', canonicalizePath: canonicalize }, nodeId: session.nodeId, cwd: session.cwd, presets: this.#effectivePresets() })
      return v?.canonicalTarget ?? session.cwd
    }
    return this.#canonicalizeUnrestrictedWindowsCwd(session.nodeId, session.cwd, canonicalize)
  }

  async rename(input: { id: string; title: string }, scope?: TerminalScopeGuardContext): Promise<{ item: TerminalViewItem }> {
    const title = validateTerminalTitle(input.title)
    return this.#locks.enqueue(`term:${input.id}`, async () => {
      const session = this.#resolveOpenSession(input.id, scope)
      const updated: TerminalSession = { ...session, title }
      await this.#mutateSessions((cur) => cur.map((s) => (s.id === session.id ? updated : s)))
      this.#actors.get(session.id)?.updateSession(updated)
      this.#publishSummary()
      return { item: this.#toViewItem(updated) }
    })
  }

  async close(input: { id: string }, scope?: TerminalScopeGuardContext): Promise<{ id: string; closed: boolean; tombstoned: boolean }> {
    const trimmed = input.id.trim()
    return this.#locks.enqueue(`term:${trimmed}`, async () => {
      const session = this.#getSessions().find((s) => s.id === trimmed)
      if (!session) throw new HelmxError('not_found', `Terminal '${input.id}' not found`, 404, { id: input.id })
      assertTerminalAccessAllowedByScope(scope, session)
      const actor = this.#actors.get(session.id)
      if (actor) { actor.dispose(1000, 'terminal_closed'); this.#actors.delete(session.id) }
      const status: RemoteKillStatus = this.#opts.provider.getNodeInfo(session.nodeId)?.online ? await this.#killOwnedRemoteSession(session) : 'unconfirmed'
      if (status === 'unconfirmed') {
        await this.#mutateSessions((cur) => cur.map((s) => (s.id === session.id ? { ...s, desiredState: 'closing' } : s)))
        this.#publishSummary()
        return { id: session.id, closed: true, tombstoned: true }
      }
      await this.#removeSessions(new Set([session.id]))
      this.#publishSummary()
      return { id: session.id, closed: true, tombstoned: false }
    })
  }

  async clear(input: { id: string }, scope?: TerminalScopeGuardContext): Promise<TerminalClearResult> {
    return this.#locks.enqueue(`term:${input.id}`, async () => {
      const session = this.#resolveOpenSession(input.id, scope)
      if (!this.#opts.provider.getNodeInfo(session.nodeId)?.online) {
        throw new HelmxError('node_offline', `Compute node '${session.nodeId}' is offline; cannot clear terminal '${session.id}'`, 409, { id: session.id, nodeId: session.nodeId })
      }
      const actor = this.#ensureActor(session)
      if (!actor.isPipeAttached) await actor.attach()
      const res = await actor.clearScreen()
      return { id: session.id, clearedHistory: res.clearedHistory, alternateScreen: res.alternateScreen }
    })
  }

  async pruneExited(input?: { nodeId?: string; onlyClean?: boolean }, scope?: TerminalScopeGuardContext): Promise<TerminalPruneExitedResult> {
    const listed = this.list({ nodeId: input?.nodeId }, scope).items
    const candidates = listed.filter((item) => item.processState === 'exited' && (input?.onlyClean !== true || item.exitCode === 0))
    const closedIds: string[] = [], tombstonedIds: string[] = []
    for (const item of candidates) {
      try {
        const res = await this.close({ id: item.id }, scope)
        if (res.tombstoned) tombstonedIds.push(item.id)
        else if (res.closed) closedIds.push(item.id)
      } catch (err) {
        if (err instanceof HelmxError && err.code === 'not_found') continue
        throw err
      }
    }
    return { closedIds, tombstonedIds, skippedCount: Math.max(0, listed.length - candidates.length) }
  }

  resolveWorkspace(terminalId: string): { id: string; nodeId: string; cwd: string; title: string } | undefined {
    const clean = terminalId.trim()
    const s = clean ? this.#getSessions().find((x) => x.id === clean && x.desiredState === 'open') : undefined
    return s && s.cwd.trim() ? { id: s.id, nodeId: s.nodeId, cwd: s.cwd, title: s.title } : undefined
  }

  presetsList(): { items: TerminalPublicPreset[] } { return { items: this.#effectivePresets().map(toPublicPreset) } }
  #effectivePresets(): TerminalPreset[] { return mergePresets(this.#opts.presetsDoc.get(), this.#getLaunch().presets) }

  async presetSave(input: PresetSaveInput): Promise<{ item: TerminalPublicPreset }> {
    return this.#locks.enqueue('__presets_doc__', async () => {
      const { nextDoc, nextLaunch, saved } = savePresetInDoc(this.#opts.presetsDoc.get(), input, this.#getLaunch().presets)
      await this.#persistPresets(nextDoc, nextLaunch)
      return { item: saved }
    })
  }

  async presetDelete(input: { id: string }): Promise<{ id: string; deleted: boolean; resetToBuiltin: boolean }> {
    return this.#locks.enqueue('__presets_doc__', async () => {
      const { nextDoc, nextLaunch, deleted, resetToBuiltin } = deletePresetFromDoc(this.#opts.presetsDoc.get(), input.id, this.#getLaunch().presets)
      await this.#persistPresets(nextDoc, nextLaunch)
      return { id: input.id.trim(), deleted, resetToBuiltin }
    })
  }

  completeTerminals(input?: { query?: string; limit?: number; nodeId?: string }, scope?: TerminalScopeGuardContext): { items: TerminalCompletionItem[] } {
    const q = (input?.query ?? '').trim().toLowerCase()
    const limit = Math.max(1, Math.min(50, Math.floor(input?.limit ?? 20)))
    const listed = this.list({ nodeId: input?.nodeId }, scope).items
    const matched = q ? listed.filter((i) => [i.title, i.id, i.nodeId, i.cwd, i.presetId].some((f) => f.toLowerCase().includes(q))) : [...listed]
    const score = (x: TerminalViewItem) => (x.agentSignal.kind === 'needs_attention' ? 3 : x.unreadAttention ? 2 : x.processState === 'running' ? 1 : 0)
    matched.sort((a, b) => score(b) - score(a) || b.createdAt - a.createdAt)
    return {
      items: matched.slice(0, limit).map((item) => ({
        id: item.id, label: item.title, insertText: '', hint: `${item.nodeId} · ${item.cwd} · ${item.processState}`, icon: 'terminal',
        reference: {
          provider: TERMINAL_PLUGIN_ID, id: item.id, label: item.title, hint: `${item.nodeId} · ${item.cwd}`, icon: 'terminal',
          target: `screen:${TERMINAL_PLUGIN_ID}/${TERMINAL_SCREEN_ID}?id=${encodeURIComponent(item.id)}`,
        },
      })),
    }
  }

  async presetModels(input: { presetId: string; nodeId?: string; refresh?: boolean }, scope?: TerminalScopeGuardContext): Promise<TerminalPresetModelsResult> {
    const presetId = input.presetId.trim()
    const preset = this.#effectivePresets().find((p) => p.id === presetId)
    if (!preset) throw new HelmxError('not_found', `Terminal preset '${presetId}' not found`, 404, { presetId })
    const targetNodeId = input.nodeId?.trim() || 'local'
    if (scope?.restricted === true && scope.conversationNodeId !== undefined && targetNodeId !== scope.conversationNodeId) {
      throw new HelmxError('path_outside_workspace', `path_outside_workspace: probing models on node '${targetNodeId}' is outside conversation node '${scope.conversationNodeId}'`, 403, { nodeId: targetNodeId, conversationNodeId: scope.conversationNodeId })
    }
    if (!preset.modelFlag) return { presetId: preset.id, supported: false, probed: false, items: [] }
    const staticItems: TerminalPresetModelItem[] = (preset.models ?? []).map((m) => ({ id: m.id, label: m.label, source: 'static' }))
    const baseMeta = { presetId: preset.id, supported: true, modelFlag: preset.modelFlag, ...(preset.defaultModel !== undefined ? { defaultModel: preset.defaultModel } : {}) }
    if (preset.id !== 'agy' || preset.command !== 'agy') return { ...baseMeta, probed: false, items: staticItems }
    if (!this.#opts.provider.getNodeInfo(targetNodeId)?.online) return { ...baseMeta, probed: false, probeReason: 'node_offline', items: staticItems }

    const cacheKey = `${targetNodeId}:${preset.id}`
    if (input.refresh !== true) {
      const cached = this.#modelProbeCache.get(cacheKey)
      if (cached && cached.expiresAt > this.#now()) return { ...baseMeta, probed: true, items: cached.items.map((i) => ({ ...i })) }
    }
    let inFlight = this.#modelProbeInFlight.get(cacheKey)
    if (!inFlight) {
      inFlight = this.#runAgyModelsProbe(targetNodeId, preset.models, cacheKey).finally(() => {
        if (this.#modelProbeInFlight.get(cacheKey) === inFlight) this.#modelProbeInFlight.delete(cacheKey)
      })
      this.#modelProbeInFlight.set(cacheKey, inFlight)
    }
    const res = await inFlight
    return { ...baseMeta, probed: res.probed, ...(res.probeReason !== undefined ? { probeReason: res.probeReason } : {}), items: res.items.map((i) => ({ ...i })) }
  }

  async #runAgyModelsProbe(nodeId: string, staticModels: readonly TerminalPresetModelOption[] | undefined, cacheKey: string) {
    const staticItems: TerminalPresetModelItem[] = (staticModels ?? []).map((m) => ({ id: m.id, label: m.label, source: 'static' }))
    const fail = (probeReason: string) => ({ items: staticItems, probed: false, probeReason })
    if (!this.#opts.provider.execEnv) return fail('exec_env_unavailable')
    if (this.#stopped || this.#stopController.signal.aborted) return fail('plugin_stopped')
    try {
      const res = await this.#opts.provider.execEnv({ command: ['agy', 'models'], nodeId, timeoutMs: PRESET_MODELS_PROBE_TIMEOUT_MS }, { signal: this.#stopController.signal })
      if (this.#stopped || this.#stopController.signal.aborted) return fail('plugin_stopped')
      if (res.timedOut) return fail('timeout')
      if (!res.ok || (res.exitCode !== null && res.exitCode !== 0)) {
        const lo = res.output.toLowerCase()
        return fail(res.exitCode === 127 || lo.includes('enoent') || lo.includes('not found') || lo.includes('no such file') ? 'command_not_found' : `exit_${res.exitCode ?? 'error'}`)
      }
      const parsed = parseAgyModelsOutput(res.output)
      if (!parsed.length) return fail('empty_output')
      const merged = mergePresetModelItems(parsed, staticModels)
      this.#modelProbeCache.set(cacheKey, { items: merged, expiresAt: this.#now() + PRESET_MODELS_CACHE_TTL_MS })
      return { items: merged, probed: true }
    } catch (err) {
      if (err instanceof HelmxError) return fail(err.code)
      const msg = errorMessageOf(err).toLowerCase()
      return fail(msg.includes('abort') ? 'aborted' : msg.includes('enoent') || msg.includes('not found') ? 'command_not_found' : 'probe_failed')
    }
  }

  getOpenSession(id: string, scope?: TerminalScopeGuardContext): TerminalSession { return this.#resolveOpenSession(id, scope) }

  markRead(input: { id?: string; all?: boolean }, scope?: TerminalScopeGuardContext): { cleared: number } {
    const trimmedId = input.id?.trim()
    const hasId = Boolean(trimmedId), hasAll = input.all === true
    if (hasId === hasAll) {
      throw new HelmxError('validation_error', 'Must specify exactly one of id or all: true', 400, {
        ...(input.id !== undefined ? { id: input.id } : {}), ...(input.all !== undefined ? { all: input.all } : {}),
      })
    }
    const targets = hasId ? [this.#resolveOpenSession(trimmedId!, scope).id] : this.list(undefined, scope).items.map((i) => i.id)
    let cleared = 0
    for (const id of targets) if (this.#actors.get(id)?.clearUnreadAttention() === true) cleared += 1
    if (cleared > 0) this.#publishSummary()
    return { cleared }
  }

  getSessionIds(): Set<string> { return new Set(this.#getSessions().map((s) => s.id)) }

  async reconcile(targetNodeId?: string): Promise<void> {
    if (this.#stopped) return
    const allSessions = this.#getSessions()
    const nodeIds = new Set(allSessions.filter((s) => targetNodeId === undefined || s.nodeId === targetNodeId).map((s) => s.nodeId))
    const removedTombstones = new Set<string>()
    for (const nodeId of nodeIds) {
      const node = this.#opts.provider.getNodeInfo(nodeId)
      const nodeSessions = allSessions.filter((s) => s.nodeId === nodeId)
      if (!node?.online) {
        for (const s of nodeSessions) if (s.desiredState === 'open') this.#ensureActor(s).markProcessState('offline')
        continue
      }
      let caps: NodeTmuxCapabilities
      try { caps = (await this.probeNode({ nodeId })).capabilities } catch { continue }
      const probeEpoch = this.#nodeProbes.epochOf(nodeId)
      const runtimeContext = this.#nodeProbes.getRuntimeContext(nodeId)
      if (!caps.available || caps.status !== 'ready' || !runtimeContext) continue
      const adapter = getAdapter(runtimeContext.platform)
      const listed = await this.#listRemoteSessions(nodeId, this.ownerId, adapter, runtimeContext)
      if (listed.kind === 'error' || !this.#nodeProbes.isFresh(nodeId, probeEpoch, this.#stopped)) continue

      const owned = new Map<string, ListedTmuxSession>()
      for (const e of listed.entries) if (e.ownerId === this.ownerId && e.terminalId) owned.set(e.terminalId, e)
      for (const session of nodeSessions) {
        if (!this.#nodeProbes.isFresh(nodeId, probeEpoch, this.#stopped)) break
        const remote = owned.get(session.id)
        if (session.desiredState === 'closing') {
          if (remote && remote.ownerId === this.ownerId) {
            const killRes = await this.#execAdapter(nodeId, adapter, runtimeContext, adapter.buildKillSessionArgs(runtimeContext, this.ownerId, remote.sessionName), { timeoutMs: 10_000 }).catch(() => ({ stdout: '', stderr: '', exitCode: 1 as number | null }))
            if (killRes.exitCode !== 0) continue
          }
          removedTombstones.add(session.id)
          continue
        }
        const actor = this.#ensureActor(session)
        if (!remote) { actor.detach(); actor.markProcessState('exited'); continue }
        actor.markProcessState(remote.paneDead ? 'exited' : 'running', { exitCode: remote.paneDead ? remote.exitCode : null })
        await actor.attach().catch(() => undefined)
      }
    }
    if (removedTombstones.size > 0) await this.#removeSessions(removedTombstones)
    this.#publishSummary()
  }

  nodeBusyReason(nodeId: string): string | undefined {
    for (const w of this.#activeWaits.values()) if (w.nodeId === nodeId) return `terminal '${w.terminalId}' has an active wait operation`
    const now = this.#now()
    for (const a of this.#actors.values()) {
      if (a.session.nodeId === nodeId && a.attachedClients > 0 && a.lastHumanInteractionAt > 0 && now - a.lastHumanInteractionAt <= ACTIVE_INTERACTION_BUSY_WINDOW_MS) {
        return `terminal '${a.id}' has recent interactive user input`
      }
    }
    return undefined
  }

  liveTasks(): string[] { return [...this.#activeSends.values()].map((e) => `terminal-send:${e.terminalId}:${e.sendId}`) }

  inUse(): PluginInUseItem[] {
    const items: PluginInUseItem[] = []
    for (const s of this.#getSessions()) {
      if (s.desiredState !== 'open') continue
      const n = this.#actors.get(s.id)?.attachedClients ?? 0
      items.push({ kind: 'terminal', id: s.id, label: n > 0 ? `${s.title} (${s.nodeId}, ${n} attached client${n === 1 ? '' : 's'})` : `${s.title} (${s.nodeId})` })
    }
    for (const w of this.#activeWaits.values()) items.push({ kind: 'terminal_wait', id: w.waitId, label: `active wait on terminal ${w.terminalId}` })
    return items
  }

  /** Deterministic 5-step lossless `stop()` (NEVER kills any node multiplexer server or session). */
  async stop(): Promise<void> {
    this.#stopped = true
    this.#stopController.abort()
    try { this.#opts.onRevokeChannels?.() } catch { /* best effort */ }
    for (const a of this.#actors.values()) a.closeAllClients(4009, 'plugin_stopped')
    for (const a of this.#actors.values()) a.dispose(4009, 'plugin_stopped')
    this.#actors.clear()
    while (this.#unsubscribes.length > 0) try { this.#unsubscribes.pop()?.() } catch { /* ignore */ }
    this.#sendDedup.clear(); this.#inFlightSends.clear(); this.#nodeProbes.invalidateAll()
    this.#modelProbeCache.clear(); this.#modelProbeInFlight.clear()
    await this.#locks.drain()
    await Promise.all([this.#opts.sessionsDoc.flush(), this.#opts.presetsDoc.flush(), this.#opts.launchDoc.flush()])
  }

  // Internal helpers
  #resolveOpenSession(id: string, scope?: TerminalScopeGuardContext): TerminalSession {
    const s = this.#requireOpenSession(id)
    assertTerminalAccessAllowedByScope(scope, s)
    return s
  }

  #assertGeneration(session: TerminalSession, expected?: number): void {
    if (expected !== undefined && expected !== session.generation) {
      throw new HelmxError('terminal_generation_conflict', `Generation conflict on terminal '${session.id}': expected ${expected}, current ${session.generation}`, 409, { id: session.id, expectedGeneration: expected, currentGeneration: session.generation })
    }
  }

  #assertProbeEpochFresh(nodeId: string, probeEpoch: number, phase: string): void {
    this.#nodeProbes.assertEpochFresh(nodeId, probeEpoch, phase, { stopped: this.#stopped, isNodeOnline: this.#opts.provider.getNodeInfo(nodeId)?.online === true })
  }

  #invalidateNodeRuntimeContext(nodeId: string, invalidCaps?: NodeTmuxCapabilities): number {
    const next = this.#nodeProbes.invalidate(nodeId, invalidCaps)
    for (const a of this.#actors.values()) if (a.session.nodeId === nodeId) a.invalidateRuntimeContext()
    return next
  }

  #syncNodeRuntimeContext(nodeId: string, caps: NodeTmuxCapabilities, ctx: NodeTerminalRuntimeContext): void {
    this.#nodeProbes.syncReady(nodeId, caps, ctx)
    const adapter = getAdapter(ctx.platform)
    for (const a of this.#actors.values()) if (a.session.nodeId === nodeId) { a.updateCapabilities(caps); a.updateRuntimeContext(ctx, adapter) }
  }

  async #requireOnlineTerminalNode(nodeId: string, checkExists: boolean) {
    const node = this.#opts.provider.getNodeInfo(nodeId)
    if (checkExists && !node) throw new HelmxError('not_found', `Compute node '${nodeId}' not found`, 404, { nodeId })
    if (!node?.online) throw new HelmxError('node_offline', `Compute node '${nodeId}' is offline`, 409, { nodeId })
    const probe = await this.probeNode({ nodeId })
    const cachedCaps = this.#nodeProbes.getCapabilities(nodeId)
    const runtimeContext = this.#nodeProbes.getRuntimeContext(nodeId)
    const probeEpoch = this.#nodeProbes.epochOf(nodeId)
    if (this.#stopped || !cachedCaps || !cachedCaps.available || cachedCaps.status !== 'ready' || !runtimeContext) {
      throw buildNodeBackendUnavailableError(nodeId, cachedCaps ?? probe.capabilities)
    }
    return { capabilities: cachedCaps, runtimeContext, adapter: getAdapter(runtimeContext.platform), probeEpoch }
  }

  #buildLaunchEnv(id: string, ownerId: string, env?: Record<string, string>): Record<string, string> {
    return { COLORTERM: 'truecolor', ...(env ?? {}), HELMX_TERMINAL_ID: id, HELMX_TMUX_SOCKET: tmuxSocketName(ownerId) }
  }

  #redactText(text: string): string {
    return this.#redact(this.#opts.provider.redactText ? this.#opts.provider.redactText(text) : text)
  }

  async #execAdapter(nodeId: string, adapter: MultiplexerAdapter, ctx: NodeTerminalRuntimeContext, args: readonly string[], options?: { cwd?: string; env?: Record<string, string>; detached?: boolean; timeoutMs?: number }) {
    const { env, unsetEnv } = adapter.buildExecEnv(ctx, options?.env)
    const cwd = options?.cwd ?? ctx.dataDir
    return this.#opts.provider.exec(nodeId, ctx.binaryPath, args, {
      ...(cwd !== undefined ? { cwd } : {}), ...(Object.keys(env).length ? { env } : {}),
      ...(unsetEnv.length ? { unsetEnv } : {}), ...(options?.detached ? { detached: true } : {}),
      timeoutMs: options?.timeoutMs ?? 10_000,
    })
  }

  async #readWindowsStartupLogTail(nodeId: string, ctx: NodeTerminalRuntimeContext): Promise<string | undefined> {
    if (ctx.backend !== 'psmux' || !ctx.dataDir || !this.#opts.provider.readTextFileTail) return undefined
    const raw = await this.#opts.provider.readTextFileTail(nodeId, ctx.dataDir, 'server-startup.log', 4096).catch(() => undefined)
    return raw?.trim() ? this.#redactText(raw.trim()) : undefined
  }

  async #resolveNodeBackend(nodeId: string): Promise<{ adapter: MultiplexerAdapter; runtimeContext: NodeTerminalRuntimeContext } | undefined> {
    const cached = this.#nodeProbes.getRuntimeContext(nodeId)
    if (cached) return { adapter: getAdapter(cached.platform), runtimeContext: cached }
    const node = this.#opts.provider.getNodeInfo(nodeId)
    if (!node?.online) return undefined
    if (node.platform === 'win32') {
      try {
        const probe = await this.probeNode({ nodeId })
        const fresh = this.#nodeProbes.getRuntimeContext(nodeId)
        if (probe.capabilities.status === 'ready' && fresh) return { adapter: getAdapter(fresh.platform), runtimeContext: fresh }
      } catch { /* fall through */ }
      return undefined
    }
    const platform = (node.platform ?? 'linux') as NodeJS.Platform
    return { adapter: getAdapter(platform), runtimeContext: { platform, backend: 'tmux', binaryPath: 'tmux' } }
  }

  async #listRemoteSessions(nodeId: string, ownerId: string, adapter: MultiplexerAdapter, ctx: NodeTerminalRuntimeContext): Promise<{ kind: 'ok'; entries: ListedTmuxSession[] } | { kind: 'error'; message: string }> {
    const res = await this.#execAdapter(nodeId, adapter, ctx, adapter.buildListSessionsArgs(ctx, ownerId), { timeoutMs: 10_000 })
      .catch((err) => ({ stdout: '', stderr: errorMessageOf(err), exitCode: 1 as number | null }))
    const parsed = adapter.parseListSessionsResult(res.stdout, res.stderr, res.exitCode ?? 1)
    if (parsed.kind === 'empty') return { kind: 'ok', entries: [] }
    if (parsed.kind === 'error') return { kind: 'error', message: parsed.message }
    return { kind: 'ok', entries: parseListSessionsOutput(parsed.stdout) }
  }

  async #persistPresets(nextDoc: TerminalPresetsDoc, nextLaunch: Record<string, TerminalLaunchConfig>): Promise<void> {
    this.#opts.presetsDoc.set(nextDoc)
    this.#opts.launchDoc.set({ ...this.#getLaunch(), presets: nextLaunch })
    await Promise.all([this.#opts.presetsDoc.flush(), this.#opts.launchDoc.flush()])
    this.#syncActorPresetPolicies()
  }

  #getSessions(): TerminalSession[] { return (this.#opts.sessionsDoc.get()?.items ?? []).map(toPublicSession) }

  async #normalizeSessionsDoc(): Promise<void> {
    await this.#locks.enqueue('__sessions_doc__', async () => {
      const stored = this.#opts.sessionsDoc.get()?.items ?? []
      const items = stored.map(toPublicSession)
      if (JSON.stringify(stored) === JSON.stringify(items)) return
      this.#opts.sessionsDoc.set({ items }); await this.#opts.sessionsDoc.flush()
    })
  }

  #getLaunch(): TerminalLaunchDoc {
    const cur = this.#opts.launchDoc.get()
    return { sessions: { ...(cur?.sessions ?? {}) }, presets: { ...(cur?.presets ?? {}) } }
  }

  async #mutateSessions(updater: (cur: TerminalSession[]) => TerminalSession[], launchUpdater?: (cur: TerminalLaunchDoc) => TerminalLaunchDoc): Promise<void> {
    await this.#locks.enqueue('__sessions_doc__', async () => {
      this.#opts.sessionsDoc.set({ items: updater(this.#getSessions()) })
      if (launchUpdater) this.#opts.launchDoc.set(launchUpdater(this.#getLaunch()))
      await Promise.all([this.#opts.sessionsDoc.flush(), ...(launchUpdater ? [this.#opts.launchDoc.flush()] : [])])
    })
  }

  async #removeSessions(ids: ReadonlySet<string>): Promise<void> {
    if (!ids.size) return
    const removed = this.#getSessions().filter((s) => ids.has(s.id))
    await this.#mutateSessions((cur) => cur.filter((s) => !ids.has(s.id)), (launch) => pruneSessionLaunch(launch, new Set(this.#getSessions().map((s) => s.id))))
    if (removed.length && this.#opts.onSessionsRemoved) await Promise.resolve(this.#opts.onSessionsRemoved(removed)).catch(() => undefined)
  }

  #requireOpenSession(id: string): TerminalSession {
    const trimmed = id.trim()
    const found = this.#getSessions().find((s) => s.id === trimmed && s.desiredState === 'open')
    if (!found) throw new HelmxError('not_found', `Terminal '${trimmed}' not found`, 404, { id: trimmed })
    return found
  }

  #ensureActor(session: TerminalSession, launch?: TerminalLaunchConfig): TerminalActor {
    const cachedCtx = this.#nodeProbes.getRuntimeContext(session.nodeId)
    const cachedCaps = this.#nodeProbes.getCapabilities(session.nodeId)
    const platform = (cachedCtx?.platform ?? cachedCaps?.platform ?? this.#opts.provider.getNodeInfo(session.nodeId)?.platform ?? 'linux') as NodeJS.Platform
    const hasFresh = cachedCtx !== undefined && cachedCaps !== undefined
    const effectiveCtx: NodeTerminalRuntimeContext = cachedCtx ?? { platform, backend: platform === 'win32' ? 'psmux' : 'tmux', binaryPath: platform === 'win32' ? 'psmux.exe' : 'tmux' }
    const adapter = getAdapter(effectiveCtx.platform)

    const existing = this.#actors.get(session.id)
    if (existing) {
      existing.updateSession(session)
      if (hasFresh) { existing.updateCapabilities(cachedCaps); existing.updateRuntimeContext(cachedCtx, adapter) }
      else existing.invalidateRuntimeContext()
      return existing
    }
    const preset = this.#effectivePresets().find((p) => p.id === session.presetId)
    const sessionLaunch = launch ?? this.#getLaunch().sessions[session.id]
    const fallbackCaps: NodeTmuxCapabilities = cachedCaps ?? {
      platform, supported: true, backend: effectiveCtx.backend, status: 'ready', available: true,
      supportsControlMode: true, supportsExtendedKeys: false, supportsAllowPassthrough: false,
      supportsSubscription: false, supportsPauseAfter: false, supportsSendKeysHexUtf8: effectiveCtx.backend === 'psmux',
      installedBinaries: {}, probedAt: 0,
    }
    const actor = new TerminalActor({
      session, preset, ...(sessionLaunch ? { launch: sessionLaunch } : {}), capabilities: fallbackCaps, adapter,
      runtimeContext: effectiveCtx, runtimeContextStale: !hasFresh, provider: this.#opts.provider,
      debounceMs: this.#opts.debounceMs, pendingIdleMs: this.#opts.pendingIdleMs, sendGraceMs: this.#opts.sendGraceMs,
      silenceMs: this.#opts.silenceMs, resizeDebounceMs: this.#opts.resizeDebounceMs, bgProcessWatchIntervalMs: this.#opts.bgProcessWatchIntervalMs,
      controlCommandTimeoutMs: this.#opts.controlCommandTimeoutMs, reconnectBackoffMs: this.#opts.reconnectBackoffMs, timers: this.#opts.timers,
      ensureRuntimeContext: async () => {
        const { capabilities, runtimeContext: fresh, adapter: freshAdapter } = await this.#requireOnlineTerminalNode(session.nodeId, false)
        return { capabilities, runtimeContext: fresh, adapter: freshAdapter }
      },
      resolveForegroundPresetPolicy: (cmd) => this.#resolvePresetPolicyForCommand(cmd),
      onStateChange: (_a, discreteChanged) => { if (discreteChanged) this.#publishSummary() },
      onClientCountChange: () => this.#publishSummary(),
    })
    this.#actors.set(session.id, actor)
    return actor
  }

  #resolvePresetPolicyForCommand(command: string): TerminalPresetPolicy | null {
    const norm = normalizeCommandName(command)
    if (!norm) return null
    for (const p of this.#effectivePresets()) {
      if (!p.statusStrategy || p.statusStrategy === 'shell') continue
      const cands = [normalizeCommandName(p.command), normalizeCommandName(p.probeBinary), ...(!p.command && !p.probeBinary ? [normalizeCommandName(p.id)] : [])].filter(Boolean)
      if (cands.includes(norm)) {
        return { statusStrategy: p.statusStrategy, ...(p.blockedPatterns ? { blockedPatterns: p.blockedPatterns } : {}), ...(p.workingPatterns ? { workingPatterns: p.workingPatterns } : {}) }
      }
    }
    return null
  }

  #syncActorPresetPolicies(): void {
    const byId = new Map(this.#effectivePresets().map((p) => [p.id, p]))
    for (const a of this.#actors.values()) {
      const p = byId.get(a.session.presetId)
      if (p) a.updatePresetPolicy({ statusStrategy: p.statusStrategy ?? 'shell', blockedPatterns: p.blockedPatterns, workingPatterns: p.workingPatterns })
      else a.refreshRuntimePresetPolicy()
    }
  }

  #toViewItem(session: TerminalSession): TerminalViewItem {
    const node = this.#opts.provider.getNodeInfo(session.nodeId)
    const rt: TerminalDetailedRuntime = this.#actors.get(session.id)?.getDetailedRuntime() ?? {
      id: session.id, processState: node?.online ? 'starting' : 'offline',
      agentSignal: { kind: 'unknown', source: 'none', confidence: 'low', updatedAt: session.createdAt },
      unreadAttention: false, attachedClients: 0, cols: DEFAULT_TERMINAL_COLS, rows: DEFAULT_TERMINAL_ROWS,
    }
    return {
      ...session, processState: rt.processState, agentSignal: rt.agentSignal, unreadAttention: rt.unreadAttention, attachedClients: rt.attachedClients,
      ...(rt.foregroundCommand !== undefined ? { foregroundCommand: rt.foregroundCommand } : {}),
      ...(rt.activeProcess !== undefined ? { activeProcess: rt.activeProcess } : {}),
      ...(rt.paneTitle !== undefined ? { paneTitle: rt.paneTitle } : {}),
      cols: rt.cols, rows: rt.rows,
      ...(rt.exitCode !== undefined ? { exitCode: rt.exitCode } : {}),
      ...(rt.lastActivityAt !== undefined ? { lastActivityAt: rt.lastActivityAt } : {}),
      ...(rt.errorMessage !== undefined ? { errorMessage: rt.errorMessage } : {}),
      nodeOnline: node?.online === true,
    }
  }

  #resolveSummarySubtitle(session: TerminalSession, rt?: TerminalDetailedRuntime): string | undefined {
    const remote = session.nodeId !== 'local' ? session.nodeId : undefined
    if (!rt) return remote
    if (rt.processState === 'error' && rt.errorMessage !== undefined) return sanitizeSignalSummary(this.#redact(rt.errorMessage)) ?? remote
    if (rt.agentSignal.kind === 'needs_attention' && rt.agentSignal.summary !== undefined) return sanitizeSignalSummary(this.#redact(rt.agentSignal.summary)) ?? remote
    return remote
  }

  #publishSummary(force = false): void {
    const next = projectTerminalSummary(
      this.#getSessions().filter((s) => s.desiredState === 'open').map((s) => {
        const actor = this.#actors.get(s.id)
        const rt = actor?.getDetailedRuntime()
        const subtitle = this.#resolveSummarySubtitle(s, rt)
        return rt
          ? { id: s.id, title: s.title, ...(subtitle ? { subtitle } : {}), processState: rt.processState, signalKind: rt.agentSignal.kind, unreadAttention: rt.unreadAttention, attachedClients: rt.attachedClients, ...(rt.exitCode !== undefined ? { exitCode: rt.exitCode } : {}) }
          : { id: s.id, title: s.title, ...(subtitle ? { subtitle } : {}), processState: this.#opts.provider.getNodeInfo(s.nodeId)?.online ? 'starting' : 'offline', signalKind: 'unknown', unreadAttention: false, attachedClients: 0 }
      }),
    )
    if (!force && this.#lastPublishedSummary && areTerminalSummariesEqual(this.#lastPublishedSummary, next)) return
    this.#lastPublishedSummary = next
    this.#opts.summaryDoc.set(next)
  }

  async #stampSessionOptions(nodeId: string, sessionName: string, terminalId: string, ownerId: string, caps: NodeTmuxCapabilities, adapter: MultiplexerAdapter, ctx: NodeTerminalRuntimeContext): Promise<void> {
    const required = [
      adapter.buildSetOptionArgs(ctx, ownerId, sessionName, '@helmx_owner', ownerId, 'session'),
      adapter.buildSetOptionArgs(ctx, ownerId, sessionName, '@helmx_term_id', terminalId, 'session'),
      adapter.buildSetOptionArgs(ctx, ownerId, sessionName, 'remain-on-exit', 'on', 'window'),
    ]
    for (const args of required) {
      const res = await this.#execAdapter(nodeId, adapter, ctx, args, { timeoutMs: 5_000 })
      if (res.exitCode !== 0) {
        throw new HelmxError('terminal_create_failed', `Failed to stamp ownership on ${adapter.kind} session '${sessionName}' (node '${nodeId}'): ${res.stderr.trim() || `exit ${res.exitCode}`}`, 500, { nodeId, sessionName, stderr: res.stderr })
      }
    }
    const optional: Array<[boolean, readonly string[]]> = [
      [caps.supportsExtendedKeys, adapter.buildSetOptionArgs(ctx, ownerId, sessionName, 'extended-keys', 'on', 'session')],
      [caps.supportsAllowPassthrough, adapter.buildSetOptionArgs(ctx, ownerId, sessionName, 'allow-passthrough', 'on', 'window')],
    ]
    for (const [on, args] of optional) if (on) await this.#execAdapter(nodeId, adapter, ctx, args, { timeoutMs: 5_000 }).catch(() => undefined)
  }

  async #killOwnedRemoteSession(session: TerminalSession): Promise<RemoteKillStatus> {
    const resolved = await this.#resolveNodeBackend(session.nodeId)
    if (!resolved) return 'unconfirmed'
    const { adapter, runtimeContext } = resolved
    const listed = await this.#listRemoteSessions(session.nodeId, session.ownerId, adapter, runtimeContext)
    if (listed.kind === 'error') return 'unconfirmed'
    const match = listed.entries.find((e) => e.sessionName === session.tmuxSessionName && e.ownerId === session.ownerId)
    if (!match) return 'absent'
    const res = await this.#execAdapter(session.nodeId, adapter, runtimeContext, adapter.buildKillSessionArgs(runtimeContext, session.ownerId, match.sessionName), { timeoutMs: 10_000 })
      .catch(() => ({ stdout: '', stderr: '', exitCode: 1 as number | null }))
    return res.exitCode === 0 ? 'killed' : 'unconfirmed'
  }
}
