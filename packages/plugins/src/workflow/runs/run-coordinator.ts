/**
 * runs/run-coordinator.ts — Unified workflow lifecycle layer:
 * - `CancellationTracker` (subtree boundary cancellation without falsely marking parent conversations)
 * - `RunCoordinatorCore` (ActiveRun registry, guarded redaction/stderr diagnostics, settlement pipeline, shutdown drain)
 * - `WorkflowService` facade delegating to `DslRunDriver`, `SubagentRunDriver`, `StartupRecoveryCoordinator`,
 *   `WorkflowLibrary`, `PresetStore`, and `RunRepository`.
 */
import { closeSync, fsyncSync, mkdirSync, openSync, unlinkSync } from 'node:fs'
import {
  HelmxError,
  errorMessageOf,
  isAbsoluteTargetPath,
  isValidNodeId,
  redactJsonValue,
  type AgentExecutionInfo,
  type AgentSpawnRequest,
  type ConversationSummary,
} from '@helmx/protocol'
import {
  type SavedWorkflowDetail,
  type SavedWorkflowSummary,
  type WorkflowDeleteResult,
  type WorkflowNodeState,
  type WorkflowPreset,
  type WorkflowPresetDeleteResult,
  type WorkflowPresetLastRun,
  type WorkflowPresetSaveRequest,
  type WorkflowPresetSaveResult,
  type WorkflowPresetView,
  type WorkflowRunRequest,
  type WorkflowRunSummary,
  type WorkflowSaveRequest,
  type WorkflowSaveResult,
  type WorkflowSkillRef,
} from '../../contracts.js'
import {
  defaultWorkflowConcurrency,
  JournalWriter,
  MAX_SCRIPT_LENGTH,
  normalizeWorkflowArgs,
  precheckScriptSyntax,
  validateWorkflowInputArgs,
  WORKFLOW_ACTION_CAP,
  WORKFLOW_AGENT_CAP,
  WORKFLOW_ITEM_CAP,
  WORKFLOW_NESTED_CAP,
  WORKFLOW_TIMELINE_CAP,
  type WorkflowJournalEntry,
} from '../dsl/index.js'
import { DslRunDriver } from './dsl-driver.js'
import { PresetStore, WorkflowLibrary } from './library-store.js'
import { inspectRunResumability, StartupRecoveryCoordinator, type ResumabilityContext } from './recovery.js'
import {
  childIdsOfHeader,
  containsRedactedMarker,
  createMemoryKvStore,
  newRunId,
  RunRepository,
  type AnyWorkflowKvStore,
  type WorkflowKvStore,
} from './run-repository.js'
import {
  deriveScriptPathLabel,
  isProfileRestrictedToCwd,
  readNodeScriptFile,
  readSkillScript,
  resolveWorkflowScriptSource,
} from './script-source.js'
import { SubagentRunDriver } from './subagent-driver.js'
import type {
  ActiveRun,
  DslWorkflowRunHeader,
  InPlaceSubagentRestartOptions,
  InPlaceSubagentRestartResult,
  PersistedSubagentSpec,
  RunDetail,
  RunHeader,
  WorkflowServiceHost,
} from './types.js'

/** Whether `HELMX_AUTO_RECOVER=0|false` emergency-disables restart auto-recovery. */
export function isAutoRecoverEnvDisabled(): boolean {
  const raw = process.env.HELMX_AUTO_RECOVER?.trim().toLowerCase()
  return raw === '0' || raw === 'false'
}

export interface RunRuntimeCaps {
  concurrency: number
  agentCap: number
  actionCap: number
  timelineCap: number
  itemCap: number
  nestedCap: number
}

export interface RunSettlementSpec {
  applyOutcome(hostClosing: boolean): Promise<{ suspending: boolean }> | { suspending: boolean }
  getNotifyInfo(): { parentConversationId?: number; agentType?: string; execution?: AgentExecutionInfo }
}

/** Redact arbitrary error/diagnostic text safely without throwing. */
export function safeRedactDiagnostic(
  redact: (text: string) => string,
  message: string,
  fallback = 'internal error',
): string {
  try {
    return redact(message)
  } catch {
    return fallback
  }
}

export function writeRedactedStderr(
  redact: (text: string) => string,
  prefix: string,
  error: unknown,
  fallbackLabel = 'diagnostic error',
): string {
  const raw = errorMessageOf(error)
  const fallback =
    error instanceof HelmxError && error.code !== '' ? `${fallbackLabel} (${error.code})` : fallbackLabel
  const safeMsg = safeRedactDiagnostic(redact, raw, fallback)
  process.stderr.write(`${prefix}: ${safeMsg}\n`)
  return safeMsg
}

export function assertResumeConversationMatch(
  replayHeader: RunHeader,
  requestedConversationId: number | undefined,
): void {
  if (requestedConversationId === undefined) return
  if (replayHeader.conversationId === undefined) {
    throw new HelmxError(
      'validation_error',
      `恢复目标不匹配：工作流 ${replayHeader.id} 为独立运行，不能改在会话 ${requestedConversationId} 下恢复`,
      400,
      { runId: replayHeader.id, requestedConversationId },
    )
  }
  if (requestedConversationId === replayHeader.conversationId) return
  const targetLabel = replayHeader.kind === 'subagent' ? '子代理' : '工作流'
  throw new HelmxError(
    'validation_error',
    `恢复目标不匹配：${targetLabel} ${replayHeader.id} 属于会话 ${replayHeader.conversationId}，不能改在会话 ${requestedConversationId} 下恢复`,
    400,
    { runId: replayHeader.id, recordedConversationId: replayHeader.conversationId, requestedConversationId },
  )
}

export function parseDslNodeIndex(nodeId: string, fallbackIndex: number): number {
  const match = /^(?:agent|action|sleep|script)-(\d+)$/.exec(nodeId)
  if (match?.[1] !== undefined) {
    const parsed = Number(match[1])
    if (Number.isSafeInteger(parsed)) return parsed
  }
  return fallbackIndex
}

export interface CancellationTrackerOptions {
  active: Map<string, ActiveRun>
  parentConversationOf(id: number): number | undefined
}

export type BoundaryMatch = (
  run: ActiveRun,
  isWithin: (candidate: number, seed: number) => boolean,
  seeds: ReadonlySet<number>,
) => boolean

/** Subtree boundary cancellation tracker: separates `boundarySeeds` from `aborted` runs. */
export class CancellationTracker {
  private readonly cancellingCounts = new Map<number, number>()
  private readonly boundaryCancels = new Map<string, Promise<void>>()
  private readonly active: Map<string, ActiveRun>
  private readonly parentConversationOf: (id: number) => number | undefined

  constructor(options: CancellationTrackerOptions) {
    this.active = options.active
    this.parentConversationOf = options.parentConversationOf
  }

  isCancelling(conversationId: number): boolean {
    return this.cancellingCounts.has(conversationId)
  }

  assertNotCancelling(conversationId: number): void {
    if (this.cancellingCounts.has(conversationId)) {
      throw new HelmxError('aborted', `会话 ${conversationId} 所在任务树正在取消，拒绝启动新运行`, 409, {
        conversationId,
      })
    }
  }

  async cancelBoundary(key: string, initialBoundarySeeds: readonly number[], match: BoundaryMatch): Promise<void> {
    const inflight = this.boundaryCancels.get(key)
    if (inflight !== undefined) return inflight
    const task = this.runBoundaryCancel(key, initialBoundarySeeds, match)
    this.boundaryCancels.set(key, task)
    try {
      await task
    } finally {
      if (this.boundaryCancels.get(key) === task) this.boundaryCancels.delete(key)
    }
  }

