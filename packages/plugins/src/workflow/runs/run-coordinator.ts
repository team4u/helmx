/**
 * runs/run-coordinator.ts — Unified WorkflowService facade delegating to cohesive collaborators:
 * `RunCoordinatorCore`, `StartupRecoveryCoordinator`, `DslRunDriver`, and `SubagentRunDriver`.
 */
import { closeSync, fsyncSync, mkdirSync, openSync, unlinkSync } from 'node:fs'
import {
  HelmxError,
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
  validateWorkflowInputArgs,
  WORKFLOW_ACTION_CAP,
  WORKFLOW_AGENT_CAP,
  WORKFLOW_ITEM_CAP,
  WORKFLOW_NESTED_CAP,
  WORKFLOW_TIMELINE_CAP,
  type WorkflowJournalEntry,
} from '../dsl/index.js'
import {
  assertResumeConversationMatch,
  RunCoordinatorCore,
  type RunRuntimeCaps,
} from './active-runs.js'
import { CancellationTracker } from './cancellation.js'
import { DslRunDriver } from './dsl-driver.js'
import { WorkflowLibrary } from './library-store.js'
import { StartupRecoveryCoordinator } from './recovery.js'
import { inspectRunResumability } from './resumability.js'
import {
  createMemoryKvStore,
  newRunId,
  RunRepository,
  type AnyWorkflowKvStore,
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

export interface WorkflowServiceOptions {
  dataDir: string
  kv?: AnyWorkflowKvStore
  host: WorkflowServiceHost
  concurrency?: number
  agentCap?: number
  actionCap?: number
  timelineCap?: number
  itemCap?: number
  nestedCap?: number
  redact?: (text: string) => string
  autoRecoverOnRestart?: boolean | (() => boolean)
  /** When true (plugin lifecycle), defers live DSL steps & outbox until `reconcile()` after `harness.resume()`. */
  deferReconcile?: boolean
  /** Fires when a newly saved `replayedFrom` run takes over a prior run, carrying the updated prior summary. */
  onTakeoverUpdated?: (priorSummary: WorkflowRunSummary) => void
  /** Optional stderr sink for diagnostics (defaults to `process.stderr.write`). */
  writeStderr?: (chunk: string) => void
}

function validatePositiveCap(name: string, value: number): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new HelmxError('validation_error', `WorkflowService ${name} 必须为正整数，实得 ${value}`, 400)
  }
  return value
}

export class WorkflowService {
  private readonly host: WorkflowServiceHost
  private readonly redact: (text: string) => string
  private readonly repo: RunRepository
  private readonly library: WorkflowLibrary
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
    this.cancellation = new CancellationTracker({
      active,
      parentConversationOf: (id) => this.host.getConversation(id).parentConversationId,
    })

