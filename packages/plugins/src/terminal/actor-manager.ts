/**
 * `TerminalManager`: coordinates durable docs, singleton `TerminalActor`s,
 * all terminal actions, owner-verified `reconcile()`, `nodeBusyReason`/`inUse`,
 * `SendDedupCache` (`requestId` dedup), `expectedGeneration` CAS 409, and
 * lossless 5-step `stop()` (NEVER kills any node `tmux` server or session).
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
import {
  PSMUX_DEFAULT_UNSET_ENV,
  getAdapter,
  type MultiplexerAdapter,
  type NodeTerminalRuntimeContext,
} from './multiplexer-adapter.js'
import {
  buildWindowsProbeScript,
  parseWindowsProbeJson,
  type WindowsProbeResult,
} from './windows-probe.js'
import {
  NodeProbeCache,
  buildNodeBackendUnavailableError,
  makeStaleProbeCapabilities,
} from './node-probe-cache.js'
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

const DEFAULT_WAIT_TARGETS: readonly TerminalWaitTarget[] = [
  'needs_attention',
  'idle_hint',
  'exited',
  'offline',
]
const MATCH_TEXT_DEFAULT_WAIT_TARGETS: readonly TerminalWaitTarget[] = ['exited', 'offline']

class SendDedupCache {
  readonly #ttlMs: number
  readonly #maxEntries: number
  readonly #now: () => number
  readonly #entries = new Map<string, number>()

  constructor(
    ttlMs = SEND_DEDUP_TTL_MS,
    maxEntries = SEND_DEDUP_MAX_ENTRIES,
    now: () => number = () => Date.now(),
  ) {
    this.#ttlMs = ttlMs
    this.#maxEntries = maxEntries
    this.#now = now
  }

  has(key: string): boolean {
    const ts = this.#entries.get(key)
    if (ts === undefined) return false
    if (this.#now() - ts > this.#ttlMs) {
      this.#entries.delete(key)
      return false
    }
    this.#entries.delete(key)
    this.#entries.set(key, ts)
    return true
  }

  record(key: string): void {
    const now = this.#now()
    for (const [k, ts] of this.#entries) {
      if (now - ts > this.#ttlMs) this.#entries.delete(k)
    }
    this.#entries.delete(key)
    this.#entries.set(key, now)
    while (this.#entries.size > this.#maxEntries) {
      const oldest = this.#entries.keys().next().value
      if (oldest === undefined) break
      this.#entries.delete(oldest)
    }
  }

  clear(): void {
    this.#entries.clear()
  }
}

export interface TerminalManagerOptions {
  provider: TerminalPipeProvider
  identityDoc: TerminalDocStore<TerminalIdentityDoc>
  sessionsDoc: TerminalDocStore<TerminalSessionsDoc>
  presetsDoc: TerminalDocStore<TerminalPresetsDoc>
  /** Private (`public: false`) durable store for session / preset launch configuration. */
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
  /** Host redaction applied to `wait` snippets BEFORE length bounding. */
  redact?: TerminalRedact
  onRevokeChannels?: () => void
  /** Best-effort hook invoked after sessions are permanently removed from `sessionsDoc`. */
  onSessionsRemoved?: (removed: ReadonlyArray<TerminalSession>) => Promise<void> | void
}

export type {
  CreateTerminalInput,
  DuplicateTerminalInput,
  ReadTerminalInput,
  SendTerminalInput,
  WaitTerminalInput,
} from './contracts.js'

interface ActiveWaitRecord {
  waitId: string
  terminalId: string
  nodeId: string
}

interface ActiveSendRecord {
  sendId: string
  terminalId: string
}

interface SendResult {
  id: string
  accepted: boolean
  deduplicated: boolean
  generation: number
}

interface CreatePreflightReady {
  kind: 'ready'
  nodeId: string
  cwd: string
  preset: TerminalPreset
  scopeVerdict: ScopeCreateResolution | undefined
  memoizedCanonicalize: ((nodeId: string, targetPath: string) => Promise<string>) | undefined
  validatedCmd: { command?: string; args?: string[] }
  selectedModel: string | undefined
  mergedEnv: Record<string, string> | undefined
  explicitTitle: string | undefined
}

interface SpawnedTerminalSession {
  sessionName: string
  ownerId: string
  adapter: MultiplexerAdapter
  runtimeContext: NodeTerminalRuntimeContext
}

type RemoteKillStatus = 'killed' | 'absent' | 'unconfirmed'

function toWindowsCapabilities(result: WindowsProbeResult): NodeTmuxCapabilities {
  const supported = result.errorCode !== 'terminal_platform_unsupported'
  return {
    platform: 'win32',
    supported,
    backend: 'psmux',
    status: result.status,
    available: result.available,
    ...(result.version !== undefined ? { version: result.version } : {}),
    ...(result.arch !== undefined ? { arch: result.arch } : {}),
    ...(result.buildCommit !== undefined ? { buildCommit: result.buildCommit } : {}),
    ...(result.buildDate !== undefined ? { buildDate: result.buildDate } : {}),
    ...(result.defaultShell !== undefined ? { defaultShell: result.defaultShell } : {}),
    ...(result.managedBinDir !== undefined ? { managedBinDir: result.managedBinDir } : {}),
    ...(result.installHint !== undefined ? { installHint: result.installHint } : {}),
    supportsControlMode: result.available,
    supportsExtendedKeys: false,
    supportsAllowPassthrough: false,
    supportsSubscription: false,
    supportsPauseAfter: false,
    supportsSendKeysHexUtf8: result.available,
    installedBinaries: result.installedBinaries,
    probedAt: result.probedAt,
    ...(result.errorCode !== undefined ? { errorCode: result.errorCode } : {}),
    ...(result.errorMessage !== undefined ? { errorMessage: result.errorMessage } : {}),
  }
}

function generateOwnerId(): string {
  return randomBytes(6).toString('hex')
}

function generateTmuxSessionName(terminalId: string): string {
  return `term_${terminalId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24)}`
}

function assertIntRange(value: number, min: number, max: number, label: string, details?: Record<string, unknown>): void {
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < min || value > max) {
    throw new HelmxError('validation_error', `${label} must be an integer between ${min} and ${max}`, 400, details)
  }
}

function validateSendInput(input: SendTerminalInput): void {
  if (
    input.bracketedPaste !== undefined &&
    input.bracketedPaste !== 'auto' &&
    typeof input.bracketedPaste !== 'boolean'
  ) {
    throw new HelmxError('validation_error', "bracketedPaste must be 'auto', true, or false", 400)
  }
  if (input.enterDelayMs !== undefined) {
    assertIntRange(input.enterDelayMs, 0, MAX_ENTER_DELAY_MS, 'enterDelayMs', { enterDelayMs: input.enterDelayMs })
  }
  if (input.text !== undefined && utf8Encoder.encode(input.text).length > MAX_SEND_TEXT_BYTES) {
    throw new HelmxError('validation_error', `text exceeds maximum limit of ${MAX_SEND_TEXT_BYTES} bytes`, 400)
  }
  if (input.keys !== undefined) {
    if (input.keys.length > MAX_SEND_KEYS) {
      throw new HelmxError('validation_error', `keys exceeds maximum count of ${MAX_SEND_KEYS}`, 400)
    }
    for (const key of input.keys) {
      if (!isAllowedNamedKey(key)) {
        throw new HelmxError('validation_error', `Key '${key}' is not in the allowed named-key allowlist`, 400, { key })
      }
    }
  }
  if (input.steps !== undefined) {
    if (!Array.isArray(input.steps) || input.steps.length < 1 || input.steps.length > MAX_SEND_STEPS) {
      throw new HelmxError('validation_error', `steps must contain between 1 and ${MAX_SEND_STEPS} items`, 400)
    }
    let totalDelayMs = 0
    for (let i = 0; i < input.steps.length; i += 1) {
      const step = input.steps[i]
      if (step === null || typeof step !== 'object' || Array.isArray(step)) {
        throw new HelmxError('validation_error', `steps[${i}] must be an object`, 400)
      }
      const hasStepText = typeof step.text === 'string' && step.text.length > 0
      const hasStepKey = typeof step.key === 'string' && step.key.length > 0
      if (!hasStepText && !hasStepKey && step.delayMs === undefined) {
        throw new HelmxError(
          'validation_error',
          `steps[${i}] must specify at least one of text, key, or delayMs`,
          400,
          { index: i },
        )
      }
      if (step.text !== undefined) {
        if (typeof step.text !== 'string') {
          throw new HelmxError('validation_error', `steps[${i}].text must be a string`, 400)
        }
        if (utf8Encoder.encode(step.text).length > MAX_SEND_STEP_TEXT_BYTES) {
          throw new HelmxError(
            'validation_error',
            `steps[${i}].text exceeds maximum limit of ${MAX_SEND_STEP_TEXT_BYTES} bytes`,
            400,
            { index: i },
          )
        }
      }
      if (step.key !== undefined && (typeof step.key !== 'string' || !isAllowedNamedKey(step.key))) {
        throw new HelmxError(
          'validation_error',
          `steps[${i}].key '${String(step.key)}' is not in the allowed named-key allowlist`,
          400,
          { index: i, key: step.key },
        )
      }
      if (step.delayMs !== undefined) {
        assertIntRange(step.delayMs, 0, MAX_STEP_DELAY_MS, `steps[${i}].delayMs`, { index: i, delayMs: step.delayMs })
        totalDelayMs += step.delayMs
      }
    }
    if (totalDelayMs > MAX_SEND_STEPS_TOTAL_DELAY_MS) {
      throw new HelmxError(
        'validation_error',
        `Total delay across steps (${totalDelayMs}ms) exceeds maximum limit of ${MAX_SEND_STEPS_TOTAL_DELAY_MS}ms`,
        400,
        { totalDelayMs, maxTotalDelayMs: MAX_SEND_STEPS_TOTAL_DELAY_MS },
      )
    }
  }
  const hasWork =
    (input.text !== undefined && input.text.length > 0) ||
    input.enter === true ||
    (input.keys !== undefined && input.keys.length > 0) ||
    (input.steps !== undefined && input.steps.length > 0)
  if (!hasWork) {
    throw new HelmxError('validation_error', 'At least one of text, enter, keys, or steps must be provided', 400)
  }
}

export class TerminalManager {
  readonly #provider: TerminalPipeProvider
  readonly #identityDoc: TerminalDocStore<TerminalIdentityDoc>
  readonly #sessionsDoc: TerminalDocStore<TerminalSessionsDoc>
  readonly #presetsDoc: TerminalDocStore<TerminalPresetsDoc>
  readonly #launchDoc: TerminalDocStore<TerminalLaunchDoc>
  readonly #summaryDoc: TerminalDocStore<TerminalSummaryDoc>
  readonly #debounceMs?: number
  readonly #pendingIdleMs?: number
  readonly #sendGraceMs?: number
  readonly #silenceMs?: number
  readonly #resizeDebounceMs?: number
  readonly #bgProcessWatchIntervalMs?: number
  readonly #controlCommandTimeoutMs?: number
  readonly #reconnectBackoffMs?: readonly number[]
  readonly #timers?: Partial<StateMachineTimers>
  readonly #now: () => number
  readonly #redact: TerminalRedact
  readonly #onRevokeChannels?: () => void
  readonly #onSessionsRemoved?: (removed: ReadonlyArray<TerminalSession>) => Promise<void> | void