  private async runBoundaryCancel(
    key: string,
    initialBoundarySeeds: readonly number[],
    match: BoundaryMatch,
  ): Promise<void> {
    const held: number[] = []
    const seeds = new Set<number>()
    const markSeed = (id: number): void => {
      if (seeds.has(id)) return
      seeds.add(id)
      this.cancellingCounts.set(id, (this.cancellingCounts.get(id) ?? 0) + 1)
      held.push(id)
    }
    for (const seed of initialBoundarySeeds) markSeed(seed)

    const parentCache = new Map<number, number | undefined>()
    const parentOf = (id: number): number | undefined => {
      if (!parentCache.has(id)) {
        try {
          parentCache.set(id, this.parentConversationOf(id))
        } catch {
          parentCache.set(id, undefined)
        }
      }
      return parentCache.get(id)
    }

    const isWithin = (candidate: number, seed: number): boolean => {
      if (candidate === seed) return true
      const visited = new Set<number>()
      let current: number | undefined = candidate
      while (current !== undefined && !visited.has(current)) {
        visited.add(current)
        if (current === seed) return true
        current = parentOf(current)
      }
      return false
    }

    const aborted = new Set<ActiveRun>()
    try {
      for (let round = 0; round < 64; round++) {
        let expanded = false
        for (const run of aborted) {
          for (const childId of run.childConversations) {
            if (!seeds.has(childId)) {
              markSeed(childId)
              expanded = true
            }
          }
        }
        const next = [...this.active.values()].filter((r) => !aborted.has(r) && match(r, isWithin, seeds))
        if (next.length === 0 && !expanded) break
        for (const run of next) {
          for (const childId of run.childConversations) markSeed(childId)
          for (const convId of [run.conversationId, run.carrierConversationId]) {
            if (convId === undefined) continue
            for (const seed of seeds) {
              if (isWithin(convId, seed)) {
                markSeed(convId)
                break
              }
            }
          }
          aborted.add(run)
          run.userAborted = true
          run.abort.abort()
        }
      }

      if (aborted.size > 0 && [...this.active.values()].some((r) => !aborted.has(r) && match(r, isWithin, seeds))) {
        process.stderr.write(`workflow: boundary cancel ${key} reached 64-round cap\n`)
      }

      await Promise.all([...aborted].map((r) => r.done))

      for (const run of aborted) {
        for (const childId of run.childConversations) markSeed(childId)
      }
      for (const run of [...this.active.values()].filter((r) => !aborted.has(r) && match(r, isWithin, seeds))) {
        for (const childId of run.childConversations) markSeed(childId)
        run.userAborted = true
        run.abort.abort()
        await run.done
      }
    } finally {
      for (const id of held) {
        const count = this.cancellingCounts.get(id) ?? 1
        if (count <= 1) this.cancellingCounts.delete(id)
        else this.cancellingCounts.set(id, count - 1)
      }
    }
  }
}

export class RunCoordinatorCore {
  readonly active: Map<string, ActiveRun>
  readonly settling = new Map<string, ActiveRun>()
  readonly pendingPurges = new Set<Promise<void>>()
  readonly resumingLocks = new Set<string>()
  private readonly doneResolvers = new Map<string, () => void>()
  closed = false

  constructor(
    readonly deps: {
      active: Map<string, ActiveRun>
      host: WorkflowServiceHost
      repo: RunRepository
      library: WorkflowLibrary
      cancellation: CancellationTracker
      redact: (text: string) => string
      caps: RunRuntimeCaps
      autoRecoverOption: boolean | (() => boolean) | undefined
      releaseRuntimeReady: () => void
      writeStderr?: (chunk: string) => void
    },
  ) {
    this.active = deps.active
  }

  isAutoRecoverOnRestart(): boolean {
    const opt = this.deps.autoRecoverOption
    if (opt === false) return false
    if (typeof opt === 'function' && !opt()) return false
    return !isAutoRecoverEnvDisabled()
  }

  isHostClosing(): boolean {
    return this.deps.host.isHostClosing?.() === true
  }

  isRunSuspending(run: ActiveRun): boolean {
    return (
      run.suspended === true ||
      (run.userAborted !== true && this.isHostClosing() && this.isAutoRecoverOnRestart())
    )
  }

  assertNotClosed(): void {
    if (this.closed) throw new HelmxError('service_closed', 'WorkflowService is closed', 409)
  }

  resumabilityContext(): ResumabilityContext {
    return {
      getTakenOverBy: (runId) => this.deps.repo.getTakenOverBy(runId),
      readScriptFile: (scriptPath) => this.deps.library.readScriptFile(scriptPath),
      getHeader: (runId) => this.deps.repo.tryGetHeader(runId),
    }
  }

  createActiveRun(header: RunHeader, detail: RunDetail, writer?: JournalWriter): ActiveRun {
    let resolveDone: () => void = () => {}
    const done = new Promise<void>((r) => {
      resolveDone = r
    })
    const now = Date.now()
    const run: ActiveRun = {
      runId: header.id,
      ...(header.conversationId !== undefined ? { conversationId: header.conversationId } : {}),
      ...(header.kind === 'workflow' && header.carrierConversationId !== undefined
        ? { carrierConversationId: header.carrierConversationId }
        : {}),
      abort: new AbortController(),
      header,
      detail,
      done,
      ...(writer !== undefined ? { writer } : {}),
      nodesByIndex: new Map(),
      timeline: [],
      pendingAborts: new Set(),
      pendingExecs: new Set(),
      childConversations: new Set(),
      lastPersistAt: now,
      lastEventAt: now,
      summary: this.deps.repo.summaryOfHeader(header),
    }
    this.doneResolvers.set(header.id, resolveDone)
    return run
  }

  resolveActiveDone(run: ActiveRun): void {
    this.settling.delete(run.runId)
    const resolver = this.doneResolvers.get(run.runId)
    this.doneResolvers.delete(run.runId)
    resolver?.()
  }

  orderedNodesOf(run: ActiveRun): WorkflowNodeState[] {
    return [...run.nodesByIndex.entries()].sort(([a], [b]) => a - b).map(([, n]) => n)
  }

  liveSummaryOf(run: ActiveRun): WorkflowRunSummary {
    const base = this.deps.repo.summaryOfHeader(run.header)
    const nodes = run.nodesByIndex.size > 0 ? this.orderedNodesOf(run) : base.nodes
    return {
      ...base,
      ...(run.detail.result !== undefined ? { result: run.detail.result } : {}),
      ...(run.detail.liveOutput !== undefined ? { liveOutput: run.detail.liveOutput } : {}),
      ...(nodes !== undefined ? { nodes } : {}),
      ...(run.timeline.length > 0 ? { progress: run.timeline.slice(-this.deps.caps.timelineCap) } : {}),
    }
  }

  emitEventSafe(type: string, payload: unknown): void {
    try {
      void Promise.resolve(this.deps.host.emitEvent(type, payload)).catch((error: unknown) => {
        writeRedactedStderr(this.deps.redact, `workflow: emitEvent ${type} failed`, error)
      })
    } catch (error) {
      writeRedactedStderr(this.deps.redact, `workflow: emitEvent ${type} failed`, error)
    }
  }

  async drainActiveRuns(mode: 'suspend' | 'close'): Promise<void> {
    this.closed = true
    this.deps.releaseRuntimeReady()
    while (this.active.size > 0 || this.settling.size > 0) {
      const inFlight = [...this.active.values()]
      for (const run of inFlight) {
        if (mode === 'suspend') run.suspended = true
        else run.userAborted = true
        run.abort.abort()
      }
      const pending = [...inFlight, ...this.settling.values()].map((r) => r.done)
      if (pending.length === 0) break
      await Promise.all(pending)
    }
    if (this.pendingPurges.size > 0) await Promise.allSettled([...this.pendingPurges])
    await this.deps.repo.flush()
  }

  async executeSettlement(run: ActiveRun, spec: RunSettlementSpec): Promise<void> {
    const settlement = { suspending: false }
    try {
      if (run.pendingEventTimer !== undefined) {
        clearTimeout(run.pendingEventTimer)
        run.pendingEventTimer = undefined
      }
      const hostClosing = this.isHostClosing()
      const suspending = (await spec.applyOutcome(hostClosing)).suspending
      settlement.suspending = suspending
      if (run.childConversations.size > 0) run.header.childConversationIds = [...run.childConversations]
      if (!suspending && hostClosing && run.header.status !== 'completed' && childIdsOfHeader(run.header).length > 0) {
        run.header.phase = 'cleanup_pending'
      }
      const now = Date.now()
      run.header.updatedAt = now
      if (!suspending && run.header.status !== 'running' && run.header.settledAt === undefined) {
        run.header.settledAt = now
      }
      run.summary = this.deps.repo.fullSummaryOf(run.header, run.detail)
      try {
        await this.deps.repo.saveDetail(run.detail)
        this.deps.repo.saveHeader(run.header)
        await this.deps.repo.flush()
      } catch (persistError) {
        writeRedactedStderr(this.deps.redact, `workflow ${run.runId}: terminal persist failed`, persistError)
        if (run.settleError === undefined) run.settleError = persistError
      }
    } catch (error) {
      if (run.settleError === undefined) run.settleError = error
    } finally {
      if (run.writer !== undefined) await run.writer.close().catch(() => {})
      run.abort.abort()
      if (run.pendingExecs.size > 0) await Promise.allSettled([...run.pendingExecs])
      this.settling.set(run.runId, run)
      this.active.delete(run.runId)
      try {
        if (run.pendingAborts.size > 0) await Promise.allSettled([...run.pendingAborts])
        if (!settlement.suspending) await this.notifyRunSettled(run, spec)
        this.emitEventSafe('workflow.updated', { run: { ...run.summary } })
      } finally {
        this.resolveActiveDone(run)
      }
    }
  }

