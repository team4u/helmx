/**
 * runs/run-coordinator.ts — Unified workflow lifecycle layer:
 * `CancellationTracker` (64-round subtree convergence), `RunCoordinatorCore` (ActiveRun registry,
 * settlement pipeline, shutdown drain), and `WorkflowService`.
 */
import { closeSync, fsyncSync, mkdirSync, openSync, unlinkSync } from 'node:fs'
import {
  HelmxError,
  errorMessageOf,
  isPlainObject,
  redactJsonValue,
  type AgentSpawnRequest,
  type AgentExecutionInfo,
  type ConversationSummary,
  type ContextReference,
} from '@helmx/protocol'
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
  type JournalReadResult,
} from '../dsl/index.js'
import { RunProgress } from '../dsl/progress.js'
import { encodeBoundedJson, MAX_JOURNAL_ANCESTORS, MAX_JOURNAL_BYTES, MAX_JOURNAL_ROWS, MAX_WORKER_MESSAGE_BYTES, reserveRun, WorkflowBudgetError } from '../budgets.js'
import { WORKFLOW_PLUGIN_ID } from '../reference-model.js'
import type { WorkflowLaunchConfirmation } from '../references.js'
import { materializeWorkflowDateRules } from '../date-rules.js'
import { isAncestorOrSelf } from '../lineage.js'
import { DslRunDriver } from './dsl-driver.js'
import { PresetStore, WorkflowLibrary } from './library-store.js'
import { applyTerminalResumability, inspectRunResumability, StartupRecoveryCoordinator, type ResumabilityContext } from './recovery.js'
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
  type AnyWorkflowKvStore,
  type WorkflowKvStore,
} from './run-repository.js'
import { deriveScriptPathLabel, isProfileRestrictedToCwd, readSkillScript, resolveWorkflowScriptSource } from './script-source.js'
import { normalizeWorkflowThinkingLevel } from './spawn-bridge.js'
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

export type RunOutcome =
  | { kind: 'suspended' }
  | { kind: 'completed'; value?: unknown; redactValue?: boolean }
  | { kind: 'terminated'; status: 'failed' | 'aborted'; error?: string; errorCode?: string; value?: unknown; redactValue?: boolean }

export function safeRedactDiagnostic(redact: (text: string) => string, message: string, fallback = 'internal error'): string {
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
  const fallback = error instanceof HelmxError && error.code !== '' ? `${fallbackLabel} (${error.code})` : fallbackLabel
  const safeMsg = safeRedactDiagnostic(redact, errorMessageOf(error), fallback)
  process.stderr.write(`${prefix}: ${safeMsg}\n`)
  return safeMsg
}

