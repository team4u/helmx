/**
 * runs/run-coordinator.ts — Unified workflow lifecycle layer:
 * `CancellationTracker` (64-round subtree convergence), `RunCoordinatorCore` (ActiveRun registry,
 * settlement pipeline, shutdown drain), and `WorkflowService`.
 */
import { deferredTask, hold, PendingTasks, trackLatest } from '../../task-lifetime.js'
import { closeSync, fsyncSync, mkdirSync, openSync, unlinkSync } from 'node:fs'
import {
  HelmxError,
  errorMessageOf,
  isPlainObject,
  parseOrThrow,
  s,
  redactJsonValue,
  type AgentSpawnRequest,
  type AgentExecutionInfo,
  type ConversationSummary,
  type ContextReference,
} from '@helmx/protocol'
import { WorkflowLaunchError, type WorkflowAutomation } from '../../workflow-automation.js'
import { automationSourceHash, automationTarget, bindingPassesPayload, prepareAutomationBinding } from '../automation.js'
import type { RunRuntimeCaps, WorkflowMeta } from '../dsl/types.js'
import { WORKFLOW_NOTIFY_SCHEMA, workIdentity, type WorkBinding, type WorkBindingCapability } from '../../contracts.js'
import type {
  SavedWorkflowDetail,
  SavedWorkflowSummary,
  WorkflowDeleteResult,
  WorkflowNodeState,
  WorkflowPreset,
  WorkflowPresetDeleteResult,
  WorkflowPresetLastRun,
  WorkflowPresetSaveRequest,
  WorkflowPresetSaveResult,
  WorkflowPresetView,
  WorkflowRunRequest,
  WorkflowRunSummary,
  WorkflowSaveRequest,
  WorkflowSaveResult,
  WorkflowSkillRef,
} from '../../contracts.js'
import {
  assertBoundarySafe,
  defaultWorkflowConcurrency,
  JournalWriter,
  MAX_SCRIPT_LENGTH,
  mergeWorkflowArgs,
  normalizeWorkflowArgs,
  precheckScriptSyntax,
  validateWorkflowInputArgs,
  WORKFLOW_ACTION_CAP,
  WORKFLOW_AGENT_CAP,
  WORKFLOW_ITEM_CAP,
  WORKFLOW_NESTED_CAP,
  WORKFLOW_TIMELINE_CAP,
} from '../dsl/index.js'
import { RunProgress } from '../dsl/progress.js'
import { encodeBoundedJson, MAX_JOURNAL_ANCESTORS, MAX_JOURNAL_BYTES, MAX_JOURNAL_ROWS, MAX_WORKER_MESSAGE_BYTES, WorkflowBudgetError } from '../budgets.js'
import { WORKFLOW_PLUGIN_ID } from '../reference-model.js'
import type { WorkflowLaunchConfirmation } from '../references.js'
import { materializeWorkflowDateRules } from '../date-rules.js'
import { isAncestorOrSelf } from '../lineage.js'
import { safeRedactDiagnostic, writeRedactedStderr } from './diagnostics.js'
import { DslRunDriver } from './dsl-driver.js'
import { PresetStore, WorkflowLibrary } from './library-store.js'
import { applyTerminalResumability, inspectRunResumability, StartupRecoveryCoordinator, type RecoveryJournal, type ResumabilityContext } from './recovery.js'
import {
  applyNodeModelSpec,
  assertValidAbsoluteCwd,
  assertValidNodeIdOption,
  assertValidProfileId,
  childIdsOfHeader,
  clearRunErrorFields,
  compactObj,
  compactProgress,
  containsRedactedMarker,
  createMemoryKvStore,
  newRunId,
  patchSubagentModel,
  presetLastRunOfHeader,
  progressOf,
  recordCompletedResult,
  RunRepository,
  subagentExecutionOf,
  WORKFLOW_TRIGGER_SCHEMA,
  type AnyWorkflowKvStore,
  type WorkflowKvStore,
} from './run-repository.js'
import { deriveScriptPathLabel, isProfileRestrictedToCwd, resolveWorkflowScriptSource, type WorkflowScriptSourceInput } from './script-source.js'
import { normalizeWorkflowThinkingLevel } from './spawn-bridge.js'
import { SubagentRunDriver, type BackgroundOptions } from './subagent-driver.js'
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

export function isAutoRecoverEnvDisabled(): boolean {
  const raw = process.env.HELMX_AUTO_RECOVER?.trim().toLowerCase()
  return raw === '0' || raw === 'false'
}

export type { RunRuntimeCaps }

export type RunOutcome =
  | { kind: 'suspended' }
  | { kind: 'completed'; value?: unknown; redactValue?: boolean }
  | { kind: 'terminated'; status: 'failed' | 'aborted'; error?: string; errorCode?: string; value?: unknown; redactValue?: boolean }