  async notifyRunStarted(summary: WorkflowRunSummary): Promise<void> {
    const { onRunStarted } = this.deps.host
    if (onRunStarted === undefined) return
    try {
      await onRunStarted({ ...summary })
    } catch (startError) {
      writeRedactedStderr(this.deps.redact, `workflow ${summary.id}: onRunStarted failed`, startError)
    }
  }

  private async notifyRunSettled(run: ActiveRun, spec: RunSettlementSpec): Promise<void> {
    const { onRunSettled, onBackgroundAgentSettled } = this.deps.host
    if (onRunSettled !== undefined) {
      try {
        await onRunSettled({ ...run.summary })
      } catch (settledError) {
        const rawMsg = `onRunSettled failed: ${errorMessageOf(settledError)}`
        const fallbackCode = settledError instanceof HelmxError && settledError.code !== '' ? settledError.code : 'unknown'
        const diag = safeRedactDiagnostic(this.deps.redact, rawMsg, `onRunSettled failed (${fallbackCode})`)
        const writeStderr = this.deps.writeStderr ?? ((chunk: string) => { process.stderr.write(chunk) })
        writeStderr(`workflow ${run.runId}: ${diag}\n`)
        run.header.error = run.header.error ? `${run.header.error}\n${diag}` : diag
        run.summary = this.deps.repo.fullSummaryOf(run.header, run.detail)
        try {
          this.deps.repo.saveHeader(run.header)
          await this.deps.repo.flush()
        } catch {
          // Best-effort diagnostic persistence; original settledError takes precedence.
        }
        if (run.settleError === undefined) run.settleError = settledError
      }
    }
    if (
      !this.closed &&
      !this.isHostClosing() &&
      run.header.notifyParentOnSettle === true &&
      run.header.notifiedAt === undefined &&
      onBackgroundAgentSettled !== undefined
    ) {
      const info = spec.getNotifyInfo()
      if (info.parentConversationId === undefined) return
      try {
        await onBackgroundAgentSettled(
          { ...run.summary },
          info as { parentConversationId: number; agentType?: string; execution?: AgentExecutionInfo },
        )
        run.header.notifiedAt = Date.now()
        this.deps.repo.saveHeader(run.header)
        await this.deps.repo.flush()
      } catch (notifyError) {
        writeRedactedStderr(this.deps.redact, `workflow ${run.runId}: onBackgroundAgentSettled failed`, notifyError)
      }
    }
  }
}

export interface WorkflowServiceOptions {
  dataDir: string
  kv?: AnyWorkflowKvStore
  presetsKv?: WorkflowKvStore<WorkflowPreset>
  host: WorkflowServiceHost
  concurrency?: number
  agentCap?: number
  actionCap?: number
  timelineCap?: number
  itemCap?: number
  nestedCap?: number
  redact?: (text: string) => string
  autoRecoverOnRestart?: boolean | (() => boolean)
  deferReconcile?: boolean
  onTakeoverUpdated?: (priorSummary: WorkflowRunSummary) => void
  writeStderr?: (chunk: string) => void
}

function validatePositiveCap(name: string, value: number): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new HelmxError('validation_error', `WorkflowService ${name} 必须为正整数，实得 ${value}`, 400)
  }
  return value
}

function assertValidNodeIdOption(nodeId: string | undefined): void {
  if (nodeId !== undefined && !isValidNodeId(nodeId)) {
    throw new HelmxError('validation_error', `nodeId 格式非法：${String(nodeId)}`, 400, { nodeId })
  }
}

function assertValidAbsoluteCwd(cwd: string | undefined): string | undefined {
  if (cwd === undefined) return undefined
  if (typeof cwd !== 'string' || cwd.trim() === '' || !isAbsoluteTargetPath(cwd)) {
    throw new HelmxError('validation_error', `cwd 必须是非空绝对路径（收到 ${String(cwd)}）`, 400, { cwd })
  }
  return cwd
}

export class WorkflowService {
  private readonly host: WorkflowServiceHost
  private readonly redact: (text: string) => string
  private readonly repo: RunRepository
  private readonly library: WorkflowLibrary
  private readonly presets: PresetStore
  private readonly cancellation: CancellationTracker
  private readonly core: RunCoordinatorCore
  private readonly dslDriver: DslRunDriver
  private readonly subagentDriver: SubagentRunDriver
  private readonly recovery: StartupRecoveryCoordinator

  constructor(options: WorkflowServiceOptions) {
    this.host = options.host
    this.redact = options.redact ?? ((text: string) => text)
    const deferReconcile = options.deferReconcile === true

    const caps: RunRuntimeCaps = {
      concurrency: validatePositiveCap('concurrency', options.concurrency ?? defaultWorkflowConcurrency()),
      agentCap: validatePositiveCap('agentCap', options.agentCap ?? WORKFLOW_AGENT_CAP),
      actionCap: validatePositiveCap('actionCap', options.actionCap ?? WORKFLOW_ACTION_CAP),
      timelineCap: validatePositiveCap('timelineCap', options.timelineCap ?? WORKFLOW_TIMELINE_CAP),
      itemCap: validatePositiveCap('itemCap', options.itemCap ?? WORKFLOW_ITEM_CAP),
      nestedCap: validatePositiveCap('nestedCap', options.nestedCap ?? WORKFLOW_NESTED_CAP),
    }

    let releaseRuntimeReady: () => void = () => {}
    const runtimeReadyGate = deferReconcile
      ? new Promise<void>((resolve) => {
          releaseRuntimeReady = resolve
        })
      : Promise.resolve()

    const active = new Map<string, ActiveRun>()
    this.repo = new RunRepository({
      dataDir: options.dataDir,
      kv: options.kv ?? createMemoryKvStore<RunHeader>(),
      redact: this.redact,
      onTakeoverUpdated: options.onTakeoverUpdated,
    })
    this.library = new WorkflowLibrary(options.dataDir)
    this.presets = new PresetStore({
      kv: options.presetsKv ?? createMemoryKvStore<WorkflowPreset>(),
      library: this.library,
      redact: this.redact,
      hasProfile: this.host.hasProfile,
    })
    this.cancellation = new CancellationTracker({
      active,
      parentConversationOf: (id) => this.host.getConversation(id).parentConversationId,
    })
    this.core = new RunCoordinatorCore({
      active,
      host: this.host,
      repo: this.repo,
      library: this.library,
      cancellation: this.cancellation,
      redact: this.redact,
      caps,
      autoRecoverOption: options.autoRecoverOnRestart,
      releaseRuntimeReady,
      writeStderr: options.writeStderr,
    })
    this.dslDriver = new DslRunDriver(this.core, runtimeReadyGate)
    this.subagentDriver = new SubagentRunDriver(this.core, runtimeReadyGate)
    this.recovery = new StartupRecoveryCoordinator(this.core, this.dslDriver, this.subagentDriver, {
      deferReconcile,
      releaseRuntimeReady,
    })
  }

  private async assertProfileExists(profileId: string, errorMessage: string, details: Record<string, unknown>): Promise<void> {
    if (this.host.hasProfile !== undefined && !(await this.host.hasProfile(profileId))) {
      throw new HelmxError('validation_error', errorMessage, 400, details)
    }
  }

  private requireConversation(conversationId: number, notFoundMessage: string): ConversationSummary {
    try {
      return this.host.getConversation(conversationId)
    } catch {
      throw new HelmxError('not_found', notFoundMessage, 404, { conversationId })
    }
  }

  isAutoRecoverOnRestart(): boolean {
    return this.core.isAutoRecoverOnRestart()
  }

  isHostClosing(): boolean {
    return this.core.isHostClosing()
  }

  // -------------------------------------------------------------------------
  // Library & Preset facade
  // -------------------------------------------------------------------------

