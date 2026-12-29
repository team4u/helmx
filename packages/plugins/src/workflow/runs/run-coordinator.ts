/**
 * runs/run-coordinator.ts — Unified workflow lifecycle layer:
 * `CancellationTracker` (64-round subtree convergence), `RunCoordinatorCore` (ActiveRun registry,
 * settlement pipeline, shutdown drain), and `WorkflowService`.
 */
import { deferredTask, hold, PendingTasks, trackLatest } from '../../task-lifetime.js'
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
  type HelmxHostApi,
  type ContextReference,
} from '@helmx/protocol'
import { WorkflowLaunchError, type WorkflowAutomation } from '../../workflow-automation.js'
import { automationSourceHash, automationTarget, bindingPassesPayload, prepareAutomationBinding } from '../automation.js'
import type { RunRuntimeCaps, WorkflowMeta } from '../dsl/types.js'
import { WORKFLOW_NOTIFY_SCHEMA, continuedSource, sameInput, type ExecutionSource, workIdentity, type WorkBinding, type WorkBindingCapability } from '../../contracts.js'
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
} from '../../contracts.js'
import {
  assertBoundarySafe,
  defaultWorkflowConcurrency,
  MAX_SCRIPT_LENGTH,
  MAX_WORKFLOW_NESTING_DEPTH,
  precheckScriptSyntax,
  validateWorkflowInputArgs,
  WORKFLOW_ACTION_CAP,
  WORKFLOW_AGENT_CAP,
  WORKFLOW_ITEM_CAP,
  WORKFLOW_NESTED_CAP,
  WORKFLOW_TIMELINE_CAP,
} from '../dsl/index.js'
import type { ActionOrigin, SpawnParent } from '../action-origin.js'
import { RunProgress } from '../dsl/progress.js'
import { canonicalJsonStringify } from '../dsl/boundary.js'
import { encodeBoundedJson, MAX_WORKER_MESSAGE_BYTES, WorkflowBudgetError } from '../budgets.js'
import { WORKFLOW_PLUGIN_ID } from '../reference-model.js'
import type { WorkflowLaunchConfirmation } from '../references.js'
import { createSafeParentLookup, isAncestorOrSelf } from '../lineage.js'
import { safeRedactDiagnostic, writeRedactedStderr } from './diagnostics.js'
import { DslRunDriver } from './dsl-driver.js'
import { hasLaunchTarget, prepareLaunchArgs, resolveLaunchOrigin, resolveLaunchTarget, resolveReplay } from './launch.js'
import { PresetStore, WorkflowLibrary } from './library-store.js'
import { applyTerminalResumability, inspectRunResumability, pendingSettlement, StartupRecoveryCoordinator, type ResumabilityContext } from './recovery.js'
import {
  assertValidAbsoluteCwd,
  assertValidNodeIdOption,
  assertValidProfileId,
  childIdsOfHeader,
  clearRunErrorFields,
  compactObj,
  compactProgress,
  createMemoryKvStore,
  hasRedactedArgs,
  newRunId,
  patchSubagentModel,
  progressOf,
  recordCompletedResult,
  redactRunArgs,
  RunRepository,
  subagentExecutionOf,
  subagentModelSpec,
  WORKFLOW_TRIGGER_SCHEMA,
  type AnyWorkflowKvStore,
  type WorkflowKvStore,
} from './run-repository.js'
import {
  assertSingleScriptSource,
  deriveScriptPathLabel,
  isProfileRestrictedToCwd,
  readSavedScript,
  resolveWorkflowScriptSource,
  type ResolvedWorkflowScriptSource,
  type WorkflowScriptSourceInput,
} from './script-source.js'
import { isConversationNotFoundError, normalizeThinkingLevel } from '../../shared-helpers.js'
import { matchesConversationEnvironment, conversationEnvironment } from '../../conversation-state.js'
import { applyNodeModelSpec } from '../agent-execution.js'
import { SubagentRunDriver, type BackgroundOptions } from './subagent-driver.js'
import type {
  ActiveRun,
  DslWorkflowRunHeader,
  InPlaceSubagentRestartOptions,
  InPlaceSubagentRestartResult,
  PendingGuidance,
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

export interface CancellationTrackerOptions {
  active: ReadonlyMap<string, ActiveRun>
  repo: Pick<RunRepository, 'headerValues' | 'tryGetHeader'>
  parentConversationOf(id: number): number | undefined
  ownsChild?(id: number, runId: string): boolean
}

/** Explicit abort follows live execution ownership. Conversation deletion covers the entire conversation subtree. */
export class CancellationTracker {
  private readonly cancellingCounts = new Map<string | number, number>()
  private readonly boundaryCancels = new Map<string | number, { root: ActiveRun | number; done: Promise<void> }>()
  private readonly loading = new Set<{ target?: number; source?: ExecutionSource; controller: AbortController }>()

  constructor(private readonly options: CancellationTrackerOptions) {}

  ownsChild(run: ActiveRun, id: number): boolean {
    return run.childConversations.has(id) && this.options.ownsChild?.(id, run.runId) === true
  }

  isCancelling(conversationId: number): boolean {
    return this.cancellingCounts.has(conversationId)
  }

  assertNotCancelling(conversationId: number): void {
    if (this.cancellingCounts.has(conversationId)) {
      throw new HelmxError('aborted', `会话 ${conversationId} 所在任务树正在取消，拒绝启动新运行`, 409, { conversationId })
    }
  }

  private dispatchSource(header: RunHeader): ExecutionSource | undefined {
    // continuedSource records the replay predecessor for attribution, even on a new request.
    return header.replayedFrom === header.source?.upstreamExecutionId ? undefined : header.source
  }

  private linked(source: ExecutionSource | undefined): boolean {
    const id = source?.upstreamExecutionId
    if (!id) return false
    const actor = source.conversationId
    if (actor === undefined) return true
    const child = this.options.active.get(id)?.childConversations.has(actor)
      ?? this.options.repo.tryGetHeader(id)?.childConversationIds?.includes(actor)
    return !child || this.options.ownsChild?.(actor, id) === true
  }

  private upstreamCancelled(source: ExecutionSource | undefined): boolean {
    if (!source?.upstreamExecutionId) return false
    const seen = new Set<string>()
    while (source?.upstreamExecutionId && this.linked(source)) {
      const id: string = source.upstreamExecutionId
      if (seen.has(id)) break
      seen.add(id)
      const run = this.options.active.get(id)
      const header: RunHeader | undefined = run?.header ?? this.options.repo.tryGetHeader(id)
      if (this.cancellingCounts.has(id) || run?.userAborted || header?.status === 'aborted') return true
      if (!header || header.status === 'running') break
      source = this.dispatchSource(header)
    }
    return false
  }

  // A read can outlive the entire cancellation window, including the upstream's live entry.
  watchLaunch(target?: number, source?: ExecutionSource, signal?: AbortSignal) {
    const controller = new AbortController()
    const pending = { target, source, controller }
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
    const check = (resolvedTarget = pending.target) => {
      pending.target = resolvedTarget
      if (resolvedTarget !== undefined) this.assertNotCancelling(resolvedTarget)
      if (combined.aborted || this.upstreamCancelled(source)) {
        throw new HelmxError('aborted', '启动请求或上游运行已取消', 409, { upstreamExecutionId: source?.upstreamExecutionId })
      }
    }
    check()
    this.loading.add(pending)
    return {
      signal: combined, check,
      [Symbol.dispose]: () => { this.loading.delete(pending) },
    }
  }

  cancellingRun(id: string): ActiveRun | undefined {
    const root = this.boundaryCancels.get(id)?.root
    return typeof root === 'number' ? undefined : root
  }

  private boundary(root: ActiveRun | number) {
    // Settled runs can still own children or connect two actions. Only live runs receive aborts.
    const { active, repo, parentConversationOf } = this.options
    const edges = new Map<string | number, RunHeader[]>()
    const members = new Set<string | number>([typeof root === 'number' ? root : root.runId])
    const add = (key: string | number | undefined, header: RunHeader) => {
      if (key === undefined) return
      const list = edges.get(key)
      if (list) list.push(header)
      else edges.set(key, [header])
    }
    const index = (header: RunHeader) => {
      const target = header.conversationId ?? (header.kind === 'workflow' ? header.carrierConversationId : undefined)
      add(target, header)
      add(this.dispatchSource(header)?.upstreamExecutionId, header)
    }
    for (const header of repo.headerValues()) if (!active.has(header.id)) index(header)
    for (const run of active.values()) index(run.header)
    if (typeof root === 'number') {
      const includeTarget = (target: number | undefined) => {
        if (target !== undefined && isAncestorOrSelf(target, root, parentConversationOf)) members.add(target)
      }
      for (const target of edges.keys()) if (typeof target === 'number') includeTarget(target)
      for (const pending of this.loading) includeTarget(pending.target)
    }
    // Set iteration visits appended members once, including cycles in persisted references.
    for (const key of members) {
      if (typeof key === 'string') {
        const children = active.get(key)?.childConversations ?? repo.tryGetHeader(key)?.childConversationIds ?? []
        for (const child of children) if (this.options.ownsChild?.(child, key)) members.add(child)
      }
      for (const header of edges.get(key) ?? []) {
        if (typeof key === 'number' || this.linked(header.source)) members.add(header.id)
      }
    }
    return members
  }

  async cancelBoundary(root: ActiveRun | number, caller?: number, callerRunId?: string): Promise<void> {
    const key = typeof root === 'number' ? root : root.runId
    const members = this.boundary(root)
    if (typeof root !== 'number' && ((caller !== undefined && members.has(caller)) || (callerRunId && members.has(callerRunId)))) {
      throw new HelmxError('self_mutation_forbidden', '不能中止包含当前会话的运行', 409, { runId: root.runId, caller })
    }
    const inflight = this.boundaryCancels.get(key)
    if (inflight) return inflight.done
    const task = deferredTask()
    this.boundaryCancels.set(key, { root, done: task.promise })
    void this.runBoundaryCancel(root, members).then(task.resolve, task.reject)
    try { await task.promise } finally { this.boundaryCancels.delete(key) }
  }

  private async runBoundaryCancel(root: ActiveRun | number, initial: Set<string | number>): Promise<void> {
    const aborted = new Map<string, ActiveRun>()
    const held = new Map<string | number, () => void>()
    using releases = new DisposableStack()
    const collect = (members = this.boundary(root)) => {
      const next: ActiveRun[] = []
      for (const [id, release] of held) {
        if (!members.has(id)) { release(); held.delete(id) }
      }
      for (const id of members) {
        if (typeof id === 'string') {
          const run = this.options.active.get(id)
          if (run?.phase === 'active' && !aborted.has(id)) next.push(run)
        }
        if (held.has(id)) continue
        const release = hold(this.cancellingCounts, id)
        held.set(id, release)
        releases.defer(release)
      }
      for (const { target, source, controller } of this.loading) {
        if ((target !== undefined && members.has(target)) || (source?.upstreamExecutionId && members.has(source.upstreamExecutionId) && this.linked(source))) {
          controller.abort()
        }
      }
      return next
    }

    let next = collect(initial)
    for (let round = 0; next.length > 0 && round < 64; round++) {
      for (const run of next) {
        aborted.set(run.runId, run)
        run.userAborted = true
        run.abort.abort()
      }
      // A synchronous abort callback can publish an initially unresolved execution.
      next = collect()
      if (next.length === 0) {
        await Promise.all([...aborted.values()].map(run => run.done))
        next = collect()
      }
    }
    if (next.length > 0) {
      process.stderr.write(`workflow: boundary cancel ${typeof root === 'number' ? root : root.runId} reached 64-round cap\n`)
      await Promise.all([...aborted.values()].map(run => run.done))
    }
  }
}

export class RunCoordinatorCore {
  private readonly runs = new Map<string, ActiveRun>()
  readonly live: ReadonlyMap<string, ActiveRun> = this.runs
  readonly pendingPurges = new PendingTasks()
  private readonly resuming = new Set<string>()
  readonly host: WorkflowServiceHost
  readonly repo: RunRepository
  readonly library: WorkflowLibrary
  readonly cancellation: CancellationTracker
  readonly spawnParent: WorkflowServiceOptions['spawnParent']
  readonly redact: (text: string) => string
  readonly caps: RunRuntimeCaps
  readonly deferReconcile: boolean
  readonly resolveWork: WorkBindingCapability['resolve']
  private readonly getConversationSubmission: WorkflowServiceOptions['getConversationSubmission']
  readonly runtimeReady = deferredTask()
  private readonly autoRecoverOption: WorkflowServiceOptions['autoRecoverOnRestart']
  private readonly writeStderr: WorkflowServiceOptions['writeStderr']
  private readonly onActivityChanged: WorkflowServiceOptions['onActivityChanged']
  closed = false

  constructor(options: WorkflowServiceOptions) {
    this.host = options.host
    this.getConversationSubmission = options.getConversationSubmission
    this.spawnParent = options.spawnParent
    this.resolveWork = options.resolveWork ?? ((_id, requested) => {
      if (requested !== undefined) throw new HelmxError('work_binding_unavailable', '未提供工作归属服务', 409)
      return undefined
    })
    this.redact = options.redact ?? ((text) => text)
    this.writeStderr = options.writeStderr
    this.onActivityChanged = options.onActivityChanged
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
      repo: this.repo,
      parentConversationOf: createSafeParentLookup(id => this.host.getConversation(id)),
      ownsChild: options.ownsChild,
    })
  }

  assertWorkCurrent(conversationId: number, previous: { workId?: string; revision?: number }, inputIds?: readonly string[]): void {
    if (previous.workId === undefined) return
    const current = this.resolveWork(conversationId, previous.workId, inputIds)
    if (current?.workId !== previous.workId || current.revision !== previous.revision) {
      throw new HelmxError('work_revision_conflict', '工作已变更，无法继续执行旧版本', 409)
    }
  }

  /** Queued corrections allow reattaching the child, but cannot authorize a report until placed. */
  async reconcileGuidance(header: RunHeader, live?: ActiveRun, submitted?: PendingGuidance) {
    if (header.kind !== 'subagent' || !header.pendingGuidance?.length) return { revision: header.guidance?.revision, admitted: false }
    if (!this.getConversationSubmission) throw new HelmxError('platform_unavailable', '无法核对纠偏投递回执', 503)
    let latest = header.guidanceSubmissionId ?? 0
    let revision = header.guidance?.revision
    let admitted = false
    for (const item of submitted ? [submitted] : header.pendingGuidance) {
      const { childId, requestId, inputId } = item
      const receipt = await this.getConversationSubmission(childId, requestId).catch(error => {
        if (!isConversationNotFoundError(error)) throw error
        return undefined
      })
      if (receipt && (receipt.requestId !== requestId || !Number.isSafeInteger(receipt.id) || receipt.id < 1)) {
        throw new HelmxError('workflow_record_corrupt', '纠偏投递回执不匹配', 500)
      }
      if (receipt && !receipt.unplaced) {
        admitted = true
        if (receipt.id > latest) {
          latest = receipt.id
          revision = item.revision
        }
        if (receipt.status === 'queued' && header.status === 'running') continue
        // Concurrent acknowledgements and replayed calls must respect child admission order.
        if (receipt.status !== 'queued' && receipt.id > (header.guidanceSubmissionId ?? 0)) {
          header.guidance = compactObj({ inputId, revision: item.revision })
          header.guidanceSubmissionId = receipt.id
        }
      }
      header.pendingGuidance = header.pendingGuidance?.filter(p => p !== item)
    }
    if (!header.pendingGuidance?.length) delete header.pendingGuidance
    if (live) this.saveLiveHeader(live)
    else this.repo.saveHeader(header)
    await this.repo.flush()
    return { revision, admitted }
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
    options?: { signal: AbortSignal; nested?: boolean },
  ) {
    const restrictToCwd = source.scriptPath !== undefined && await isProfileRestrictedToCwd(this.host, target.profileId)
    return resolveWorkflowScriptSource({
      source,
      allowSavedName: options?.nested === true,
      conversationId,
      nodeId: target.nodeId ?? 'local',
      cwd: target.cwd,
      profileId: conversationId === undefined ? target.profileId : undefined,
      restrictToCwd,
      host: this.host,
      library: this.library,
      redact: this.redact,
      signal: options?.signal,
    })
  }

  resumabilityContext(): ResumabilityContext {
    return {
      getTakenOverBy: (runId) => this.repo.getTakenOverBy(runId),
      readScriptFile: (scriptPath) => this.library.readScriptFile(scriptPath),
      getHeader: (runId) => this.repo.tryGetHeader(runId),
    }
  }

  assertResumeAvailable(runId: string): void {
    if (this.live.has(runId)) {
      throw new HelmxError('conflict', `工作流 ${runId} 仍在运行中`, 409, { runId })
    }
    const existingTakeover = this.repo.getTakenOverBy(runId)
    if (existingTakeover !== undefined || this.resuming.has(runId)) {
      throw new HelmxError(
        'conflict',
        `运行 ${runId} 已被 ${existingTakeover ?? '并发请求'} 接管续跑`,
        409,
        compactObj({ runId, resumedByRunId: existingTakeover }),
      )
    }
  }

  acquireResume(runId: string): Disposable {
    this.assertResumeAvailable(runId)
    this.resuming.add(runId)
    return { [Symbol.dispose]: () => this.resuming.delete(runId) }
  }

  hasTakeover(runId: string): boolean {
    return this.resuming.has(runId) || this.repo.getTakenOverBy(runId) !== undefined
  }

  createActiveRun<H extends RunHeader>(header: H, detail: RunDetail): ActiveRun<H> {
    const progress = progressOf(header, detail)
    const liveHeader = { ...header }
    delete liveHeader.nodes
    delete liveHeader.progress
    delete liveHeader.childConversationIds
    const { nodes: _detailNodes, progress: _fullProgress, error: _detailError, snapshotSeq, subagentMeta: _execution, ...liveDetail } = detail
    if (snapshotSeq !== undefined && snapshotSeq > (liveHeader.snapshotSeq ?? 0)) liveHeader.snapshotSeq = snapshotSeq
    if (liveHeader.kind === 'subagent') liveHeader.execution = subagentExecutionOf(liveHeader, detail)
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

  // Notify from the same live registry as activeExecutions, independent of throttled progress and compact node lists.
  private activityChanged(run: ActiveRun): void {
    if (run.conversationId === undefined) return
    try {
      this.onActivityChanged?.(run.conversationId)
    } catch (error) {
      writeRedactedStderr(this.redact, `workflow ${run.runId}: activity signal failed`, error)
    }
  }

  registerActiveRun(run: ActiveRun): void {
    this.runs.set(run.runId, run)
    this.activityChanged(run)
  }

  recordChildConversation(run: ActiveRun, id: number): void {
    if (run.childConversations.has(id)) return
    run.childConversations.add(id)
    if (this.activeRun(run.runId) === run && run.header.status === 'running') this.activityChanged(run)
  }

  private resolveActiveDone(run: ActiveRun): void {
    if (this.live.get(run.runId) === run) {
      this.runs.delete(run.runId)
      // A failed initial checkpoint rolls back without entering the notifying phase.
      if (run.phase === 'active') this.activityChanged(run)
    }
    run.resolveDone()
  }

  async registerAndPersistActiveRun<H extends RunHeader>(
    header: H,
    detail: RunDetail,
    options?: { initialNode?: WorkflowNodeState; onRollback?: (headerSaved: boolean) => Promise<void> | void },
  ): Promise<ActiveRun<H>> {
    const run = this.createActiveRun(header, detail)
    if (options?.initialNode !== undefined) run.progress.setNode(0, options.initialNode)
    this.registerActiveRun(run)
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
      header.modelSpec = subagentModelSpec(run.detail.subagentSpec)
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
      this.activityChanged(run)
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
    if (run.header.kind === 'subagent' && run.header.pendingGuidance) {
      try { await this.reconcileGuidance(run.header, run) }
      catch (error) {
        // Leave the settlement unacknowledged for startup recovery.
        writeRedactedStderr(redact, `workflow ${run.runId}: guidance reconciliation failed`, error)
        run.settleError ??= error
        return
      }
    }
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
    const target = pendingSettlement(run.header)
    if (!target || (target === 'parent' && (this.closed || this.isHostClosing()))) return
    try {
      const confirmed = target === 'standalone'
        ? await this.notifyStandaloneSettlement(run.runId, getSummary)
        : await this.notifyParent(run.header, run.detail, getSummary, () => this.headerWithProgress(run))
      if (confirmed) await repo.flush()
    } catch (error) {
      const operation = target === 'standalone' ? 'standalone settlement notification' : 'onBackgroundAgentSettled'
      writeRedactedStderr(redact, `workflow ${run.runId}: ${operation} failed`, error)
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
  ownsChild?: CancellationTrackerOptions['ownsChild']
  spawnParent?(target?: number, caller?: number, upstream?: SpawnParent): SpawnParent | undefined
  kv?: AnyWorkflowKvStore
  presetsKv?: WorkflowKvStore<WorkflowPreset>
  host: WorkflowServiceHost
  redact?: (text: string) => string
  autoRecoverOnRestart?: boolean | (() => boolean)
  deferReconcile?: boolean
  resolveWork?: WorkBindingCapability['resolve']
  getConversationSubmission?: HelmxHostApi['getConversationSubmission']
  assertIndependentBrief?(id: number, source: ExecutionSource, prompt: string, binding?: WorkBinding): void
  confirmLaunch?: (launch: WorkflowLaunchConfirmation) => Promise<unknown>
  onTakeoverUpdated?: (priorSummary: WorkflowRunSummary) => void
  onActivityChanged?: (id: number) => void
  writeStderr?: (chunk: string) => void
}

function validatePositiveCap(name: string, value: number): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new HelmxError('validation_error', `WorkflowService ${name} 必须为正整数，实得 ${value}`, 400)
  }
  return value
}

