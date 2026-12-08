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
import {
  assertResumeConversationMatch,
  RunCoordinatorCore,
  type RunRuntimeCaps,
} from './active-runs.js'
import { CancellationTracker } from './cancellation.js'
import { DslRunDriver } from './dsl-driver.js'
import { WorkflowLibrary } from './library-store.js'
import { NodeScriptRunDriver } from './node-script-driver.js'
import { PresetStore } from './preset-store.js'
import { StartupRecoveryCoordinator } from './recovery.js'
import { inspectRunResumability } from './resumability.js'
import {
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
  private readonly presets: PresetStore
  private readonly cancellation: CancellationTracker
  private readonly core: RunCoordinatorCore
  private readonly dslDriver: DslRunDriver
  private readonly nodeScriptDriver: NodeScriptRunDriver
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
    this.nodeScriptDriver = new NodeScriptRunDriver(this.core)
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
  // Preset facade (server-side persisted launch configurations)
  // -------------------------------------------------------------------------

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
    let workflowName = request.workflowName
    let nodeId = request.nodeId
    let cwd = request.cwd
    let profileId = request.profileId
    let args = request.args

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
      if (nodeId === undefined && header.nodeId !== undefined) nodeId = header.nodeId
      if (cwd === undefined && header.cwd !== undefined) cwd = header.cwd
      if (profileId === undefined && header.profileId !== undefined) profileId = header.profileId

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
          throw new HelmxError(
            'validation_error',
            `运行 ${header.id} 的参数不是 JSON 对象，无法直接存为预设`,
            400,
            { runId: header.id },
          )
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
    if (active !== undefined) {
      const summary = this.core.liveSummaryOf(active)
      const argsRedacted = active.detail.argsRedacted === true || containsRedactedMarker(active.detail.args)
      return {
        ...summary,
        ...(active.detail.args !== undefined ? { args: active.detail.args } : {}),
        ...(argsRedacted ? { argsRedacted: true } : {}),
      }
    }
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
    const detail = this.repo.loadDetail(header)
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
    await this.presets.flush()
  }

  async close(): Promise<void> {
    await this.core.drainActiveRuns('close')
    await this.presets.flush()
  }

  prepareRecovery(): Promise<void> {
    return this.recovery.prepareRecovery()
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

    const explicitSources = [request.name, request.script, request.scriptPath, request.skill].filter((v) => v !== undefined)
    const specialModes = [
      request.resumeFromRunId !== undefined ? 'resumeFromRunId' : undefined,
      request.rerunFromRunId !== undefined ? 'rerunFromRunId' : undefined,
      request.preset !== undefined ? 'preset' : undefined,
    ].filter((v): v is string => v !== undefined)

    if (specialModes.length > 1) {
      throw new HelmxError(
        'validation_error',
        `preset、rerunFromRunId 与 resumeFromRunId 互斥（同时提供了 ${specialModes.join(' / ')}）`,
        400,
        { modes: specialModes },
      )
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

    const sources = explicitSources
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
      if (effectiveProfileId !== undefined && this.host.hasProfile !== undefined && !(await this.host.hasProfile(effectiveProfileId))) {
        throw new HelmxError('validation_error', `预设关联的 profileId 不存在：${effectiveProfileId}`, 400, {
          presetId: resolvedPreset.id,
          profileId: effectiveProfileId,
        })
      }
      if (
        effectiveNodeId !== undefined &&
        effectiveNodeId !== 'local' &&
        this.host.isNodeOnline !== undefined &&
        !this.host.isNodeOnline(effectiveNodeId)
      ) {
        throw new HelmxError(
          'node_offline',
          `目标节点 ${effectiveNodeId} 当前离线，无法运行预设 "${resolvedPreset.name}"`,
          409,
          { nodeId: effectiveNodeId, presetId: resolvedPreset.id },
        )
      }
    } else if (rerunHeader !== undefined && conversationId === undefined) {
      effectiveNodeId = effectiveNodeId ?? rerunHeader.nodeId
      effectiveCwd = effectiveCwd ?? rerunHeader.cwd
      effectiveProfileId = effectiveProfileId ?? rerunHeader.profileId
      if (effectiveProfileId !== undefined && this.host.hasProfile !== undefined && !(await this.host.hasProfile(effectiveProfileId))) {
        throw new HelmxError('validation_error', `源运行关联的 profileId 不存在：${effectiveProfileId}`, 400, {
          runId: rerunHeader.id,
          profileId: effectiveProfileId,
        })
      }
    } else if (replayHeader !== undefined && replayHeader.kind === 'workflow' && replayHeader.conversationId === undefined) {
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
        throw new HelmxError(
          'workflow_script_missing',
          `运行 ${rerunHeader.id} 缺少可重跑的脚本定义快照`,
          409,
          { runId: rerunHeader.id },
        )
      }
    } else if (request.script !== undefined) {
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
      throw new HelmxError('validation_error', '必须提供 name、script、scriptPath、skill、preset 或 rerunFromRunId 之一', 400)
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

    let args: unknown
    if (resolvedPreset !== undefined) {
      if (request.args !== undefined) {
        const overrideArgs = normalizeWorkflowArgs(request.args)
        if (
          resolvedPreset.args !== undefined &&
          overrideArgs !== null &&
          typeof overrideArgs === 'object' &&
          !Array.isArray(overrideArgs)
        ) {
          args = { ...resolvedPreset.args, ...(overrideArgs as Record<string, unknown>) }
        } else {
          args = overrideArgs
        }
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
      if (
        sourceNodeId !== 'local' &&
        this.host.isNodeOnline !== undefined &&
        !this.host.isNodeOnline(sourceNodeId)
      ) {
        throw new HelmxError(
          'node_offline',
          `目标节点 ${sourceNodeId} 当前离线，无法执行节点脚本 "${meta.name}"`,
          409,
          { nodeId: sourceNodeId },
        )
      }
    }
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
        this.nodeScriptDriver.driveNodeScriptRun(run, parent, {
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