  list(): SavedWorkflowSummary[] {
    return this.library.list()
  }

  get(name: string): SavedWorkflowDetail {
    return this.library.get(name)
  }

  async save(request: WorkflowSaveRequest, context?: { conversationId?: number }): Promise<WorkflowSaveResult> {
    const convId = context?.conversationId
    if (convId !== undefined && (request.nodeId !== undefined || request.cwd !== undefined)) {
      throw new HelmxError('validation_error', '在会话上下文中不允许指定 nodeId/cwd（目标由会话决定）', 400, {
        conversationId: convId,
        nodeId: request.nodeId,
        cwd: request.cwd,
      })
    }

    const providedCount = [request.script, request.scriptPath, request.skill].filter((v) => v !== undefined).length
    if (providedCount === 0) throw new HelmxError('validation_error', '必须提供 script、scriptPath 或 skill 之一', 400)
    if (providedCount > 1) {
      throw new HelmxError('validation_error', 'script、scriptPath 与 skill 三者互斥，请仅提供其一', 400, {
        provided: providedCount,
      })
    }

    if (request.script !== undefined) {
      if (request.nodeId !== undefined || request.cwd !== undefined) {
        throw new HelmxError('validation_error', '使用内联 script 保存时不允许指定 nodeId/cwd', 400)
      }
      return this.library.save({
        script: request.script,
        ...(request.name !== undefined ? { name: request.name } : {}),
        ...(request.overwrite !== undefined ? { overwrite: request.overwrite } : {}),
      })
    }

    let targetNodeId = 'local'
    let targetCwd: string | undefined
    let parentProfileId: string | undefined
    if (convId !== undefined) {
      const parent = this.requireConversation(convId, `会话 ${convId} 不存在，无法读取工作流脚本`)
      targetNodeId = parent.nodeId ?? 'local'
      targetCwd = parent.cwd
      parentProfileId = parent.profileId
    } else {
      assertValidNodeIdOption(request.nodeId)
      if (request.nodeId !== undefined) targetNodeId = request.nodeId
      targetCwd = assertValidAbsoluteCwd(request.cwd)
    }

    const restrictToCwd =
      request.scriptPath !== undefined ? await isProfileRestrictedToCwd(this.host, parentProfileId) : false

    const resolved = await resolveWorkflowScriptSource({
      source: {
        ...(request.scriptPath !== undefined ? { scriptPath: request.scriptPath } : {}),
        ...(request.skill !== undefined ? { skill: request.skill } : {}),
      },
      allowSavedName: false,
      ...(convId !== undefined ? { conversationId: convId } : {}),
      nodeId: targetNodeId,
      ...(targetCwd !== undefined ? { cwd: targetCwd } : {}),
      ...(restrictToCwd ? { restrictToCwd: true } : {}),
      host: this.host,
      library: this.library,
      redact: this.redact,
    })

    return this.library.save({
      script: resolved.script,
      ...(request.name !== undefined ? { name: request.name } : {}),
      ...(request.overwrite !== undefined ? { overwrite: request.overwrite } : {}),
    })
  }

  delete(name: string): WorkflowDeleteResult {
    return this.library.delete(name)
  }

  private latestRunMapByPresetId(): Map<string, WorkflowPresetLastRun> {
    const latest = this.repo.latestRunByPresetId()
    for (const active of this.core.active.values()) {
      const header = active.header
      if (header.kind !== 'workflow' || header.presetId === undefined) continue
      const existing = latest.get(header.presetId)
      if (existing === undefined || header.createdAt >= existing.createdAt) {
        latest.set(header.presetId, {
          id: header.id,
          status: header.status,
          createdAt: header.createdAt,
          updatedAt: header.updatedAt,
          ...(header.settledAt !== undefined ? { settledAt: header.settledAt } : {}),
          ...(header.error !== undefined ? { error: header.error } : {}),
        })
      }
    }
    return latest
  }

  listPresets(): WorkflowPresetView[] {
    return this.presets.list(this.latestRunMapByPresetId())
  }

  getPreset(id: string): WorkflowPresetView {
    return this.presets.get(id, this.latestRunMapByPresetId())
  }

  async savePreset(request: WorkflowPresetSaveRequest): Promise<WorkflowPresetSaveResult> {
    let { workflowName, nodeId, cwd, profileId, args } = request

    if (request.fromRunId !== undefined) {
      const { header, detail } = this.loadRunHeaderAndDetail(request.fromRunId)
      if (header.kind !== 'workflow') {
        throw new HelmxError('validation_error', '仅多步骤工作流运行支持克隆为快捷预设（单子代理运行不支持）', 400, {
          runId: request.fromRunId,
        })
      }
      if (header.savedName === undefined && workflowName === undefined) {
        throw new HelmxError(
          'validation_error',
          `运行 ${header.id} 未关联已保存工作流定义，无法直接克隆为预设（请先保存脚本定义或显式指定 workflowName）`,
          400,
          { runId: header.id },
        )
      }
      if (workflowName !== undefined && header.savedName !== undefined && workflowName !== header.savedName) {
        throw new HelmxError(
          'validation_error',
          `workflowName (${workflowName}) 与源运行关联定义 (${header.savedName}) 不一致`,
          400,
          { runId: header.id, workflowName, savedName: header.savedName },
        )
      }
      workflowName = workflowName ?? header.savedName
      nodeId = nodeId ?? header.nodeId
      cwd = cwd ?? header.cwd
      profileId = profileId ?? header.profileId

      if (args === undefined && detail.args !== undefined) {
        if (detail.argsRedacted === true || containsRedactedMarker(detail.args)) {
          throw new HelmxError(
            'redacted_args_cannot_replay',
            `运行 ${header.id} 的参数包含已脱敏的敏感字段，无法直接克隆为预设；请手动传入非敏感参数覆盖`,
            409,
            { runId: header.id },
          )
        }
        if (detail.args === null || typeof detail.args !== 'object' || Array.isArray(detail.args)) {
          throw new HelmxError('validation_error', `运行 ${header.id} 的参数不是 JSON 对象，无法直接存为预设`, 400, {
            runId: header.id,
          })
        }
        args = detail.args as Record<string, unknown>
      }
    }

    return this.presets.save(
      {
        ...(request.id !== undefined ? { id: request.id } : {}),
        name: request.name,
        ...(request.description !== undefined ? { description: request.description } : {}),
        workflowName: workflowName ?? '',
        ...(nodeId !== undefined ? { nodeId } : {}),
        ...(cwd !== undefined ? { cwd } : {}),
        ...(profileId !== undefined ? { profileId } : {}),
        ...(args !== undefined ? { args } : {}),
        ...(request.confirmBeforeRun !== undefined ? { confirmBeforeRun: request.confirmBeforeRun } : {}),
        ...(request.pinned !== undefined ? { pinned: request.pinned } : {}),
        ...(request.overwrite !== undefined ? { overwrite: request.overwrite } : {}),
      },
      this.latestRunMapByPresetId(),
    )
  }

  async deletePreset(id: string): Promise<WorkflowPresetDeleteResult> {
    return this.presets.delete(id)
  }

  // -------------------------------------------------------------------------
  // Query facade (zero-IO listRuns, lazy-detail getRun)
  // -------------------------------------------------------------------------

  listActiveRuns(): WorkflowRunSummary[] {
    return [...this.core.active.values()].map((r) => this.core.liveSummaryOf(r)).sort((a, b) => b.createdAt - a.createdAt)
  }

  listActiveSubagentRuns(
    parentConversationId: number,
  ): Array<{
    runId: string
    parentToolCallId?: string
    spec: PersistedSubagentSpec
    execution?: AgentExecutionInfo
    childConversationIds?: number[]
  }> {
    const out: Array<{
      runId: string
      parentToolCallId?: string
      spec: PersistedSubagentSpec
      execution?: AgentExecutionInfo
      childConversationIds?: number[]
    }> = []
    for (const active of this.core.active.values()) {
      if (active.conversationId !== parentConversationId) continue
      if (active.header.kind !== 'subagent' || active.header.status !== 'running') continue
      if (active.detail.subagentSpec === undefined) continue
      const exec = active.header.execution
      const childIds = active.childConversations.size > 0 ? [...active.childConversations] : undefined
      out.push({
        runId: active.runId,
        ...(active.header.parentToolCallId !== undefined ? { parentToolCallId: active.header.parentToolCallId } : {}),
        spec: active.detail.subagentSpec,
        ...(exec !== undefined ? { execution: exec } : {}),
        ...(childIds !== undefined ? { childConversationIds: childIds } : {}),
      })
    }
    return out
  }