  readonly #actors = new Map<string, TerminalActor>()
  readonly #nodeProbes = new NodeProbeCache()
  readonly #modelProbeCache = new Map<string, { items: TerminalPresetModelItem[]; expiresAt: number }>()
  readonly #modelProbeInFlight = new Map<
    string,
    Promise<{ items: TerminalPresetModelItem[]; probed: boolean; probeReason?: string }>
  >()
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
    this.#provider = options.provider
    this.#identityDoc = options.identityDoc
    this.#sessionsDoc = options.sessionsDoc
    this.#presetsDoc = options.presetsDoc
    this.#launchDoc = options.launchDoc
    this.#summaryDoc = options.summaryDoc
    this.#debounceMs = options.debounceMs
    this.#pendingIdleMs = options.pendingIdleMs
    this.#sendGraceMs = options.sendGraceMs
    this.#silenceMs = options.silenceMs
    this.#resizeDebounceMs = options.resizeDebounceMs
    this.#bgProcessWatchIntervalMs = options.bgProcessWatchIntervalMs
    this.#controlCommandTimeoutMs = options.controlCommandTimeoutMs
    this.#reconnectBackoffMs = options.reconnectBackoffMs
    this.#timers = options.timers
    this.#now = options.timers?.now ?? (() => Date.now())
    this.#redact = options.redact ?? identityRedact
    this.#onRevokeChannels = options.onRevokeChannels
    this.#onSessionsRemoved = options.onSessionsRemoved
    this.#sendDedup = new SendDedupCache(SEND_DEDUP_TTL_MS, SEND_DEDUP_MAX_ENTRIES, this.#now)
  }

  /** Initialize persistent `ownerId` and publish initial `summary` doc. */
  async start(): Promise<void> {
    this.#stopped = false
    this.#stopController = new AbortController()

    const existing = this.#identityDoc.get()
    if (existing && typeof existing.ownerId === 'string' && existing.ownerId.length >= 8) {
      this.#ownerId = existing.ownerId
    } else {
      this.#ownerId = generateOwnerId()
      this.#identityDoc.set({ ownerId: this.#ownerId, createdAt: this.#now() })
      await this.#identityDoc.flush()
    }

    this.#publishSummary(true)
    await this.#normalizeSessionsDoc()
  }

  get ownerId(): string {
    if (!this.#ownerId) {
      this.#ownerId = this.#identityDoc.get()?.ownerId || generateOwnerId()
    }
    return this.#ownerId
  }

  trackUnsubscribe(unsub: () => void): void {
    this.#unsubscribes.push(unsub)
  }

  /** Handle `node.changed` events (cache invalidation + offline marking + reconcile). */
  async onNodeChanged(nodeId: string, online: boolean): Promise<void> {
    this.#invalidateNodeRuntimeContext(nodeId)
    for (const key of [...this.#modelProbeCache.keys()]) {
      if (key.startsWith(`${nodeId}:`)) this.#modelProbeCache.delete(key)
    }
    if (!online) {
      for (const actor of this.#actors.values()) {
        if (actor.session.nodeId === nodeId) {
          actor.detach()
          actor.markProcessState('offline')
        }
      }
      this.#publishSummary()
      return
    }
    if (!this.#stopped) await this.reconcile(nodeId)
  }

  authorizeTerminalChannel(terminalId: string, scope?: TerminalScopeGuardContext): { terminalId: string } {
    return { terminalId: this.#resolveOpenSession(terminalId, scope).id }
  }

  attachClient(
    terminalId: string,
    conn: TerminalChannelClient,
    initialSize?: { cols: number; rows: number },
  ): string {
    return this.#ensureActor(this.#requireOpenSession(terminalId)).attachClient(conn, initialSize)
  }

  // -------------------------------------------------------------------------
  // Public Actions
  // -------------------------------------------------------------------------

  list(
    input?: { nodeId?: string; conversationId?: number },
    scope?: TerminalScopeGuardContext,
  ): { items: TerminalViewItem[] } {
    let sessions = this.#getSessions().filter((s) => s.desiredState === 'open')
    const filterNode = input?.nodeId?.trim()
    if (filterNode) sessions = sessions.filter((s) => s.nodeId === filterNode)
    if (input?.conversationId !== undefined) {
      sessions = sessions.filter((s) => s.conversationId === input.conversationId)
    }
    return { items: filterTerminalsByScope(scope, sessions).map((s) => this.#toViewItem(s)) }
  }

  async probeNode(input: { nodeId: string; refresh?: boolean }): Promise<TerminalProbeNodeResult> {
    const nodeId = input.nodeId.trim()
    const node = this.#provider.getNodeInfo(nodeId)
    if (!node) throw new HelmxError('not_found', `Compute node '${nodeId}' not found`, 404, { nodeId })
    if (!node.online) {
      throw new HelmxError('node_offline', `Compute node '${nodeId}' is offline`, 409, { nodeId })
    }

    const presets = this.presetsList().items
    const cachedCaps = input.refresh ? undefined : this.#nodeProbes.getCapabilities(nodeId)
    if (cachedCaps !== undefined) {
      return this.#buildProbeNodeResult(nodeId, true, cachedCaps, presets)
    }

    const probeBinaries = presets
      .map((p) => p.probeBinary)
      .filter((b): b is string => typeof b === 'string' && b.length > 0)

    // Bounded retry (max 2 attempts): if an online `node.changed` event invalidates the epoch
    // while our probe is in flight and leaves no cached ready/invalid entry for the new epoch,
    // re-probe once on the latest epoch instead of failing a healthy node with `terminal_probe_stale`.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const probeEpoch =
        attempt === 0 && input.refresh
          ? this.#invalidateNodeRuntimeContext(nodeId)
          : this.#nodeProbes.epochOf(nodeId)

      const { capabilities: parsedCaps, runtimeContext: parsedRuntimeContext } =
        await this.#execNodeProbe(nodeId, node, probeBinaries)

      // Epoch guard: never let a stale in-flight probe overwrite a newer refresh, invalidation, node.changed, or stop().
      if (!this.#nodeProbes.isFresh(nodeId, probeEpoch, this.#stopped)) {
        const superseded = this.#resolveSupersededProbe(nodeId, node, presets, attempt)
        if (superseded === 'retry') continue
        return superseded
      }

      if (parsedCaps.status === 'ready' && parsedRuntimeContext !== undefined) {
        this.#syncNodeRuntimeContext(nodeId, parsedCaps, parsedRuntimeContext)
      } else {
        this.#invalidateNodeRuntimeContext(nodeId, parsedCaps)
      }
      return this.#buildProbeNodeResult(nodeId, true, parsedCaps, presets)
    }

    const fallbackCaps = makeStaleProbeCapabilities(nodeId, node.platform, this.#now())
    return this.#buildProbeNodeResult(nodeId, true, fallbackCaps, presets)
  }

  #buildProbeNodeResult(
    nodeId: string,
    online: boolean,
    capabilities: NodeTmuxCapabilities,
    presets: ReadonlyArray<TerminalPublicPreset>,
  ): TerminalProbeNodeResult {
    return {
      nodeId,
      online,
      capabilities,
      presets: presets.map((p) => ({
        id: p.id,
        name: p.name,
        ...(p.probeBinary !== undefined ? { probeBinary: p.probeBinary } : {}),
        available:
          capabilities.available &&
          (p.probeBinary === undefined || capabilities.installedBinaries[p.probeBinary] === true),
        builtin: p.builtin === true,
      })),
    }
  }

  async #execNodeProbe(
    nodeId: string,
    node: TerminalNodeDescriptor,
    probeBinaries: readonly string[],
  ): Promise<{ capabilities: NodeTmuxCapabilities; runtimeContext?: NodeTerminalRuntimeContext }> {
    const failProbe = (message: string, exitCode: number | null): never => {
      throw new HelmxError('terminal_probe_failed', message, 502, { nodeId, exitCode })
    }
    if (node.platform === 'win32') {
      const { args } = buildWindowsProbeScript(probeBinaries)
      const res = await this.#provider.exec(nodeId, 'powershell.exe', args, {
        timeoutMs: 10_000,
        unsetEnv: PSMUX_DEFAULT_UNSET_ENV,
      })
      const detail = res.stderr.trim()
      if (res.exitCode === null || (res.exitCode !== 0 && !res.stdout.includes('{'))) {
        failProbe(`Failed to probe Windows node '${nodeId}' (exitCode=${res.exitCode ?? 'null'})${detail ? `: ${detail}` : ''}`, res.exitCode)
      }
      const parsed = parseWindowsProbeJson(res.stdout, this.#now())
      if (parsed.status === 'error' && parsed.errorCode === 'terminal_probe_failed') {
        failProbe(`${parsed.errorMessage ?? `Failed to probe Windows node '${nodeId}'`}${detail ? ` (${detail})` : ''}`, res.exitCode)
      }
      return { capabilities: toWindowsCapabilities(parsed), runtimeContext: parsed.runtimeContext }
    }

    const { command, args } = buildProbeCommandArgs(probeBinaries)
    const res = await this.#provider.exec(nodeId, command, args, { timeoutMs: 10_000 })
    if (res.exitCode !== 0 || !hasProbeOutputMarker(res.stdout)) {
      const detail = res.stderr.trim()
      failProbe(`Failed to probe node '${nodeId}' (exitCode=${res.exitCode ?? 'null'})${detail ? `: ${detail}` : ''}`, res.exitCode)
    }
    const platform = (node.platform ?? 'linux') as NodeJS.Platform
    const capabilities = parseProbeOutput(res.stdout, platform, this.#now())
    return {
      capabilities,
      ...(capabilities.status === 'ready'
        ? { runtimeContext: { platform, backend: 'tmux' as const, binaryPath: 'tmux' } }
        : {}),
    }
  }

  #resolveSupersededProbe(
    nodeId: string,
    node: TerminalNodeDescriptor,
    presets: ReadonlyArray<TerminalPublicPreset>,
    attempt: number,
  ): TerminalProbeNodeResult | 'retry' {
    if (this.#stopped) {
      throw new HelmxError('aborted', `Terminal manager stopped while probing node '${nodeId}'`, 499, { nodeId })
    }
    const latestReady = this.#nodeProbes.getCapabilities(nodeId)
    if (latestReady !== undefined) {
      return this.#buildProbeNodeResult(nodeId, true, latestReady, presets)
    }
    const latestInvalid = this.#nodeProbes.getLatestInvalid(nodeId)
    if (latestInvalid !== undefined) {
      return this.#buildProbeNodeResult(
        nodeId,
        this.#provider.getNodeInfo(nodeId)?.online === true,
        latestInvalid,
        presets,
      )
    }
    if (!this.#provider.getNodeInfo(nodeId)?.online) {
      throw new HelmxError('node_offline', `Compute node '${nodeId}' went offline during probe`, 409, { nodeId })
    }
    if (attempt === 0) return 'retry'
    return this.#buildProbeNodeResult(nodeId, true, makeStaleProbeCapabilities(nodeId, node.platform, this.#now()), presets)
  }

  async create(
    input: CreateTerminalInput,
    scope?: TerminalScopeGuardContext,
  ): Promise<{ item: TerminalViewItem; deduplicated: boolean }> {
    const requestId = input.requestId?.trim() ?? ''
    const lockKey = requestId.length > 0 ? `create:${requestId}` : 'create:__global__'
    return this.#locks.enqueue(lockKey, async () => {
      const preflight = await this.#prepareCreatePreflight(input, requestId, scope)
      if (preflight.kind === 'deduplicated') {
        return { item: preflight.item, deduplicated: true }
      }

      // Capacity check and reservation stay synchronous (no await between them) so concurrent
      // creates with distinct requestIds cannot over-admit past MAX_TERMINALS.
      const openCount = this.#getSessions().filter((s) => s.desiredState === 'open').length
      if (openCount + this.#provisioning >= MAX_TERMINALS) {
        throw new HelmxError('validation_error', `Maximum of ${MAX_TERMINALS} active terminals reached`, 400)
      }
      this.#provisioning += 1
      let spawnedSession: SpawnedTerminalSession | undefined
      try {
        const { capabilities: caps, runtimeContext, adapter, probeEpoch } =
          await this.#requireOnlineTerminalNode(preflight.nodeId, true)
        const { sessionCwd, spawnCwd } = await this.#resolveCreateCwd(
          preflight,
          input.cwd,
          runtimeContext,
        )
        this.#assertProbeEpochFresh(preflight.nodeId, probeEpoch, 'session creation')

        const id = `term_${randomBytes(6).toString('hex')}`
        const ownerId = assertValidOwnerId(this.ownerId)
        const tmuxSessionName = assertValidSessionName(generateTmuxSessionName(id))
        spawnedSession = await this.#spawnAndStampSession(
          { id, ownerId, tmuxSessionName, spawnCwd, cols: input.cols, rows: input.rows },
          preflight,
          { caps, adapter, runtimeContext },
        )

        const committedSession = await this.#commitAndAttachSession(
          { id, ownerId, tmuxSessionName, sessionCwd, requestId, conversationId: input.conversationId },
          preflight,
          { adapter, runtimeContext },
        )
        return { item: this.#toViewItem(committedSession), deduplicated: false }
      } catch (err) {
        if (spawnedSession !== undefined) {
          await this.#rollbackSpawnedSession(preflight.nodeId, spawnedSession)
        }
        throw err
      } finally {
        this.#provisioning -= 1
      }
    })
  }

  #createMemoizedCanonicalizer(
    scope?: TerminalScopeGuardContext,
  ): ((nodeId: string, targetPath: string) => Promise<string>) | undefined {
    const rawCanonicalizer = scope?.canonicalizePath ?? this.#provider.canonicalizePath
    if (rawCanonicalizer === undefined) return undefined
    const canonCache = new Map<string, Promise<string>>()
    return (nodeId: string, targetPath: string): Promise<string> => {
      const key = `${nodeId}\0${targetPath}`
      let pending = canonCache.get(key)
      if (pending === undefined) {
        pending = rawCanonicalizer(nodeId, targetPath)
        canonCache.set(key, pending)
      }
      return pending
    }
  }

  #requireWindowsCanonicalizer(
    nodeId: string,
    action: 'creation' | 'restart',
    canonicalize: ((nodeId: string, targetPath: string) => Promise<string>) | undefined,
  ): (nodeId: string, targetPath: string) => Promise<string> {
    if (canonicalize !== undefined) return canonicalize
    throw new HelmxError(
      'not_supported',
      `Windows terminal ${action} requires canonical directory verification (canonicalizePath) on node '${nodeId}'`,
      501,
      { nodeId },
    )
  }

  async #formatWithStartupLog(
    baseMessage: string,
    nodeId: string,
    runtimeContext: NodeTerminalRuntimeContext,
  ): Promise<{ message: string; startupLog?: string }> {
    const startupLog = await this.#readWindowsStartupLogTail(nodeId, runtimeContext)
    return {
      message: startupLog !== undefined ? `${baseMessage}\nserver-startup.log:\n${startupLog}` : baseMessage,
      ...(startupLog !== undefined ? { startupLog } : {}),
    }
  }

  async #prepareCreatePreflight(
    input: CreateTerminalInput,
    requestId: string,
    scope?: TerminalScopeGuardContext,
  ): Promise<{ kind: 'deduplicated'; item: TerminalViewItem } | CreatePreflightReady> {
    const nodeId = input.nodeId.trim()
    const cwd = input.cwd.trim()
    if (nodeId.length === 0 || cwd.length === 0) {
      throw new HelmxError('validation_error', 'nodeId and cwd are required', 400)
    }
    const presets = this.#effectivePresets()
    const presetId = (input.presetId ?? 'shell').trim()
    const preset = presets.find((p) => p.id === presetId)
    if (!preset) throw new HelmxError('not_found', `Terminal preset '${presetId}' not found`, 404, { presetId })

    const targetNode = this.#provider.getNodeInfo(nodeId)
    const memoizedCanonicalize = this.#createMemoizedCanonicalizer(scope)
    const effectiveScope: TerminalScopeGuardContext | undefined =
      scope !== undefined
        ? {
            ...scope,
            ...(scope.platform === undefined && targetNode?.platform === 'win32' ? { platform: 'win32' as const } : {}),
            ...(memoizedCanonicalize !== undefined ? { canonicalizePath: memoizedCanonicalize } : {}),
          }
        : undefined
    const scopeVerdict = await assertCreateAllowedByScope({
      scope: effectiveScope,
      nodeId,
      cwd: input.cwd,
      commandOverride: input.command,
      presets,
    })

    if (targetNode?.platform === 'win32') {
      if (scopeVerdict === undefined) assertAbsoluteWindowsPathInput(input.cwd)
      this.#requireWindowsCanonicalizer(nodeId, 'creation', memoizedCanonicalize)
    }

    if (requestId.length > 0) {
      const existing = this.#getSessions().find((s) => s.desiredState === 'open' && s.requestId === requestId)
      if (existing !== undefined) {
        assertTerminalAccessAllowedByScope(scope, existing)
        return { kind: 'deduplicated', item: this.#toViewItem(existing) }
      }
    }

    return {
      kind: 'ready',
      nodeId,
      cwd,
      preset,
      scopeVerdict,
      memoizedCanonicalize,
      ...this.#validateCreateLaunchSpec(input, preset),
    }
  }

  #validateCreateLaunchSpec(
    input: CreateTerminalInput,
    preset: TerminalPreset,
  ): Pick<CreatePreflightReady, 'validatedCmd' | 'selectedModel' | 'mergedEnv' | 'explicitTitle'> {
    const validatedCmd = validateCommandAndArgs(input.command ?? preset.command, input.args ?? preset.args)
    let selectedModel: string | undefined
    if (input.model !== undefined) {
      selectedModel = validateTerminalModel(input.model)
      if (!preset.modelFlag) {
        throw new HelmxError(
          'validation_error',
          `Preset '${preset.id}' does not support model selection (no modelFlag configured)`,
          400,
          { presetId: preset.id, model: selectedModel },
        )
      }
      validatedCmd.args = injectModelFlagArgs(validatedCmd.args, preset.modelFlag, selectedModel)
    }
    const mergedEnv = validateEnvMap({ ...(preset.env ?? {}), ...(input.env ?? {}) })
    // Explicit caller titles fail fast before spawning the multiplexer; omitted titles are allocated
    // atomically inside the `__sessions_doc__` commit lock to guarantee uniqueness across concurrent creates.
    const explicitTitle = input.title !== undefined ? validateTerminalTitle(input.title) : undefined
    return { validatedCmd, selectedModel, mergedEnv, explicitTitle }
  }

  async #canonicalizeUnrestrictedWindowsCwd(
    nodeId: string,
    rawCwd: string,
    canonicalize: (nodeId: string, targetPath: string) => Promise<string>,
  ): Promise<string> {
    const validatedInput = assertAbsoluteWindowsPathInput(rawCwd)
    const normalized = normalizeTargetPath(validatedInput, 'win32')
    const targetForCanon = normalized.ok ? normalized.path : validatedInput
    try {
      return normalizeWindowsRealPath(await canonicalize(nodeId, targetForCanon))
    } catch (err) {
      if (err instanceof HelmxError) throw err
      throw new HelmxError(
        'validation_error',
        `Failed to verify Windows working directory '${targetForCanon}' on node '${nodeId}': ${errorMessageOf(err)}`,
        400,
        { nodeId, cwd: targetForCanon },
      )
    }
  }

  async #resolveCreateCwd(
    preflight: CreatePreflightReady,
    rawCwd: string,
    runtimeContext: NodeTerminalRuntimeContext,
  ): Promise<{ sessionCwd: string; spawnCwd: string }> {
    const { nodeId, cwd, scopeVerdict, memoizedCanonicalize } = preflight
    const baseSessionCwd = scopeVerdict?.normalizedTarget ?? cwd
    if (runtimeContext.platform !== 'win32') {
      return { sessionCwd: baseSessionCwd, spawnCwd: scopeVerdict?.canonicalTarget ?? baseSessionCwd }
    }
    const canonicalize = this.#requireWindowsCanonicalizer(nodeId, 'creation', memoizedCanonicalize)
    if (scopeVerdict !== undefined) {
      // Restricted Windows create: reuse the canonical target verified by `assertCreateAllowedByScope`
      // for `psmux -c`, while keeping `sessionCwd` lexical so scope checks work across junctions.
      if (scopeVerdict.canonicalTarget === undefined) this.#requireWindowsCanonicalizer(nodeId, 'creation', undefined)
      return { sessionCwd: scopeVerdict.normalizedTarget, spawnCwd: scopeVerdict.canonicalTarget! }
    }
    const resolvedCwd = await this.#canonicalizeUnrestrictedWindowsCwd(nodeId, rawCwd, canonicalize)
    return { sessionCwd: resolvedCwd, spawnCwd: resolvedCwd }
  }

  async #spawnAndStampSession(
    meta: { id: string; ownerId: string; tmuxSessionName: string; spawnCwd: string; cols?: number; rows?: number },
    preflight: CreatePreflightReady,
    backend: { caps: NodeTmuxCapabilities; adapter: MultiplexerAdapter; runtimeContext: NodeTerminalRuntimeContext },
  ): Promise<SpawnedTerminalSession> {
    const { id, ownerId, tmuxSessionName, spawnCwd, cols, rows } = meta
    const { nodeId, mergedEnv, validatedCmd } = preflight
    const { caps, adapter, runtimeContext } = backend
    const spawnRes = await this.#execAdapter(
      nodeId,
      adapter,
      runtimeContext,
      adapter.buildNewSessionArgs(runtimeContext, {
        ownerId,
        sessionName: tmuxSessionName,
        cwd: spawnCwd,
        cols: clampCols(cols),
        rows: clampRows(rows),
        env: this.#buildLaunchEnv(id, ownerId, mergedEnv),
        command: validatedCmd.command,
        args: validatedCmd.args,
      }),
      { cwd: spawnCwd, env: mergedEnv, detached: true, timeoutMs: 15_000 },
    )
    if (spawnRes.exitCode !== 0) {
      const base = `Failed to start ${adapter.kind} session on node '${nodeId}': ${spawnRes.stderr.trim() || `exit ${spawnRes.exitCode}`}`
      const { message, startupLog } = await this.#formatWithStartupLog(base, nodeId, runtimeContext)
      throw new HelmxError('terminal_create_failed', message, 500, {
        nodeId,
        stderr: spawnRes.stderr,
        ...(startupLog !== undefined ? { startupLog } : {}),
      })
    }

    const spawned: SpawnedTerminalSession = { sessionName: tmuxSessionName, ownerId, adapter, runtimeContext }
    try {
      await this.#stampSessionOptions(nodeId, tmuxSessionName, id, ownerId, caps, adapter, runtimeContext)
    } catch (err) {
      await this.#rollbackSpawnedSession(nodeId, spawned)
      throw err
    }
    return spawned
  }

  async #rollbackSpawnedSession(nodeId: string, spawned: SpawnedTerminalSession): Promise<void> {
    await this.#execAdapter(
      nodeId,
      spawned.adapter,
      spawned.runtimeContext,
      spawned.adapter.buildKillSessionArgs(spawned.runtimeContext, spawned.ownerId, spawned.sessionName),
      { timeoutMs: 10_000 },
    ).catch(() => undefined)
  }

  async #commitAndAttachSession(
    meta: { id: string; ownerId: string; tmuxSessionName: string; sessionCwd: string; requestId: string; conversationId?: number },
    preflight: CreatePreflightReady,
    backend: { adapter: MultiplexerAdapter; runtimeContext: NodeTerminalRuntimeContext },
  ): Promise<TerminalSession> {
    const { id, ownerId, tmuxSessionName, sessionCwd, requestId, conversationId } = meta
    const { nodeId, preset, explicitTitle, selectedModel, validatedCmd, mergedEnv } = preflight
    const { adapter, runtimeContext } = backend
    const launch: TerminalLaunchConfig = {
      ...(validatedCmd.command !== undefined ? { command: validatedCmd.command } : {}),
      ...(validatedCmd.args !== undefined ? { args: validatedCmd.args } : {}),
      ...(mergedEnv !== undefined && Object.keys(mergedEnv).length > 0 ? { env: mergedEnv } : {}),
    }

    let committedSession!: TerminalSession
    await this.#mutateSessions(
      (current) => {
        const title =
          explicitTitle ??
          allocateUniqueAutoTerminalTitle({
            presetName: preset.name,
            cwd: sessionCwd,
            existingTitles: new Set(current.filter((s) => s.desiredState === 'open').map((s) => s.title)),
          })
        committedSession = {
          id, nodeId, cwd: sessionCwd, title, presetId: preset.id, tmuxSessionName, ownerId, generation: 1,
          ...(requestId.length > 0 ? { requestId } : {}),
          ...(conversationId !== undefined ? { conversationId } : {}),
          createdAt: this.#now(),
          desiredState: 'open',
          ...(selectedModel !== undefined ? { model: selectedModel } : {}),
        }
        return [...current, committedSession]
      },
      (currentLaunch) => ({ ...currentLaunch, sessions: { ...currentLaunch.sessions, [id]: launch } }),
    )

    const actor = this.#ensureActor(committedSession, launch)
    const confirmedBeforeAttach = actor.attachConfirmedCount
    await actor.attach().catch(async (err) => {
      const { message } = await this.#formatWithStartupLog(
        `Failed to attach ${adapter.kind} control pipe: ${errorMessageOf(err)}`,
        nodeId,
        runtimeContext,
      )
      if (err instanceof HelmxError && err.code === 'node_offline') return
      if (this.#actors.get(committedSession.id) !== actor) return
      if (actor.isPipeAttached || actor.attachConfirmedCount > confirmedBeforeAttach) return
      actor.markProcessState('error', { errorMessage: this.#redactText(message) })
    })
    this.#publishSummary()
    return committedSession
  }

  async duplicate(
    input: DuplicateTerminalInput,
    scope?: TerminalScopeGuardContext,
    conversationIdOverride?: number,
  ): Promise<{ item: TerminalViewItem; deduplicated: boolean }> {
    const requestId = input.requestId?.trim() ?? ''
    if (requestId.length > 0) {
      const existing = this.#getSessions().find((s) => s.desiredState === 'open' && s.requestId === requestId)
      if (existing !== undefined) {
        assertTerminalAccessAllowedByScope(scope, existing)
        return { item: this.#toViewItem(existing), deduplicated: true }
      }
    }
    if (input.title !== undefined) {
      validateTerminalTitle(input.title)
    }

    const source = this.#resolveOpenSession(input.id, scope)
    const launch = this.#getLaunch().sessions[source.id]
    const actorRt = this.#actors.get(source.id)?.getDetailedRuntime()
    const conversationId = conversationIdOverride ?? source.conversationId

    return this.create(
      {
        nodeId: source.nodeId,
        cwd: source.cwd,
        presetId: source.presetId,
        ...(source.model !== undefined ? { model: source.model } : {}),
        ...(launch?.command !== undefined ? { command: launch.command } : {}),
        ...(launch?.args !== undefined ? { args: [...launch.args] } : {}),
        ...(launch?.env !== undefined ? { env: { ...launch.env } } : {}),
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.cols !== undefined
          ? { cols: input.cols }
          : actorRt !== undefined
            ? { cols: actorRt.cols }
            : {}),
        ...(input.rows !== undefined
          ? { rows: input.rows }
          : actorRt !== undefined
            ? { rows: actorRt.rows }
            : {}),
        ...(requestId.length > 0 ? { requestId } : {}),
        ...(conversationId !== undefined ? { conversationId } : {}),
      },
      scope,
    )
  }

  async read(input: ReadTerminalInput, scope?: TerminalScopeGuardContext): Promise<TerminalReadResult> {
    const session = this.#resolveOpenSession(input.id, scope)
    return this.#ensureActor(session).readOutput({
      lines: input.lines,
      ansi: input.ansi,
      offset: input.offset,
      grep: input.grep,
      caseSensitive: input.caseSensitive,
      contextLines: input.contextLines,
    })
  }

  async send(
    input: SendTerminalInput,
    scope?: TerminalScopeGuardContext,
    callerSignal?: AbortSignal,
  ): Promise<SendResult> {
    const trimmedId = input.id.trim()
    const dedupKey =
      input.requestId && input.requestId.trim().length > 0 ? `${trimmedId}:${input.requestId.trim()}` : undefined
    if (dedupKey !== undefined) {
      const inFlight = this.#inFlightSends.get(dedupKey)
      if (inFlight !== undefined) {
        try {
          return { ...(await inFlight), deduplicated: true }
        } catch {
          // First attempt failed: fall through and execute this retry.
        }
      }
    }

    const sendId = randomUUID()
    this.#activeSends.set(sendId, { sendId, terminalId: trimmedId })
    const run = this.#locks.enqueue(`term:${trimmedId}`, async () => {
      const session = this.#resolveOpenSession(input.id, scope)
      this.#assertGeneration(session, input.expectedGeneration)
      validateSendInput(input)

      const settledKey = dedupKey !== undefined ? `${dedupKey}:${session.generation}` : undefined
      if (settledKey !== undefined && this.#sendDedup.has(settledKey)) {
        return { id: session.id, accepted: true, deduplicated: true, generation: session.generation }
      }

      const actor = this.#ensureActor(session)
      const linked = linkAbortSignals([callerSignal, this.#stopController.signal])
      try {
        await actor.sendInput({
          text: input.text,
          enter: input.enter,
          keys: input.keys,
          bracketedPaste: input.bracketedPaste,
          enterDelayMs: input.enterDelayMs,
          steps: input.steps,
          humanInteraction: false,
          signal: linked.signal,
        })
      } finally {
        linked.cleanup()
      }

      if (settledKey !== undefined) this.#sendDedup.record(settledKey)
      return { id: session.id, accepted: true, deduplicated: false, generation: session.generation }
    })

    if (dedupKey !== undefined) this.#inFlightSends.set(dedupKey, run)
    try {
      return await run
    } finally {
      this.#activeSends.delete(sendId)
      if (dedupKey !== undefined && this.#inFlightSends.get(dedupKey) === run) {
        this.#inFlightSends.delete(dedupKey)
      }
    }
  }

  async wait(
    input: WaitTerminalInput,
    scope?: TerminalScopeGuardContext,
    callerSignal?: AbortSignal,
  ): Promise<TerminalWaitResult> {
    const session = this.#resolveOpenSession(input.id, scope)
    const timeoutMs = input.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS
    if (!Number.isFinite(timeoutMs) || timeoutMs < 100 || timeoutMs > MAX_WAIT_TIMEOUT_MS) {
      throw new HelmxError(
        'validation_error',
        `wait timeoutMs must be between 100 and ${MAX_WAIT_TIMEOUT_MS}`,
        400,
        { timeoutMs },
      )
    }

    let matchText: string | undefined
    if (input.matchText !== undefined) {
      if (
        typeof input.matchText !== 'string' ||
        input.matchText.length < 1 ||
        input.matchText.length > MAX_WAIT_MATCH_TEXT_LENGTH
      ) {
        throw new HelmxError(
          'validation_error',
          `wait matchText must be between 1 and ${MAX_WAIT_MATCH_TEXT_LENGTH} characters`,
          400,
        )
      }
      matchText = input.matchText
    }
    const matchCaseSensitive = input.matchCaseSensitive === true
    const targets = new Set<TerminalWaitTarget>(
      input.targets && input.targets.length > 0
        ? input.targets
        : matchText !== undefined
          ? MATCH_TEXT_DEFAULT_WAIT_TARGETS
          : DEFAULT_WAIT_TARGETS,
    )
    const actor = this.#ensureActor(session)
    const includeTailLines = input.includeTailLines ?? 0

    const buildResult = (
      status: TerminalWaitResult['status'],
      matchedTarget?: TerminalWaitMatchedTarget,
      matchedLine?: string,
    ): TerminalWaitResult => {
      const rt = actor.getDetailedRuntime()
      const tail = includeTailLines > 0 ? this.#redact(actor.getRingBufferCompletedText(includeTailLines).content) : undefined
      return {
        id: session.id,
        status,
        ...(matchedTarget !== undefined ? { matchedTarget } : {}),
        ...(matchedLine !== undefined ? { matchedLine } : {}),
        processState: rt.processState,
        agentSignal: rt.agentSignal,
        generation: actor.session.generation,
        ...(tail !== undefined ? { tail } : {}),
      }
    }

    if (callerSignal?.aborted || this.#stopController.signal.aborted) return buildResult('cancelled')
    if (actor.isPipeAttached) await actor.refreshMetadata().catch(() => undefined)

    const checkMatch = (): TerminalWaitTarget | undefined => {
      const rt = actor.getDetailedRuntime()
      if (targets.has('exited') && rt.processState === 'exited') return 'exited'
      if (targets.has('offline') && rt.processState === 'offline') return 'offline'
      if (targets.has('needs_attention') && rt.agentSignal.kind === 'needs_attention') return 'needs_attention'
      if (targets.has('idle_hint') && rt.agentSignal.kind === 'idle_hint' && !actor.isInSendGrace()) {
        return 'idle_hint'
      }
      return undefined
    }

    const matchLines = (lines: readonly string[]): string | undefined =>
      matchText !== undefined ? findMatchingTextLine(lines, matchText, matchCaseSensitive, this.#redact) : undefined

    if (matchText !== undefined) {
      const ringHit = matchLines(actor.getRingBufferCompletedLines(50))
      if (ringHit !== undefined) return buildResult('matched', 'match_text', ringHit)
      if (actor.isPipeAttached) {
        const screenHit = matchLines(await actor.captureVisibleScreenLines().catch(() => []))
        if (screenHit !== undefined) return buildResult('matched', 'match_text', screenHit)
      }
    }

    const immediate = checkMatch()
    if (immediate !== undefined) return buildResult('matched', immediate)

    const waitId = randomUUID()
    this.#activeWaits.set(waitId, { waitId, terminalId: session.id, nodeId: session.nodeId })

    return new Promise<TerminalWaitResult>((resolve) => {
      let settled = false
      let refreshInFlight = false

      const finish = (
        status: TerminalWaitResult['status'],
        matchedTarget?: TerminalWaitMatchedTarget,
        matchedLine?: string,
      ): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        clearInterval(metaRefreshTimer)
        unsubState()
        unsubOutput?.()
        callerSignal?.removeEventListener('abort', onAbort)
        this.#stopController.signal.removeEventListener('abort', onAbort)
        this.#activeWaits.delete(waitId)
        resolve(buildResult(status, matchedTarget, matchedLine))
      }

      const onAbort = (): void => finish('cancelled')
      const unsubState = actor.subscribeState(() => {
        const hit = checkMatch()
        if (hit !== undefined) finish('matched', hit)
      })
      const unsubOutput =
        matchText !== undefined
          ? actor.subscribeOutput((lines) => {
              const lineHit = matchLines(lines)
              if (lineHit !== undefined) finish('matched', 'match_text', lineHit)
            })
          : undefined

      const metaRefreshTimer = setInterval(() => {
        if (settled || refreshInFlight || !actor.isPipeAttached) return
        refreshInFlight = true
        void (async () => {
          try {
            await actor.refreshMetadata().catch(() => undefined)
            if (!settled && matchText !== undefined && actor.isPipeAttached) {
              const screenHit = matchLines(await actor.captureVisibleScreenLines().catch(() => []))
              if (screenHit !== undefined) {
                finish('matched', 'match_text', screenHit)
                return
              }
            }
          } finally {
            refreshInFlight = false
            if (!settled) {
              const hit = checkMatch()
              if (hit !== undefined) finish('matched', hit)
            }
          }
        })()
      }, 250)
      metaRefreshTimer.unref?.()

      const timer = setTimeout(() => finish('timeout'), timeoutMs)
      timer.unref?.()

      callerSignal?.addEventListener('abort', onAbort, { once: true })
      this.#stopController.signal.addEventListener('abort', onAbort, { once: true })

      if (callerSignal?.aborted || this.#stopController.signal.aborted) {
        finish('cancelled')
        return
      }
      const postRingHit = matchLines(actor.getRingBufferCompletedLines(50))
      if (postRingHit !== undefined) {
        finish('matched', 'match_text', postRingHit)
        return
      }
      const postHit = checkMatch()
      if (postHit !== undefined) finish('matched', postHit)
    })
  }

  async restart(
    input: { id: string; expectedGeneration?: number },
    scope?: TerminalScopeGuardContext,
  ): Promise<{ item: TerminalViewItem }> {
    return this.#locks.enqueue(`term:${input.id}`, async () => {
      const session = this.#resolveOpenSession(input.id, scope)
      this.#assertGeneration(session, input.expectedGeneration)
      const { capabilities: caps, runtimeContext, adapter, probeEpoch } = await this.#requireOnlineTerminalNode(
        session.nodeId,
        false,
      )

      const launch = this.#getLaunch().sessions[session.id]
      const launchEnv = this.#buildLaunchEnv(session.id, session.ownerId, launch?.env)
      const restartCwd = await this.#resolveRestartCwd(session, runtimeContext, scope)
      this.#assertProbeEpochFresh(session.nodeId, probeEpoch, 'terminal restart')

      await this.#execRestartOrRecreate({
        session,
        caps,
        adapter,
        runtimeContext,
        probeEpoch,
        restartCwd,
        launch,
        launchEnv,
      })

      const updated: TerminalSession = { ...session, generation: session.generation + 1 }
      await this.#mutateSessions((current) => current.map((s) => (s.id === session.id ? updated : s)))

      const actor = this.#ensureActor(updated, launch)
      actor.updateSession(updated)
      actor.markProcessState('running', { exitCode: null })
      if (!actor.isPipeAttached) await actor.attach()
      else await actor.refreshMetadata().catch(() => undefined)
      this.#publishSummary()
      return { item: this.#toViewItem(updated) }
    })
  }

  async #resolveRestartCwd(
    session: TerminalSession,
    runtimeContext: NodeTerminalRuntimeContext,
    scope?: TerminalScopeGuardContext,
  ): Promise<string> {
    if (runtimeContext.platform !== 'win32') return session.cwd
    const canonicalize = this.#requireWindowsCanonicalizer(
      session.nodeId,
      'restart',
      scope?.canonicalizePath ?? this.#provider.canonicalizePath,
    )
    if (scope?.restricted) {
      const verdict = await assertCreateAllowedByScope({
        scope: { ...scope, platform: 'win32', canonicalizePath: canonicalize },
        nodeId: session.nodeId,
        cwd: session.cwd,
        presets: this.#effectivePresets(),
      })
      return verdict?.canonicalTarget ?? session.cwd
    }
    return this.#canonicalizeUnrestrictedWindowsCwd(session.nodeId, session.cwd, canonicalize)
  }

  async #execRestartOrRecreate(params: {
    session: TerminalSession
    caps: NodeTmuxCapabilities
    adapter: MultiplexerAdapter
    runtimeContext: NodeTerminalRuntimeContext
    probeEpoch: number
    restartCwd: string
    launch?: TerminalLaunchConfig
    launchEnv: Record<string, string>
  }): Promise<void> {
    const { session, caps, adapter, runtimeContext, probeEpoch, restartCwd, launch, launchEnv } = params
    const execOpts = { cwd: restartCwd, env: launch?.env, detached: true, timeoutMs: 15_000 }
    const respawnRes = await this.#execAdapter(
      session.nodeId,
      adapter,
      runtimeContext,
      adapter.buildRespawnPaneArgs(runtimeContext, {
        ownerId: session.ownerId,
        target: session.tmuxSessionName,
        cwd: restartCwd,
        env: launchEnv,
        command: launch?.command,
        args: launch?.args,
      }),
      execOpts,
    )
    if (respawnRes.exitCode === 0) return

    this.#assertProbeEpochFresh(session.nodeId, probeEpoch, 'terminal restart fallback')
    const recreateRes = await this.#execAdapter(
      session.nodeId,
      adapter,
      runtimeContext,
      adapter.buildNewSessionArgs(runtimeContext, {
        ownerId: session.ownerId,
        sessionName: session.tmuxSessionName,
        cwd: restartCwd,
        env: launchEnv,
        command: launch?.command,
        args: launch?.args,
      }),
      execOpts,
    )
    if (recreateRes.exitCode !== 0) {
      const base = `Failed to restart terminal '${session.id}': ${recreateRes.stderr.trim() || `exit ${recreateRes.exitCode}`}`
      const { message } = await this.#formatWithStartupLog(base, session.nodeId, runtimeContext)
      throw new HelmxError('terminal_restart_failed', message, 500)
    }
    await this.#stampSessionOptions(
      session.nodeId, session.tmuxSessionName, session.id, session.ownerId, caps, adapter, runtimeContext,
    )
  }

  async rename(
    input: { id: string; title: string },
    scope?: TerminalScopeGuardContext,
  ): Promise<{ item: TerminalViewItem }> {
    const title = validateTerminalTitle(input.title)
    return this.#locks.enqueue(`term:${input.id}`, async () => {
      const session = this.#resolveOpenSession(input.id, scope)
      const updated: TerminalSession = { ...session, title }
      await this.#mutateSessions((current) => current.map((s) => (s.id === session.id ? updated : s)))
      this.#actors.get(session.id)?.updateSession(updated)
      this.#publishSummary()
      return { item: this.#toViewItem(updated) }
    })
  }

  async close(
    input: { id: string },
    scope?: TerminalScopeGuardContext,
  ): Promise<{ id: string; closed: boolean; tombstoned: boolean }> {
    const trimmed = input.id.trim()
    return this.#locks.enqueue(`term:${trimmed}`, async () => {
      const session = this.#getSessions().find((s) => s.id === trimmed)
      if (!session) {
        throw new HelmxError('not_found', `Terminal '${input.id}' not found`, 404, { id: input.id })
      }
      assertTerminalAccessAllowedByScope(scope, session)

      const actor = this.#actors.get(session.id)
      if (actor !== undefined) {
        actor.dispose(1000, 'terminal_closed')
        this.#actors.delete(session.id)
      }

      const status: RemoteKillStatus = this.#provider.getNodeInfo(session.nodeId)?.online
        ? await this.#killOwnedRemoteSession(session)
        : 'unconfirmed'
      if (status === 'unconfirmed') {
        await this.#mutateSessions((current) =>
          current.map((s) => (s.id === session.id ? { ...s, desiredState: 'closing' } : s)),
        )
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
      if (!this.#provider.getNodeInfo(session.nodeId)?.online) {
        throw new HelmxError(
          'node_offline',
          `Compute node '${session.nodeId}' is offline; cannot clear terminal '${session.id}'`,
          409,
          { id: session.id, nodeId: session.nodeId },
        )
      }
      const actor = this.#ensureActor(session)
      if (!actor.isPipeAttached) await actor.attach()
      const result = await actor.clearScreen()
      return { id: session.id, clearedHistory: result.clearedHistory, alternateScreen: result.alternateScreen }
    })
  }

  async pruneExited(
    input?: { nodeId?: string; onlyClean?: boolean },
    scope?: TerminalScopeGuardContext,
  ): Promise<TerminalPruneExitedResult> {
    const listed = this.list({ nodeId: input?.nodeId }, scope).items
    const onlyClean = input?.onlyClean === true
    const candidates = listed.filter(
      (item) => item.processState === 'exited' && (!onlyClean || item.exitCode === 0),
    )
    const closedIds: string[] = []
    const tombstonedIds: string[] = []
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
    const cleanId = terminalId.trim()
    if (cleanId.length === 0) return undefined
    const session = this.#getSessions().find((s) => s.id === cleanId && s.desiredState === 'open')
    if (session === undefined || session.cwd.trim() === '') return undefined
    return { id: session.id, nodeId: session.nodeId, cwd: session.cwd, title: session.title }
  }

  presetsList(): { items: TerminalPublicPreset[] } {
    return { items: this.#effectivePresets().map(toPublicPreset) }
  }

  #effectivePresets(): TerminalPreset[] {
    return mergePresets(this.#presetsDoc.get(), this.#getLaunch().presets)
  }

  async presetSave(input: PresetSaveInput): Promise<{ item: TerminalPublicPreset }> {
    return this.#locks.enqueue('__presets_doc__', async () => {
      const { nextDoc, nextLaunch, saved } = savePresetInDoc(
        this.#presetsDoc.get(),
        input,
        this.#getLaunch().presets,
      )
      await this.#persistPresets(nextDoc, nextLaunch)
      return { item: saved }
    })
  }

  async presetDelete(input: { id: string }): Promise<{ id: string; deleted: boolean; resetToBuiltin: boolean }> {
    return this.#locks.enqueue('__presets_doc__', async () => {
      const { nextDoc, nextLaunch, deleted, resetToBuiltin } = deletePresetFromDoc(
        this.#presetsDoc.get(),
        input.id,
        this.#getLaunch().presets,
      )
      await this.#persistPresets(nextDoc, nextLaunch)
      return { id: input.id.trim(), deleted, resetToBuiltin }
    })
  }

  completeTerminals(
    input?: { query?: string; limit?: number; nodeId?: string },
    scope?: TerminalScopeGuardContext,
  ): { items: TerminalCompletionItem[] } {
    const query = (input?.query ?? '').trim().toLowerCase()
    const limit = Math.max(1, Math.min(50, Math.floor(input?.limit ?? 20)))
    const listed = this.list({ nodeId: input?.nodeId }, scope).items
    const matched = query.length === 0
      ? [...listed]
      : listed.filter((item) =>
          [item.title, item.id, item.nodeId, item.cwd, item.presetId].some((f) =>
            f.toLowerCase().includes(query),
          ),
        )

    const score = (x: TerminalViewItem): number =>
      x.agentSignal.kind === 'needs_attention' ? 3 : x.unreadAttention ? 2 : x.processState === 'running' ? 1 : 0
    matched.sort((a, b) => score(b) - score(a) || b.createdAt - a.createdAt)

    return {
      items: matched.slice(0, limit).map((item) => ({
        id: item.id,
        label: item.title,
        insertText: '',
        hint: `${item.nodeId} · ${item.cwd} · ${item.processState}`,
        icon: 'terminal',
        reference: {
          provider: TERMINAL_PLUGIN_ID,
          id: item.id,
          label: item.title,
          hint: `${item.nodeId} · ${item.cwd}`,
          icon: 'terminal',
          target: `screen:${TERMINAL_PLUGIN_ID}/${TERMINAL_SCREEN_ID}?id=${encodeURIComponent(item.id)}`,
        },
      })),
    }
  }

  async presetModels(
    input: { presetId: string; nodeId?: string; refresh?: boolean },
    scope?: TerminalScopeGuardContext,
  ): Promise<TerminalPresetModelsResult> {
    const presetId = input.presetId.trim()
    const preset = this.#effectivePresets().find((p) => p.id === presetId)
    if (!preset) {
      throw new HelmxError('not_found', `Terminal preset '${presetId}' not found`, 404, { presetId })
    }

    const targetNodeId = input.nodeId?.trim() || 'local'
    if (
      scope?.restricted === true &&
      scope.conversationNodeId !== undefined &&
      targetNodeId !== scope.conversationNodeId
    ) {
      throw new HelmxError(
        'path_outside_workspace',
        `path_outside_workspace: probing models on node '${targetNodeId}' is outside conversation node '${scope.conversationNodeId}'`,
        403,
        { nodeId: targetNodeId, conversationNodeId: scope.conversationNodeId },
      )
    }

    if (!preset.modelFlag) {
      return { presetId: preset.id, supported: false, probed: false, items: [] }
    }

    const staticItems: TerminalPresetModelItem[] = (preset.models ?? []).map((m) => ({
      id: m.id,
      label: m.label,
      source: 'static',
    }))
    const baseMeta = {
      presetId: preset.id,
      supported: true,
      modelFlag: preset.modelFlag,
      ...(preset.defaultModel !== undefined ? { defaultModel: preset.defaultModel } : {}),
    }

    if (preset.id !== 'agy' || preset.command !== 'agy') {
      return { ...baseMeta, probed: false, items: staticItems }
    }
    if (!this.#provider.getNodeInfo(targetNodeId)?.online) {
      return { ...baseMeta, probed: false, probeReason: 'node_offline', items: staticItems }
    }

    const cacheKey = `${targetNodeId}:${preset.id}`
    if (input.refresh !== true) {
      const cached = this.#modelProbeCache.get(cacheKey)
      if (cached !== undefined && cached.expiresAt > this.#now()) {
        return { ...baseMeta, probed: true, items: cached.items.map((item) => ({ ...item })) }
      }
    }

    let inFlight = this.#modelProbeInFlight.get(cacheKey)
    if (inFlight === undefined) {
      inFlight = this.#runAgyModelsProbe(targetNodeId, preset.models, cacheKey).finally(() => {
        if (this.#modelProbeInFlight.get(cacheKey) === inFlight) this.#modelProbeInFlight.delete(cacheKey)
      })
      this.#modelProbeInFlight.set(cacheKey, inFlight)
    }

    const result = await inFlight
    return {
      ...baseMeta,
      probed: result.probed,
      ...(result.probeReason !== undefined ? { probeReason: result.probeReason } : {}),
      items: result.items.map((item) => ({ ...item })),
    }
  }

  async #runAgyModelsProbe(
    nodeId: string,
    staticModels: readonly TerminalPresetModelOption[] | undefined,
    cacheKey: string,
  ): Promise<{ items: TerminalPresetModelItem[]; probed: boolean; probeReason?: string }> {
    const staticItems: TerminalPresetModelItem[] = (staticModels ?? []).map((m) => ({
      id: m.id,
      label: m.label,
      source: 'static',
    }))
    if (!this.#provider.execEnv) return { items: staticItems, probed: false, probeReason: 'exec_env_unavailable' }
    if (this.#stopped || this.#stopController.signal.aborted) {
      return { items: staticItems, probed: false, probeReason: 'plugin_stopped' }
    }

    try {
      const res = await this.#provider.execEnv(
        { command: ['agy', 'models'], nodeId, timeoutMs: PRESET_MODELS_PROBE_TIMEOUT_MS },
        { signal: this.#stopController.signal },
      )
      if (this.#stopped || this.#stopController.signal.aborted) {
        return { items: staticItems, probed: false, probeReason: 'plugin_stopped' }
      }
      if (res.timedOut) return { items: staticItems, probed: false, probeReason: 'timeout' }
      if (!res.ok || (res.exitCode !== null && res.exitCode !== 0)) {
        const lowerOut = res.output.toLowerCase()
        const reason =
          res.exitCode === 127 ||
          lowerOut.includes('enoent') ||
          lowerOut.includes('not found') ||
          lowerOut.includes('no such file')
            ? 'command_not_found'
            : `exit_${res.exitCode ?? 'error'}`
        return { items: staticItems, probed: false, probeReason: reason }
      }
      const parsed = parseAgyModelsOutput(res.output)
      if (parsed.length === 0) return { items: staticItems, probed: false, probeReason: 'empty_output' }
      const merged = mergePresetModelItems(parsed, staticModels)
      this.#modelProbeCache.set(cacheKey, { items: merged, expiresAt: this.#now() + PRESET_MODELS_CACHE_TTL_MS })
      return { items: merged, probed: true }
    } catch (err) {
      if (err instanceof HelmxError) return { items: staticItems, probed: false, probeReason: err.code }
      const msg = errorMessageOf(err).toLowerCase()
      const reason = msg.includes('abort')
        ? 'aborted'
        : msg.includes('enoent') || msg.includes('not found')
          ? 'command_not_found'
          : 'probe_failed'
      return { items: staticItems, probed: false, probeReason: reason }
    }
  }

  getOpenSession(id: string, scope?: TerminalScopeGuardContext): TerminalSession {
    return this.#resolveOpenSession(id, scope)
  }

  markRead(
    input: { id?: string; all?: boolean },
    scope?: TerminalScopeGuardContext,
  ): { cleared: number } {
    const trimmedId = input.id?.trim()
    const hasId = trimmedId !== undefined && trimmedId !== ''
    const hasAll = input.all === true
    if (hasId === hasAll) {
      throw new HelmxError('validation_error', 'Must specify exactly one of id or all: true', 400, {
        ...(input.id !== undefined ? { id: input.id } : {}),
        ...(input.all !== undefined ? { all: input.all } : {}),
      })
    }
    if (hasId) {
      const session = this.#resolveOpenSession(trimmedId!, scope)
      const actor = this.#actors.get(session.id)
      const cleared = actor?.clearUnreadAttention() === true ? 1 : 0
      if (cleared > 0) this.#publishSummary()
      return { cleared }
    }
    const visible = this.list(undefined, scope).items
    let cleared = 0
    for (const item of visible) {
      const actor = this.#actors.get(item.id)
      if (actor?.clearUnreadAttention() === true) cleared += 1
    }
    if (cleared > 0) this.#publishSummary()
    return { cleared }
  }

  getSessionIds(): Set<string> {
    return new Set(this.#getSessions().map((s) => s.id))
  }

  // -------------------------------------------------------------------------
  // Reconcile, nodeBusyReason, inUse, and deterministic 5-step stop()
  // -------------------------------------------------------------------------

  async reconcile(targetNodeId?: string): Promise<void> {
    if (this.#stopped) return
    const allSessions = this.#getSessions()
    const nodeIds = new Set(
      allSessions
        .filter((s) => targetNodeId === undefined || s.nodeId === targetNodeId)
        .map((s) => s.nodeId),
    )
    const removedTombstoneIds = new Set<string>()

    for (const nodeId of nodeIds) {
      const node = this.#provider.getNodeInfo(nodeId)
      const nodeSessions = allSessions.filter((s) => s.nodeId === nodeId)

      if (!node?.online) {
        for (const s of nodeSessions) {
          if (s.desiredState === 'open') this.#ensureActor(s).markProcessState('offline')
        }
        continue
      }

      let caps: NodeTmuxCapabilities
      try {
        caps = (await this.probeNode({ nodeId })).capabilities
      } catch {
        continue
      }
      const probeEpoch = this.#nodeProbes.epochOf(nodeId)
      const runtimeContext = this.#nodeProbes.getRuntimeContext(nodeId)
      if (!caps.available || caps.status !== 'ready' || runtimeContext === undefined) continue
      const adapter = getAdapter(runtimeContext.platform)

      const listed = await this.#listRemoteSessions(nodeId, this.ownerId, adapter, runtimeContext)
      if (listed.kind === 'error') continue
      if (!this.#nodeProbes.isFresh(nodeId, probeEpoch, this.#stopped)) continue

      const ownedByTermId = new Map<string, ListedTmuxSession>()
      for (const entry of listed.entries) {
        if (entry.ownerId === this.ownerId && entry.terminalId.length > 0) {
          ownedByTermId.set(entry.terminalId, entry)
        }
      }

      for (const session of nodeSessions) {
        if (!this.#nodeProbes.isFresh(nodeId, probeEpoch, this.#stopped)) break
        const remote = ownedByTermId.get(session.id)
        if (session.desiredState === 'closing') {
          if (remote !== undefined && remote.ownerId === this.ownerId) {
            const killRes = await this.#execAdapter(
              nodeId,
              adapter,
              runtimeContext,
              adapter.buildKillSessionArgs(runtimeContext, this.ownerId, remote.sessionName),
              { timeoutMs: 10_000 },
            ).catch(() => ({ stdout: '', stderr: '', exitCode: 1 as number | null }))
            if (killRes.exitCode !== 0) continue
          }
          removedTombstoneIds.add(session.id)
          continue
        }

        const actor = this.#ensureActor(session)
        if (remote === undefined) {
          actor.detach()
          actor.markProcessState('exited')
          continue
        }
        actor.markProcessState(remote.paneDead ? 'exited' : 'running', {
          exitCode: remote.paneDead ? remote.exitCode : null,
        })
        await actor.attach().catch(() => undefined)
      }
    }

    if (removedTombstoneIds.size > 0) await this.#removeSessions(removedTombstoneIds)
    this.#publishSummary()
  }

  nodeBusyReason(nodeId: string): string | undefined {
    for (const wait of this.#activeWaits.values()) {
      if (wait.nodeId === nodeId) return `terminal '${wait.terminalId}' has an active wait operation`
    }
    const now = this.#now()
    for (const actor of this.#actors.values()) {
      if (
        actor.session.nodeId === nodeId &&
        actor.attachedClients > 0 &&
        actor.lastHumanInteractionAt > 0 &&
        now - actor.lastHumanInteractionAt <= ACTIVE_INTERACTION_BUSY_WINDOW_MS
      ) {
        return `terminal '${actor.id}' has recent interactive user input`
      }
    }
    return undefined
  }

  liveTasks(): string[] {
    return [...this.#activeSends.values()].map((e) => `terminal-send:${e.terminalId}:${e.sendId}`)
  }

  inUse(): PluginInUseItem[] {
    const items: PluginInUseItem[] = []
    for (const session of this.#getSessions()) {
      if (session.desiredState !== 'open') continue
      const attached = this.#actors.get(session.id)?.attachedClients ?? 0
      items.push({
        kind: 'terminal',
        id: session.id,
        label:
          attached > 0
            ? `${session.title} (${session.nodeId}, ${attached} attached client${attached === 1 ? '' : 's'})`
            : `${session.title} (${session.nodeId})`,
      })
    }
    for (const wait of this.#activeWaits.values()) {
      items.push({
        kind: 'terminal_wait',
        id: wait.waitId,
        label: `active wait on terminal ${wait.terminalId}`,
      })
    }
    return items
  }

  /**
   * Deterministic 5-step `stop()` cleanup (NEVER kills any node `tmux` server or session).
   */
  async stop(): Promise<void> {
    this.#stopped = true
    // Step 1: abort all active wait actions immediately.
    this.#stopController.abort()
    // Step 2: revoke pending channel tickets & close all browser WS clients with 4009.
    try {
      this.#onRevokeChannels?.()
    } catch {
      // Best effort revoke.
    }
    for (const actor of this.#actors.values()) actor.closeAllClients(4009, 'plugin_stopped')
    // Step 3 & 4: detach every actor pipe (never killing tmux) & clear timers/subscriptions.
    for (const actor of this.#actors.values()) actor.dispose(4009, 'plugin_stopped')
    this.#actors.clear()

    while (this.#unsubscribes.length > 0) {
      try {
        this.#unsubscribes.pop()?.()
      } catch {
        // Ignore cleanup errors.
      }
    }
    this.#sendDedup.clear()
    this.#inFlightSends.clear()
    this.#nodeProbes.invalidateAll()
    this.#modelProbeCache.clear()
    this.#modelProbeInFlight.clear()
    await this.#locks.drain()
    // Step 5: flush durable docs.
    await Promise.all([this.#sessionsDoc.flush(), this.#presetsDoc.flush(), this.#launchDoc.flush()])
  }

  // -------------------------------------------------------------------------
  // Internal helpers
  // -------------------------------------------------------------------------

  #resolveOpenSession(id: string, scope?: TerminalScopeGuardContext): TerminalSession {
    const session = this.#requireOpenSession(id)
    assertTerminalAccessAllowedByScope(scope, session)
    return session
  }

  #assertGeneration(session: TerminalSession, expectedGeneration?: number): void {
    if (expectedGeneration !== undefined && expectedGeneration !== session.generation) {
      throw new HelmxError(
        'terminal_generation_conflict',
        `Generation conflict on terminal '${session.id}': expected ${expectedGeneration}, current ${session.generation}`,
        409,
        { id: session.id, expectedGeneration, currentGeneration: session.generation },
      )
    }
  }

  #assertProbeEpochFresh(nodeId: string, probeEpoch: number, phase: string): void {
    this.#nodeProbes.assertEpochFresh(nodeId, probeEpoch, phase, {
      stopped: this.#stopped,
      isNodeOnline: this.#provider.getNodeInfo(nodeId)?.online === true,
    })
  }

  #invalidateNodeRuntimeContext(nodeId: string, invalidCaps?: NodeTmuxCapabilities): number {
    const nextEpoch = this.#nodeProbes.invalidate(nodeId, invalidCaps)
    for (const actor of this.#actors.values()) {
      if (actor.session.nodeId === nodeId) actor.invalidateRuntimeContext()
    }
    return nextEpoch
  }

  #syncNodeRuntimeContext(
    nodeId: string,
    caps: NodeTmuxCapabilities,
    runtimeContext: NodeTerminalRuntimeContext,
  ): void {
    this.#nodeProbes.syncReady(nodeId, caps, runtimeContext)
    const adapter = getAdapter(runtimeContext.platform)
    for (const actor of this.#actors.values()) {
      if (actor.session.nodeId === nodeId) {
        actor.updateCapabilities(caps)
        actor.updateRuntimeContext(runtimeContext, adapter)
      }
    }
  }

  async #requireOnlineTerminalNode(
    nodeId: string,
    checkExists: boolean,
  ): Promise<{
    capabilities: NodeTmuxCapabilities
    runtimeContext: NodeTerminalRuntimeContext
    adapter: MultiplexerAdapter
    probeEpoch: number
  }> {
    const node = this.#provider.getNodeInfo(nodeId)
    if (checkExists && !node) {
      throw new HelmxError('not_found', `Compute node '${nodeId}' not found`, 404, { nodeId })
    }
    if (!node?.online) {
      throw new HelmxError('node_offline', `Compute node '${nodeId}' is offline`, 409, { nodeId })
    }
    const probe = await this.probeNode({ nodeId })
    const cachedCaps = this.#nodeProbes.getCapabilities(nodeId)
    const runtimeContext = this.#nodeProbes.getRuntimeContext(nodeId)
    const probeEpoch = this.#nodeProbes.epochOf(nodeId)
    if (
      this.#stopped ||
      cachedCaps === undefined ||
      !cachedCaps.available ||
      cachedCaps.status !== 'ready' ||
      runtimeContext === undefined
    ) {
      throw buildNodeBackendUnavailableError(nodeId, cachedCaps ?? probe.capabilities)
    }
    return {
      capabilities: cachedCaps,
      runtimeContext,
      adapter: getAdapter(runtimeContext.platform),
      probeEpoch,
    }
  }

  #buildLaunchEnv(id: string, ownerId: string, env?: Record<string, string>): Record<string, string> {
    return {
      COLORTERM: 'truecolor',
      ...(env ?? {}),
      HELMX_TERMINAL_ID: id,
      HELMX_TMUX_SOCKET: tmuxSocketName(ownerId),
    }
  }

  #redactText(text: string): string {
    const afterProvider = this.#provider.redactText ? this.#provider.redactText(text) : text
    return this.#redact(afterProvider)
  }

  async #execAdapter(
    nodeId: string,
    adapter: MultiplexerAdapter,
    runtimeContext: NodeTerminalRuntimeContext,
    args: readonly string[],
    options?: {
      cwd?: string
      env?: Record<string, string>
      detached?: boolean
      timeoutMs?: number
    },
  ) {
    const { env, unsetEnv } = adapter.buildExecEnv(runtimeContext, options?.env)
    const cwd = options?.cwd ?? runtimeContext.dataDir
    return this.#provider.exec(nodeId, runtimeContext.binaryPath, args, {
      ...(cwd !== undefined ? { cwd } : {}),
      ...(Object.keys(env).length > 0 ? { env } : {}),
      ...(unsetEnv.length > 0 ? { unsetEnv } : {}),
      ...(options?.detached === true ? { detached: true } : {}),
      timeoutMs: options?.timeoutMs ?? 10_000,
    })
  }

  async #readWindowsStartupLogTail(
    nodeId: string,
    runtimeContext: NodeTerminalRuntimeContext,
  ): Promise<string | undefined> {
    if (runtimeContext.backend !== 'psmux' || !runtimeContext.dataDir) return undefined
    if (!this.#provider.readTextFileTail) return undefined
    const raw = await this.#provider
      .readTextFileTail(nodeId, runtimeContext.dataDir, 'server-startup.log', 4096)
      .catch(() => undefined)
    if (raw === undefined || raw.trim().length === 0) return undefined
    return this.#redactText(raw.trim())
  }

  async #resolveNodeBackend(
    nodeId: string,
  ): Promise<{ adapter: MultiplexerAdapter; runtimeContext: NodeTerminalRuntimeContext } | undefined> {
    const cached = this.#nodeProbes.getRuntimeContext(nodeId)
    if (cached !== undefined) {
      return { adapter: getAdapter(cached.platform), runtimeContext: cached }
    }
    const node = this.#provider.getNodeInfo(nodeId)
    if (!node?.online) return undefined
    if (node.platform === 'win32') {
      try {
        const probe = await this.probeNode({ nodeId })
        const fresh = this.#nodeProbes.getRuntimeContext(nodeId)
        if (probe.capabilities.status === 'ready' && fresh !== undefined) {
          return { adapter: getAdapter(fresh.platform), runtimeContext: fresh }
        }
      } catch {
        // Fall through: unprobed Windows node cannot be confirmed.
      }
      return undefined
    }
    const platform = (node.platform ?? 'linux') as NodeJS.Platform
    return {
      adapter: getAdapter(platform),
      runtimeContext: { platform, backend: 'tmux', binaryPath: 'tmux' },
    }
  }

  async #listRemoteSessions(
    nodeId: string,
    ownerId: string,
    adapter: MultiplexerAdapter,
    runtimeContext: NodeTerminalRuntimeContext,
  ): Promise<{ kind: 'ok'; entries: ListedTmuxSession[] } | { kind: 'error'; message: string }> {
    const res = await this.#execAdapter(
      nodeId,
      adapter,
      runtimeContext,
      adapter.buildListSessionsArgs(runtimeContext, ownerId),
      { timeoutMs: 10_000 },
    ).catch((err) => ({ stdout: '', stderr: errorMessageOf(err), exitCode: 1 as number | null }))

    const parsed = adapter.parseListSessionsResult(res.stdout, res.stderr, res.exitCode ?? 1)
    if (parsed.kind === 'empty') return { kind: 'ok', entries: [] }
    if (parsed.kind === 'error') return { kind: 'error', message: parsed.message }
    return { kind: 'ok', entries: parseListSessionsOutput(parsed.stdout) }
  }

  async #persistPresets(
    nextDoc: TerminalPresetsDoc,
    nextLaunch: Record<string, TerminalLaunchConfig>,
  ): Promise<void> {
    this.#presetsDoc.set(nextDoc)
    this.#launchDoc.set({ ...this.#getLaunch(), presets: nextLaunch })
    await Promise.all([this.#presetsDoc.flush(), this.#launchDoc.flush()])
    this.#syncActorPresetPolicies()
  }

  #getSessions(): TerminalSession[] {
    return (this.#sessionsDoc.get()?.items ?? []).map(toPublicSession)
  }

  async #normalizeSessionsDoc(): Promise<void> {
    await this.#locks.enqueue('__sessions_doc__', async () => {
      const stored = this.#sessionsDoc.get()?.items ?? []
      const items = stored.map(toPublicSession)
      if (JSON.stringify(stored) === JSON.stringify(items)) return
      this.#sessionsDoc.set({ items })
      await this.#sessionsDoc.flush()
    })
  }

  #getLaunch(): TerminalLaunchDoc {
    const current = this.#launchDoc.get()
    return { sessions: { ...(current?.sessions ?? {}) }, presets: { ...(current?.presets ?? {}) } }
  }

  async #mutateSessions(
    updater: (current: TerminalSession[]) => TerminalSession[],
    launchUpdater?: (current: TerminalLaunchDoc) => TerminalLaunchDoc,
  ): Promise<void> {
    await this.#locks.enqueue('__sessions_doc__', async () => {
      this.#sessionsDoc.set({ items: updater(this.#getSessions()) })
      if (launchUpdater !== undefined) this.#launchDoc.set(launchUpdater(this.#getLaunch()))
      await Promise.all([
        this.#sessionsDoc.flush(),
        ...(launchUpdater !== undefined ? [this.#launchDoc.flush()] : []),
      ])
    })
  }

  async #removeSessions(ids: ReadonlySet<string>): Promise<void> {
    if (ids.size === 0) return
    const removed = this.#getSessions().filter((s) => ids.has(s.id))
    await this.#mutateSessions(
      (current) => current.filter((s) => !ids.has(s.id)),
      (launch) => pruneSessionLaunch(launch, new Set(this.#getSessions().map((s) => s.id))),
    )
    if (removed.length > 0 && this.#onSessionsRemoved !== undefined) {
      await Promise.resolve(this.#onSessionsRemoved(removed)).catch(() => undefined)
    }
  }

  #requireOpenSession(id: string): TerminalSession {
    const trimmed = id.trim()
    const found = this.#getSessions().find((s) => s.id === trimmed && s.desiredState === 'open')
    if (!found) throw new HelmxError('not_found', `Terminal '${trimmed}' not found`, 404, { id: trimmed })
    return found
  }

  #ensureActor(session: TerminalSession, launch?: TerminalLaunchConfig): TerminalActor {
    // Always derive probe capabilities & runtimeContext from the live per-node cache — callers
    // must never re-inject stale contexts captured before async `new-session`/stamp/flush/attach awaits.
    const cachedCtx = this.#nodeProbes.getRuntimeContext(session.nodeId)
    const cachedCaps = this.#nodeProbes.getCapabilities(session.nodeId)
    const platform = (
      cachedCtx?.platform ??
      cachedCaps?.platform ??
      this.#provider.getNodeInfo(session.nodeId)?.platform ??
      'linux'
    ) as NodeJS.Platform
    const hasFreshCache = cachedCtx !== undefined && cachedCaps !== undefined
    const effectiveRuntimeContext: NodeTerminalRuntimeContext = cachedCtx ?? {
      platform,
      backend: platform === 'win32' ? 'psmux' : 'tmux',
      binaryPath: platform === 'win32' ? 'psmux.exe' : 'tmux',
    }
    const adapter = getAdapter(effectiveRuntimeContext.platform)

    const existing = this.#actors.get(session.id)
    if (existing !== undefined) {
      existing.updateSession(session)
      if (hasFreshCache) {
        existing.updateCapabilities(cachedCaps)
        existing.updateRuntimeContext(cachedCtx, adapter)
      } else {
        existing.invalidateRuntimeContext()
      }
      return existing
    }
    const preset = this.#effectivePresets().find((p) => p.id === session.presetId)
    const sessionLaunch = launch ?? this.#getLaunch().sessions[session.id]
    const fallbackCaps: NodeTmuxCapabilities = cachedCaps ?? {
      platform,
      supported: true,
      backend: effectiveRuntimeContext.backend,
      status: 'ready',
      available: true,
      supportsControlMode: true,
      supportsExtendedKeys: false,
      supportsAllowPassthrough: false,
      supportsSubscription: false,
      supportsPauseAfter: false,
      supportsSendKeysHexUtf8: effectiveRuntimeContext.backend === 'psmux',
      installedBinaries: {},
      probedAt: 0,
    }

    const actor = new TerminalActor({
      session,
      preset,
      ...(sessionLaunch !== undefined ? { launch: sessionLaunch } : {}),
      capabilities: fallbackCaps,
      adapter,
      runtimeContext: effectiveRuntimeContext,
      runtimeContextStale: !hasFreshCache,
      provider: this.#provider,
      debounceMs: this.#debounceMs,
      pendingIdleMs: this.#pendingIdleMs,
      sendGraceMs: this.#sendGraceMs,
      silenceMs: this.#silenceMs,
      resizeDebounceMs: this.#resizeDebounceMs,
      bgProcessWatchIntervalMs: this.#bgProcessWatchIntervalMs,
      controlCommandTimeoutMs: this.#controlCommandTimeoutMs,
      reconnectBackoffMs: this.#reconnectBackoffMs,
      ensureRuntimeContext: async () => {
        const { capabilities, runtimeContext: fresh, adapter: freshAdapter } =
          await this.#requireOnlineTerminalNode(session.nodeId, false)
        return { capabilities, runtimeContext: fresh, adapter: freshAdapter }
      },
      timers: this.#timers,
      resolveForegroundPresetPolicy: (cmd) => this.#resolvePresetPolicyForCommand(cmd),
      onStateChange: (_actor, discreteChanged) => {
        if (discreteChanged) this.#publishSummary()
      },
      onClientCountChange: () => this.#publishSummary(),
    })
    this.#actors.set(session.id, actor)
    return actor
  }

  #resolvePresetPolicyForCommand(command: string): TerminalPresetPolicy | null {
    const norm = normalizeCommandName(command)
    if (norm.length === 0) return null
    for (const preset of this.#effectivePresets()) {
      if (preset.statusStrategy === undefined || preset.statusStrategy === 'shell') continue
      const candidates = [
        normalizeCommandName(preset.command),
        normalizeCommandName(preset.probeBinary),
        ...(preset.command === undefined && preset.probeBinary === undefined ? [normalizeCommandName(preset.id)] : []),
      ].filter((c) => c.length > 0)
      if (candidates.includes(norm)) {
        return {
          statusStrategy: preset.statusStrategy,
          ...(preset.blockedPatterns !== undefined ? { blockedPatterns: preset.blockedPatterns } : {}),
          ...(preset.workingPatterns !== undefined ? { workingPatterns: preset.workingPatterns } : {}),
        }
      }
    }
    return null
  }

  #syncActorPresetPolicies(): void {
    const presetsById = new Map(this.#effectivePresets().map((p) => [p.id, p]))
    for (const actor of this.#actors.values()) {
      const preset = presetsById.get(actor.session.presetId)
      if (preset !== undefined) {
        actor.updatePresetPolicy({
          statusStrategy: preset.statusStrategy ?? 'shell',
          blockedPatterns: preset.blockedPatterns,
          workingPatterns: preset.workingPatterns,
        })
      } else {
        actor.refreshRuntimePresetPolicy()
      }
    }
  }

  #toViewItem(session: TerminalSession): TerminalViewItem {
    const node = this.#provider.getNodeInfo(session.nodeId)
    const actor = this.#actors.get(session.id)
    const rt: TerminalDetailedRuntime = actor
      ? actor.getDetailedRuntime()
      : {
          id: session.id,
          processState: node?.online ? 'starting' : 'offline',
          agentSignal: { kind: 'unknown', source: 'none', confidence: 'low', updatedAt: session.createdAt },
          unreadAttention: false,
          attachedClients: 0,
          cols: DEFAULT_TERMINAL_COLS,
          rows: DEFAULT_TERMINAL_ROWS,
        }
    return {
      ...session,
      processState: rt.processState,
      agentSignal: rt.agentSignal,
      unreadAttention: rt.unreadAttention,
      attachedClients: rt.attachedClients,
      ...(rt.foregroundCommand !== undefined ? { foregroundCommand: rt.foregroundCommand } : {}),
      ...(rt.activeProcess !== undefined ? { activeProcess: rt.activeProcess } : {}),
      ...(rt.paneTitle !== undefined ? { paneTitle: rt.paneTitle } : {}),
      cols: rt.cols,
      rows: rt.rows,
      ...(rt.exitCode !== undefined ? { exitCode: rt.exitCode } : {}),
      ...(rt.lastActivityAt !== undefined ? { lastActivityAt: rt.lastActivityAt } : {}),
      ...(rt.errorMessage !== undefined ? { errorMessage: rt.errorMessage } : {}),
      nodeOnline: node?.online === true,
    }
  }

  #resolveSummarySubtitle(
    session: TerminalSession,
    rt?: TerminalDetailedRuntime,
  ): string | undefined {
    const remoteNode = session.nodeId !== 'local' ? session.nodeId : undefined
    if (rt === undefined) return remoteNode
    if (rt.processState === 'error' && rt.errorMessage !== undefined) {
      return sanitizeSignalSummary(this.#redact(rt.errorMessage)) ?? remoteNode
    }
    if (rt.agentSignal.kind === 'needs_attention' && rt.agentSignal.summary !== undefined) {
      return sanitizeSignalSummary(this.#redact(rt.agentSignal.summary)) ?? remoteNode
    }
    return remoteNode
  }

  #publishSummary(force = false): void {
    const openSessions = this.#getSessions().filter((s) => s.desiredState === 'open')
    const next = projectTerminalSummary(
      openSessions.map((session) => {
        const actor = this.#actors.get(session.id)
        if (actor !== undefined) {
          const rt = actor.getDetailedRuntime()
          const subtitle = this.#resolveSummarySubtitle(session, rt)
          return {
            id: session.id,
            title: session.title,
            ...(subtitle !== undefined ? { subtitle } : {}),
            processState: rt.processState,
            signalKind: rt.agentSignal.kind,
            unreadAttention: rt.unreadAttention,
            attachedClients: rt.attachedClients,
            ...(rt.exitCode !== undefined ? { exitCode: rt.exitCode } : {}),
          }
        }
        const subtitle = this.#resolveSummarySubtitle(session)
        return {
          id: session.id,
          title: session.title,
          ...(subtitle !== undefined ? { subtitle } : {}),
          processState: this.#provider.getNodeInfo(session.nodeId)?.online ? 'starting' : 'offline',
          signalKind: 'unknown',
          unreadAttention: false,
          attachedClients: 0,
        }
      }),
    )

    if (!force && this.#lastPublishedSummary !== undefined && areTerminalSummariesEqual(this.#lastPublishedSummary, next)) {
      return
    }
    this.#lastPublishedSummary = next
    this.#summaryDoc.set(next)
  }

  async #stampSessionOptions(
    nodeId: string,
    sessionName: string,
    terminalId: string,
    ownerId: string,
    caps: NodeTmuxCapabilities,
    adapter: MultiplexerAdapter,
    runtimeContext: NodeTerminalRuntimeContext,
  ): Promise<void> {
    const required: Array<readonly string[]> = [
      adapter.buildSetOptionArgs(runtimeContext, ownerId, sessionName, '@helmx_owner', ownerId, 'session'),
      adapter.buildSetOptionArgs(runtimeContext, ownerId, sessionName, '@helmx_term_id', terminalId, 'session'),
      adapter.buildSetOptionArgs(runtimeContext, ownerId, sessionName, 'remain-on-exit', 'on', 'window'),
    ]
    for (const args of required) {
      const res = await this.#execAdapter(nodeId, adapter, runtimeContext, args, { timeoutMs: 5_000 })
      if (res.exitCode !== 0) {
        throw new HelmxError(
          'terminal_create_failed',
          `Failed to stamp ownership on ${adapter.kind} session '${sessionName}' (node '${nodeId}'): ${res.stderr.trim() || `exit ${res.exitCode}`}`,
          500,
          { nodeId, sessionName, stderr: res.stderr },
        )
      }
    }
    const optional: Array<[boolean, readonly string[]]> = [
      [
        caps.supportsExtendedKeys,
        adapter.buildSetOptionArgs(runtimeContext, ownerId, sessionName, 'extended-keys', 'on', 'session'),
      ],
      [
        caps.supportsAllowPassthrough,
        adapter.buildSetOptionArgs(runtimeContext, ownerId, sessionName, 'allow-passthrough', 'on', 'window'),
      ],
    ]
    for (const [enabled, args] of optional) {
      if (enabled) {
        await this.#execAdapter(nodeId, adapter, runtimeContext, args, { timeoutMs: 5_000 }).catch(() => undefined)
      }
    }
  }

  async #killOwnedRemoteSession(session: TerminalSession): Promise<RemoteKillStatus> {
    const resolved = await this.#resolveNodeBackend(session.nodeId)
    if (resolved === undefined) return 'unconfirmed'
    const { adapter, runtimeContext } = resolved
    const listed = await this.#listRemoteSessions(session.nodeId, session.ownerId, adapter, runtimeContext)
    if (listed.kind === 'error') return 'unconfirmed'
    const match = listed.entries.find(
      (entry) => entry.sessionName === session.tmuxSessionName && entry.ownerId === session.ownerId,
    )
    if (match === undefined) return 'absent'
    const killRes = await this.#execAdapter(
      session.nodeId,
      adapter,
      runtimeContext,
      adapter.buildKillSessionArgs(runtimeContext, session.ownerId, match.sessionName),
      { timeoutMs: 10_000 },
    ).catch(() => ({ stdout: '', stderr: '', exitCode: 1 as number | null }))
    return killRes.exitCode === 0 ? 'killed' : 'unconfirmed'
  }
}