export function assertResumeConversationMatch(replayHeader: RunHeader, requestedConversationId: number | undefined): void {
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
      throw new HelmxError('aborted', `会话 ${conversationId} 所在任务树正在取消，拒绝启动新运行`, 409, { conversationId })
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

  private async runBoundaryCancel(key: string, initialBoundarySeeds: readonly number[], match: BoundaryMatch): Promise<void> {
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
        try { parentCache.set(id, this.parentConversationOf(id)) } catch { parentCache.set(id, undefined) }
      }
      return parentCache.get(id)
    }

    const isWithin = (candidate: number, seed: number): boolean => isAncestorOrSelf(candidate, seed, parentOf)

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
    return run.suspended === true || (run.userAborted !== true && this.isHostClosing() && this.isAutoRecoverOnRestart())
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

  createActiveRun(header: RunHeader, detail: RunDetail, releaseAdmission: () => void, writer?: JournalWriter): ActiveRun {
    const progress = progressOf(header, detail)
    const { nodes: _headerNodes, progress: _recentProgress, childConversationIds: _childIds, ...liveHeader } = header
    const { nodes: _detailNodes, progress: _fullProgress, error: _detailError, snapshotSeq, subagentMeta: _execution, ...liveDetail } = detail
    if (snapshotSeq !== undefined && snapshotSeq > (liveHeader.snapshotSeq ?? 0)) liveHeader.snapshotSeq = snapshotSeq
    if (liveHeader.kind === 'subagent' && header.kind === 'subagent') liveHeader.execution = subagentExecutionOf(header, detail)
    let resolveDone!: () => void
    const done = new Promise<void>((resolve) => { resolveDone = resolve })
    const now = Date.now()
    return {
      runId: header.id,
      conversationId: header.conversationId,
      get carrierConversationId() { return liveHeader.kind === 'workflow' ? liveHeader.carrierConversationId : undefined },
      abort: new AbortController(),
      header: liveHeader,
      detail: liveDetail,
      releaseAdmission,
      done,
      resolveDone,
      writer,
      progress: new RunProgress(this.deps.caps.timelineCap, { ...progress, nodes: progress.nodes?.map((node) => ({ ...node })) }),
      pendingAborts: new Set(),
      pendingExecs: new Set(),
      pendingWork: new Set(),
      childConversations: new Set(childIdsOfHeader(header)),
      lastEventAt: now,
    }
  }

  private resolveActiveDone(run: ActiveRun): void {
    this.settling.delete(run.runId)
    if (run.pendingWork.size === 0) run.releaseAdmission()
    else void Promise.allSettled([...run.pendingWork]).then(run.releaseAdmission)
    run.resolveDone()
  }

  async registerAndPersistActiveRun(
    header: RunHeader,
    detail: RunDetail,
    releaseAdmission: () => void,
    options?: { writer?: JournalWriter; initialNode?: WorkflowNodeState; onRollback?: (headerSaved: boolean) => Promise<void> | void },
  ): Promise<ActiveRun> {
    const run = this.createActiveRun(header, detail, releaseAdmission, options?.writer)
    if (options?.initialNode !== undefined) run.progress.setNode(0, options.initialNode)
    this.active.set(run.runId, run)
    try {
      await this.persistRun(run)
      return run
    } catch (error) {
      try { await options?.onRollback?.(this.deps.repo.tryGetHeader(run.runId) !== undefined) } finally {
        this.active.delete(run.runId)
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
    this.deps.repo.checkpointHeader(this.headerWithProgress(run))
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
    const { repo } = this.deps
    // The execution handle must survive a failed detail write once a child has started.
    return repo.checkpointRun(header, detail, headerFirst).then(() => repo.flush())
  }

  liveSummaryOf(run: ActiveRun, includeArgs = false): WorkflowRunSummary {
    return this.deps.repo.fullSummaryOf(run.header, this.detailWithProgress(run, this.deps.repo.redactProgress(run.progress.snapshot())), includeArgs)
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
      if (outcome.error !== undefined) header.error = this.deps.redact(outcome.error)
      if (outcome.errorCode !== undefined) header.errorCode = outcome.errorCode
      else delete header.errorCode
    }
    if (outcome.value !== undefined) {
      const result = outcome.redactValue === true ? redactJsonValue(outcome.value, this.deps.redact) : outcome.value
      encodeBoundedJson(result, MAX_WORKER_MESSAGE_BYTES, 'workflow settlement result')
      recordCompletedResult(header, detail, result)
    }
    applyTerminalResumability(header, detail, this.resumabilityContext())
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
          await this.deps.repo.flush()
        } catch (persistError) {
          run.settleError ??= persistError
        }
      } else {
        writeRedactedStderr(this.deps.redact, `workflow ${run.runId}: terminal persist failed`, error)
        run.settleError ??= error
      }
    } finally {
      if (run.writer !== undefined) await run.writer.close().catch(() => {})
      run.abort.abort()
      if (run.pendingExecs.size > 0) await Promise.allSettled([...run.pendingExecs])
      this.settling.set(run.runId, run)
      this.active.delete(run.runId)
      try {
        if (run.pendingAborts.size > 0) await Promise.allSettled([...run.pendingAborts])
        const getSummary = () => this.settledSummaryOf(run, compactOnly)
        if (!suspending) await this.notifyRunSettled(run, getSummary)
        this.emitEventSafe('workflow.updated', { run: getSummary() })
      } finally {
        this.resolveActiveDone(run)
      }
    }
  }

  async notifyRunStarted(summary: WorkflowRunSummary): Promise<void> {
    if (this.deps.host.onRunStarted === undefined) return
    try {
      await this.deps.host.onRunStarted({ ...summary })
    } catch (startError) {
      writeRedactedStderr(this.deps.redact, `workflow ${summary.id}: onRunStarted failed`, startError)
    }
  }

  private settledSummaryOf(run: ActiveRun, compactOnly: boolean): WorkflowRunSummary {
    const { repo } = this.deps
    try {
      return compactOnly
        ? repo.summaryOfHeader(this.headerWithProgress(run, compactProgress(run.progress.snapshot(), this.deps.redact)))
        : this.liveSummaryOf(run, true)
    } catch (error) {
      run.settleError ??= error
      return repo.summaryOfHeader(run.header)
    }
  }

  private async notifyRunSettled(run: ActiveRun, getSummary: () => WorkflowRunSummary): Promise<void> {
    const { host, repo, redact } = this.deps
    if (host.onRunSettled !== undefined) {
      try {
        await host.onRunSettled(getSummary())
      } catch (settledError) {
        const fallbackCode = settledError instanceof HelmxError && settledError.code !== '' ? settledError.code : 'unknown'
        const diag = safeRedactDiagnostic(redact, `onRunSettled failed: ${errorMessageOf(settledError)}`, `onRunSettled failed (${fallbackCode})`)
        const writeStderr = this.deps.writeStderr ?? ((chunk: string) => { process.stderr.write(chunk) })
        writeStderr(`workflow ${run.runId}: ${diag}\n`)
        run.header.error = run.header.error ? `${run.header.error}\n${diag}` : diag
        try { await this.persistRun(run, true) } catch { /* best-effort diagnostic persistence */ }
        run.settleError ??= settledError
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

  async notifyParent(
    header: RunHeader,
    detail: RunDetail,
    getSummary: () => WorkflowRunSummary,
    getSettledHeader?: () => RunHeader,
  ): Promise<boolean> {
    const { conversationId, notifyParentOnSettle } = header
    const { host: { onBackgroundAgentSettled }, repo } = this.deps
    if (conversationId === undefined || notifyParentOnSettle !== true || onBackgroundAgentSettled === undefined) return false
    if ((repo.tryGetHeader(header.id)?.notifiedAt ?? header.notifiedAt) !== undefined) return false
    const subagent = header.kind === 'subagent' ? header : undefined
    await onBackgroundAgentSettled(getSummary(), compactObj({
      parentConversationId: conversationId,
      agentType: subagent?.agentType,
      execution: subagent !== undefined ? subagentExecutionOf(subagent, detail) : undefined,
    }))
    repo.confirmParentNotification(header.id, getSettledHeader)
    return true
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
  turnReferences?: ReadonlyArray<ContextReference>
  signal?: AbortSignal
}

export class WorkflowService {
  private readonly confirmLaunch: WorkflowServiceOptions['confirmLaunch']
  private readonly presets: PresetStore
  private readonly core: RunCoordinatorCore
  private readonly dslDriver: DslRunDriver
  private readonly subagentDriver: SubagentRunDriver
  private readonly recovery: StartupRecoveryCoordinator

  private get host() { return this.core.deps.host }
  private get redact() { return this.core.deps.redact }
  private get repo() { return this.core.deps.repo }
  private get library() { return this.core.deps.library }
  private get cancellation() { return this.core.deps.cancellation }

  constructor(options: WorkflowServiceOptions) {
    this.confirmLaunch = options.confirmLaunch
    const redact = options.redact ?? ((text: string) => text)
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
    const runtimeReadyGate = deferReconcile ? new Promise<void>((r) => { releaseRuntimeReady = r }) : Promise.resolve()

    const active = new Map<string, ActiveRun>()
    const repo = new RunRepository({
      dataDir: options.dataDir,
      kv: options.kv ?? createMemoryKvStore<RunHeader>(),
      redact,
      onTakeoverUpdated: options.onTakeoverUpdated,
    })
    const library = new WorkflowLibrary(options.dataDir)
    this.presets = new PresetStore({
      kv: options.presetsKv ?? createMemoryKvStore<WorkflowPreset>(),
      library,
      redact,
      hasProfile: options.host.hasProfile,
    })
    const cancellation = new CancellationTracker({
      active,
      parentConversationOf: (id) => options.host.getConversation(id).parentConversationId,
    })
    this.core = new RunCoordinatorCore({
      active,
      host: options.host,
      repo,
      library,
      cancellation,
      redact,
      caps,
      autoRecoverOption: options.autoRecoverOnRestart,
      releaseRuntimeReady,
      writeStderr: options.writeStderr,
    })
    this.dslDriver = new DslRunDriver(this.core, runtimeReadyGate)
    this.subagentDriver = new SubagentRunDriver(this.core, runtimeReadyGate)
    this.recovery = new StartupRecoveryCoordinator(this.core, this.dslDriver, this.subagentDriver, { deferReconcile, releaseRuntimeReady })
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

  private readSavedScript(name: string): { savedName: string; scriptPath: string; script: string } {
    const scriptPath = this.library.resolveSavedName(name)
    return { savedName: name, scriptPath, script: this.library.readScriptFile(scriptPath) }
  }

  private async resolveRemoteOrSkillSource(params: {
    scriptPath?: string
    skill?: WorkflowSkillRef
    conversationId?: number
    nodeId: string
    cwd?: string
    profileId?: string
    restrictProfileId?: string
  }) {
    const restrictToCwd = params.scriptPath !== undefined ? await isProfileRestrictedToCwd(this.host, params.restrictProfileId) : false
    return resolveWorkflowScriptSource(
      compactObj({
        source: compactObj({ scriptPath: params.scriptPath, skill: params.skill }),
        allowSavedName: false,
        conversationId: params.conversationId,
        nodeId: params.nodeId,
        cwd: params.cwd,
        profileId: params.profileId,
        restrictToCwd: restrictToCwd ? true : undefined,
        host: this.host,
        library: this.library,
        redact: this.redact,
      }),
    )
  }

  // ---- Direct lifecycle / library / preset delegations ----
  isAutoRecoverOnRestart = (): boolean => this.core.isAutoRecoverOnRestart()
  isHostClosing = (): boolean => this.core.isHostClosing()
  list = (): SavedWorkflowSummary[] => this.library.list()
  get = (name: string): SavedWorkflowDetail => this.library.get(name)
  delete = (name: string): WorkflowDeleteResult => this.library.delete(name)
  listPresets = (): WorkflowPresetView[] => this.presets.list(this.latestRunMapByPresetId())
  getPreset = (id: string): WorkflowPresetView => this.presets.get(id, this.latestRunMapByPresetId())
  deletePreset = (id: string): Promise<WorkflowPresetDeleteResult> => this.presets.delete(id)
  isConversationCancelling = (conversationId: number): boolean => this.cancellation.isCancelling(conversationId)
  prepareRecovery = (): Promise<void> => this.recovery.prepareRecovery()
  collectRecoveryNodeIds = (): Set<string> => this.recovery.collectRecoveryNodeIds()
  reconcile = (): Promise<void> => this.recovery.reconcile()
  awaitPreparedChildrenSettled = (): Promise<void> => this.recovery.awaitPreparedChildrenSettled()

  async init(): Promise<void> {
    await this.recovery.init()
    this.presets.init()
  }

  async suspend(): Promise<void> {
    await this.core.drainActiveRuns('suspend')
    await this.recovery.discardPreparedRecovery()
    await this.presets.flush()
  }

  async close(): Promise<void> {
    await this.core.drainActiveRuns('close')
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
      return this.library.save(compactObj({ script: request.script, name: request.name, overwrite: request.overwrite }))
    }

    const parent = convId !== undefined ? this.requireConversation(convId, `会话 ${convId} 不存在，无法读取工作流脚本`) : undefined
    const targetNodeId = parent !== undefined ? (parent.nodeId ?? 'local') : (assertValidNodeIdOption(request.nodeId) ?? 'local')
    const targetCwd = parent !== undefined ? parent.cwd : assertValidAbsoluteCwd(request.cwd)
    const resolved = await this.resolveRemoteOrSkillSource({
      scriptPath: request.scriptPath,
      skill: request.skill,
      conversationId: convId,
      nodeId: targetNodeId,
      cwd: targetCwd,
      restrictProfileId: parent?.profileId,
    })
    return this.library.save(compactObj({ script: resolved.script, name: request.name, overwrite: request.overwrite }))
  }

  private latestRunMapByPresetId(): Map<string, WorkflowPresetLastRun> {
    const latest = this.repo.latestRunByPresetId()
    for (const active of this.core.active.values()) {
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
    let { workflowName, nodeId, cwd, profileId, args } = request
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
        confirmBeforeRun: request.confirmBeforeRun,
        pinned: request.pinned,
        overwrite: request.overwrite,
      }),
      this.latestRunMapByPresetId(),
    )
  }

  // ---- Queries ----

  listActiveRuns(): WorkflowRunSummary[] {
    return [...this.core.active.values()].map((r) => this.core.liveSummaryOf(r)).sort((a, b) => b.createdAt - a.createdAt)
  }

  listActiveSubagentRuns(parentConversationId: number): Array<{
    runId: string
    parentToolCallId?: string
    spec: PersistedSubagentSpec
    execution?: AgentExecutionInfo
    childConversationIds?: number[]
    notifyParentOnSettle?: boolean
  }> {
    const out: ReturnType<WorkflowService['listActiveSubagentRuns']> = []
    for (const active of this.core.active.values()) {
      if (active.conversationId !== parentConversationId || active.header.kind !== 'subagent' || active.header.status !== 'running') continue
      if (active.detail.subagentSpec === undefined) continue
      out.push(
        compactObj({
          runId: active.runId,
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
    const run = this.core.active.get(runId) ?? this.core.settling.get(runId)
    return run !== undefined ? this.core.headerWithProgress(run) : this.repo.tryGetHeader(runId)
  }

  listRuns(): WorkflowRunSummary[] {
    const seen = new Set<string>()
    const out: WorkflowRunSummary[] = []
    for (const active of this.core.active.values()) {
      seen.add(active.runId)
      out.push(this.core.liveSummaryOf(active))
    }
    for (const header of this.repo.listHeaders()) {
      if (!seen.has(header.id)) out.push(this.repo.summaryOfHeader(header))
    }
    return out.sort((a, b) => b.createdAt - a.createdAt)
  }

  getRun(runId: string): WorkflowRunSummary {
    const active = this.core.active.get(runId) ?? this.core.settling.get(runId)
    if (active !== undefined) return this.core.liveSummaryOf(active, true)
    return this.repo.fullSummaryOf(this.repo.getHeader(runId))
  }

  findRunByParentToolCall(conversationId: number, parentToolCallId: string): RunHeader | undefined {
    if (parentToolCallId === '') return undefined
    for (const active of this.core.active.values()) {
      if (active.conversationId === conversationId && active.header.parentToolCallId === parentToolCallId) return this.core.headerWithProgress(active)
    }
    return this.repo.findByParentToolCall(conversationId, parentToolCallId)
  }

  loadRunHeaderAndDetail(runId: string): { header: RunHeader; detail: RunDetail } {
    const active = this.core.active.get(runId)
    if (active !== undefined) return this.core.runRecords(active)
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

  // ---- Cancellation & runtime mutations ----

  async abort(runId: string): Promise<void> {
    const activeRun = this.core.active.get(runId)
    if (activeRun === undefined) {
      this.repo.getHeader(runId)
      return
    }
    await this.cancellation.cancelBoundary(`run:${runId}`, [...activeRun.childConversations], (run, isWithin, seeds) => {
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
    await this.cancellation.cancelBoundary(`conv:${conversationId}`, [conversationId], (run, isWithin) =>
      (run.conversationId !== undefined && isWithin(run.conversationId, conversationId)) ||
      (run.carrierConversationId !== undefined && isWithin(run.carrierConversationId, conversationId)),
    )
  }

  async abortSubagentRunByChildConversation(childConversationId: number): Promise<void> {
    if (this.core.closed || (this.core.isHostClosing() && this.core.isAutoRecoverOnRestart())) return
    const matching: string[] = []
    for (const [runId, activeRun] of this.core.active) {
      if (activeRun.header.kind === 'subagent' && activeRun.restartingInPlace !== true && activeRun.childConversations.has(childConversationId)) {
        matching.push(runId)
      }
    }
    for (const runId of matching) await this.abort(runId).catch(() => {})
  }

  async syncNodeModel(runId: string, nodeId: string, spec: { model: string; thinkingLevel?: string }): Promise<void> {
    const model = this.redact(spec.model.trim()) || undefined
    const thinking = normalizeWorkflowThinkingLevel(spec.thinkingLevel)
    const active = this.core.active.get(runId) ?? this.core.settling.get(runId)
    if (active !== undefined) {
      const node = active.progress.orderedNodes().find((candidate) => candidate.id === nodeId)
      if (node === undefined) return
      this.core.setActiveNodeModel(active, node, model, thinking)
      await this.core.persistRun(active, true)
    } else {
      const header = { ...this.repo.getHeader(runId), updatedAt: Date.now() }
      const detail = { ...this.repo.loadDetail(header) }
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
      await this.repo.checkpointRun({ ...header, ...graph }, { ...detail, ...graph })
      await this.repo.flush()
    }
    const summary = active !== undefined ? this.core.liveSummaryOf(active) : this.getRun(runId)
    this.core.emitEventSafe('workflow.updated', { run: summary })
  }

  async restartActiveSubagent(runId: string, options: InPlaceSubagentRestartOptions): Promise<InPlaceSubagentRestartResult> {
    const active = this.core.active.get(runId)
    if (active === undefined || active.header.kind !== 'subagent' || active.restartSubagent === undefined) {
      throw new HelmxError('switch_model_run_not_running', `运行 ${runId} 当前不是可原地重启的运行中单子代理`, 409, { runId })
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
      purgedIds = await this.repo.purgeConversationTerminalRuns(
        conversationId,
        new Set<string>([...this.core.active.keys(), ...this.core.settling.keys()]),
      )
    })()
    this.core.pendingPurges.add(task)
    try {
      await task
      return purgedIds
    } finally {
      this.core.pendingPurges.delete(task)
    }
  }

  // ---- Launching DSL workflows & background subagents ----

  async run(
    request: WorkflowRunRequest,
    context?: WorkflowLaunchContext,
  ): Promise<WorkflowRunSummary> {
    this.core.assertNotClosed()
    await this.init()
    let release: (() => void) | undefined
    const reserveAdmission = () => (release ??= reserveRun())
    const resumesSnapshot = request.resumeFromRunId !== undefined && request.args === undefined &&
      request.name === undefined && request.script === undefined && request.scriptPath === undefined && request.skill === undefined
    const canRequireApproval = !resumesSnapshot && (request.reference !== undefined || context?.turnReferences?.some(({ provider, id }) =>
      provider === WORKFLOW_PLUGIN_ID && (request.name === undefined || id === request.name),
    ) === true)
    const transferAdmission = () => {
      const lease = reserveAdmission()
      release = undefined
      return lease
    }
    try {
      if (!canRequireApproval) reserveAdmission()
      return await this.launchWorkflow(request, context, canRequireApproval, reserveAdmission, transferAdmission)
    } finally {
      release?.()
    }
  }

  private async launchWorkflow(
    request: WorkflowRunRequest,
    context: WorkflowLaunchContext | undefined,
    canRequireApproval: boolean,
    reserveAdmission: () => void,
    transferAdmission: () => () => void,
  ): Promise<WorkflowRunSummary> {
    encodeBoundedJson(request, 2 * MAX_WORKER_MESSAGE_BYTES, 'workflow request')
    const parentToolCallId = typeof context?.parentToolCallId === 'string' && context.parentToolCallId !== '' ? context.parentToolCallId : undefined
    if (request.label !== undefined && (typeof request.label !== 'string' || request.label.trim() === '')) {
      throw new HelmxError('validation_error', 'label 必须为非空字符串', 400, { label: request.label })
    }
    const explicitLabel = request.label?.trim()

    assertValidNodeIdOption(request.nodeId)
    const normalizedCwd = assertValidAbsoluteCwd(request.cwd)
    const normalizedProfileId = await assertValidProfileId(
      request.profileId,
      this.host.hasProfile !== undefined ? (id) => this.host.hasProfile!(id) : undefined,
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
          compactObj({ runId: replayHeader.id, resumedByRunId: existingTakeover }),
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
        }, transferAdmission)
      }
    }

    const conversationId = request.conversationId ?? replayHeader?.conversationId ?? rerunHeader?.conversationId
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
        effectiveNodeId ??= resolvedPreset.nodeId
        effectiveCwd ??= resolvedPreset.cwd
        effectiveProfileId ??= resolvedPreset.profileId
        if (effectiveProfileId !== undefined) {
          await this.assertProfileExists(effectiveProfileId, `预设关联的 profileId 不存在：${effectiveProfileId}`, { presetId: resolvedPreset.id, profileId: effectiveProfileId })
        }
        if (effectiveNodeId !== undefined && effectiveNodeId !== 'local' && this.host.isNodeOnline?.(effectiveNodeId) === false) {
          throw new HelmxError('node_offline', `目标节点 ${effectiveNodeId} 当前离线，无法运行预设 "${resolvedPreset.name}"`, 409, { nodeId: effectiveNodeId, presetId: resolvedPreset.id })
        }
      } else if (rerunHeader !== undefined) {
        effectiveNodeId ??= rerunHeader.nodeId
        effectiveCwd ??= rerunHeader.cwd
        effectiveProfileId ??= rerunHeader.profileId
        if (effectiveProfileId !== undefined) {
          await this.assertProfileExists(effectiveProfileId, `源运行关联的 profileId 不存在：${effectiveProfileId}`, { runId: rerunHeader.id, profileId: effectiveProfileId })
        }
      } else if (replayHeader?.kind === 'workflow') {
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
            this.host.getConversation(replayHeader.carrierConversationId)
            carrierConversationId = replayHeader.carrierConversationId
          } catch {
            carrierConversationId = undefined
          }
        }
      }
    }

    const parent = conversationId !== undefined ? this.requireConversation(conversationId, `会话 ${conversationId} 不存在，无法在其下运行工作流`) : undefined
    const sourceNodeId = parent !== undefined ? (parent.nodeId ?? 'local') : (effectiveNodeId ?? 'local')
    const sourceCwd = parent !== undefined ? parent.cwd : effectiveCwd
    const sourceProfileId = parent === undefined ? effectiveProfileId : undefined

    let script = ''
    let scriptPath: string | undefined
    let savedName: string | undefined
    let skillSource: WorkflowSkillRef | undefined
    let replayJournal: JournalReadResult | undefined
    let resumeJournalIoErrors: string[] | undefined

    if (resolvedPreset !== undefined) {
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
    } else if (rerunHeader !== undefined && rerunDetail !== undefined) {
      if (rerunHeader.savedName !== undefined) {
        ({ savedName, scriptPath, script } = this.readSavedScript(rerunHeader.savedName))
      } else if (rerunHeader.skillSource !== undefined) {
        const loaded = await readSkillScript(
          compactObj({ rawSkill: rerunHeader.skillSource, conversationId, nodeId: sourceNodeId, cwd: sourceCwd, profileId: sourceProfileId, host: this.host }),
        )
        script = loaded.script
        skillSource = loaded.skillSource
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
      const resolved = await this.resolveRemoteOrSkillSource({
        scriptPath: request.scriptPath,
        skill: request.skill,
        conversationId,
        nodeId: sourceNodeId,
        cwd: sourceCwd,
        profileId: sourceProfileId,
        restrictProfileId: parent !== undefined ? parent.profileId : effectiveProfileId,
      })
      script = resolved.script
      scriptPath = resolved.scriptPath
      skillSource = resolved.skillSource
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
        if ((replayJournal.historyFiles ?? 1) >= MAX_JOURNAL_ANCESTORS ||
            (replayJournal.historyBytes ?? replayJournal.bytes) >= MAX_JOURNAL_BYTES ||
            (replayJournal.historyRows ?? replayJournal.rows) >= MAX_JOURNAL_ROWS) {
          throw new HelmxError('journal_read_failed', `运行 ${replayHeader.id} 的回放链已用完账本预算，无法追加续跑记录`, 409, { runId: replayHeader.id })
        }
        if (verdict.journal.ioErrors > 0) {
          resumeJournalIoErrors = [`journal ${replayHeader.id} has ${verdict.journal.ioErrors} corrupt/unreadable line(s)`]
        }
      }
    }

    if (script.length > MAX_SCRIPT_LENGTH) {
      throw new HelmxError('validation_error', `工作流脚本 ${script.length} 字符，超过上限 ${MAX_SCRIPT_LENGTH}`, 400)
    }

    const meta = this.library.peekMeta(script)
    const priorDetail = rerunDetail ?? replayDetail
    const reuseArgs = priorDetail !== undefined && request.args === undefined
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
    const createdAt = Date.now()
    args = materializeWorkflowDateRules({
      dateRules: request.dateRules === undefined ? resolvedPreset?.dateRules : request.dateRules,
      inherited: request.dateRules === undefined,
      schema: meta?.inputSchema,
      args,
      explicitArgs,
      now: createdAt,
    })

    encodeBoundedJson(args, MAX_WORKER_MESSAGE_BYTES, 'workflow args')
    const isNodeRuntime = meta?.runtime === 'node'
    if (isNodeRuntime) {
      if (replayHeader !== undefined) {
        throw new HelmxError('validation_error', '目标节点原生脚本（runtime: "node"）不支持 resumeFromRunId，请使用 rerunFromRunId 全新重跑', 400, {
          priorRunId: replayHeader.id,
        })
      }
      try {
        precheckScriptSyntax(script)
      } catch (error) {
        throw new HelmxError('workflow_script_invalid', `工作流脚本校验失败：${error instanceof Error ? error.message : String(error)}`, 400)
      }
      if (sourceNodeId !== 'local' && this.host.isNodeOnline?.(sourceNodeId) === false) {
        throw new HelmxError('node_offline', `目标节点 ${sourceNodeId} 当前离线，无法执行节点脚本 "${meta.name}"`, 409, { nodeId: sourceNodeId })
      }
    }
    const launchedName = savedName ?? meta?.name
    const needsApproval = canRequireApproval && (request.reference !== undefined || context?.turnReferences?.some((ref) =>
      ref.provider === WORKFLOW_PLUGIN_ID && ref.id === launchedName,
    ))
    let approvedSource = false
    if (needsApproval && parent !== undefined && launchedName !== undefined) {
      if (this.confirmLaunch === undefined) {
        throw new HelmxError('workflow_approval_unavailable', '工作流运行确认不可用', 500)
      }
      if (meta?.name !== launchedName || (savedName === undefined && this.readSavedScript(launchedName).script !== script)) {
        throw new HelmxError('workflow_reference_source_mismatch', `运行源码与引用的工作流「${launchedName}」不一致，请使用保存定义`, 409)
      }
      if (this.redact(script) !== script) {
        throw new HelmxError('workflow_approval_source_redacted', '源码含有登记的机密，无法保存完整的运行快照', 400)
      }
      const initialArgs = encodeBoundedJson(args, MAX_WORKER_MESSAGE_BYTES, 'workflow arguments for approval')
      args = await this.confirmLaunch({
        target: parent,
        name: launchedName,
        inputSchema: meta?.inputSchema,
        args: initialArgs === undefined ? undefined : JSON.parse(initialArgs),
        signal: context?.signal,
      })
      context?.signal?.throwIfAborted()
      const currentTarget = this.host.getConversation(parent.id)
      if ((currentTarget.nodeId ?? 'local') !== sourceNodeId || currentTarget.cwd !== sourceCwd || currentTarget.profileId !== parent.profileId) {
        throw new HelmxError('workflow_target_changed', `会话 ${parent.id} 的执行环境已改变，请重新提交运行请求`, 409)
      }
      if (this.readSavedScript(launchedName).script !== script || this.redact(script) !== script) {
        throw new HelmxError('workflow_definition_changed', `工作流「${launchedName}」已更新，请重新提交运行请求`, 409)
      }
      approvedSource = true
      if (replayHeader !== undefined && (this.core.resumingLocks.has(replayHeader.id) || this.repo.getTakenOverBy(replayHeader.id) !== undefined)) {
        throw new HelmxError('conflict', `运行 ${replayHeader.id} 已被接管续跑`, 409, { runId: replayHeader.id })
      }
      if (isNodeRuntime && sourceNodeId !== 'local' && this.host.isNodeOnline?.(sourceNodeId) === false) {
        throw new HelmxError('node_offline', `目标节点 ${sourceNodeId} 当前离线`, 409, { nodeId: sourceNodeId })
      }
    }

    if (meta?.inputSchema !== undefined) {
      const checked = validateWorkflowInputArgs(meta.inputSchema, args, { applyDefaults: !approvedSource && !reuseArgs })
      if (!checked.ok) throw new HelmxError('validation_error', checked.message, 400, { workflow: meta.name, errors: checked.errors })
      args = checked.args
    }
    encodeBoundedJson(args, MAX_WORKER_MESSAGE_BYTES, 'workflow args')
    const runId = newRunId()
    const journalPath = this.repo.journalPathFor(runId)
    const scriptBase = scriptPath !== undefined ? deriveScriptPathLabel(scriptPath) : undefined
    const skillDisplayName = skillSource !== undefined ? `${skillSource.skillId}/${skillSource.path}` : undefined
    const notifyParentOnSettle =
      conversationId !== undefined &&
      (context?.notifyParentOnSettle === true || (context?.notifyParentOnSettle === undefined && replayHeader?.notifyParentOnSettle === true))

    const header: DslWorkflowRunHeader = compactObj({
      id: runId,
      kind: 'workflow' as const,
      runtime: meta?.runtime,
      name: this.redact(explicitLabel ?? resolvedPreset?.name ?? rerunHeader?.name ?? meta?.name ?? replayHeader?.name ?? skillDisplayName ?? (scriptBase || runId)),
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
      description: meta?.description !== undefined ? this.redact(meta.description) : undefined,
      phases: meta?.phases !== undefined ? (redactJsonValue(meta.phases, this.redact) as DslWorkflowRunHeader['phases']) : undefined,
      scriptPath,
      savedName,
      presetId: resolvedPreset?.id ?? rerunHeader?.presetId,
      presetName: resolvedPreset?.name ?? rerunHeader?.presetName,
      skillSource,
      replayedFrom: replayHeader?.id,
    })
    const redactedArgs = args !== undefined ? redactJsonValue(args, this.redact) : undefined
    const argsRedacted = args !== undefined && JSON.stringify(redactedArgs) !== JSON.stringify(args)
    const detail: RunDetail = compactObj({
      id: runId,
      // Recovery of an approved launch must use the same bytes, even after a library edit.
      script: savedName === undefined || approvedSource || (explicitSources.length === 0 && replayDetail?.script !== undefined) ? script : undefined,
      description: header.description,
      phases: header.phases,
      args: redactedArgs,
      argsRedacted: argsRedacted ? true : undefined,
    })

    if (replayHeader !== undefined) this.core.resumingLocks.add(replayHeader.id)
    try {
      this.core.assertNotClosed()
      if (conversationId !== undefined) this.cancellation.assertNotCancelling(conversationId)
      if (carrierConversationId !== undefined) this.cancellation.assertNotCancelling(carrierConversationId)
      reserveAdmission()
      let journal: { writer: JournalWriter; onRollback: (headerSaved: boolean) => Promise<void> } | undefined
      if (!isNodeRuntime) {
        mkdirSync(this.repo.runsDir(), { recursive: true })
        const journalFd = openSync(journalPath, 'wx')
        try { fsyncSync(journalFd) } finally { closeSync(journalFd) }
        const writer = new JournalWriter(journalPath, true, 0, replayJournal === undefined ? undefined : {
          maxBytes: MAX_JOURNAL_BYTES - (replayJournal.historyBytes ?? replayJournal.bytes),
          maxRows: MAX_JOURNAL_ROWS - (replayJournal.historyRows ?? replayJournal.rows),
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
      const run = await this.core.registerAndPersistActiveRun(header, detail, transferAdmission(), journal)
      const startedSummary = this.core.liveSummaryOf(run)
      if (journal !== undefined) this.core.emitEventSafe('workflow.updated', { run: startedSummary })
      await this.core.notifyRunStarted(startedSummary)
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
        replayEntries: replayJournal?.entries ?? [],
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
    options?: { parentToolCallId?: string; label?: string; notifyParentOnSettle?: boolean; replayedFrom?: string },
  ): Promise<{ run: WorkflowRunSummary; execution?: AgentExecutionInfo }> {
    this.core.assertNotClosed()
    await this.init()
    return this.subagentDriver.startBackgroundAgent(request, options)
  }
}