  findRunHeader(runId: string): RunHeader | undefined {
    return this.core.active.get(runId)?.header ?? this.core.settling.get(runId)?.header ?? this.repo.tryGetHeader(runId)
  }

  listRuns(): WorkflowRunSummary[] {
    const out: WorkflowRunSummary[] = []
    const seen = new Set<string>()
    for (const active of this.core.active.values()) {
      seen.add(active.runId)
      out.push(this.core.liveSummaryOf(active))
    }
    for (const header of this.repo.listHeaders()) {
      if (seen.has(header.id)) continue
      seen.add(header.id)
      out.push(this.repo.summaryOfHeader(header))
    }
    out.sort((a, b) => b.createdAt - a.createdAt)
    return out
  }

  getRun(runId: string): WorkflowRunSummary {
    const active = this.core.active.get(runId)
    if (active !== undefined) {
      const summary = this.core.liveSummaryOf(active)
      const argsRedacted = active.detail.argsRedacted === true || containsRedactedMarker(active.detail.args)
      return {
        ...summary,
        ...(active.detail.args !== undefined ? { args: active.detail.args } : {}),
        ...(argsRedacted ? { argsRedacted: true } : {}),
      }
    }
    return this.repo.fullSummaryOf(this.repo.getHeader(runId))
  }

  findRunByParentToolCall(conversationId: number, parentToolCallId: string): RunHeader | undefined {
    if (parentToolCallId === '') return undefined
    for (const active of this.core.active.values()) {
      if (active.conversationId === conversationId && active.header.parentToolCallId === parentToolCallId) {
        return active.header
      }
    }
    return this.repo.findByParentToolCall(conversationId, parentToolCallId)
  }

  loadRunHeaderAndDetail(runId: string): { header: RunHeader; detail: RunDetail } {
    const active = this.core.active.get(runId)
    if (active !== undefined) return { header: active.header, detail: active.detail }
    const header = this.repo.getHeader(runId)
    return { header, detail: this.repo.loadDetail(header) }
  }

  inspectResumability(runId: string): { resumable: true } | { resumable: false; reason: string } {
    const { header, detail } = this.loadRunHeaderAndDetail(runId)
    const verdict = inspectRunResumability(header, detail, this.core.resumabilityContext())
    return verdict.resumable ? { resumable: true } : { resumable: false, reason: verdict.reason }
  }

  async wait(runId: string): Promise<unknown> {
    const run = this.core.active.get(runId) ?? this.core.settling.get(runId)
    if (run !== undefined) {
      await run.done
      if (run.settleError !== undefined) throw run.settleError
    }
    return this.getRun(runId).result
  }

  // -------------------------------------------------------------------------
  // Cancellation, lifecycle, recovery & shutdown
  // -------------------------------------------------------------------------

  isConversationCancelling(conversationId: number): boolean {
    return this.cancellation.isCancelling(conversationId)
  }

  async abort(runId: string): Promise<void> {
    const activeRun = this.core.active.get(runId)
    if (activeRun === undefined) {
      this.repo.getHeader(runId)
      return
    }
    await this.cancellation.cancelBoundary(`run:${runId}`, [...activeRun.childConversations], (run, isWithin, seeds) => {
      if (run === activeRun) return true
      for (const seed of seeds) {
        if (run.conversationId !== undefined && isWithin(run.conversationId, seed)) return true
        if (run.carrierConversationId !== undefined && isWithin(run.carrierConversationId, seed)) return true
      }
      return false
    })
    if (activeRun.settleError !== undefined) throw activeRun.settleError
  }

  async cancelRunsUnderConversation(conversationId: number): Promise<void> {
    if (this.core.isHostClosing() && this.core.isAutoRecoverOnRestart()) return
    await this.cancellation.cancelBoundary(`conv:${conversationId}`, [conversationId], (run, isWithin) =>
      (run.conversationId !== undefined && isWithin(run.conversationId, conversationId)) ||
      (run.carrierConversationId !== undefined && isWithin(run.carrierConversationId, conversationId)),
    )
  }

  async abortSubagentRunByChildConversation(childConversationId: number): Promise<void> {
    if (this.core.closed || (this.core.isHostClosing() && this.core.isAutoRecoverOnRestart())) return
    const matchingRunIds: string[] = []
    for (const [runId, activeRun] of this.core.active) {
      if (activeRun.header.kind !== 'subagent' || activeRun.restartingInPlace === true) continue
      if (activeRun.childConversations.has(childConversationId)) matchingRunIds.push(runId)
    }
    for (const runId of matchingRunIds) await this.abort(runId).catch(() => {})
  }

  async syncNodeModel(runId: string, nodeId: string, spec: { model: string; thinkingLevel?: string }): Promise<void> {
    const cleanModel = this.redact(spec.model.trim())
    const cleanThinking =
      spec.thinkingLevel !== undefined && spec.thinkingLevel.trim() !== '' && spec.thinkingLevel.trim() !== 'off'
        ? spec.thinkingLevel.trim()
        : undefined
    const applyPatch = (node: WorkflowNodeState): void => {
      if (cleanModel !== '') node.model = cleanModel
      if (cleanThinking !== undefined) node.thinkingLevel = cleanThinking
      else delete node.thinkingLevel
    }
    const patchNodes = (nodes: WorkflowNodeState[] | undefined, copy: boolean): { nodes?: WorkflowNodeState[]; touched: boolean } => {
      if (nodes === undefined) return { touched: false }
      let touched = false
      const mapped = nodes.map((node) => {
        if (node.id !== nodeId) return node
        touched = true
        const target = copy ? { ...node } : node
        applyPatch(target)
        return target
      })
      return { nodes: mapped, touched }
    }

    const active = this.core.active.get(runId)
    if (active !== undefined) {
      let touched = false
      for (const node of active.nodesByIndex.values()) {
        if (node.id === nodeId) {
          applyPatch(node)
          touched = true
        }
      }
      if (patchNodes(active.header.nodes, false).touched) touched = true
      if (patchNodes(active.detail.nodes, false).touched) touched = true
      if (active.detail.subagentSpec !== undefined && active.header.kind === 'subagent') {
        if (cleanModel !== '') active.detail.subagentSpec.model = cleanModel
        if (cleanThinking !== undefined) active.detail.subagentSpec.effort = cleanThinking
        else delete active.detail.subagentSpec.effort
      }
      if (touched) {
        active.header.updatedAt = Date.now()
        this.repo.saveHeader(active.header)
        await this.repo.saveDetail(active.detail)
        await this.repo.flush()
        this.core.emitEventSafe('workflow.updated', { run: this.core.liveSummaryOf(active) })
      }
      return
    }

    const header = this.repo.getHeader(runId)
    const patchedHeaderNodes = patchNodes(header.nodes, true).nodes
    const nextHeader: RunHeader = {
      ...header,
      updatedAt: Date.now(),
      ...(patchedHeaderNodes !== undefined ? { nodes: patchedHeaderNodes } : {}),
    }
    const detail = this.repo.loadDetail(header)
    if (detail !== undefined) {
      const patchedDetailNodes = patchNodes(detail.nodes, true).nodes
      const nextSubagentSpec =
        detail.subagentSpec !== undefined && header.kind === 'subagent'
          ? { ...detail.subagentSpec, ...(cleanModel !== '' ? { model: cleanModel } : {}) }
          : undefined
      if (nextSubagentSpec !== undefined) {
        if (cleanThinking !== undefined) nextSubagentSpec.effort = cleanThinking
        else delete nextSubagentSpec.effort
      }
      await this.repo.saveDetail({
        ...detail,
        ...(patchedDetailNodes !== undefined ? { nodes: patchedDetailNodes } : {}),
        ...(nextSubagentSpec !== undefined ? { subagentSpec: nextSubagentSpec } : {}),
      })
    }
    this.repo.saveHeader(nextHeader)
    await this.repo.flush()
    this.core.emitEventSafe('workflow.updated', { run: this.getRun(runId) })
  }

  async restartActiveSubagent(
    runId: string,
    options: InPlaceSubagentRestartOptions,
  ): Promise<InPlaceSubagentRestartResult> {
    const active = this.core.active.get(runId)
    if (active === undefined || active.header.kind !== 'subagent' || active.restartSubagent === undefined) {
      throw new HelmxError('switch_model_run_not_running', `运行 ${runId} 当前不是可原地重启的运行中单子代理`, 409, {
        runId,
      })
    }
    return active.restartSubagent(options)
  }