function assertResumeConversationMatch(replayHeader: RunHeader, requestedConversationId: number | undefined): void {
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

export interface CancellationTrackerOptions {
  active: Map<string, ActiveRun>
  parentConversationOf(id: number): number | undefined
}

export type BoundaryMatch = (
  run: ActiveRun,
  isWithin: (candidate: number, seed: number) => boolean,
  seeds: ReadonlySet<number>,
) => boolean

/** Subtree boundary cancellation tracker: separates `boundarySeeds` from `aborted` runs with 64-round convergence. */
export class CancellationTracker {
  private readonly cancellingCounts = new Map<number, number>()
  private readonly boundaryCancels = new Map<string, Promise<void>>()

  constructor(private readonly options: CancellationTrackerOptions) {}

  isCancelling(conversationId: number): boolean {
    return this.cancellingCounts.has(conversationId)
  }

  assertNotCancelling(conversationId: number): void {
    if (this.cancellingCounts.has(conversationId)) {
      throw new HelmxError('aborted', `会话 ${conversationId} 所在任务树正在取消，拒绝启动新运行`, 409, { conversationId })
    }
  }

  async cancelBoundary(key: string, initialBoundarySeeds: readonly number[], match: BoundaryMatch): Promise<void> {
    const inflight = this.boundaryCancels.get(key)
    if (inflight !== undefined) return inflight
    return trackLatest(this.boundaryCancels, key, this.runBoundaryCancel(key, initialBoundarySeeds, match))
  }

  private async runBoundaryCancel(key: string, initialBoundarySeeds: readonly number[], match: BoundaryMatch): Promise<void> {
    const seeds = new Set<number>()
    using releases = new DisposableStack()
    const markSeed = (id: number): void => {
      if (seeds.has(id)) return
      seeds.add(id)
      releases.defer(hold(this.cancellingCounts, id))
    }
    for (const seed of initialBoundarySeeds) markSeed(seed)

    const parentCache = new Map<number, number | undefined>()
    const parentOf = (id: number): number | undefined => {
      if (!parentCache.has(id)) {
        try { parentCache.set(id, this.options.parentConversationOf(id)) } catch { parentCache.set(id, undefined) }
      }
      return parentCache.get(id)
    }

    const isWithin = (candidate: number, seed: number): boolean => isAncestorOrSelf(candidate, seed, parentOf)

    const aborted = new Set<ActiveRun>()
    const pending = (run: ActiveRun) => run.phase === 'active' && !aborted.has(run) && match(run, isWithin, seeds)
    const markChildren = (run: ActiveRun) => {
      for (const childId of run.childConversations) markSeed(childId)
    }
    for (let round = 0; round < 64; round++) {
      // Abort callbacks can publish previously unknown children synchronously.
      const previousSize = seeds.size
      aborted.forEach(markChildren)
      const next = [...this.options.active.values()].filter(pending)
      if (next.length === 0 && seeds.size === previousSize) break
      for (const run of next) {
        markChildren(run)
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

    if (aborted.size > 0 && [...this.options.active.values()].some(pending)) {
      process.stderr.write(`workflow: boundary cancel ${key} reached 64-round cap\n`)
    }

    await Promise.all([...aborted].map((r) => r.done))

    aborted.forEach(markChildren)
    for (const run of [...this.options.active.values()].filter(pending)) {
      markChildren(run)
      run.userAborted = true
      run.abort.abort()
      await run.done
    }
  }
}

export class RunCoordinatorCore {
  readonly live = new Map<string, ActiveRun>()
  readonly pendingPurges = new PendingTasks()
  readonly resumingLocks = new Set<string>()
  readonly host: WorkflowServiceHost
  readonly repo: RunRepository
  readonly library: WorkflowLibrary
  readonly cancellation: CancellationTracker
  readonly redact: (text: string) => string
  readonly caps: RunRuntimeCaps
  readonly deferReconcile: boolean
  readonly resolveWork: WorkBindingCapability['resolve']
  readonly runtimeReady = deferredTask()
  private readonly autoRecoverOption: WorkflowServiceOptions['autoRecoverOnRestart']
  private readonly writeStderr: WorkflowServiceOptions['writeStderr']
  closed = false

  constructor(options: WorkflowServiceOptions) {
    this.host = options.host
    this.resolveWork = options.resolveWork ?? ((_id, requested) => {
      if (requested !== undefined) throw new HelmxError('work_binding_unavailable', '未提供工作归属服务', 409)
      return undefined
    })
    this.redact = options.redact ?? ((text) => text)
    this.writeStderr = options.writeStderr
    this.autoRecoverOption = options.autoRecoverOnRestart
    this.deferReconcile = options.deferReconcile === true
    if (!this.deferReconcile) this.runtimeReady.resolve()
    this.caps = {
      concurrency: validatePositiveCap('concurrency', options.concurrency ?? defaultWorkflowConcurrency()),
      agentCap: validatePositiveCap('agentCap', options.agentCap ?? WORKFLOW_AGENT_CAP),
      actionCap: validatePositiveCap('actionCap', options.actionCap ?? WORKFLOW_ACTION_CAP),
      timelineCap: validatePositiveCap('timelineCap', options.timelineCap ?? WORKFLOW_TIMELINE_CAP),
      itemCap: validatePositiveCap('itemCap', options.itemCap ?? WORKFLOW_ITEM_CAP),
      nestedCap: validatePositiveCap('nestedCap', options.nestedCap ?? WORKFLOW_NESTED_CAP),
    }

    this.repo = new RunRepository({
      dataDir: options.dataDir,
      kv: options.kv ?? createMemoryKvStore<RunHeader>(),
      redact: this.redact,
      onTakeoverUpdated: options.onTakeoverUpdated,
    })
    this.library = new WorkflowLibrary(options.dataDir)
    this.cancellation = new CancellationTracker({
      active: this.live,
      parentConversationOf: (id) => this.host.getConversation(id).parentConversationId,
    })
  }

  assertWorkCurrent(conversationId: number, previous: { workId?: string; revision?: number }, inputIds?: readonly string[]): void {
    if (previous.workId === undefined) return
    const current = this.resolveWork(conversationId, previous.workId, inputIds)
    if (current?.workId !== previous.workId || current.revision !== previous.revision) {
      throw new HelmxError('work_revision_conflict', '工作已变更，无法继续执行旧版本', 409)
    }
  }

  isAutoRecoverOnRestart(): boolean {
    const opt = this.autoRecoverOption
    if (opt === false) return false
    if (typeof opt === 'function' && !opt()) return false
    return !isAutoRecoverEnvDisabled()
  }

  isHostClosing(): boolean {
    return this.host.isHostClosing?.() === true
  }

  isRunSuspending(run: ActiveRun): boolean {
    return run.suspended === true || (run.userAborted !== true && this.isHostClosing() && this.isAutoRecoverOnRestart())
  }

  assertNotClosed(): void {
    if (this.closed) throw new HelmxError('service_closed', 'WorkflowService is closed', 409)
  }

  async resolveSource(
    source: WorkflowScriptSourceInput,
    conversationId: number | undefined,
    target: Pick<DslWorkflowRunHeader, 'nodeId' | 'cwd' | 'profileId'>,
    nested?: { signal: AbortSignal },
  ) {
    const restrictToCwd = source.scriptPath !== undefined && await isProfileRestrictedToCwd(this.host, target.profileId)
    return resolveWorkflowScriptSource({
      source,
      allowSavedName: nested !== undefined,
      conversationId,
      nodeId: target.nodeId ?? 'local',
      cwd: target.cwd,
      profileId: conversationId === undefined ? target.profileId : undefined,
      restrictToCwd,
      host: this.host,
      library: this.library,
      redact: this.redact,
      signal: nested?.signal,
    })
  }

  resumabilityContext(): ResumabilityContext {
    return {
      getTakenOverBy: (runId) => this.repo.getTakenOverBy(runId),
      readScriptFile: (scriptPath) => this.library.readScriptFile(scriptPath),
      getHeader: (runId) => this.repo.tryGetHeader(runId),
    }
  }

  createActiveRun(header: RunHeader, detail: RunDetail): ActiveRun {
    const progress = progressOf(header, detail)
    const { nodes: _headerNodes, progress: _recentProgress, childConversationIds: _childIds, ...liveHeader } = header
    const { nodes: _detailNodes, progress: _fullProgress, error: _detailError, snapshotSeq, subagentMeta: _execution, ...liveDetail } = detail
    if (snapshotSeq !== undefined && snapshotSeq > (liveHeader.snapshotSeq ?? 0)) liveHeader.snapshotSeq = snapshotSeq
    if (liveHeader.kind === 'subagent' && header.kind === 'subagent') liveHeader.execution = subagentExecutionOf(header, detail)
    const { promise: done, resolve: resolveDone } = deferredTask()
    const now = Date.now()
    return {
      runId: header.id,
      conversationId: header.conversationId,
      get carrierConversationId() { return liveHeader.kind === 'workflow' ? liveHeader.carrierConversationId : undefined },
      abort: new AbortController(),
      header: liveHeader,
      detail: liveDetail,
      done,
      resolveDone,
      phase: 'active',
      progress: new RunProgress(this.caps.timelineCap, { ...progress, nodes: progress.nodes?.map((node) => ({ ...node })) }),
      pendingAborts: new PendingTasks(),
      pendingExecs: new PendingTasks(),
      childConversations: new Set(childIdsOfHeader(header)),
      lastEventAt: now,
    }
  }

  private resolveActiveDone(run: ActiveRun): void {
    if (this.live.get(run.runId) === run) this.live.delete(run.runId)
    run.resolveDone()
  }

  async registerAndPersistActiveRun(
    header: RunHeader,
    detail: RunDetail,
    options?: { initialNode?: WorkflowNodeState; onRollback?: (headerSaved: boolean) => Promise<void> | void },
  ): Promise<ActiveRun> {
    const run = this.createActiveRun(header, detail)
    if (options?.initialNode !== undefined) run.progress.setNode(0, options.initialNode)
    this.live.set(run.runId, run)
    try {
      if (header.kind === 'workflow' && header.trigger !== undefined) {
        const records = this.runRecords(run)
        await this.repo.acceptAutomationRun(records.header, records.detail)
      } else {
        await this.persistRun(run)
      }
      return run
    } catch (error) {
      try { await options?.onRollback?.(this.repo.tryGetHeader(run.runId) !== undefined) } finally {
        this.resolveActiveDone(run)
      }
      throw error
    }
  }

  headerWithProgress(run: ActiveRun, progress = run.progress.snapshot()): RunHeader {
    const header = compactObj({ ...run.header, ...progress, childConversationIds: [...run.childConversations] })
    if (header.kind === 'subagent' && run.detail.subagentSpec !== undefined) {
      const { model, effort } = run.detail.subagentSpec
      header.modelSpec = compactObj({ model, effort })
    }
    return header
  }

  saveLiveHeader(run: ActiveRun): void {
    this.repo.checkpointHeader(this.headerWithProgress(run))
  }

  persistChildConversationFact(run: ActiveRun, childId: number): void {
    try {
      this.saveLiveHeader(run)
      void this.repo.flush().catch((e) => writeRedactedStderr(this.redact, `workflow ${run.runId}: child ${childId} flush failed`, e))
    } catch (e) {
      writeRedactedStderr(this.redact, `workflow ${run.runId}: child ${childId} persist failed`, e)
    }
  }

  runRecords(run: ActiveRun): { header: RunHeader; detail: RunDetail } {
    const progress = run.progress.snapshot()
    return { header: this.headerWithProgress(run, progress), detail: this.detailWithProgress(run, progress) }
  }

  private detailWithProgress(run: ActiveRun, progress = run.progress.snapshot()): RunDetail {
    const { header } = run
    return compactObj({
      ...run.detail,
      ...progress,
      error: header.error,
      snapshotSeq: header.snapshotSeq,
      liveOutput: header.kind === 'workflow' && header.runtime === 'node' ? progress.nodes?.[0]?.streamOutput : undefined,
      subagentMeta: header.kind === 'subagent' && header.execution !== undefined
        ? compactObj({ agentType: header.agentType, execution: header.execution }) : undefined,
    })
  }

  setActiveNodeModel(run: ActiveRun, node: WorkflowNodeState, model: string | undefined, thinking: string | undefined): void {
    applyNodeModelSpec(node, model, thinking)
    patchSubagentModel(run.detail.subagentSpec, model, thinking)
    run.header.updatedAt = Date.now()
  }

  persistRun(run: ActiveRun, headerFirst = false): Promise<void> {
    const { header, detail } = this.runRecords(run)
    const { repo } = this
    // The execution handle must survive a failed detail write once a child has started.
    return repo.checkpointRun(header, detail, headerFirst).then(() => repo.flush())
  }

  // Notifying runs are still readable and waitable, but no longer accept cancellation or launch changes.
  activeRun(runId: string): ActiveRun | undefined {
    const run = this.live.get(runId)
    return run?.phase === 'active' ? run : undefined
  }

  *activeRuns() {
    for (const run of this.live.values()) if (run.phase === 'active') yield run
  }

  liveSummaryOf(run: ActiveRun, includeArgs = false): WorkflowRunSummary {
    return this.repo.fullSummaryOf(run.header, this.detailWithProgress(run, this.repo.redactProgress(run.progress.snapshot())), includeArgs)
  }

  emitEventSafe(type: string, payload: unknown): void {
    try {
      void Promise.resolve(this.host.emitEvent(type, payload)).catch((error: unknown) => {
        writeRedactedStderr(this.redact, `workflow: emitEvent ${type} failed`, error)
      })
    } catch (error) {
      writeRedactedStderr(this.redact, `workflow: emitEvent ${type} failed`, error)
    }
  }

  applyOutcome(header: RunHeader, detail: RunDetail, outcome: RunOutcome): void {
    if (outcome.kind === 'suspended') {
      header.status = 'running'
      header.phase = 'suspended'
      return
    }
    header.phase = 'settled'
    if (outcome.kind === 'completed') {
      header.status = 'completed'
      clearRunErrorFields(header)
    } else {
      header.status = outcome.status
      if (outcome.error !== undefined) header.error = this.redact(outcome.error)
      if (outcome.errorCode !== undefined) header.errorCode = outcome.errorCode
      else delete header.errorCode
    }
    if (outcome.value !== undefined) {
      const result = outcome.redactValue === true ? redactJsonValue(outcome.value, this.redact) : outcome.value
      encodeBoundedJson(result, MAX_WORKER_MESSAGE_BYTES, 'workflow settlement result')
      recordCompletedResult(header, detail, result)
    }
    applyTerminalResumability(header, detail, this.resumabilityContext())
  }

  async drainActiveRuns(mode: 'suspend' | 'close'): Promise<void> {
    this.closed = true
    this.runtimeReady.resolve()
    while (this.live.size > 0) {
      for (const run of [...this.activeRuns()]) {
        if (mode === 'suspend') run.suspended = true
        else run.userAborted = true
        run.abort.abort()
      }
      await Promise.all(Array.from(this.live.values(), run => run.done))
    }
    if (this.pendingPurges.size > 0) await this.pendingPurges.drain()
    await this.repo.flush()
  }

  async executeSettlement(run: ActiveRun, settle: (hostClosing: boolean) => RunOutcome): Promise<void> {
    let suspending = false
    let compactOnly = false
    const { header, detail } = run
    try {
      clearTimeout(run.pendingEventTimer)
      run.pendingEventTimer = undefined
      const hostClosing = this.isHostClosing()
      const outcome = settle(hostClosing)
      suspending = outcome.kind === 'suspended'
      // Compact checkpoints can retain only a prefix of the graph.
      if (!suspending && header.kind === 'workflow' && header.notifyParentOnSettle) header.settledNodeCount = run.progress.nodeCount
      this.applyOutcome(header, detail, outcome)
      if (!suspending && hostClosing && header.status !== 'completed' && run.childConversations.size > 0) {
        header.phase = 'cleanup_pending'
      }
      header.updatedAt = Date.now()
      if (!suspending) header.settledAt ??= header.updatedAt
      await this.persistRun(run)
    } catch (error) {
      if (error instanceof WorkflowBudgetError) {
        suspending = false
        delete detail.result
        delete header.hasResult
        delete header.resultPreview
        this.applyOutcome(header, detail, { kind: 'terminated', status: 'failed', errorCode: error.code, error: error.message })
        header.updatedAt = header.settledAt ??= Date.now()
        header.resumable = false
        delete header.nonResumableCode
        compactOnly = true
        try {
          this.saveLiveHeader(run)
          await this.repo.flush()
        } catch (persistError) {
          run.settleError ??= persistError
        }
      } else {
        writeRedactedStderr(this.redact, `workflow ${run.runId}: terminal persist failed`, error)
        run.settleError ??= error
      }
    } finally {
      run.abort.abort()
      if (run.pendingExecs.size > 0) await run.pendingExecs.drain()
      run.phase = 'notifying'
      try {
        if (run.pendingAborts.size > 0) await run.pendingAborts.drain()
        const getSummary = () => this.settledSummaryOf(run, compactOnly)
        if (!suspending) await this.notifyRunSettled(run, getSummary)
        this.emitEventSafe('workflow.updated', { run: getSummary() })
      } finally {
        this.resolveActiveDone(run)
      }
    }
  }

  async notifyRunStarted(summary: WorkflowRunSummary): Promise<void> {
    if (this.host.onRunStarted === undefined) return
    try {
      await this.host.onRunStarted({ ...summary })
    } catch (startError) {
      writeRedactedStderr(this.redact, `workflow ${summary.id}: onRunStarted failed`, startError)
    }
  }

  private settledSummaryOf(run: ActiveRun, compactOnly: boolean): WorkflowRunSummary {
    const { repo } = this
    try {
      return compactOnly
        ? repo.summaryOfHeader(this.headerWithProgress(run, compactProgress(run.progress.snapshot(), this.redact)))
        : this.liveSummaryOf(run, true)
    } catch (error) {
      run.settleError ??= error
      return repo.summaryOfHeader(run.header)
    }
  }

  private async notifyRunSettled(run: ActiveRun, getSummary: () => WorkflowRunSummary): Promise<void> {
    const { host, repo, redact } = this
    if (host.onRunSettled !== undefined) {
      try {
        await host.onRunSettled(getSummary())
      } catch (settledError) {
        const fallbackCode = settledError instanceof HelmxError && settledError.code !== '' ? settledError.code : 'unknown'
        const diag = safeRedactDiagnostic(redact, `onRunSettled failed: ${errorMessageOf(settledError)}`, `onRunSettled failed (${fallbackCode})`)
        const writeStderr = this.writeStderr ?? ((chunk: string) => { process.stderr.write(chunk) })
        writeStderr(`workflow ${run.runId}: ${diag}\n`)
        run.header.error = run.header.error ? `${run.header.error}\n${diag}` : diag
        try { await this.persistRun(run, true) } catch { /* best-effort diagnostic persistence */ }
        run.settleError ??= settledError
      }
    }
    if (run.header.kind === 'workflow' && run.header.notify !== undefined) {
      try {
        if (await this.notifyStandaloneSettlement(run.runId, getSummary)) await repo.flush()
      } catch (error) {
        writeRedactedStderr(redact, `workflow ${run.runId}: standalone settlement notification failed`, error)
      }
    }
    if (!this.closed && !this.isHostClosing()) {
      try {
        if (await this.notifyParent(run.header, run.detail, getSummary, () => this.headerWithProgress(run))) await repo.flush()
      } catch (error) {
        writeRedactedStderr(redact, `workflow ${run.runId}: onBackgroundAgentSettled failed`, error)
      }
    }
  }

  async notifyStandaloneSettlement(runId: string, getSummary: () => WorkflowRunSummary): Promise<boolean> {
    const { host, repo } = this
    if (this.closed || this.isHostClosing() || host.notifyStandaloneSettlement === undefined) return false
    const header = repo.tryGetHeader(runId)
    if (header?.phase !== 'settled' || header.notifiedAt !== undefined) return false
    if (!(await host.notifyStandaloneSettlement(getSummary()))) return false
    repo.confirmSettlementNotification(runId)
    return true
  }

  async notifyParent(
    header: RunHeader,
    detail: RunDetail,
    getSummary: () => WorkflowRunSummary,
    getSettledHeader?: () => RunHeader,
  ): Promise<boolean> {
    const { conversationId, notifyParentOnSettle } = header
    const { host: { onBackgroundAgentSettled }, repo } = this
    if (conversationId === undefined || notifyParentOnSettle !== true || onBackgroundAgentSettled === undefined) return false
    if ((repo.tryGetHeader(header.id)?.notifiedAt ?? header.notifiedAt) !== undefined) return false
    const subagent = header.kind === 'subagent' ? header : undefined
    await onBackgroundAgentSettled(getSummary(), compactObj({
      parentConversationId: conversationId,
      agentType: subagent?.agentType,
      settledModel: subagent?.settledModel,
      nodeCount: header.kind === 'workflow' ? header.settledNodeCount : undefined,
      execution: subagent !== undefined ? subagentExecutionOf(subagent, detail) : undefined,
    }))
    repo.confirmSettlementNotification(header.id, getSettledHeader)
    return true
  }
}

export interface WorkflowServiceOptions extends Partial<RunRuntimeCaps> {
  dataDir: string
  kv?: AnyWorkflowKvStore
  presetsKv?: WorkflowKvStore<WorkflowPreset>
  host: WorkflowServiceHost
  redact?: (text: string) => string
  autoRecoverOnRestart?: boolean | (() => boolean)
  deferReconcile?: boolean
  resolveWork?: WorkBindingCapability['resolve']
  confirmLaunch?: (launch: WorkflowLaunchConfirmation) => Promise<unknown>
  onTakeoverUpdated?: (priorSummary: WorkflowRunSummary) => void
  writeStderr?: (chunk: string) => void
}

function validatePositiveCap(name: string, value: number): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new HelmxError('validation_error', `WorkflowService ${name} 必须为正整数，实得 ${value}`, 400)
  }
  return value
}

interface WorkflowLaunchContext {
  parentToolCallId?: string
  notifyParentOnSettle?: boolean
  notifyBoundWork?: boolean
  inputIds?: readonly string[]
  turnReferences?: ReadonlyArray<ContextReference>
  signal?: AbortSignal
}

type AutomationLaunch = Omit<Parameters<WorkflowAutomation['run']>[0], 'presetId'>

const AUTOMATION_RUN_SCHEMA = s.object({
  presetId: s.string({ minLength: 1, maxLength: 64 }),
  fingerprint: s.string({ minLength: 1, maxLength: 128 }),
  trigger: WORKFLOW_TRIGGER_SCHEMA,
  notify: s.optional(WORKFLOW_NOTIFY_SCHEMA),
  payload: s.optional(s.unknown()),
})

export class WorkflowService {
  private readonly approvals = new Map<AbortController, { work: WorkBinding; done: Promise<void> }>()
  private readonly confirmLaunch: WorkflowServiceOptions['confirmLaunch']
  private readonly presets: PresetStore
  private readonly core: RunCoordinatorCore
  private readonly dslDriver: DslRunDriver
  private readonly subagentDriver: SubagentRunDriver
  private readonly recovery: StartupRecoveryCoordinator
  private pendingAutomationLaunches = 0

  constructor(options: WorkflowServiceOptions) {
    this.confirmLaunch = options.confirmLaunch
    this.core = new RunCoordinatorCore(options)
    this.presets = new PresetStore({
      kv: options.presetsKv ?? createMemoryKvStore<WorkflowPreset>(),
      library: this.core.library,
      redact: this.core.redact,
      hasProfile: options.host.hasProfile,
    })
    this.dslDriver = new DslRunDriver(this.core)
    this.subagentDriver = new SubagentRunDriver(this.core)
    this.recovery = new StartupRecoveryCoordinator(this.core, this.dslDriver, this.subagentDriver)
  }

  private async assertProfileExists(profileId: string, errorMessage: string, details: Record<string, unknown>): Promise<void> {
    if (this.core.host.hasProfile !== undefined && !(await this.core.host.hasProfile(profileId))) {
      throw new HelmxError('validation_error', errorMessage, 400, details)
    }
  }

  private requireConversation(conversationId: number, notFoundMessage: string): ConversationSummary {
    try {
      return this.core.host.getConversation(conversationId)
    } catch {
      throw new HelmxError('not_found', notFoundMessage, 404, { conversationId })
    }
  }

  private readSavedScript(name: string): { savedName: string; scriptPath: string; script: string } {
    const scriptPath = this.core.library.resolveSavedName(name)
    return { savedName: name, scriptPath, script: this.core.library.readScriptFile(scriptPath) }
  }

  // ---- Direct lifecycle / library / preset delegations ----
  isAutoRecoverOnRestart = (): boolean => this.core.isAutoRecoverOnRestart()
  isHostClosing = (): boolean => this.core.isHostClosing()
  list = (): SavedWorkflowSummary[] => this.core.library.list()
  get = (name: string): SavedWorkflowDetail => this.core.library.get(name)
  delete = (name: string): WorkflowDeleteResult => this.core.library.delete(name)
  listPresets = (): WorkflowPresetView[] => this.presets.list(this.latestRunMapByPresetId())
  getPreset = (id: string): WorkflowPresetView => this.presets.get(id, this.latestRunMapByPresetId())
  deletePreset = (id: string): Promise<WorkflowPresetDeleteResult> => this.presets.delete(id)
  isConversationCancelling = (conversationId: number): boolean => this.core.cancellation.isCancelling(conversationId)
  prepareRecovery = (): Promise<void> => this.recovery.prepareRecovery()
  collectRecoveryNodeIds = (): Set<string> => this.recovery.collectRecoveryNodeIds()
  reconcile = (): Promise<void> => this.recovery.reconcile()
  awaitPreparedChildrenSettled = (): Promise<void> => this.recovery.awaitPreparedChildrenSettled()

  async init(): Promise<void> {
    await this.recovery.init()
    this.presets.init()
  }

  suspend(): Promise<void> {
    return this.drain('suspend')
  }

  close(): Promise<void> {
    return this.drain('close')
  }

  private async drain(mode: 'suspend' | 'close'): Promise<void> {
    await this.core.drainActiveRuns(mode)
    await this.recovery.discardPreparedRecovery()
    await this.presets.flush()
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
      throw new HelmxError('validation_error', 'script、scriptPath 与 skill 三者互斥，请仅提供其一', 400, { provided: providedCount })
    }
    if (request.script !== undefined) {
      if (request.nodeId !== undefined || request.cwd !== undefined) {
        throw new HelmxError('validation_error', '使用内联 script 保存时不允许指定 nodeId/cwd', 400)
      }
      return this.core.library.save(compactObj({ script: request.script, name: request.name, overwrite: request.overwrite }))
    }

    const parent = convId !== undefined ? this.requireConversation(convId, `会话 ${convId} 不存在，无法读取工作流脚本`) : undefined
    const target = parent ?? { nodeId: assertValidNodeIdOption(request.nodeId), cwd: assertValidAbsoluteCwd(request.cwd) }
    const resolved = await this.core.resolveSource({ scriptPath: request.scriptPath, skill: request.skill }, convId, target)
    return this.core.library.save(compactObj({ script: resolved.script, name: request.name, overwrite: request.overwrite }))
  }

  private latestRunMapByPresetId(): Map<string, WorkflowPresetLastRun> {
    const latest = this.core.repo.latestRunByPresetId()
    for (const active of this.core.activeRuns()) {
      const header = active.header
      if (header.kind !== 'workflow' || header.presetId === undefined) continue
      const existing = latest.get(header.presetId)
      if (existing === undefined || header.createdAt >= existing.createdAt) {
        latest.set(header.presetId, presetLastRunOfHeader(header, false))
      }
    }
    return latest
  }

  async savePreset(request: WorkflowPresetSaveRequest): Promise<WorkflowPresetSaveResult> {
    let { workflowName, nodeId, cwd, profileId, args, notify } = request
    if (request.fromRunId !== undefined) {
      const { header, detail } = this.loadRunHeaderAndDetail(request.fromRunId)
      if (header.kind !== 'workflow') {
        throw new HelmxError('validation_error', '仅多步骤工作流运行支持克隆为快捷预设（单子代理运行不支持）', 400, { runId: request.fromRunId })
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
        throw new HelmxError('validation_error', `workflowName (${workflowName}) 与源运行关联定义 (${header.savedName}) 不一致`, 400, {
          runId: header.id,
          workflowName,
          savedName: header.savedName,
        })
      }
      notify ??= header.notify
      workflowName ??= header.savedName
      nodeId ??= header.nodeId
      cwd ??= header.cwd
      profileId ??= header.profileId
      if (args === undefined && detail.args !== undefined) {
        if (detail.argsRedacted === true || containsRedactedMarker(detail.args)) {
          throw new HelmxError(
            'redacted_args_cannot_replay',
            `运行 ${header.id} 的参数包含已脱敏的敏感字段，无法直接克隆为预设；请手动传入非敏感参数覆盖`,
            409,
            { runId: header.id },
          )
        }
        if (!isPlainObject(detail.args)) {
          throw new HelmxError('validation_error', `运行 ${header.id} 的参数不是 JSON 对象，无法直接存为预设`, 400, { runId: header.id })
        }
        args = detail.args
      }
    }
    return this.presets.save(
      compactObj({
        id: request.id,
        name: request.name,
        description: request.description,
        workflowName: workflowName ?? '',
        nodeId,
        cwd,
        profileId,
        args,
        dateRules: request.dateRules,
        notify,
        confirmBeforeRun: request.confirmBeforeRun,
        pinned: request.pinned,
        overwrite: request.overwrite,
      }),
      this.latestRunMapByPresetId(),
    )
  }

  readonly automation: WorkflowAutomation = {
    bind: (presetId, passPayload) => {
      this.core.assertNotClosed()
      if (typeof presetId !== 'string' || typeof passPayload !== 'boolean') {
        throw new HelmxError('validation_error', '自动触发绑定需要 presetId 字符串与 passPayload 布尔值', 400)
      }
      const preset = this.presets.getRaw(presetId)
      const { script } = this.readSavedScript(preset.workflowName)
      return prepareAutomationBinding(preset, script, passPayload, Date.now(), this.core.redact).fingerprint
    },
    run: async (input) => {
      this.core.assertNotClosed()
      const { presetId, trigger, fingerprint, notify: override, payload } = parseOrThrow(AUTOMATION_RUN_SCHEMA, input, 'Invalid workflow automation launch')
      if ([trigger.id, trigger.rev, trigger.deliveryId].some(value => this.core.redact(value) !== value)) {
        throw new HelmxError('validation_error', '触发来源标识不得包含已登记的机密', 400)
      }
      const triggerSnapshot = { ...trigger }
      let payloadSnapshot: unknown
      if (payload !== undefined) {
        if (trigger.kind !== 'webhook' || !bindingPassesPayload(fingerprint)) {
          throw new HelmxError('validation_error', '仅允许已绑定请求体的 Webhook 运行传入 payload', 400)
        }
        try {
          assertBoundarySafe(payload, 'args.webhook', false)
        } catch (error) {
          throw new HelmxError('validation_error', errorMessageOf(error), 400)
        }
        payloadSnapshot = JSON.parse(encodeBoundedJson(payload, MAX_WORKER_MESSAGE_BYTES, 'workflow webhook payload')!)
      }
      const notify = override ?? this.presets.getRaw(presetId).notify ?? 'auto'
      this.pendingAutomationLaunches++
      try {
        const { id } = await this.launch({ preset: presetId }, undefined, { fingerprint, trigger: triggerSnapshot, notify, payload: payloadSnapshot })
        return { id }
      } catch (error) {
        throw new WorkflowLaunchError(error, notify)
      } finally {
        this.pendingAutomationLaunches--
      }
    },
    activeCron: (id) => {
      this.core.assertNotClosed()
      return this.core.repo.findActiveCron(id, this.core.live)
    },
    findDelivery: (id, rev, deliveryId, since) => {
      this.core.assertNotClosed()
      if (!Number.isFinite(since)) throw new HelmxError('validation_error', 'since 必须为有限的时间戳', 400)
      return this.core.repo.findDelivery(id, rev, deliveryId, since)
    },
  }

  liveTasks(): string[] {
    const tasks: string[] = []
    for (const { header, phase } of this.core.live.values()) {
      if ((phase === 'active' && header.status === 'running') || (header.kind === 'workflow' && header.trigger !== undefined)) {
        tasks.push(`workflow:${header.id}`)
      }
    }
    if (this.pendingAutomationLaunches > 0) tasks.push('workflow:automation-launch')
    return tasks
  }

  // ---- Queries ----

  activeExecutions(ids: ReadonlySet<number>) {
    return [...this.core.activeRuns()].flatMap(({ header, conversationId, childConversations }) =>
      conversationId !== undefined && ids.has(conversationId) && header.status === 'running'
        ? [{ header, conversationId, childConversationIds: [...childConversations] }]
        : [])
  }

  listActiveRuns(): WorkflowRunSummary[] {
    return [...this.core.activeRuns()].map((r) => this.core.liveSummaryOf(r)).sort((a, b) => b.createdAt - a.createdAt)
  }

  listActiveSubagentRuns(parentConversationId: number): Array<{
    runId: string
    workId?: string
    revision?: number
    parentToolCallId?: string
    spec: PersistedSubagentSpec
    execution?: AgentExecutionInfo
    childConversationIds?: number[]
    notifyParentOnSettle?: boolean
  }> {
    const out: ReturnType<WorkflowService['listActiveSubagentRuns']> = []
    for (const active of this.core.activeRuns()) {
      if (active.conversationId !== parentConversationId || active.header.kind !== 'subagent' || active.header.status !== 'running') continue
      if (active.detail.subagentSpec === undefined) continue
      out.push(
        compactObj({
          runId: active.runId,
          ...workIdentity(active.header),
          parentToolCallId: active.header.parentToolCallId,
          spec: active.detail.subagentSpec,
          execution: active.header.execution,
          childConversationIds: active.childConversations.size > 0 ? [...active.childConversations] : undefined,
          notifyParentOnSettle: active.header.notifyParentOnSettle,
        }),
      )
    }
    return out
  }

  findRunHeader(runId: string): RunHeader | undefined {
    const run = this.core.live.get(runId)
    return run !== undefined ? this.core.headerWithProgress(run) : this.core.repo.tryGetHeader(runId)
  }

  findResumedExecution(conversationId: number, ref: string): RunHeader | undefined {
    let latest: RunHeader | undefined
    for (const header of this.core.repo.listHeaders()) {
      if (header.kind !== 'subagent' || header.conversationId !== conversationId) continue
      const execution = header.execution
      if (execution?.executionId !== ref && (execution?.conversationId === undefined || String(execution.conversationId) !== ref)) continue
      if (!latest || latest.createdAt < header.createdAt) latest = header
    }
    return latest
  }

  listRuns(): WorkflowRunSummary[] {
    const out = Array.from(this.core.activeRuns(), (run) => this.core.liveSummaryOf(run))
    for (const header of this.core.repo.listHeaders()) {
      if (!this.core.activeRun(header.id)) out.push(this.core.repo.summaryOfHeader(header))
    }
    return out.sort((a, b) => b.createdAt - a.createdAt)
  }

  taskNodes(run: WorkflowRunSummary): WorkflowRunSummary['nodes'] {
    const header = this.core.repo.tryGetHeader(run.id)
    if (header?.kind !== 'workflow') return run.nodes
    const linked = new Set(run.nodes?.map(node => node.conversationId))
    const hasMissingNodes = (header.settledNodeCount ?? 0) > (run.nodes?.length ?? 0) ||
      header.childConversationIds?.some(id => !linked.has(id)) === true
    return hasMissingNodes ? this.getRun(run.id).nodes : run.nodes
  }

  getRun(runId: string): WorkflowRunSummary {
    const active = this.core.live.get(runId)
    if (active !== undefined) return this.core.liveSummaryOf(active, true)
    return this.core.repo.fullSummaryOf(this.core.repo.getHeader(runId))
  }

  findRunByParentToolCall(conversationId: number, parentToolCallId: string): RunHeader | undefined {
    if (parentToolCallId === '') return undefined
    for (const active of this.core.activeRuns()) {
      if (active.conversationId === conversationId && active.header.parentToolCallId === parentToolCallId) return this.core.headerWithProgress(active)
    }
    return this.core.repo.findByParentToolCall(conversationId, parentToolCallId)
  }

  loadRunHeaderAndDetail(runId: string): { header: RunHeader; detail: RunDetail } {
    const active = this.core.activeRun(runId)
    if (active !== undefined) return this.core.runRecords(active)
    const header = this.core.repo.getHeader(runId)
    return { header, detail: this.core.repo.loadDetail(header) }
  }

  inspectResumability(runId: string): { resumable: true } | { resumable: false; reason: string } {
    const { header, detail } = this.loadRunHeaderAndDetail(runId)
    const verdict = inspectRunResumability(header, detail, this.core.resumabilityContext())
    return verdict.resumable ? { resumable: true } : { resumable: false, reason: verdict.reason }
  }

  async wait(runId: string): Promise<unknown> {
    const run = this.core.live.get(runId)
    if (run !== undefined) {
      await run.done
      if (run.settleError !== undefined) throw run.settleError
    }
    return this.getRun(runId).result
  }

  // ---- Cancellation & runtime mutations ----

  async abortWork(workId: string, revision: number): Promise<void> {
    const matches = (item: { workId?: string; revision?: number }) => item.workId === workId && item.revision === revision
    const pending: Promise<void>[] = []
    for (const [controller, { work, done }] of this.approvals) {
      if (!matches(work)) continue
      controller.abort()
      pending.push(done)
    }
    for (const run of this.core.activeRuns()) if (matches(run.header)) pending.push(this.abort(run.runId))
    await Promise.all(pending)
  }

  async abort(runId: string): Promise<void> {
    const activeRun = this.core.activeRun(runId)
    if (activeRun === undefined) {
      this.core.repo.getHeader(runId)
      return
    }
    await this.core.cancellation.cancelBoundary(`run:${runId}`, [...activeRun.childConversations], (run, isWithin, seeds) => {
      if (run === activeRun) return true
      for (const seed of seeds) {
        if ((run.conversationId !== undefined && isWithin(run.conversationId, seed)) || (run.carrierConversationId !== undefined && isWithin(run.carrierConversationId, seed))) {
          return true
        }
      }
      return false
    })
    if (activeRun.settleError !== undefined) throw activeRun.settleError
  }

  async cancelRunsUnderConversation(conversationId: number): Promise<void> {
    if (this.core.isHostClosing() && this.core.isAutoRecoverOnRestart()) return
    await this.core.cancellation.cancelBoundary(`conv:${conversationId}`, [conversationId], (run, isWithin) =>
      (run.conversationId !== undefined && isWithin(run.conversationId, conversationId)) ||
      (run.carrierConversationId !== undefined && isWithin(run.carrierConversationId, conversationId)),
    )
  }

  async abortSubagentRunByChildConversation(childConversationId: number): Promise<void> {
    if (this.core.closed || (this.core.isHostClosing() && this.core.isAutoRecoverOnRestart())) return
    const matching: string[] = []
    for (const activeRun of this.core.activeRuns()) {
      if (activeRun.header.kind === 'subagent' && !activeRun.pendingRestart && activeRun.childConversations.has(childConversationId)) {
        matching.push(activeRun.runId)
      }
    }
    for (const runId of matching) await this.abort(runId).catch(() => {})
  }

  async syncNodeModel(runId: string, nodeId: string, spec: { model: string; thinkingLevel?: string }): Promise<void> {
    const model = this.core.redact(spec.model.trim()) || undefined
    const thinking = normalizeWorkflowThinkingLevel(spec.thinkingLevel)
    const active = this.core.live.get(runId)
    if (active !== undefined) {
      const node = active.progress.orderedNodes().find((candidate) => candidate.id === nodeId)
      if (node === undefined) return
      this.core.setActiveNodeModel(active, node, model, thinking)
      await this.core.persistRun(active, true)
    } else {
      const header = { ...this.core.repo.getHeader(runId), updatedAt: Date.now() }
      const detail = { ...this.core.repo.loadDetail(header) }
      const graph = progressOf(header, detail)
      graph.nodes = graph.nodes?.map((node) => {
        if (node.id !== nodeId) return node
        const updated = { ...node }
        applyNodeModelSpec(updated, model, thinking)
        return updated
      })
      if (detail.subagentSpec !== undefined) {
        detail.subagentSpec = { ...detail.subagentSpec }
        patchSubagentModel(detail.subagentSpec, model, thinking)
      }
      await this.core.repo.checkpointRun({ ...header, ...graph }, { ...detail, ...graph })
      await this.core.repo.flush()
    }
    const summary = active !== undefined ? this.core.liveSummaryOf(active) : this.getRun(runId)
    this.core.emitEventSafe('workflow.updated', { run: summary })
  }

  async restartActiveSubagent(runId: string, options: InPlaceSubagentRestartOptions): Promise<InPlaceSubagentRestartResult> {
    const active = this.core.activeRun(runId)
    if (active === undefined || active.header.kind !== 'subagent' || active.restartSubagent === undefined) {
      throw new HelmxError('switch_model_run_not_running', `运行 ${runId} 当前不是可原地重启的运行中单子代理`, 409, { runId })
    }
    return active.restartSubagent(options)
  }

  async purgeDeletedConversation(conversationId: number): Promise<string[]> {
    if (this.core.closed) return []
    return this.core.pendingPurges.track((async () => {
      await this.cancelRunsUnderConversation(conversationId)
      const directSettling = [...this.core.live.values()]
        .filter((r) => r.phase === 'notifying' && (r.conversationId === conversationId || r.carrierConversationId === conversationId))
        .map((r) => r.done)
      if (directSettling.length > 0) await Promise.allSettled(directSettling)
      if (this.core.closed) return []
      return this.core.repo.purgeConversationTerminalRuns(
        conversationId,
        new Set(this.core.live.keys()),
      )
    })())
  }

  // ---- Launching DSL workflows & background subagents ----

  private assertResumeAvailable(runId: string): void {
    if (this.core.live.get(runId)) {
      throw new HelmxError('conflict', `工作流 ${runId} 仍在运行中`, 409, { runId })
    }
    const existingTakeover = this.core.repo.getTakenOverBy(runId)
    if (existingTakeover !== undefined || this.core.resumingLocks.has(runId)) {
      throw new HelmxError(
        'conflict',
        `运行 ${runId} 已被 ${existingTakeover ?? '并发请求'} 接管续跑`,
        409,
        compactObj({ runId, resumedByRunId: existingTakeover }),
      )
    }
  }

  resolveWork(conversationId: number | undefined, requested?: string, prior?: { workId?: string; revision?: number }, inputIds?: readonly string[]): WorkBinding | undefined {
    if (conversationId === undefined) {
      if (requested !== undefined) throw new HelmxError('validation_error', '工作关联需要指定会话', 400)
      return undefined
    }
    const binding = this.core.resolveWork(conversationId, requested ?? prior?.workId, inputIds)
    if (prior?.workId !== undefined && (binding?.workId !== prior.workId || binding.revision !== prior.revision)) {
      throw new HelmxError('work_revision_conflict', '无法跨工作或版本复用运行记录', 409)
    }
    return binding
  }

  run(request: WorkflowRunRequest, context?: WorkflowLaunchContext): Promise<WorkflowRunSummary> {
    return this.launch(request, context)
  }

  private async launch(
    request: WorkflowRunRequest,
    context?: WorkflowLaunchContext,
    automation?: AutomationLaunch,
  ): Promise<WorkflowRunSummary> {
    this.core.assertNotClosed()
    await this.init()
    encodeBoundedJson(request, 2 * MAX_WORKER_MESSAGE_BYTES, 'workflow request')
    const parentToolCallId = typeof context?.parentToolCallId === 'string' && context.parentToolCallId !== '' ? context.parentToolCallId : undefined
    if (request.label !== undefined && (typeof request.label !== 'string' || request.label.trim() === '')) {
      throw new HelmxError('validation_error', 'label 必须为非空字符串', 400, { label: request.label })
    }
    const explicitLabel = request.label?.trim()
    const requestedNotify = request.notify === undefined ? undefined : parseOrThrow(WORKFLOW_NOTIFY_SCHEMA, request.notify, 'Invalid workflow notification policy')

    assertValidNodeIdOption(request.nodeId)
    const normalizedCwd = assertValidAbsoluteCwd(request.cwd)
    const normalizedProfileId = await assertValidProfileId(
      request.profileId,
      this.core.host.hasProfile !== undefined ? (id) => this.core.host.hasProfile!(id) : undefined,
      { emptyMessage: `profileId 必须为非空字符串（收到 ${String(request.profileId)}）`, emptyDetails: { profileId: request.profileId } },
    )

    if (request.dateRules !== undefined && (request.rerunFromRunId !== undefined || request.resumeFromRunId !== undefined)) {
      throw new HelmxError('validation_error', 'dateRules 仅用于新启动，不能与 rerunFromRunId 或 resumeFromRunId 同时指定', 400)
    }
    if (request.reference !== undefined && (request.conversationId === undefined || request.resumeFromRunId !== undefined)) {
      throw new HelmxError('validation_error', 'reference 仅用于在对话中启动新的工作流运行', 400)
    }
    const explicitSources = [request.name, request.reference, request.script, request.scriptPath, request.skill].filter((v) => v !== undefined)
    const specialModes = (['resumeFromRunId', 'rerunFromRunId', 'preset'] as const).filter((k) => request[k] !== undefined)
    if (specialModes.length > 1) {
      throw new HelmxError('validation_error', `preset、rerunFromRunId 与 resumeFromRunId 互斥（同时提供了 ${specialModes.join(' / ')}）`, 400, { modes: specialModes })
    }
    if (explicitSources.length > 1) {
      throw new HelmxError(
        'validation_error',
        'exactly one of name, reference, script, scriptPath, or skill must be provided (or omit all to reuse the old script with resumeFromRunId)',
        400,
        { provided: explicitSources.length },
      )
    }
    if ((request.preset !== undefined || request.rerunFromRunId !== undefined) && explicitSources.length > 0) {
      throw new HelmxError('validation_error', `${request.preset !== undefined ? 'preset' : 'rerunFromRunId'} 不能与 name/reference/script/scriptPath/skill 同时指定`, 400)
    }

    let resolvedPreset: WorkflowPreset | undefined
    if (request.preset !== undefined) {
      if (typeof request.preset !== 'string' || request.preset.trim() === '') throw new HelmxError('validation_error', 'preset 必须为非空字符串', 400)
      resolvedPreset = this.presets.getRaw(request.preset.trim())
    }

    let rerunHeader: DslWorkflowRunHeader | undefined
    let rerunDetail: RunDetail | undefined
    if (request.rerunFromRunId !== undefined) {
      const loaded = this.loadRunHeaderAndDetail(request.rerunFromRunId)
      if (loaded.header.kind !== 'workflow') {
        throw new HelmxError('validation_error', `单子代理运行 ${loaded.header.id} 不支持 rerunFromRunId，请重新派工或对失败任务使用 resumeFromRunId`, 400, { runId: loaded.header.id })
      }
      assertResumeConversationMatch(loaded.header, request.conversationId)
      if (request.args === undefined && (loaded.detail.argsRedacted === true || containsRedactedMarker(loaded.detail.args))) {
        throw new HelmxError('redacted_args_cannot_replay', `运行 ${loaded.header.id} 的参数包含已脱敏的敏感字段，无法直接全新重跑；请显式传入 args 覆盖`, 409, { runId: loaded.header.id })
      }
      rerunHeader = loaded.header
      rerunDetail = loaded.detail
    }

    let replayHeader: DslWorkflowRunHeader | undefined
    let replayDetail: RunDetail | undefined
    if (request.resumeFromRunId !== undefined) {
      const loaded = this.loadRunHeaderAndDetail(request.resumeFromRunId)
      assertResumeConversationMatch(loaded.header, request.conversationId)
      this.assertResumeAvailable(loaded.header.id)
      if (loaded.header.kind === 'subagent') {
        if (request.nodeId !== undefined || normalizedCwd !== undefined || normalizedProfileId !== undefined || requestedNotify !== undefined) {
          throw new HelmxError('validation_error', '单子代理 resumeFromRunId 不允许指定 nodeId/cwd/profileId/notify', 400)
        }
        return this.subagentDriver.resumeSubagentByRunId(loaded.header, loaded.detail, {
          work: this.resolveWork(loaded.header.conversationId, request.workId, loaded.header, context?.inputIds),
          parentToolCallId,
          explicitLabel,
          notifyParentOnSettle: context?.notifyParentOnSettle,
          hasSources: explicitSources.length > 0,
        })
      }
      replayHeader = loaded.header
      replayDetail = loaded.detail
    }

    const conversationId = request.conversationId ?? replayHeader?.conversationId ?? rerunHeader?.conversationId
    if (conversationId !== undefined && requestedNotify !== undefined) {
      throw new HelmxError('validation_error', 'notify 仅适用于独立工作流运行', 400)
    }
    const work = this.resolveWork(conversationId, request.workId, replayHeader ?? rerunHeader, context?.inputIds)
    if (conversationId !== undefined && (request.nodeId !== undefined || normalizedCwd !== undefined || normalizedProfileId !== undefined)) {
      throw new HelmxError(
        'validation_error',
        'conversationId 与 nodeId/cwd/profileId 互斥：关联会话运行时靶点由会话继承，独立运行请省略 conversationId',
        400,
        { conversationId, nodeId: request.nodeId, cwd: normalizedCwd, profileId: normalizedProfileId },
      )
    }
    if (conversationId !== undefined && resolvedPreset !== undefined && (resolvedPreset.nodeId !== undefined || resolvedPreset.cwd !== undefined || resolvedPreset.profileId !== undefined)) {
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
    if (conversationId === undefined) {
      if (resolvedPreset !== undefined) {
        const target = automation === undefined ? resolvedPreset : automationTarget(resolvedPreset)
        effectiveNodeId ??= target.nodeId
        effectiveCwd ??= target.cwd
        effectiveProfileId ??= target.profileId
        if (effectiveProfileId !== undefined) {
          await this.assertProfileExists(effectiveProfileId, `预设关联的 profileId 不存在：${effectiveProfileId}`, { presetId: resolvedPreset.id, profileId: effectiveProfileId })
        }
        if (effectiveNodeId !== undefined && effectiveNodeId !== 'local' && this.core.host.isNodeOnline?.(effectiveNodeId) === false) {
          throw new HelmxError('node_offline', `目标节点 ${effectiveNodeId} 当前离线，无法运行预设 "${resolvedPreset.name}"`, 409, { nodeId: effectiveNodeId, presetId: resolvedPreset.id })
        }
      } else if (rerunHeader !== undefined) {
        effectiveNodeId ??= rerunHeader.nodeId
        effectiveCwd ??= rerunHeader.cwd
        effectiveProfileId ??= rerunHeader.profileId
        if (effectiveProfileId !== undefined) {
          await this.assertProfileExists(effectiveProfileId, `源运行关联的 profileId 不存在：${effectiveProfileId}`, { runId: rerunHeader.id, profileId: effectiveProfileId })
        }
      } else if (replayHeader !== undefined) {
        for (const [field, reqVal, recVal] of [
          ['nodeId', effectiveNodeId, replayHeader.nodeId],
          ['cwd', effectiveCwd, replayHeader.cwd],
          ['profileId', effectiveProfileId, replayHeader.profileId],
        ] as const) {
          if (reqVal !== undefined && reqVal !== recVal) {
            const cap = field[0]!.toUpperCase() + field.slice(1)
            throw new HelmxError('validation_error', `独立工作流 ${replayHeader.id} 的 ${field}（${recVal ?? '默认'}）与请求的 ${reqVal} 不一致`, 400, {
              runId: replayHeader.id,
              [`recorded${cap}`]: recVal,
              [`requested${cap}`]: reqVal,
            })
          }
        }
        effectiveNodeId = replayHeader.nodeId
        effectiveCwd = replayHeader.cwd
        effectiveProfileId = replayHeader.profileId
        if (replayHeader.carrierConversationId !== undefined) {
          try {
            this.core.host.getConversation(replayHeader.carrierConversationId)
            carrierConversationId = replayHeader.carrierConversationId
          } catch {
            carrierConversationId = undefined
          }
        }
      }
    }

    const parent = conversationId !== undefined ? this.requireConversation(conversationId, `会话 ${conversationId} 不存在，无法在其下运行工作流`) : undefined
    const sourceTarget = parent ?? { nodeId: effectiveNodeId, cwd: effectiveCwd, profileId: effectiveProfileId }
    const { nodeId: sourceNodeId = 'local', cwd: sourceCwd } = sourceTarget

    let automationCheckedAt: number | undefined
    let automationMeta: WorkflowMeta | undefined
    let script = ''
    let scriptPath: string | undefined
    let savedName: string | undefined
    let skillSource: WorkflowSkillRef | undefined
    let replayJournal: RecoveryJournal | undefined

    if (resolvedPreset !== undefined) {
      if (automation !== undefined) {
        // Target checks can await. Bind the actual inputs here, then carry the checked bytes to persistence and execution.
        resolvedPreset = structuredClone(this.presets.getRaw(resolvedPreset.id))
        const target = automationTarget(resolvedPreset)
        if (target.nodeId !== effectiveNodeId || target.cwd !== effectiveCwd || target.profileId !== effectiveProfileId) {
          throw new HelmxError('workflow_binding_changed', `预设 ${resolvedPreset.id} 的运行靶点已变更`, 409, { presetId: resolvedPreset.id })
        }
      }
      try {
        ({ savedName, scriptPath, script } = this.readSavedScript(resolvedPreset.workflowName))
      } catch (error) {
        if (error instanceof HelmxError && error.code === 'not_found') {
          throw new HelmxError('not_found', `预设 "${resolvedPreset.name}" 关联的工作流 "${resolvedPreset.workflowName}" 不存在或已被删除`, 404, {
            presetId: resolvedPreset.id,
            workflowName: resolvedPreset.workflowName,
          })
        }
        throw error
      }
      if (automation !== undefined) {
        automationCheckedAt = Date.now()
        automationMeta = prepareAutomationBinding(
          resolvedPreset, script, bindingPassesPayload(automation.fingerprint), automationCheckedAt, this.core.redact, automation.fingerprint,
        ).meta
      }
    } else if (rerunHeader !== undefined && rerunDetail !== undefined) {
      if (rerunHeader.savedName !== undefined) {
        ({ savedName, scriptPath, script } = this.readSavedScript(rerunHeader.savedName))
      } else if (rerunHeader.skillSource !== undefined) {
        ({ script, skillSource } = await this.core.resolveSource({ skill: rerunHeader.skillSource }, conversationId, sourceTarget))
      } else if (rerunDetail.script !== undefined) {
        script = rerunDetail.script
        scriptPath = rerunHeader.scriptPath
      } else {
        throw new HelmxError('workflow_script_missing', `运行 ${rerunHeader.id} 缺少可重跑的脚本定义快照`, 409, { runId: rerunHeader.id })
      }
    } else if (request.script !== undefined) {
      if (typeof request.script !== 'string') throw new HelmxError('validation_error', 'script 必须为字符串', 400)
      script = request.script
    } else if (request.reference !== undefined || request.name !== undefined) {
      ({ savedName, scriptPath, script } = this.readSavedScript(request.reference ?? request.name!))
    } else if (request.scriptPath !== undefined || request.skill !== undefined) {
      ({ script, scriptPath, skillSource } = await this.core.resolveSource(request, conversationId, sourceTarget))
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
          ({ script, scriptPath, savedName, skillSource } = verdict)
        }
        replayJournal = verdict.journal
        if (replayJournal.historyFiles >= MAX_JOURNAL_ANCESTORS ||
            replayJournal.historyBytes >= MAX_JOURNAL_BYTES ||
            replayJournal.historyRows >= MAX_JOURNAL_ROWS) {
          throw new HelmxError('journal_read_failed', `运行 ${replayHeader.id} 的回放链已用完账本预算，无法追加续跑记录`, 409, { runId: replayHeader.id })
        }
      }
    }

    if (script.length > MAX_SCRIPT_LENGTH) {
      throw new HelmxError('validation_error', `工作流脚本 ${script.length} 字符，超过上限 ${MAX_SCRIPT_LENGTH}`, 400)
    }

    const meta = automationMeta ?? this.core.library.peekMeta(script)
    const priorDetail = rerunDetail ?? replayDetail
    const reuseArgs = priorDetail !== undefined && request.args === undefined
    const webhookArgs = automation?.payload === undefined ? undefined : { webhook: automation.payload }
    const explicitArgs = normalizeWorkflowArgs(request.args)
    let args = reuseArgs ? priorDetail.args : explicitArgs
    if (resolvedPreset !== undefined) {
      if (request.args === undefined) {
        args = resolvedPreset.args
      } else if (resolvedPreset.args !== undefined && isPlainObject(explicitArgs)) {
        // Merge only declared object fields, while arrays, undeclared fields and null replace wholesale.
        const merged = mergeWorkflowArgs(resolvedPreset.args, explicitArgs, meta?.inputSchema)
        if (!merged.ok) throw new HelmxError('validation_error', `预设 "${resolvedPreset.id}" 参数与本次 args 合并失败：${merged.message}`, 400, { presetId: resolvedPreset.id })
        args = merged.args
      }
    }
    const createdAt = automationCheckedAt ?? Date.now()
    args = materializeWorkflowDateRules({
      dateRules: request.dateRules === undefined ? resolvedPreset?.dateRules : request.dateRules,
      inherited: request.dateRules === undefined,
      schema: meta?.inputSchema,
      args,
      explicitArgs,
      now: createdAt,
    })
    if (webhookArgs !== undefined) args = { ...(isPlainObject(args) ? args : {}), ...webhookArgs }

    encodeBoundedJson(args, MAX_WORKER_MESSAGE_BYTES, 'workflow args')
    const isNodeRuntime = meta?.runtime === 'node'
    if (isNodeRuntime) {
      if (replayHeader !== undefined) {
        throw new HelmxError('validation_error', '目标节点原生脚本（runtime: "node"）不支持 resumeFromRunId，请使用 rerunFromRunId 全新重跑', 400, {
          priorRunId: replayHeader.id,
        })
      }
      if (automationMeta === undefined) {
        try {
          precheckScriptSyntax(script)
        } catch (error) {
          throw new HelmxError('workflow_script_invalid', `工作流脚本校验失败：${errorMessageOf(error)}`, 400)
        }
      }
      if (sourceNodeId !== 'local' && this.core.host.isNodeOnline?.(sourceNodeId) === false) {
        throw new HelmxError('node_offline', `目标节点 ${sourceNodeId} 当前离线，无法执行节点脚本 "${meta.name}"`, 409, { nodeId: sourceNodeId })
      }
    }
    const launchedName = savedName ?? meta?.name
    const resumesSnapshot = request.resumeFromRunId !== undefined && request.args === undefined &&
      request.name === undefined && request.script === undefined && request.scriptPath === undefined && request.skill === undefined
    const matchesLaunch = (ref: ContextReference) => ref.provider === WORKFLOW_PLUGIN_ID && ref.id === launchedName
    const needsApproval = (!resumesSnapshot && (request.reference !== undefined || context?.turnReferences?.some(matchesLaunch))) ||
      (work?.references?.some(matchesLaunch) && !(resumesSnapshot && replayHeader?.workId === work.workId && replayDetail?.script !== undefined))
    let approvedSource = false
    if (needsApproval && parent !== undefined && launchedName !== undefined) {
      if (this.confirmLaunch === undefined) {
        throw new HelmxError('workflow_approval_unavailable', '工作流运行确认不可用', 500)
      }
      if (meta?.name !== launchedName || (savedName === undefined && this.readSavedScript(launchedName).script !== script)) {
        throw new HelmxError('workflow_reference_source_mismatch', `运行源码与引用的工作流「${launchedName}」不一致，请使用保存定义`, 409)
      }
      if (this.core.redact(script) !== script) {
        throw new HelmxError('workflow_approval_source_redacted', '源码含有登记的机密，无法保存完整的运行快照', 400)
      }
      const initialArgs = encodeBoundedJson(args, MAX_WORKER_MESSAGE_BYTES, 'workflow arguments for approval')
      const controller = new AbortController()
      const done = deferredTask()
      if (work) {
        this.core.assertWorkCurrent(parent.id, work, context?.inputIds)
        this.approvals.set(controller, { work, done: done.promise })
      }
      const signal = context?.signal ? AbortSignal.any([controller.signal, context.signal]) : controller.signal
      try {
        args = await this.confirmLaunch({
          target: parent,
          name: launchedName,
          inputSchema: meta?.inputSchema,
          args: initialArgs === undefined ? undefined : JSON.parse(initialArgs),
          signal,
        })
        signal.throwIfAborted()
      } finally {
        this.approvals.delete(controller)
        done.resolve()
      }
      const currentTarget = this.core.host.getConversation(parent.id)
      if ((currentTarget.nodeId ?? 'local') !== sourceNodeId || currentTarget.cwd !== sourceCwd || currentTarget.profileId !== parent.profileId) {
        throw new HelmxError('workflow_target_changed', `会话 ${parent.id} 的执行环境已改变，请重新提交运行请求`, 409)
      }
      if (this.readSavedScript(launchedName).script !== script || this.core.redact(script) !== script) {
        throw new HelmxError('workflow_definition_changed', `工作流「${launchedName}」已更新，请重新提交运行请求`, 409)
      }
      approvedSource = true
      if (isNodeRuntime && sourceNodeId !== 'local' && this.core.host.isNodeOnline?.(sourceNodeId) === false) {
        throw new HelmxError('node_offline', `目标节点 ${sourceNodeId} 当前离线`, 409, { nodeId: sourceNodeId })
      }
    }

    if (meta?.inputSchema !== undefined) {
      const checked = validateWorkflowInputArgs(meta.inputSchema, args, { applyDefaults: !approvedSource && !reuseArgs })
      if (!checked.ok) throw new HelmxError(webhookArgs === undefined ? 'validation_error' : 'invalid_webhook_payload', checked.message, 400, { workflow: meta.name, errors: checked.errors })
      args = checked.args
    }
    encodeBoundedJson(args, MAX_WORKER_MESSAGE_BYTES, 'workflow args')
    const runId = newRunId()
    const journalPath = this.core.repo.journalPathFor(runId)
    const scriptBase = scriptPath !== undefined ? deriveScriptPathLabel(scriptPath) : undefined
    const skillDisplayName = skillSource !== undefined ? `${skillSource.skillId}/${skillSource.path}` : undefined
    const inheritedNotify = resolvedPreset?.notify ?? rerunHeader?.notify ?? replayHeader?.notify
    const notifyParentOnSettle =
      conversationId !== undefined &&
      (context?.notifyParentOnSettle === true || (work !== undefined && context?.notifyBoundWork === true) ||
        (context?.notifyParentOnSettle === undefined && replayHeader?.notifyParentOnSettle === true))

    const header: DslWorkflowRunHeader = compactObj({
      id: runId,
      kind: 'workflow' as const,
      ...workIdentity(work),
      runtime: meta?.runtime,
      name: this.core.redact(explicitLabel ?? resolvedPreset?.name ?? rerunHeader?.name ?? meta?.name ?? replayHeader?.name ?? skillDisplayName ?? (scriptBase || runId)),
      conversationId,
      carrierConversationId,
      nodeId: effectiveNodeId,
      cwd: effectiveCwd,
      profileId: effectiveProfileId,
      parentToolCallId,
      status: 'running' as const,
      phase: 'running' as const,
      createdAt,
      updatedAt: createdAt,
      journalPath,
      notifyParentOnSettle: notifyParentOnSettle ? true : undefined,
      description: meta?.description !== undefined ? this.core.redact(meta.description) : undefined,
      phases: meta?.phases !== undefined ? (redactJsonValue(meta.phases, this.core.redact) as DslWorkflowRunHeader['phases']) : undefined,
      scriptPath,
      savedName,
      presetId: resolvedPreset?.id ?? rerunHeader?.presetId,
      presetName: resolvedPreset?.name ?? rerunHeader?.presetName,
      trigger: automation?.trigger,
      notify: conversationId === undefined
        ? requestedNotify ?? automation?.notify ?? inheritedNotify ?? 'always'
        : undefined,
      automationSourceHash: automation === undefined ? undefined : automationSourceHash(script),
      skillSource,
      replayedFrom: replayHeader?.id,
    })
    const redactedArgs = args !== undefined ? redactJsonValue(args, this.core.redact) : undefined
    const argsRedacted = args !== undefined && JSON.stringify(redactedArgs) !== JSON.stringify(args)
    const detail: RunDetail = compactObj({
      id: runId,
      // Recovery of an approved launch must use the same bytes, even after a library edit.
      script: savedName === undefined || approvedSource || automation !== undefined || (explicitSources.length === 0 && replayDetail?.script !== undefined) ? script : undefined,
      description: header.description,
      phases: header.phases,
      args: redactedArgs,
      argsRedacted: argsRedacted ? true : undefined,
    })

    if (replayHeader !== undefined) {
      this.assertResumeAvailable(replayHeader.id)
      this.core.resumingLocks.add(replayHeader.id)
    }
    try {
      this.core.assertNotClosed()
      if (conversationId !== undefined) {
        this.core.cancellation.assertNotCancelling(conversationId)
        this.core.assertWorkCurrent(conversationId, header, context?.inputIds)
      }
      if (carrierConversationId !== undefined) this.core.cancellation.assertNotCancelling(carrierConversationId)
      let journal: { writer: JournalWriter; onRollback: (headerSaved: boolean) => Promise<void> } | undefined
      if (!isNodeRuntime) {
        mkdirSync(this.core.repo.runsDir(), { recursive: true })
        const journalFd = openSync(journalPath, 'wx')
        try { fsyncSync(journalFd) } finally { closeSync(journalFd) }
        const writer = new JournalWriter(journalPath, true, 0, replayJournal === undefined ? undefined : {
          maxBytes: MAX_JOURNAL_BYTES - replayJournal.historyBytes,
          maxRows: MAX_JOURNAL_ROWS - replayJournal.historyRows,
        })
        journal = {
          writer,
          onRollback: async (headerSaved) => {
            await writer.close().catch(() => {})
            if (!headerSaved) {
              try { unlinkSync(journalPath) } catch { /* best-effort */ }
            }
          },
        }
      }
      const run = await this.core.registerAndPersistActiveRun(header, detail, journal)
      const startedSummary = this.core.liveSummaryOf(run)
      if (journal !== undefined) this.core.emitEventSafe('workflow.updated', { run: startedSummary })
      // SSE publishes immediately. Internal listeners may wait for this run to settle.
      void this.core.notifyRunStarted(startedSummary)
      if (journal === undefined) {
        this.dslDriver.driveNodeScriptRun(
          run,
          compactObj({ script, args, nodeId: sourceNodeId, cwd: sourceCwd, timeoutMs: meta?.timeoutMs }),
        )
        return this.core.liveSummaryOf(run)
      }
      this.dslDriver.driveWorkflowRun(run, parent, journal.writer, {
        script,
        args,
        replay: replayJournal,
        inPlaceResume: false,
        retryFailedCalls: replayHeader?.status === 'failed',
      })
      return startedSummary
    } finally {
      if (replayHeader !== undefined) this.core.resumingLocks.delete(replayHeader.id)
    }
  }

  async startBackgroundAgent(
    request: AgentSpawnRequest,
    options?: BackgroundOptions,
  ): Promise<{ run: WorkflowRunSummary; execution?: AgentExecutionInfo }> {
    this.core.assertNotClosed()
    await this.init()
    if (options?.work) this.core.assertWorkCurrent(request.parentConversationId, options.work, options.inputIds)
    return this.subagentDriver.launchBackgroundAgent(request, options)
  }
}