interface WorkflowLaunchContext {
  source?: ExecutionSource
  upstream?: ActionOrigin
  callerConversationId?: number
  parentToolCallId?: string
  notifyParentOnSettle?: boolean
  notifyOnDispatch?: boolean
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
  private readonly approvals = new Map<AbortController, { work?: WorkBinding; done: Promise<void>; dispatchKey: string }>()

  private checkDispatch(key: string): string {
    for (const pending of this.approvals.values()) {
      if (pending.dispatchKey === key) throw new HelmxError('duplicate_workflow_call', '相同工作流正在等待确认', 409)
    }
    for (const { header } of this.core.activeRuns()) {
      if (header.kind === 'workflow' && header.dispatchKey === key) {
        throw new HelmxError('duplicate_workflow_call', `相同工作流 ${header.id} 正在运行。并行副本请使用不同 label`, 409, { runId: header.id })
      }
    }
    return key
  }
  private readonly assertIndependentBrief: WorkflowServiceOptions['assertIndependentBrief']
  private readonly confirmLaunch: WorkflowServiceOptions['confirmLaunch']
  private readonly presets: PresetStore
  private readonly core: RunCoordinatorCore
  private readonly dslDriver: DslRunDriver
  private readonly subagentDriver: SubagentRunDriver
  private readonly recovery: StartupRecoveryCoordinator
  private pendingAutomationLaunches = 0