  async purgeDeletedConversation(conversationId: number): Promise<string[]> {
    if (this.core.closed) return []
    let purgedIds: string[] = []
    const task = (async () => {
      await this.cancelRunsUnderConversation(conversationId)
      const directSettling = [...this.core.settling.values()]
        .filter((r) => r.conversationId === conversationId || r.carrierConversationId === conversationId)
        .map((r) => r.done)
      if (directSettling.length > 0) await Promise.allSettled(directSettling)
      if (this.core.closed) return
      const excludeIds = new Set<string>([...this.core.active.keys(), ...this.core.settling.keys()])
      purgedIds = await this.repo.purgeConversationTerminalRuns(conversationId, excludeIds)
    })()
    this.core.pendingPurges.add(task)
    try {
      await task
      return purgedIds
    } finally {
      this.core.pendingPurges.delete(task)
    }
  }

  async suspend(): Promise<void> {
    await this.core.drainActiveRuns('suspend')
    await this.presets.flush()
  }

  async close(): Promise<void> {
    await this.core.drainActiveRuns('close')
    await this.presets.flush()
  }

  prepareRecovery(): Promise<void> {
    return this.recovery.prepareRecovery()
  }

  collectRecoveryNodeIds(): Set<string> {
    return this.recovery.collectRecoveryNodeIds()
  }

  async init(): Promise<void> {
    await this.recovery.init()
    this.presets.init()
  }

  reconcile(): Promise<void> {
    return this.recovery.reconcile()
  }

  awaitPreparedChildrenSettled(): Promise<void> {
    return this.recovery.awaitPreparedChildrenSettled()
  }

  // -------------------------------------------------------------------------
  // Launching DSL workflows & background subagents
  // -------------------------------------------------------------------------