    this.core = new RunCoordinatorCore({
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
    // Share the exact same `active` Map between CancellationTracker and RunCoordinatorCore.
    Object.assign(this.core, { active })
    this.dslDriver = new DslRunDriver(this.core, runtimeReadyGate)
    this.subagentDriver = new SubagentRunDriver(this.core, runtimeReadyGate)
    this.recovery = new StartupRecoveryCoordinator(this.core, this.dslDriver, this.subagentDriver, {
      deferReconcile,
      releaseRuntimeReady,
    })
  }

  isAutoRecoverOnRestart(): boolean {
    return this.core.isAutoRecoverOnRestart()
  }

  isHostClosing(): boolean {
    return this.core.isHostClosing()
  }

  // -------------------------------------------------------------------------
  // Library facade
  // -------------------------------------------------------------------------

  list(): SavedWorkflowSummary[] {
    return this.library.list()
  }

  get(name: string): SavedWorkflowDetail {
    return this.library.get(name)
  }

  async save(
    request: WorkflowSaveRequest,
    context?: { conversationId?: number },
  ): Promise<WorkflowSaveResult> {
    const convId = context?.conversationId
    if (convId !== undefined && (request.nodeId !== undefined || request.cwd !== undefined)) {
      throw new HelmxError(
        'validation_error',
        '在会话上下文中不允许指定 nodeId/cwd（目标由会话决定）',
        400,
        { conversationId: convId, nodeId: request.nodeId, cwd: request.cwd },
      )
    }

    const providedCount = [request.script, request.scriptPath, request.skill].filter((v) => v !== undefined).length
    if (providedCount === 0) {
      throw new HelmxError('validation_error', '必须提供 script、scriptPath 或 skill 之一', 400)
    }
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
      let parent: ConversationSummary
      try {
        parent = this.host.getConversation(convId)
      } catch {
        throw new HelmxError('not_found', `会话 ${convId} 不存在，无法读取工作流脚本`, 404, {
          conversationId: convId,
        })
      }
      targetNodeId = parent.nodeId ?? 'local'
      targetCwd = parent.cwd
      parentProfileId = parent.profileId
    } else {
      if (request.nodeId !== undefined) {
        if (!isValidNodeId(request.nodeId)) {
          throw new HelmxError('validation_error', `nodeId 格式非法：${String(request.nodeId)}`, 400, {
            nodeId: request.nodeId,
          })
        }
        targetNodeId = request.nodeId
      }
      if (request.cwd !== undefined) {
        if (typeof request.cwd !== 'string' || request.cwd.trim() === '' || !isAbsoluteTargetPath(request.cwd)) {
          throw new HelmxError('validation_error', `cwd 必须是非空绝对路径（收到 ${String(request.cwd)}）`, 400, {
            cwd: request.cwd,
          })
        }
        targetCwd = request.cwd
      }
    }

    const restrictToCwd =
      request.scriptPath !== undefined
        ? await isProfileRestrictedToCwd(this.host, parentProfileId)
        : false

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

  // -------------------------------------------------------------------------
  // Query facade (zero-IO listRuns, lazy-detail getRun)
  // -------------------------------------------------------------------------

  listActiveRuns(): WorkflowRunSummary[] {
    return [...this.core.active.values()]
      .map((r) => this.core.liveSummaryOf(r))
      .sort((a, b) => b.createdAt - a.createdAt)
  }

  /** Zero-IO lookup of running background subagent specs & execution targets for a parent conversation. */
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

  /** Zero-IO lookup of a single RunHeader (active -> settling -> KV repository). */
  findRunHeader(runId: string): RunHeader | undefined {
    const active = this.core.active.get(runId)
    if (active !== undefined) return active.header
    const settling = this.core.settling.get(runId)
    if (settling !== undefined) return settling.header
    return this.repo.tryGetHeader(runId)
  }

  /** Zero-IO memory scan of all run headers (active runs overlaid with live node state). */
  listRuns(): WorkflowRunSummary[] {
    const headers = this.repo.listHeaders()
    const out: WorkflowRunSummary[] = []
    const seen = new Set<string>()
    for (const active of this.core.active.values()) {
      seen.add(active.runId)
      out.push(this.core.liveSummaryOf(active))
    }
    for (const header of headers) {
      if (seen.has(header.id)) continue
      seen.add(header.id)
      out.push(this.repo.summaryOfHeader(header))
    }
    out.sort((a, b) => b.createdAt - a.createdAt)
    return out
  }

  /** Full inspect summary: active memory first, otherwise RunHeader + lazy RunDetail. */
  getRun(runId: string): WorkflowRunSummary {
    const active = this.core.active.get(runId)
    if (active !== undefined) return this.core.liveSummaryOf(active)
    const header = this.repo.getHeader(runId)
    return this.repo.fullSummaryOf(header)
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

  /** Abort one run and its descendant subtree; NEVER marks the parent conversation as cancelling. */
  async abort(runId: string): Promise<void> {
    const activeRun = this.core.active.get(runId)
    if (activeRun === undefined) {
      this.repo.getHeader(runId) // 404 if absent; idempotent no-op for historical terminal runs.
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

  /**
   * Abort any active single-subagent run whose child conversation was directly aborted by a human
   * (e.g. clicking Stop in the subagent conversation drawer), skipping runs currently performing a
   * controlled same-runId in-place restart. Ensures any in-flight shell gate is also cancelled.
   */
  async abortSubagentRunByChildConversation(childConversationId: number): Promise<void> {
    if (this.core.closed || (this.core.isHostClosing() && this.core.isAutoRecoverOnRestart())) return
    const matchingRunIds: string[] = []
    for (const [runId, activeRun] of this.core.active) {
      if (activeRun.header.kind !== 'subagent') continue
      if (activeRun.restartingInPlace === true) continue
      if (activeRun.childConversations.has(childConversationId)) {
        matchingRunIds.push(runId)
      }
    }
    for (const runId of matchingRunIds) {
      await this.abort(runId).catch(() => {})
    }
  }

  /** Sync updated model/thinkingLevel onto a run's node snapshot (active in-memory or persisted terminal). */
  async syncNodeModel(
    runId: string,
    nodeId: string,
    spec: { model: string; thinkingLevel?: string },
  ): Promise<void> {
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

    const active = this.core.active.get(runId)
    if (active !== undefined) {
      let touched = false
      for (const node of active.nodesByIndex.values()) {
        if (node.id === nodeId) {
          applyPatch(node)
          touched = true
        }
      }
      if (active.header.nodes !== undefined) {
        for (const node of active.header.nodes) {
          if (node.id === nodeId) {
            applyPatch(node)
            touched = true
          }
        }
      }
      if (active.detail.nodes !== undefined) {
        for (const node of active.detail.nodes) {
          if (node.id === nodeId) {
            applyPatch(node)
            touched = true
          }
        }
      }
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
    if (header === undefined) return
    const nextHeader: RunHeader = {
      ...header,
      updatedAt: Date.now(),
      ...(header.nodes !== undefined
        ? {
            nodes: header.nodes.map((node) => {
              if (node.id !== nodeId) return node
              const copy = { ...node }
              applyPatch(copy)
              return copy
            }),
          }
        : {}),
    }
    const detail = await this.repo.readDetail(runId)
    if (detail !== undefined) {
      const nextDetail: RunDetail = {
        ...detail,
        ...(detail.nodes !== undefined
          ? {
              nodes: detail.nodes.map((node) => {
                if (node.id !== nodeId) return node
                const copy = { ...node }
                applyPatch(copy)
                return copy
              }),
            }
          : {}),
        ...(detail.subagentSpec !== undefined && header.kind === 'subagent'
          ? {
              subagentSpec: {
                ...detail.subagentSpec,
                ...(cleanModel !== '' ? { model: cleanModel } : {}),
                ...(cleanThinking !== undefined ? { effort: cleanThinking } : { effort: undefined }),
              },
            }
          : {}),
      }
      if (nextDetail.subagentSpec !== undefined && cleanThinking === undefined) {
        delete nextDetail.subagentSpec.effort
      }
      await this.repo.saveDetail(nextDetail)
    }
    this.repo.saveHeader(nextHeader)
    await this.repo.flush()
    this.core.emitEventSafe('workflow.updated', { run: this.getRun(runId) })
  }

  /** Abort only the current in-flight turn of an active subagent run and restart in place under the same runId. */
  async restartActiveSubagent(
    runId: string,
    options: InPlaceSubagentRestartOptions,
  ): Promise<InPlaceSubagentRestartResult> {
    const active = this.core.active.get(runId)
    if (active === undefined || active.header.kind !== 'subagent' || active.restartSubagent === undefined) {
      throw new HelmxError(
        'switch_model_run_not_running',
        `运行 ${runId} 当前不是可原地重启的运行中单子代理`,
        409,
        { runId },
      )
    }
    return active.restartSubagent(options)
  }

  /** Cascade-purge terminal runs owned by a deleted conversation (preserving live conversations' runs). */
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
  }

  async close(): Promise<void> {
    await this.core.drainActiveRuns('close')
  }

  prepareRecovery(): Promise<void> {
    return this.recovery.prepareRecovery()
  }

  init(): Promise<void> {
    return this.recovery.init()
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

    if (request.nodeId !== undefined && !isValidNodeId(request.nodeId)) {
      throw new HelmxError(
        'validation_error',
        `nodeId 格式非法：${String(request.nodeId)}`,
        400,
        { nodeId: request.nodeId },
      )
    }
    let normalizedCwd: string | undefined
    if (request.cwd !== undefined) {
      if (typeof request.cwd !== 'string' || request.cwd.trim() === '' || !isAbsoluteTargetPath(request.cwd)) {
        throw new HelmxError(
          'validation_error',
          `cwd 必须是非空绝对路径（收到 ${String(request.cwd)}）`,
          400,
          { cwd: request.cwd },
        )
      }
      normalizedCwd = request.cwd
    }
    let normalizedProfileId: string | undefined
    if (request.profileId !== undefined) {
      if (typeof request.profileId !== 'string' || request.profileId.trim() === '') {
        throw new HelmxError(
          'validation_error',
          `profileId 必须为非空字符串（收到 ${String(request.profileId)}）`,
          400,
          { profileId: request.profileId },
        )
      }
      normalizedProfileId = request.profileId.trim()
      if (this.host.hasProfile !== undefined && !(await this.host.hasProfile(normalizedProfileId))) {
        throw new HelmxError(
          'validation_error',
          `profileId 不存在：${normalizedProfileId}`,
          400,
          { profileId: normalizedProfileId },
        )
      }
    }

    const sources = [request.name, request.script, request.scriptPath, request.skill].filter((v) => v !== undefined)
    if (sources.length > 1) {
      throw new HelmxError(
        'validation_error',
        'exactly one of name, script, scriptPath, or skill must be provided (or omit all to reuse the old script with resumeFromRunId)',
        400,
        { provided: sources.length },
      )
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
          throw new HelmxError(
            'validation_error',
            '单子代理 resumeFromRunId 不允许指定 nodeId/cwd/profileId',
            400,
          )
        }
        return this.subagentDriver.resumeSubagentByRunId(replayHeader, replayDetail, request, {
          parentToolCallId,
          explicitLabel,
          notifyParentOnSettle: context?.notifyParentOnSettle,
          hasSources: sources.length > 0,
        })
      }
    }

    const conversationId = request.conversationId ?? replayHeader?.conversationId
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

    let effectiveNodeId = request.nodeId
    let effectiveCwd = normalizedCwd
    let effectiveProfileId = normalizedProfileId
    let carrierConversationId: number | undefined
    if (replayHeader !== undefined && replayHeader.kind === 'workflow' && replayHeader.conversationId === undefined) {
      if (effectiveNodeId !== undefined && effectiveNodeId !== replayHeader.nodeId) {
        throw new HelmxError(
          'validation_error',
          `独立工作流 ${replayHeader.id} 的 nodeId（${replayHeader.nodeId ?? '默认'}）与请求的 ${effectiveNodeId} 不一致`,
          400,
          { runId: replayHeader.id, recordedNodeId: replayHeader.nodeId, requestedNodeId: effectiveNodeId },
        )
      }
      if (effectiveCwd !== undefined && effectiveCwd !== replayHeader.cwd) {
        throw new HelmxError(
          'validation_error',
          `独立工作流 ${replayHeader.id} 的 cwd（${replayHeader.cwd ?? '默认'}）与请求的 ${effectiveCwd} 不一致`,
          400,
          { runId: replayHeader.id, recordedCwd: replayHeader.cwd, requestedCwd: effectiveCwd },
        )
      }
      if (effectiveProfileId !== undefined && effectiveProfileId !== replayHeader.profileId) {
        throw new HelmxError(
          'validation_error',
          `独立工作流 ${replayHeader.id} 的 profileId（${replayHeader.profileId ?? '默认'}）与请求的 ${effectiveProfileId} 不一致`,
          400,
          { runId: replayHeader.id, recordedProfileId: replayHeader.profileId, requestedProfileId: effectiveProfileId },
        )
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

    let parent: ConversationSummary | undefined
    if (conversationId !== undefined) {
      try {
        parent = this.host.getConversation(conversationId)
      } catch {
        throw new HelmxError('not_found', `会话 ${conversationId} 不存在，无法在其下运行工作流`, 404, { conversationId })
      }
    }

    let script = ''
    let scriptPath: string | undefined
    let savedName: string | undefined
    let skillSource: WorkflowSkillRef | undefined
    let replayEntries: readonly WorkflowJournalEntry[] = []
    let resumeJournalIoErrors: string[] | undefined

    const sourceNodeId = parent !== undefined ? (parent.nodeId ?? 'local') : (effectiveNodeId ?? 'local')
    const sourceCwd = parent !== undefined ? parent.cwd : effectiveCwd
    const sourceProfileId = parent === undefined ? effectiveProfileId : undefined

    if (request.script !== undefined) {
      if (typeof request.script !== 'string') {
        throw new HelmxError('validation_error', 'script 必须为字符串', 400)
      }
      script = request.script
    } else if (request.name !== undefined) {
      savedName = request.name
      scriptPath = this.library.resolveSavedName(request.name)
      script = this.library.readScriptFile(scriptPath)
    } else if (request.scriptPath !== undefined) {
      const restrictProfileId = parent !== undefined ? parent.profileId : effectiveProfileId
      const restrictToCwd = await isProfileRestrictedToCwd(this.host, restrictProfileId)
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
      throw new HelmxError('validation_error', '必须提供 name、script、scriptPath 或 skill 之一', 400)
    }

    if (replayHeader !== undefined && replayDetail !== undefined) {
      const verdict = inspectRunResumability(replayHeader, replayDetail, this.core.resumabilityContext(), {
        mode: 'explicit_resume',
        hasExplicitScriptOverride: sources.length > 0,
      })
      if (!verdict.resumable) {
        const status = verdict.code === 'validation_error' ? 400 : 409
        throw new HelmxError(verdict.code, verdict.reason, status, {
          priorRunId: replayHeader.id,
          ...(verdict.journal?.readFailed ?? {}),
        })
      }
      if (verdict.kind === 'workflow') {
        if (sources.length === 0 && verdict.script !== undefined) {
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

    let args =
      request.args !== undefined
        ? normalizeWorkflowArgs(request.args)
        : replayDetail?.args !== undefined
          ? replayDetail.args
          : undefined

    const meta = this.library.peekMeta(script)
    if (meta?.inputSchema !== undefined) {
      const checked = validateWorkflowInputArgs(meta.inputSchema, args)
      if (!checked.ok) {
        throw new HelmxError('validation_error', checked.message, 400, { workflow: meta.name })
      }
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

    const header: DslWorkflowRunHeader = {
      id: runId,
      kind: 'workflow',
      name: explicitLabel ?? meta?.name ?? replayHeader?.name ?? skillDisplayName ?? (scriptBase || runId),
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
      ...(skillSource !== undefined ? { skillSource } : {}),
      ...(replayHeader !== undefined ? { replayedFrom: replayHeader.id } : {}),
    }
    const detail: RunDetail = {
      id: runId,
      ...(savedName === undefined ? { script } : {}),
      ...(args !== undefined ? { args: redactJsonValue(args, this.redact) } : {}),
    }

    if (replayHeader !== undefined) this.core.resumingLocks.add(replayHeader.id)
    try {
      this.core.assertNotClosed()
      if (conversationId !== undefined) this.cancellation.assertNotCancelling(conversationId)
      if (carrierConversationId !== undefined) this.cancellation.assertNotCancelling(carrierConversationId)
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
      this.core.emitEventSafe('workflow.updated', { run: this.core.liveSummaryOf(run) })
      this.dslDriver.driveWorkflowRun(run, parent, writer, {
        script,
        args,
        replayEntries,
        inPlaceResume: false,
        retryFailedCalls: replayHeader?.status === 'failed',
        resumeJournalIoErrors,
      })
      return this.core.liveSummaryOf(run)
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