  constructor(options: WorkflowServiceOptions) {
    this.assertIndependentBrief = options.assertIndependentBrief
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

  private readPresetScript({ id, name, workflowName }: WorkflowPreset): ResolvedWorkflowScriptSource {
    try {
      return readSavedScript(this.core.library, workflowName)
    } catch (error) {
      if (error instanceof HelmxError && error.code === 'not_found') {
        throw new HelmxError('not_found', `预设 "${name}" 关联的工作流 "${workflowName}" 不存在或已被删除`, 404, { presetId: id, workflowName })
      }
      throw error
    }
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

  async save(request: WorkflowSaveRequest & { profileId?: string }, context?: { conversationId?: number }): Promise<WorkflowSaveResult> {
    const convId = context?.conversationId
    if (convId !== undefined && hasLaunchTarget(request)) {
      throw new HelmxError('validation_error', 'conversationId 与 nodeId/cwd/profileId 互斥', 400)
    }
    assertSingleScriptSource(request, false)
    let { script } = request
    if (script === undefined) {
      const parent = convId !== undefined ? this.requireConversation(convId, `会话 ${convId} 不存在，无法读取工作流脚本`) : undefined
      const target = parent ?? {
        nodeId: assertValidNodeIdOption(request.nodeId), cwd: assertValidAbsoluteCwd(request.cwd),
        profileId: await assertValidProfileId(request.profileId, this.core.host.hasProfile),
      }
      script = (await this.core.resolveSource({ scriptPath: request.scriptPath, skill: request.skill }, convId, target)).script
    } else if (hasLaunchTarget(request)) {
      throw new HelmxError('validation_error', '使用内联 script 保存时不允许指定 nodeId/cwd/profileId', 400)
    }
    return this.core.library.save(compactObj({ script, name: request.name, overwrite: request.overwrite }))
  }

  private latestRunMapByPresetId(): Map<string, WorkflowPresetLastRun> {
    return this.core.repo.latestRunByPresetId(this.core.activeRuns())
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
        if (hasRedactedArgs(detail)) {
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
      const { script } = readSavedScript(this.core.library, preset.workflowName)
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
    source?: ExecutionSource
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
          source: active.header.source,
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

  spawnParentOf(runId: string): SpawnParent | undefined {
    return this.core.live.get(runId)?.header.spawnParent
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

  findRunByParentToolCall(conversationId: number, parentToolCallId: string, source?: ExecutionSource): RunHeader | undefined {
    if (parentToolCallId === '') return undefined
    for (const active of this.core.activeRuns()) {
      if (active.conversationId === conversationId && active.header.parentToolCallId === parentToolCallId && sameInput(active.header.source, source)) return this.core.headerWithProgress(active)
    }
    return this.core.repo.findByParentToolCall(conversationId, parentToolCallId, source)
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
      if (!work || !matches(work)) continue
      controller.abort()
      pending.push(done)
    }
    for (const run of this.core.activeRuns()) if (matches(run.header)) pending.push(this.abort(run.runId))
    await Promise.all(pending)
  }

  async abort(runId: string, caller?: number, callerRunId?: string): Promise<void> {
    const activeRun = this.core.activeRun(runId) ?? this.core.cancellation.cancellingRun(runId)
    if (activeRun === undefined) {
      this.core.repo.getHeader(runId)
      return
    }
    await this.core.cancellation.cancelBoundary(activeRun, caller, callerRunId)
    if (activeRun.settleError !== undefined) throw activeRun.settleError
  }

  async cancelRunsUnderConversation(conversationId: number): Promise<void> {
    if (this.core.isHostClosing() && this.core.isAutoRecoverOnRestart()) return
    await this.core.cancellation.cancelBoundary(conversationId)
  }

  async abortSubagentRunByChildConversation(childConversationId: number): Promise<void> {
    if (this.core.closed || (this.core.isHostClosing() && this.core.isAutoRecoverOnRestart())) return
    const matching: string[] = []
    for (const activeRun of this.core.activeRuns()) {
      if (activeRun.header.kind === 'subagent' && !activeRun.pendingRestart && this.core.cancellation.ownsChild(activeRun, childConversationId)) {
        matching.push(activeRun.runId)
      }
    }
    for (const runId of matching) await this.abort(runId).catch(() => {})
  }

  private readonly guidanceDeliveries = new Map<string, Promise<void>>()

  async submitGuidance(runId: string, caller: number | undefined, inputs: readonly string[] | undefined,
    childId: number, requestId: string | undefined, submit: () => Promise<void>) {
    const run = this.core.activeRun(runId)
    const inputId = inputs?.at(-1)
    if (!run) throw new HelmxError('steer_run_not_running', `运行 ${runId} 不在执行中`, 409)
    if (!inputId || !requestId || !caller || caller !== run.header.conversationId) return submit()
    const { header } = run
    if (header.kind !== 'subagent' || header.execution?.conversationId !== childId) {
      throw new HelmxError('ownership_conflict', '纠偏目标已改变', 409)
    }
    // The host request key includes the run, child, caller and input. One attempt owns receipt reconciliation.
    const inflight = this.guidanceDeliveries.get(requestId)
    if (inflight) return inflight
    const binding = header.workId ? this.core.resolveWork(caller, header.workId, inputs, 'guidance') : undefined
    const revision = binding?.inputRevision ?? binding?.reviewRevision
    const pending = header.pendingGuidance?.find(p => p.childId === childId && p.requestId === requestId)
    const item = pending ?? compactObj({ childId, requestId, inputId, revision })
    // Persist before crossing into the child. Never replay an uncertain submission on restart.
    const delivery = run.pendingExecs.track((async () => {
      if (!pending) header.pendingGuidance = [...(header.pendingGuidance ?? []), item]
      this.core.saveLiveHeader(run)
      await this.core.repo.flush()
      // A transport error may follow a committed admission. Preserve the guard error on rejection.
      let failure: unknown
      try {
        if (header.status !== 'running' || run.abort.signal.aborted) throw new HelmxError('steer_run_not_running', `运行 ${runId} 不在执行中`, 409)
        await submit()
      } catch (error) { failure = error }
      const { admitted } = await this.core.reconcileGuidance(header, run, item)
      if (!admitted) throw failure ?? new HelmxError('steer_not_admitted', '子会话没有有效的纠偏投递回执', 409)
    })())
    return trackLatest(this.guidanceDeliveries, requestId, delivery)
  }

  async syncNodeModel(runId: string, nodeId: string, spec: { model: string; thinkingLevel?: string }): Promise<void> {
    const model = this.core.redact(spec.model.trim()) || undefined
    const thinking = normalizeThinkingLevel(spec.thinkingLevel)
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
    using loading = this.core.cancellation.watchLaunch(request.conversationId, context?.upstream?.source ?? context?.source, context?.signal)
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

    const requested = { nodeId: request.nodeId, cwd: normalizedCwd, profileId: normalizedProfileId }
    const origin = resolveLaunchOrigin(request, this.presets, id => this.loadRunHeaderAndDetail(id))
    if (origin.kind === 'resume' || origin.kind === 'subagent') this.core.assertResumeAvailable(origin.header.id)
    if (origin.kind === 'subagent') {
      if (hasLaunchTarget(requested) || requestedNotify !== undefined) {
        throw new HelmxError('validation_error', '单子代理 resumeFromRunId 不允许指定 nodeId/cwd/profileId/notify', 400)
      }
      loading.check(origin.header.conversationId)
      return this.subagentDriver.resumeSubagentByRunId(origin.header, origin.detail, {
        source: context?.source,
        callerConversationId: context?.callerConversationId,
        upstream: context?.upstream,
        work: this.resolveWork(origin.header.conversationId, request.workId, origin.header, context?.inputIds),
        parentToolCallId, explicitLabel, notifyParentOnSettle: context?.notifyParentOnSettle, hasSources: origin.hasSources,
      })
    }

    const prior = 'header' in origin ? origin.header : undefined
    const conversationId = request.conversationId ?? prior?.conversationId
    if (conversationId !== undefined && requestedNotify !== undefined) {
      throw new HelmxError('validation_error', 'notify 仅适用于独立工作流运行', 400)
    }
    const work = this.resolveWork(conversationId, request.workId, origin.kind === 'resume' ? prior : undefined, context?.inputIds)
    const target = resolveLaunchTarget(requested, conversationId, origin, automation !== undefined)
    const { nodeId, profileId } = target
    const rerunHeader = origin.kind === 'rerun' ? origin.header : undefined
    const replayHeader = origin.kind === 'resume' ? origin.header : undefined
    let carrierConversationId: number | undefined
    if (conversationId === undefined) {
      if (origin.kind === 'preset') {
        const { preset } = origin
        if (profileId !== undefined) {
          await this.assertProfileExists(profileId, `预设关联的 profileId 不存在：${profileId}`, { presetId: preset.id, profileId })
        }
        if (nodeId !== undefined && nodeId !== 'local' && this.core.host.isNodeOnline?.(nodeId) === false) {
          throw new HelmxError('node_offline', `目标节点 ${nodeId} 当前离线，无法运行预设 "${preset.name}"`, 409, { nodeId, presetId: preset.id })
        }
      } else if (rerunHeader && profileId !== undefined) {
        await this.assertProfileExists(profileId, `源运行关联的 profileId 不存在：${profileId}`, { runId: rerunHeader.id, profileId })
      } else if (replayHeader?.carrierConversationId !== undefined) {
        try {
          this.core.host.getConversation(replayHeader.carrierConversationId)
          carrierConversationId = replayHeader.carrierConversationId
        } catch { /* A missing carrier is recreated lazily on the first spawn. */ }
      }
    }

    loading.check(conversationId ?? carrierConversationId)
    const callerConversationId = context?.callerConversationId === conversationId ? undefined : context?.callerConversationId
    const parent = conversationId !== undefined ? this.requireConversation(conversationId, `会话 ${conversationId} 不存在，无法在其下运行工作流`) : undefined
    const parentEnvironment = parent && conversationEnvironment(parent)
    const sourceTarget = parentEnvironment ?? target
    const { nodeId: sourceNodeId = 'local', cwd: sourceCwd } = sourceTarget
    let source: ResolvedWorkflowScriptSource | undefined
    let binding: { meta: WorkflowMeta; checkedAt: number } | undefined
    if (origin.kind === 'preset') {
      if (automation !== undefined) {
        // Target checks can await. Only the rechecked preset and exact script bytes may reach execution.
        origin.preset = structuredClone(this.presets.getRaw(origin.preset.id))
        const current = automationTarget(origin.preset)
        if (current.nodeId !== target.nodeId || current.cwd !== target.cwd || current.profileId !== target.profileId) {
          throw new HelmxError('workflow_binding_changed', `预设 ${origin.preset.id} 的运行靶点已变更`, 409, { presetId: origin.preset.id })
        }
      }
      source = this.readPresetScript(origin.preset)
      if (automation !== undefined) {
        const checkedAt = Date.now()
        const { fingerprint } = automation
        const { meta } = prepareAutomationBinding(origin.preset, source.script, bindingPassesPayload(fingerprint), checkedAt, this.core.redact, fingerprint)
        binding = { meta, checkedAt }
      }
    } else if (origin.kind === 'rerun') {
      const { header, detail } = origin
      if (header.savedName !== undefined) source = readSavedScript(this.core.library, header.savedName)
      else if (header.skillSource !== undefined) source = await this.core.resolveSource({ skill: header.skillSource }, conversationId, sourceTarget, loading)
      else if (detail.script !== undefined) source = { script: detail.script, scriptPath: header.scriptPath }
      else throw new HelmxError('workflow_script_missing', `运行 ${header.id} 缺少可重跑的脚本定义快照`, 409, { runId: header.id })
    } else if (request.script !== undefined) {
      if (typeof request.script !== 'string') throw new HelmxError('validation_error', 'script 必须为字符串', 400)
      source = { script: request.script }
    } else if (request.reference !== undefined || request.name !== undefined) {
      source = readSavedScript(this.core.library, request.reference ?? request.name!)
    } else if (request.scriptPath !== undefined || request.skill !== undefined) {
      source = await this.core.resolveSource(request, conversationId, sourceTarget, loading)
    }
    loading.check()
    const reusedSource = origin.kind === 'resume' && source === undefined
    const replay = origin.kind === 'resume' ? resolveReplay(origin, source, this.core.resumabilityContext()) : undefined
    source = replay?.source ?? source
    if (!source) throw new HelmxError('validation_error', '必须提供 name、script、scriptPath、skill、preset 或 rerunFromRunId 之一', 400)
    const { script, scriptPath, savedName, skillSource } = source
    if (script.length > MAX_SCRIPT_LENGTH) {
      throw new HelmxError('validation_error', `工作流脚本 ${script.length} 字符，超过上限 ${MAX_SCRIPT_LENGTH}`, 400)
    }
    const upstream = context?.upstream?.nesting
    const depth = upstream ? upstream.depth + 1 : 0
    if (depth > MAX_WORKFLOW_NESTING_DEPTH) {
      throw new HelmxError('workflow_depth_exceeded', `工作流嵌套不能超过 ${MAX_WORKFLOW_NESTING_DEPTH} 层`, 409)
    }
    const scriptHash = automationSourceHash(script)
    if (upstream?.scripts.includes(scriptHash)) {
      throw new HelmxError('workflow_cycle', '工作流不能通过动作递归调用自身或上游工作流', 409)
    }
    const meta = binding?.meta ?? this.core.library.peekMeta(script)
    const { createdAt, reuseArgs, args: initialArgs } = prepareLaunchArgs(request, origin, meta?.inputSchema, binding?.checkedAt, automation?.payload)
    let args = initialArgs
    const encodedArgs = encodeBoundedJson(args, MAX_WORKER_MESSAGE_BYTES, 'workflow args')
    const isNodeRuntime = meta?.runtime === 'node'
    if (isNodeRuntime) {
      if (replayHeader !== undefined) {
        throw new HelmxError('validation_error', '目标节点原生脚本（runtime: "node"）不支持 resumeFromRunId，请使用 rerunFromRunId 全新重跑', 400, {
          priorRunId: replayHeader.id,
        })
      }
      if (binding === undefined) {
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
    const resumesSnapshot = reusedSource && reuseArgs
    const hasSourceSnapshot = reusedSource && origin.detail.script !== undefined
    const matchesLaunch = (ref: ContextReference) => ref.provider === WORKFLOW_PLUGIN_ID && ref.id === launchedName
    const referenced = (!resumesSnapshot && (request.reference !== undefined || context?.turnReferences?.some(matchesLaunch))) ||
      (work?.references?.some(matchesLaunch) && !(resumesSnapshot && replayHeader?.workId === work.workId && hasSourceSnapshot))
    if (referenced && parent === undefined) {
      throw new HelmxError('validation_error', '引用的工作流须绑定会话以确认运行参数和执行环境', 400)
    }
    const approvalRequired = referenced && parent !== undefined && parentEnvironment !== undefined && launchedName !== undefined
    // Compare resolved launches across saved, inline and preset entry points. Never serialize arguments in the header.
    const executionSource = context?.upstream?.source ?? continuedSource(context?.source, replayHeader)
    const dispatchKey = () => this.checkDispatch(automationSourceHash(canonicalJsonStringify([
      conversationId, executionSource, workIdentity(work), script, args, explicitLabel, replayHeader?.id,
    ])))
    if (approvalRequired) {
      if (this.confirmLaunch === undefined) {
        throw new HelmxError('workflow_approval_unavailable', '工作流运行确认不可用', 500)
      }
      if (meta?.name !== launchedName || (savedName === undefined && readSavedScript(this.core.library, launchedName).script !== script)) {
        throw new HelmxError('workflow_reference_source_mismatch', `运行源码与引用的工作流「${launchedName}」不一致，请使用保存定义`, 409)
      }
      if (this.core.redact(script) !== script) {
        throw new HelmxError('workflow_approval_source_redacted', '源码含有登记的机密，无法保存完整的运行快照', 400)
      }
      const controller = new AbortController()
      const done = deferredTask()
      if (work) this.core.assertWorkCurrent(parent.id, work, context?.inputIds)
      this.approvals.set(controller, { work, done: done.promise, dispatchKey: dispatchKey() })
      const signal = AbortSignal.any([controller.signal, loading.signal])
      try {
        args = await this.confirmLaunch({
          target: parent,
          callerConversationId,
          name: launchedName,
          inputSchema: meta?.inputSchema,
          args: encodedArgs === undefined ? undefined : JSON.parse(encodedArgs),
          signal,
        })
        signal.throwIfAborted()
      } finally {
        this.approvals.delete(controller)
        done.resolve()
      }
      const currentTarget = this.core.host.getConversation(parent.id)
      if (!matchesConversationEnvironment(currentTarget, parentEnvironment)) {
        throw new HelmxError('workflow_target_changed', `会话 ${parent.id} 的执行环境已改变，请重新提交运行请求`, 409)
      }
      if (readSavedScript(this.core.library, launchedName).script !== script || this.core.redact(script) !== script) {
        throw new HelmxError('workflow_definition_changed', `工作流「${launchedName}」已更新，请重新提交运行请求`, 409)
      }
      if (isNodeRuntime && sourceNodeId !== 'local' && this.core.host.isNodeOnline?.(sourceNodeId) === false) {
        throw new HelmxError('node_offline', `目标节点 ${sourceNodeId} 当前离线`, 409, { nodeId: sourceNodeId })
      }
    }

    if (meta?.inputSchema !== undefined) {
      const checked = validateWorkflowInputArgs(meta.inputSchema, args, { applyDefaults: !approvalRequired && !reuseArgs })
      if (!checked.ok) throw new HelmxError(automation?.payload === undefined ? 'validation_error' : 'invalid_webhook_payload', checked.message, 400, { workflow: meta.name, errors: checked.errors })
      args = checked.args
    }
    encodeBoundedJson(args, MAX_WORKER_MESSAGE_BYTES, 'workflow args')
    const runId = newRunId()
    const journalPath = this.core.repo.journalPathFor(runId)
    const scriptBase = scriptPath !== undefined ? deriveScriptPathLabel(scriptPath) : undefined
    const skillDisplayName = skillSource !== undefined ? `${skillSource.skillId}/${skillSource.path}` : undefined
    const resolvedPreset = origin.kind === 'preset' ? origin.preset : undefined
    const inheritedNotify = resolvedPreset?.notify ?? prior?.notify
    const notifyParentOnSettle =
      conversationId !== undefined &&
      (context?.notifyParentOnSettle === true || (context?.notifyOnDispatch === true && (work !== undefined || !!context.inputIds?.length)) ||
        (context?.notifyParentOnSettle === undefined && replayHeader?.notifyParentOnSettle === true))

    const header: DslWorkflowRunHeader = compactObj({
      id: runId,
      kind: 'workflow' as const,
      source: executionSource,
      spawnParent: this.core.spawnParent?.(conversationId, callerConversationId, context?.upstream?.spawnParent),
      nesting: { depth, scripts: [...(upstream?.scripts ?? []), scriptHash] },
      ...workIdentity(work),
      runtime: meta?.runtime,
      name: this.core.redact(explicitLabel ?? resolvedPreset?.name ?? rerunHeader?.name ?? meta?.name ?? replayHeader?.name ?? skillDisplayName ?? (scriptBase || runId)),
      conversationId,
      callerConversationId,
      carrierConversationId,
      ...target,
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
      automationSourceHash: automation === undefined ? undefined : scriptHash,
      dispatchKey: conversationId !== undefined && !automation ? dispatchKey() : undefined,
      skillSource,
      replayedFrom: replayHeader?.id,
    })
    const detail: RunDetail = compactObj({
      id: runId,
      // Recovery of an approved launch must use the same bytes, even after a library edit.
      script: savedName === undefined || approvalRequired || automation !== undefined || hasSourceSnapshot ? script : undefined,
      description: header.description,
      phases: header.phases,
      ...redactRunArgs(args, this.core.redact),
    })

    using _resume = replayHeader && this.core.acquireResume(replayHeader.id)
    this.core.assertNotClosed()
    if (conversationId !== undefined) this.core.assertWorkCurrent(conversationId, header, context?.inputIds)
    loading.check()
    return await this.dslDriver.launch(header, detail, parent, {
      script, args, nodeId: sourceNodeId, cwd: sourceCwd, timeoutMs: meta?.timeoutMs,
      replay: replay?.journal, retryFailedCalls: replayHeader?.status === 'failed',
    })
  }

  async startBackgroundAgent(
    request: AgentSpawnRequest,
    options?: BackgroundOptions,
  ): Promise<{ run: WorkflowRunSummary; execution?: AgentExecutionInfo }> {
    this.core.assertNotClosed()
    // Explicit resume records the previous run as history, even when that run was aborted.
    const source = options?.upstream?.source ?? (request.resume ? undefined : options?.source)
    using loading = this.core.cancellation.watchLaunch(request.parentConversationId, source, request.signal)
    await this.init()
    loading.check()
    if (options?.work) this.core.assertWorkCurrent(request.parentConversationId, options.work, options.inputIds)
    if (options?.source && !request.resume && !options.label) this.assertIndependentBrief?.(request.parentConversationId, options.source, request.prompt, options.work)
    return this.subagentDriver.launchBackgroundAgent(request, options)
  }
}