  async run(
    request: WorkflowRunRequest,
    context?: { parentToolCallId?: string; notifyParentOnSettle?: boolean },
  ): Promise<WorkflowRunSummary> {
    this.core.assertNotClosed()
    await this.init()

    const parentToolCallId =
      typeof context?.parentToolCallId === 'string' && context.parentToolCallId !== ''
        ? context.parentToolCallId
        : undefined
    if (request.label !== undefined && (typeof request.label !== 'string' || request.label.trim() === '')) {
      throw new HelmxError('validation_error', 'label 必须为非空字符串', 400, { label: request.label })
    }
    const explicitLabel = request.label !== undefined ? this.redact(request.label.trim()) : undefined

    assertValidNodeIdOption(request.nodeId)
    const normalizedCwd = assertValidAbsoluteCwd(request.cwd)
    let normalizedProfileId: string | undefined
    if (request.profileId !== undefined) {
      if (typeof request.profileId !== 'string' || request.profileId.trim() === '') {
        throw new HelmxError('validation_error', `profileId 必须为非空字符串（收到 ${String(request.profileId)}）`, 400, {
          profileId: request.profileId,
        })
      }
      normalizedProfileId = request.profileId.trim()
      await this.assertProfileExists(normalizedProfileId, `profileId 不存在：${normalizedProfileId}`, {
        profileId: normalizedProfileId,
      })
    }

    const explicitSources = [request.name, request.script, request.scriptPath, request.skill].filter((v) => v !== undefined)
    const specialModes = [
      request.resumeFromRunId !== undefined ? 'resumeFromRunId' : undefined,
      request.rerunFromRunId !== undefined ? 'rerunFromRunId' : undefined,
      request.preset !== undefined ? 'preset' : undefined,
    ].filter((v): v is string => v !== undefined)

    if (specialModes.length > 1) {
      throw new HelmxError('validation_error', `preset、rerunFromRunId 与 resumeFromRunId 互斥（同时提供了 ${specialModes.join(' / ')}）`, 400, {
        modes: specialModes,
      })
    }
    if (explicitSources.length > 1) {
      throw new HelmxError(
        'validation_error',
        'exactly one of name, script, scriptPath, or skill must be provided (or omit all to reuse the old script with resumeFromRunId)',
        400,
        { provided: explicitSources.length },
      )
    }
    if ((request.preset !== undefined || request.rerunFromRunId !== undefined) && explicitSources.length > 0) {
      throw new HelmxError(
        'validation_error',
        `${request.preset !== undefined ? 'preset' : 'rerunFromRunId'} 不能与 name/script/scriptPath/skill 同时指定`,
        400,
      )
    }

    let resolvedPreset: WorkflowPreset | undefined
    if (request.preset !== undefined) {
      if (typeof request.preset !== 'string' || request.preset.trim() === '') {
        throw new HelmxError('validation_error', 'preset 必须为非空字符串', 400)
      }
      resolvedPreset = this.presets.getRaw(request.preset.trim())
    }

    let rerunHeader: DslWorkflowRunHeader | undefined
    let rerunDetail: RunDetail | undefined
    if (request.rerunFromRunId !== undefined) {
      const loaded = this.loadRunHeaderAndDetail(request.rerunFromRunId)
      if (loaded.header.kind !== 'workflow') {
        throw new HelmxError(
          'validation_error',
          `单子代理运行 ${loaded.header.id} 不支持 rerunFromRunId，请重新派工或对失败任务使用 resumeFromRunId`,
          400,
          { runId: loaded.header.id },
        )
      }
      assertResumeConversationMatch(loaded.header, request.conversationId)
      if (
        request.args === undefined &&
        (loaded.detail.argsRedacted === true || containsRedactedMarker(loaded.detail.args))
      ) {
        throw new HelmxError(
          'redacted_args_cannot_replay',
          `运行 ${loaded.header.id} 的参数包含已脱敏的敏感字段，无法直接全新重跑；请显式传入 args 覆盖`,
          409,
          { runId: loaded.header.id },
        )
      }
      rerunHeader = loaded.header
      rerunDetail = loaded.detail
    }

    let replayHeader: RunHeader | undefined
    let replayDetail: RunDetail | undefined
    if (request.resumeFromRunId !== undefined) {
      const loaded = this.loadRunHeaderAndDetail(request.resumeFromRunId)
      replayHeader = loaded.header
      replayDetail = loaded.detail
      assertResumeConversationMatch(replayHeader, request.conversationId)

      if (this.core.active.has(replayHeader.id) || this.core.settling.has(replayHeader.id)) {
        throw new HelmxError('conflict', `工作流 ${replayHeader.id} 仍在运行中`, 409, { runId: replayHeader.id })
      }
      const existingTakeover = this.repo.getTakenOverBy(replayHeader.id)
      if (existingTakeover !== undefined || this.core.resumingLocks.has(replayHeader.id)) {
        throw new HelmxError(
          'conflict',
          `运行 ${replayHeader.id} 已被 ${existingTakeover ?? '并发请求'} 接管续跑`,
          409,
          { runId: replayHeader.id, ...(existingTakeover !== undefined ? { resumedByRunId: existingTakeover } : {}) },
        )
      }

      if (replayHeader.kind === 'subagent') {
        if (request.nodeId !== undefined || normalizedCwd !== undefined || normalizedProfileId !== undefined) {
          throw new HelmxError('validation_error', '单子代理 resumeFromRunId 不允许指定 nodeId/cwd/profileId', 400)
        }
        return this.subagentDriver.resumeSubagentByRunId(replayHeader, replayDetail, request, {
          parentToolCallId,
          explicitLabel,
          notifyParentOnSettle: context?.notifyParentOnSettle,
          hasSources: explicitSources.length > 0,
        })
      }
    }

    const conversationId = request.conversationId ?? replayHeader?.conversationId ?? rerunHeader?.conversationId
    const hasStandaloneTarget =
      request.nodeId !== undefined || normalizedCwd !== undefined || normalizedProfileId !== undefined
    if (conversationId !== undefined && hasStandaloneTarget) {
      throw new HelmxError(
        'validation_error',
        'conversationId 与 nodeId/cwd/profileId 互斥：关联会话运行时靶点由会话继承，独立运行请省略 conversationId',
        400,
        { conversationId, nodeId: request.nodeId, cwd: normalizedCwd, profileId: normalizedProfileId },
      )
    }
    if (
      conversationId !== undefined &&
      resolvedPreset !== undefined &&
      (resolvedPreset.nodeId !== undefined || resolvedPreset.cwd !== undefined || resolvedPreset.profileId !== undefined)
    ) {
      throw new HelmxError(
        'validation_error',
        `预设 "${resolvedPreset.id}" 绑定了独立运行靶点（nodeId/cwd/profileId），不能在指定会话下静默忽略；请省略 conversationId 以独立模式运行`,
        400,
        { presetId: resolvedPreset.id, conversationId },
      )
    }

    let effectiveNodeId = request.nodeId
    let effectiveCwd = normalizedCwd
    let effectiveProfileId = normalizedProfileId
    let carrierConversationId: number | undefined
    if (resolvedPreset !== undefined && conversationId === undefined) {
      effectiveNodeId = effectiveNodeId ?? resolvedPreset.nodeId
      effectiveCwd = effectiveCwd ?? resolvedPreset.cwd
      effectiveProfileId = effectiveProfileId ?? resolvedPreset.profileId
      if (effectiveProfileId !== undefined) {
        await this.assertProfileExists(effectiveProfileId, `预设关联的 profileId 不存在：${effectiveProfileId}`, {
          presetId: resolvedPreset.id,
          profileId: effectiveProfileId,
        })
      }
      if (effectiveNodeId !== undefined && effectiveNodeId !== 'local' && this.host.isNodeOnline?.(effectiveNodeId) === false) {
        throw new HelmxError('node_offline', `目标节点 ${effectiveNodeId} 当前离线，无法运行预设 "${resolvedPreset.name}"`, 409, {
          nodeId: effectiveNodeId,
          presetId: resolvedPreset.id,
        })
      }
    } else if (rerunHeader !== undefined && conversationId === undefined) {
      effectiveNodeId = effectiveNodeId ?? rerunHeader.nodeId
      effectiveCwd = effectiveCwd ?? rerunHeader.cwd
      effectiveProfileId = effectiveProfileId ?? rerunHeader.profileId
      if (effectiveProfileId !== undefined) {
        await this.assertProfileExists(effectiveProfileId, `源运行关联的 profileId 不存在：${effectiveProfileId}`, {
          runId: rerunHeader.id,
          profileId: effectiveProfileId,
        })
      }
    } else if (replayHeader !== undefined && replayHeader.kind === 'workflow' && replayHeader.conversationId === undefined) {
      const targetMismatch = (
        field: 'nodeId' | 'cwd' | 'profileId',
        requested: string | undefined,
        recorded: string | undefined,
      ): void => {
        if (requested !== undefined && requested !== recorded) {
          const cap = field[0]!.toUpperCase() + field.slice(1)
          throw new HelmxError(
            'validation_error',
            `独立工作流 ${replayHeader.id} 的 ${field}（${recorded ?? '默认'}）与请求的 ${requested} 不一致`,
            400,
            { runId: replayHeader.id, [`recorded${cap}`]: recorded, [`requested${cap}`]: requested },
          )
        }
      }
      targetMismatch('nodeId', effectiveNodeId, replayHeader.nodeId)
      targetMismatch('cwd', effectiveCwd, replayHeader.cwd)
      targetMismatch('profileId', effectiveProfileId, replayHeader.profileId)
      effectiveNodeId = replayHeader.nodeId
      effectiveCwd = replayHeader.cwd
      effectiveProfileId = replayHeader.profileId
      if (replayHeader.carrierConversationId !== undefined) {
        try {
          this.host.getConversation(replayHeader.carrierConversationId)
          carrierConversationId = replayHeader.carrierConversationId
        } catch {
          carrierConversationId = undefined
        }
      }
    }

    const parent =
      conversationId !== undefined
        ? this.requireConversation(conversationId, `会话 ${conversationId} 不存在，无法在其下运行工作流`)
        : undefined

    let script = ''
    let scriptPath: string | undefined
    let savedName: string | undefined
    let skillSource: WorkflowSkillRef | undefined
    let replayEntries: readonly WorkflowJournalEntry[] = []
    let resumeJournalIoErrors: string[] | undefined

    const sourceNodeId = parent !== undefined ? (parent.nodeId ?? 'local') : (effectiveNodeId ?? 'local')
    const sourceCwd = parent !== undefined ? parent.cwd : effectiveCwd
    const sourceProfileId = parent === undefined ? effectiveProfileId : undefined

    if (resolvedPreset !== undefined) {
      savedName = resolvedPreset.workflowName
      scriptPath = this.library.resolveSavedName(resolvedPreset.workflowName)
      try {
        script = this.library.readScriptFile(scriptPath)
      } catch (error) {
        if (error instanceof HelmxError && error.code === 'not_found') {
          throw new HelmxError(
            'not_found',
            `预设 "${resolvedPreset.name}" 关联的工作流 "${resolvedPreset.workflowName}" 不存在或已被删除`,
            404,
            { presetId: resolvedPreset.id, workflowName: resolvedPreset.workflowName },
          )
        }
        throw error
      }
    } else if (rerunHeader !== undefined && rerunDetail !== undefined) {
      if (rerunHeader.savedName !== undefined) {
        savedName = rerunHeader.savedName
        scriptPath = this.library.resolveSavedName(rerunHeader.savedName)
        script = this.library.readScriptFile(scriptPath)
      } else if (rerunHeader.skillSource !== undefined) {
        const loaded = await readSkillScript({
          rawSkill: rerunHeader.skillSource,
          ...(conversationId !== undefined ? { conversationId } : {}),
          nodeId: sourceNodeId,
          ...(sourceCwd !== undefined ? { cwd: sourceCwd } : {}),
          ...(sourceProfileId !== undefined ? { profileId: sourceProfileId } : {}),
          host: this.host,
        })
        script = loaded.script
        skillSource = loaded.skillSource
      } else if (rerunDetail.script !== undefined) {
        script = rerunDetail.script
        scriptPath = rerunHeader.scriptPath
      } else {
        throw new HelmxError('workflow_script_missing', `运行 ${rerunHeader.id} 缺少可重跑的脚本定义快照`, 409, {
          runId: rerunHeader.id,
        })
      }
    } else if (request.script !== undefined) {
      if (typeof request.script !== 'string') throw new HelmxError('validation_error', 'script 必须为字符串', 400)
      script = request.script
    } else if (request.name !== undefined) {
      savedName = request.name
      scriptPath = this.library.resolveSavedName(request.name)
      script = this.library.readScriptFile(scriptPath)
    } else if (request.scriptPath !== undefined) {
      const restrictToCwd = await isProfileRestrictedToCwd(this.host, parent !== undefined ? parent.profileId : effectiveProfileId)
      const loaded = await readNodeScriptFile({
        rawPath: request.scriptPath,
        nodeId: sourceNodeId,
        ...(sourceCwd !== undefined ? { cwd: sourceCwd } : {}),
        ...(restrictToCwd ? { restrictToCwd: true } : {}),
        host: this.host,
        library: this.library,
        redact: this.redact,
      })
      scriptPath = loaded.resolvedPath
      script = loaded.script
    } else if (request.skill !== undefined) {
      const loaded = await readSkillScript({
        rawSkill: request.skill,
        ...(conversationId !== undefined ? { conversationId } : {}),
        nodeId: sourceNodeId,
        ...(sourceCwd !== undefined ? { cwd: sourceCwd } : {}),
        ...(sourceProfileId !== undefined ? { profileId: sourceProfileId } : {}),
        host: this.host,
      })
      script = loaded.script
      skillSource = loaded.skillSource
    } else if (replayHeader === undefined) {
      throw new HelmxError('validation_error', '必须提供 name、script、scriptPath、skill、preset 或 rerunFromRunId 之一', 400)
    }

    if (replayHeader !== undefined && replayDetail !== undefined) {
      const verdict = inspectRunResumability(replayHeader, replayDetail, this.core.resumabilityContext(), {
        mode: 'explicit_resume',
        hasExplicitScriptOverride: explicitSources.length > 0,
      })
      if (!verdict.resumable) {
        throw new HelmxError(verdict.code, verdict.reason, verdict.code === 'validation_error' ? 400 : 409, {
          priorRunId: replayHeader.id,
          ...(verdict.journal?.readFailed ?? {}),
        })
      }
      if (verdict.kind === 'workflow') {
        if (explicitSources.length === 0 && verdict.script !== undefined) {
          script = verdict.script
          scriptPath = verdict.scriptPath
          savedName = verdict.savedName
          skillSource = verdict.skillSource
        }
        replayEntries = verdict.journal.entries
        if (verdict.journal.ioErrors > 0) {
          resumeJournalIoErrors = [`journal ${replayHeader.id} has ${verdict.journal.ioErrors} corrupt/unreadable line(s)`]
        }
      }
    }

    if (script.length > MAX_SCRIPT_LENGTH) {
      throw new HelmxError('validation_error', `工作流脚本 ${script.length} 字符，超过上限 ${MAX_SCRIPT_LENGTH}`, 400)
    }

    let args: unknown
    if (resolvedPreset !== undefined) {
      if (request.args !== undefined) {
        const overrideArgs = normalizeWorkflowArgs(request.args)
        args =
          resolvedPreset.args !== undefined &&
          overrideArgs !== null &&
          typeof overrideArgs === 'object' &&
          !Array.isArray(overrideArgs)
            ? { ...resolvedPreset.args, ...(overrideArgs as Record<string, unknown>) }
            : overrideArgs
      } else {
        args = resolvedPreset.args
      }
    } else if (request.args !== undefined) {
      args = normalizeWorkflowArgs(request.args)
    } else if (rerunDetail?.args !== undefined) {
      args = rerunDetail.args
    } else if (replayDetail?.args !== undefined) {
      args = replayDetail.args
    }

    const meta = this.library.peekMeta(script)
    const isNodeRuntime = meta?.runtime === 'node'
    if (isNodeRuntime) {
      if (replayHeader !== undefined) {
        throw new HelmxError(
          'validation_error',
          '目标节点原生脚本（runtime: "node"）不支持 resumeFromRunId，请使用 rerunFromRunId 全新重跑',
          400,
          { priorRunId: replayHeader.id },
        )
      }
      try {
        precheckScriptSyntax(script)
      } catch (error) {
        throw new HelmxError(
          'workflow_script_invalid',
          `工作流脚本校验失败：${error instanceof Error ? error.message : String(error)}`,
          400,
        )
      }
      if (sourceNodeId !== 'local' && this.host.isNodeOnline?.(sourceNodeId) === false) {
        throw new HelmxError('node_offline', `目标节点 ${sourceNodeId} 当前离线，无法执行节点脚本 "${meta.name}"`, 409, {
          nodeId: sourceNodeId,
        })
      }
    }
    if (meta?.inputSchema !== undefined) {
      const checked = validateWorkflowInputArgs(meta.inputSchema, args)
      if (!checked.ok) throw new HelmxError('validation_error', checked.message, 400, { workflow: meta.name })
      args = checked.args
    }

    const runId = newRunId()
    const createdAt = Date.now()
    const journalPath = this.repo.journalPathFor(runId)
    const scriptBase = scriptPath !== undefined ? deriveScriptPathLabel(scriptPath) : undefined
    const skillDisplayName = skillSource !== undefined ? `${skillSource.skillId}/${skillSource.path}` : undefined
    const notifyParentOnSettle =
      conversationId !== undefined &&
      (context?.notifyParentOnSettle === true ||
        (context?.notifyParentOnSettle === undefined && replayHeader?.notifyParentOnSettle === true))

    const effectivePresetId = resolvedPreset?.id ?? rerunHeader?.presetId
    const effectivePresetName = resolvedPreset?.name ?? rerunHeader?.presetName

    const header: DslWorkflowRunHeader = {
      id: runId,
      kind: 'workflow',
      ...(meta?.runtime !== undefined ? { runtime: meta.runtime } : {}),
      name:
        explicitLabel ??
        resolvedPreset?.name ??
        rerunHeader?.name ??
        meta?.name ??
        replayHeader?.name ??
        skillDisplayName ??
        (scriptBase || runId),
      ...(conversationId !== undefined ? { conversationId } : {}),
      ...(carrierConversationId !== undefined ? { carrierConversationId } : {}),
      ...(effectiveNodeId !== undefined ? { nodeId: effectiveNodeId } : {}),
      ...(effectiveCwd !== undefined ? { cwd: effectiveCwd } : {}),
      ...(effectiveProfileId !== undefined ? { profileId: effectiveProfileId } : {}),
      ...(parentToolCallId !== undefined ? { parentToolCallId } : {}),
      status: 'running',
      phase: 'running',
      createdAt,
      updatedAt: createdAt,
      journalPath,
      ...(notifyParentOnSettle ? { notifyParentOnSettle: true } : {}),
      ...(meta?.description !== undefined ? { description: this.redact(meta.description) } : {}),
      ...(meta?.phases !== undefined
        ? { phases: redactJsonValue(meta.phases, this.redact) as DslWorkflowRunHeader['phases'] }
        : {}),
      ...(scriptPath !== undefined ? { scriptPath } : {}),
      ...(savedName !== undefined ? { savedName } : {}),
      ...(effectivePresetId !== undefined ? { presetId: effectivePresetId } : {}),
      ...(effectivePresetName !== undefined ? { presetName: effectivePresetName } : {}),
      ...(skillSource !== undefined ? { skillSource } : {}),
      ...(replayHeader !== undefined ? { replayedFrom: replayHeader.id } : {}),
    }
    const redactedArgs = args !== undefined ? redactJsonValue(args, this.redact) : undefined
    const argsRedacted = args !== undefined && JSON.stringify(redactedArgs) !== JSON.stringify(args)
    const detail: RunDetail = {
      id: runId,
      ...(savedName === undefined ? { script } : {}),
      ...(redactedArgs !== undefined ? { args: redactedArgs } : {}),
      ...(argsRedacted ? { argsRedacted: true } : {}),
    }

    if (replayHeader !== undefined) this.core.resumingLocks.add(replayHeader.id)
    try {
      this.core.assertNotClosed()
      if (conversationId !== undefined) this.cancellation.assertNotCancelling(conversationId)
      if (carrierConversationId !== undefined) this.cancellation.assertNotCancelling(carrierConversationId)
      if (isNodeRuntime) {
        const run = this.core.createActiveRun(header, detail)
        this.core.active.set(runId, run)
        try {
          await this.repo.saveDetail(detail)
          this.repo.saveHeader(header)
          await this.repo.flush()
        } catch (error) {
          this.core.active.delete(runId)
          this.core.resolveActiveDone(run)
          throw error
        }
        this.dslDriver.driveNodeScriptRun(run, parent, {
          script,
          args,
          nodeId: sourceNodeId,
          ...(sourceCwd !== undefined ? { cwd: sourceCwd } : {}),
          ...(meta?.timeoutMs !== undefined ? { timeoutMs: meta.timeoutMs } : {}),
        })
        return this.core.liveSummaryOf(run)
      }

      mkdirSync(this.repo.runsDir(), { recursive: true })
      const journalFd = openSync(journalPath, 'wx')
      try {
        fsyncSync(journalFd)
      } finally {
        closeSync(journalFd)
      }
      const writer = new JournalWriter(journalPath)
      const run = this.core.createActiveRun(header, detail, writer)
      this.core.active.set(runId, run)
      let headerSaved = false
      try {
        await this.repo.saveDetail(detail)
        headerSaved = true
        this.repo.saveHeader(header)
        await this.repo.flush()
      } catch (error) {
        await writer.close().catch(() => {})
        if (!headerSaved) {
          try {
            unlinkSync(journalPath)
          } catch {
            // Best-effort cleanup of unreferenced empty journal when detail write fails before header save.
          }
        }
        this.core.active.delete(runId)
        this.core.resolveActiveDone(run)
        throw error
      }
      const startedSummary = this.core.liveSummaryOf(run)
      this.core.emitEventSafe('workflow.updated', { run: startedSummary })
      await this.core.notifyRunStarted(startedSummary)
      this.dslDriver.driveWorkflowRun(run, parent, writer, {
        script,
        args,
        replayEntries,
        inPlaceResume: false,
        retryFailedCalls: replayHeader?.status === 'failed',
        resumeJournalIoErrors,
      })
      return startedSummary
    } finally {
      if (replayHeader !== undefined) this.core.resumingLocks.delete(replayHeader.id)
    }
  }

  async startBackgroundAgent(
    request: AgentSpawnRequest,
    options?: {
      parentToolCallId?: string
      label?: string
      notifyParentOnSettle?: boolean
      replayedFrom?: string
    },
  ): Promise<{ run: WorkflowRunSummary; execution?: AgentExecutionInfo }> {
    this.core.assertNotClosed()
    await this.init()
    return this.subagentDriver.startBackgroundAgent(request, options)
  }
}
