/**
 * runs/recovery.ts — Failure classification, single authoritative resumability evaluator,
 * two-phase safe StartupRecovery (prepare -> init -> reconcile), and settlement outbox flushing.
 */
import { HelmxError, errorMessageOf } from '@helmx/protocol'
import { isWorkflowNonResumableCode, type WorkflowNodeState, type WorkflowSkillRef } from '../../contracts.js'
import {
  journalCoordKey,
  readJournal,
  settleInflightNodes,
  WorkflowMetaError,
  WorkflowRuntimeError,
  type JournalReadResult,
  type WorkflowJournalEntry,
} from '../dsl/index.js'
import type { DslRunDriver } from './dsl-driver.js'
import { writeRedactedStderr, type RunCoordinatorCore } from './run-coordinator.js'
import { childIdsOfHeader } from './run-repository.js'
import type { SubagentRunDriver } from './subagent-driver.js'
import type { DslWorkflowRunHeader, PersistedSubagentSpec, RunDetail, RunHeader, SubagentRunHeader } from './types.js'

export const MAX_CRASH_RECOVERIES = 3

export const NON_RETRYABLE_ERROR_CODES: ReadonlySet<string> = new Set([
  'workflow_action_uncertain',
  'journal_read_failed',
  'validation_error',
  'syntax_error',
  'crash_recovery_limit',
  'missing_subagent_spec',
  'missing_execution_handle',
  'missing_script_source',
])

export function classifyRunFailureCode(
  cause: unknown,
  errorText?: string,
  fallbackCode = 'workflow_failed',
): string {
  if (cause instanceof HelmxError && cause.code !== '') return cause.code
  if (cause instanceof WorkflowMetaError) return 'validation_error'
  if (cause instanceof WorkflowRuntimeError) {
    return cause.message.toLowerCase().includes('workflow script has a syntax error')
      ? 'syntax_error'
      : 'validation_error'
  }
  if (errorText !== undefined) {
    const bracketed = /^\[([a-z][a-z0-9_]*)\]/i.exec(errorText.trim())
    const bracketCode = bracketed?.[1]
    if (bracketCode !== undefined) return bracketCode.toLowerCase()
    const lower = errorText.toLowerCase()
    if (lower.includes('workflow_action_uncertain')) return 'workflow_action_uncertain'
    if (lower.includes('journal_read_failed')) return 'journal_read_failed'
    if (lower.includes('workflow script has a syntax error')) return 'syntax_error'
  }
  return fallbackCode
}

export interface ResumabilityContext {
  getTakenOverBy?(runId: string): string | undefined
  readScriptFile?(scriptPath: string): string
  getHeader?(runId: string): RunHeader | undefined
}

export interface InspectResumabilityOptions {
  mode?: 'terminal' | 'startup_in_place' | 'explicit_resume'
  hasExplicitScriptOverride?: boolean
}

export type RunResumabilityVerdict =
  | {
      resumable: true
      kind: 'workflow'
      script?: string
      scriptPath?: string
      savedName?: string
      skillSource?: WorkflowSkillRef
      journal: JournalReadResult
      inheritedEntries?: ReadonlySet<WorkflowJournalEntry>
    }
  | {
      resumable: true
      kind: 'subagent'
      spec: PersistedSubagentSpec
      resumeRef?: string
    }
  | {
      resumable: false
      code: string
      reason: string
      journal?: JournalReadResult
    }

function resolvePersistedScript(
  header: Extract<RunHeader, { kind: 'workflow' }>,
  detail: RunDetail,
  ctx: ResumabilityContext,
):
  | { ok: true; script: string; scriptPath?: string; savedName?: string; skillSource?: WorkflowSkillRef }
  | { ok: false } {
  const metaFields = {
    ...(header.scriptPath !== undefined ? { scriptPath: header.scriptPath } : {}),
    ...(header.savedName !== undefined ? { savedName: header.savedName } : {}),
    ...(header.skillSource !== undefined ? { skillSource: header.skillSource } : {}),
  }
  if (detail.script !== undefined) return { ok: true, script: detail.script, ...metaFields }
  if (header.scriptPath !== undefined) {
    if (ctx.readScriptFile === undefined) return { ok: true, script: '', ...metaFields }
    try {
      return { ok: true, script: ctx.readScriptFile(header.scriptPath), ...metaFields }
    } catch {
      return { ok: false }
    }
  }
  return { ok: false }
}

function inspectJournalHealth(
  runId: string,
  journalPath: string,
): { ok: true; journal: JournalReadResult } | { ok: false; code: string; reason: string; journal: JournalReadResult } {
  const journal = readJournal(journalPath)
  if (journal.missing === true) {
    return {
      ok: false,
      code: 'journal_read_failed',
      reason: `[journal_read_failed] 工作流 ${runId} 账本文件缺失（ENOENT）：${journalPath}，拒绝空账本盲重跑`,
      journal,
    }
  }
  if (journal.readFailed !== undefined) {
    return {
      ok: false,
      code: 'journal_read_failed',
      reason: `[journal_read_failed] 工作流 ${runId} 账本不可读（${journal.readFailed.code}）：${journal.readFailed.message}`,
      journal,
    }
  }
  if (journal.actionUncertain) {
    const why =
      journal.failedActions > 0
        ? '存在失败（ok:false）的动作终态行'
        : '账本存在已开始但未确认完成或无法判定的动作调用'
    return {
      ok: false,
      code: 'workflow_action_uncertain',
      reason:
        `[workflow_action_uncertain] 工作流 ${runId} 的${why}（failedActions=${journal.failedActions}），无法安全恢复；` +
        '请人工确认该动作副作用后，从其 journal 中移除对应 action 行或放弃 resume',
      journal,
    }
  }
  return { ok: true, journal }
}

type TerminalJournalEntry = Extract<WorkflowJournalEntry, { type: 'agent' | 'action' | 'sleep' }>

function entryCoordKey(entry: WorkflowJournalEntry): string {
  const attempt = entry.type === 'agent' || entry.type === 'agent_started' ? (entry.attempt ?? 1) : 1
  return journalCoordKey(entry, attempt)
}

function isAncestorDiverged(scopePath: string, divergedAtByScope: ReadonlyMap<string, number>): boolean {
  let slash = scopePath.lastIndexOf('/')
  while (slash > 0) {
    const parent = scopePath.slice(0, slash)
    if (divergedAtByScope.has(parent)) return true
    slash = parent.lastIndexOf('/')
  }
  return false
}

function mergeInheritedJournalEntries(
  currentEntries: readonly WorkflowJournalEntry[],
  priorEntries: readonly WorkflowJournalEntry[],
): { entries: WorkflowJournalEntry[]; inheritedEntries: ReadonlySet<WorkflowJournalEntry> } {
  const priorByCoord = new Map<string, TerminalJournalEntry>()
  for (const entry of priorEntries) {
    if (entry.type === 'agent' || entry.type === 'action' || entry.type === 'sleep') {
      priorByCoord.set(entryCoordKey(entry), entry)
    }
  }

  const currentCoords = new Set<string>()
  const divergedAtByScope = new Map<string, number>()
  for (const ce of currentEntries) {
    const coord = entryCoordKey(ce)
    currentCoords.add(coord)
    const pe = priorByCoord.get(coord)
    const diverges =
      pe === undefined
        ? true
        : ce.type === 'action' || ce.type === 'action_started'
          ? pe.type !== 'action' || ce.key !== pe.key || !pe.ok
          : ce.type === 'sleep' || ce.type === 'sleep_started'
            ? pe.type !== 'sleep' || ce.key !== pe.key
            : pe.type !== 'agent' ||
              ce.key !== pe.key ||
              (ce.type === 'agent_started' && !pe.ok) ||
              (ce.type === 'agent' && ce.ok !== pe.ok)
    if (diverges) {
      const prevMin = divergedAtByScope.get(ce.scopePath) ?? Infinity
      if (ce.scopeCallIndex < prevMin) divergedAtByScope.set(ce.scopePath, ce.scopeCallIndex)
    }
  }

  const inheritedEntries = new Set<WorkflowJournalEntry>()
  const merged: WorkflowJournalEntry[] = [...currentEntries]
  for (const [coord, pe] of priorByCoord) {
    if (currentCoords.has(coord)) continue
    if (pe.scopeCallIndex >= (divergedAtByScope.get(pe.scopePath) ?? Infinity)) continue
    if (isAncestorDiverged(pe.scopePath, divergedAtByScope)) continue
    inheritedEntries.add(pe)
    merged.push(pe)
  }
  return { entries: merged, inheritedEntries }
}

function resolveMergedWorkflowJournal(
  header: Extract<RunHeader, { kind: 'workflow' }>,
  ctx: ResumabilityContext,
  visited = new Set<string>([header.id]),
):
  | { ok: true; journal: JournalReadResult; inheritedEntries: ReadonlySet<WorkflowJournalEntry> }
  | { ok: false; code: string; reason: string; journal: JournalReadResult } {
  const health = inspectJournalHealth(header.id, header.journalPath)
  if (!health.ok) return health
  if (header.replayedFrom === undefined || header.status === 'completed' || ctx.getHeader === undefined) {
    return { ok: true, journal: health.journal, inheritedEntries: new Set() }
  }
  if (visited.has(header.replayedFrom)) {
    return {
      ok: false,
      code: 'journal_read_failed',
      reason: `[journal_read_failed] 工作流 ${header.id} 的 replayedFrom 链存在循环（${header.replayedFrom}）`,
      journal: health.journal,
    }
  }
  const prior = ctx.getHeader(header.replayedFrom)
  if (prior === undefined || prior.kind !== 'workflow') {
    return {
      ok: false,
      code: 'journal_read_failed',
      reason: `[journal_read_failed] 工作流 ${header.id} 的前驱运行 ${header.replayedFrom} 不存在或类型不匹配，无法安全合成前序账本`,
      journal: health.journal,
    }
  }
  const nextVisited = new Set(visited)
  nextVisited.add(prior.id)
  const priorResolved = resolveMergedWorkflowJournal(prior, ctx, nextVisited)
  if (!priorResolved.ok) return priorResolved
  const merged = mergeInheritedJournalEntries(health.journal.entries, priorResolved.journal.entries)
  return {
    ok: true,
    journal: {
      ...health.journal,
      entries: merged.entries,
      ioErrors: health.journal.ioErrors + priorResolved.journal.ioErrors,
    },
    inheritedEntries: merged.inheritedEntries,
  }
}

function workflowResumableVerdict(
  header: Extract<RunHeader, { kind: 'workflow' }>,
  scriptRes: { script?: string; scriptPath?: string; savedName?: string; skillSource?: WorkflowSkillRef },
  ctx: ResumabilityContext,
): RunResumabilityVerdict {
  const j = resolveMergedWorkflowJournal(header, ctx)
  if (!j.ok) return { resumable: false, code: j.code, reason: j.reason, journal: j.journal }
  return {
    resumable: true,
    kind: 'workflow',
    ...(scriptRes.script !== undefined ? { script: scriptRes.script } : {}),
    ...(scriptRes.scriptPath !== undefined ? { scriptPath: scriptRes.scriptPath } : {}),
    ...(scriptRes.savedName !== undefined ? { savedName: scriptRes.savedName } : {}),
    ...(scriptRes.skillSource !== undefined ? { skillSource: scriptRes.skillSource } : {}),
    journal: j.journal,
    ...(j.inheritedEntries.size > 0 ? { inheritedEntries: j.inheritedEntries } : {}),
  }
}

/**
 * Identifies an interrupted subagent run backed by an external runtime (no durable native `conversationId`):
 * its external process terminated on Hub restart and may already have mutated files on disk, so automatic
 * in-place re-execution of the original non-idempotent prompt (or allocating a second worktree) is forbidden.
 */
export function isExternalSubagentWithoutConversation(header: SubagentRunHeader, detail: RunDetail): boolean {
  const exec = header.execution ?? detail.subagentMeta?.execution
  if (exec?.conversationId !== undefined) return false
  if (exec?.executionId !== undefined) return true
  const agentType = header.agentType ?? detail.subagentSpec?.agentType
  return agentType !== undefined && agentType.includes(':')
}

/** Single authoritative resumability evaluator across startup recovery, explicit resume, and summary badges. */
export function inspectRunResumability(
  header: RunHeader,
  detail: RunDetail,
  ctx: ResumabilityContext = {},
  options: InspectResumabilityOptions = {},
): RunResumabilityVerdict {
  const mode = options.mode ?? 'terminal'

  if (header.kind === 'workflow' && header.runtime === 'node') {
    return {
      resumable: false,
      code: 'missing_execution_handle',
      reason: '目标节点原生脚本为单进程执行，不支持断点续跑，请使用重跑（rerunFromRunId）重新执行',
    }
  }

  if (mode === 'startup_in_place') {
    const projectedCrashes = header.phase === 'suspended' ? (header.crashRecoveries ?? 0) : (header.crashRecoveries ?? 0) + 1
    if (projectedCrashes > MAX_CRASH_RECOVERIES) {
      return {
        resumable: false,
        code: 'crash_recovery_limit',
        reason: `[crash_recovery_limit] 连续异常崩溃恢复超过上限（${MAX_CRASH_RECOVERIES} 次），已触发熔断中止恢复`,
      }
    }
    if (header.kind === 'subagent') {
      if (detail.subagentSpec === undefined) {
        return {
          resumable: false,
          code: 'missing_subagent_spec',
          reason: 'subagent run interrupted by process restart（缺少持久化启动规格 subagentSpec，无法自动恢复）',
        }
      }
      if (isExternalSubagentWithoutConversation(header, detail)) {
        const exec = header.execution ?? detail.subagentMeta?.execution
        if (exec?.executionId !== undefined) {
          return {
            resumable: false,
            code: 'interrupted',
            reason:
              `外部运行时子代理因进程重启中断（executionId: ${exec.executionId}，已保留原执行句柄与工作树现场，禁止静默重跑非幂等任务；请检视改动后按需显式调用 resume 或 resumeFromRunId 续接）`,
          }
        }
        return {
          resumable: false,
          code: 'missing_execution_handle',
          reason:
            '外部运行时子代理因进程重启中断（尚未记录 executionId 执行句柄，禁止静默重跑非幂等任务）',
        }
      }
      return { resumable: true, kind: 'subagent', spec: detail.subagentSpec }
    }
    const scriptRes = resolvePersistedScript(header, detail, ctx)
    if (!scriptRes.ok) {
      return {
        resumable: false,
        code: 'missing_script_source',
        reason: 'run interrupted by process restart（未持久化脚本源，无法原位续跑）',
      }
    }
    return workflowResumableVerdict(header, scriptRes, ctx)
  }

  if (mode === 'explicit_resume') {
    if (header.kind === 'subagent') {
      if (header.status !== 'failed' && header.status !== 'aborted') {
        return {
          resumable: false,
          code: 'validation_error',
          reason: `后台子代理 ${header.id} 当前状态为 ${header.status}，仅 failed/aborted 状态支持 resumeFromRunId 续接`,
        }
      }
      const exec = header.execution ?? detail.subagentMeta?.execution
      const resumeRef = exec?.executionId ?? (exec?.conversationId !== undefined ? String(exec.conversationId) : undefined)
      if (detail.subagentSpec === undefined || resumeRef === undefined) {
        return {
          resumable: false,
          code: 'validation_error',
          reason: `后台子代理 ${header.id} 缺少可续接执行句柄或持久化规格（无法执行 resumeFromRunId）`,
        }
      }
      return { resumable: true, kind: 'subagent', spec: detail.subagentSpec, resumeRef }
    }

    let scriptInfo: { script?: string; scriptPath?: string; savedName?: string; skillSource?: WorkflowSkillRef } = {}
    if (!options.hasExplicitScriptOverride) {
      const scriptRes = resolvePersistedScript(header, detail, ctx)
      if (!scriptRes.ok) {
        return {
          resumable: false,
          code: 'validation_error',
          reason: `工作流 ${header.id} 未持久化脚本源，无法 resume；请显式提供 script/scriptPath/skill`,
        }
      }
      scriptInfo = scriptRes
    }
    return workflowResumableVerdict(header, scriptInfo, ctx)
  }

  if (header.status !== 'failed' && header.status !== 'aborted') {
    return { resumable: false, code: 'not_resumable_status', reason: `状态为 ${header.status}（仅 failed/aborted 支持续跑）` }
  }
  if (header.status === 'failed' && header.errorCode !== undefined && NON_RETRYABLE_ERROR_CODES.has(header.errorCode)) {
    return { resumable: false, code: header.errorCode, reason: `不可自动恢复错误：${header.error ?? header.errorCode}` }
  }
  const takenOverBy = ctx.getTakenOverBy?.(header.id)
  if (takenOverBy !== undefined) {
    return { resumable: false, code: 'already_resumed', reason: `已被 ${takenOverBy} 接管续跑` }
  }

  if (header.kind === 'subagent') {
    if (detail.subagentSpec === undefined) {
      return { resumable: false, code: 'missing_subagent_spec', reason: '缺少持久化规格 subagentSpec' }
    }
    const exec = header.execution ?? detail.subagentMeta?.execution
    if (exec?.conversationId === undefined && exec?.executionId === undefined) {
      return { resumable: false, code: 'missing_execution_handle', reason: '子会话尚未建立，无可执行续接句柄' }
    }
    return { resumable: true, kind: 'subagent', spec: detail.subagentSpec }
  }

  const scriptRes = resolvePersistedScript(header, detail, ctx)
  if (!scriptRes.ok) return { resumable: false, code: 'missing_script_source', reason: '未持久化脚本源' }
  return workflowResumableVerdict(header, scriptRes, ctx)
}

/**
 * Evaluates and writes authoritative `resumable` and `nonResumableCode` onto a settled RunHeader.
 * Non-interrupted (`running` / `completed`) headers have both fields cleared.
 */
export function applyTerminalResumability(header: RunHeader, detail: RunDetail, ctx: ResumabilityContext): void {
  if (header.status !== 'failed' && header.status !== 'aborted') {
    delete header.resumable
    delete header.nonResumableCode
    return
  }
  const verdict = inspectRunResumability(header, detail, ctx, { mode: 'terminal' })
  header.resumable = verdict.resumable
  if (!verdict.resumable && isWorkflowNonResumableCode(verdict.code)) header.nonResumableCode = verdict.code
  else delete header.nonResumableCode
}

type RecoveryPlanItem =
  | { kind: 'cleanup_only'; header: RunHeader; childIds: number[] }
  | { kind: 'fail_and_abort'; header: RunHeader; detail: RunDetail; code: string; reason: string; childIds: number[] }
  | { kind: 'reattach_subagent'; header: SubagentRunHeader; detail: RunDetail }
  | {
      kind: 'reattach_workflow'
      header: DslWorkflowRunHeader
      detail: RunDetail
      script: string
      journal: JournalReadResult
      inheritedEntries?: ReadonlySet<WorkflowJournalEntry>
    }

export class StartupRecoveryCoordinator {
  private recoveryPrepared = false
  private recovered = false
  private initPromise?: Promise<void>
  private plannedItems: RecoveryPlanItem[] = []
  private readonly preparedChildIds = new Set<number>()
  private readonly pendingSettlementChildIds = new Set<number>()
  private pendingOutboxNotifies: Array<() => Promise<void>> = []

  constructor(
    private readonly core: RunCoordinatorCore,
    private readonly dslDriver: DslRunDriver,
    private readonly subagentDriver: SubagentRunDriver,
    private readonly options: { deferReconcile: boolean; releaseRuntimeReady: () => void },
  ) {}

  /** Phase 1 (global prepare barrier, before harness.resume): compute plan once and lay durable abort markers. */
  async prepareRecovery(): Promise<void> {
    if (this.recoveryPrepared) return
    const { host, repo } = this.core.deps
    const autoRecover = this.core.isAutoRecoverOnRestart()
    const plan: RecoveryPlanItem[] = []
    const abortChildIds = new Set<number>()

    const addFail = (header: RunHeader, detail: RunDetail, code: string, reason: string, childIds: number[]): void => {
      for (const id of childIds) abortChildIds.add(id)
      plan.push({ kind: 'fail_and_abort', header, detail, code, reason, childIds })
    }

    for (const header of repo.listHeaders()) {
      if (header.phase === 'settled') continue
      const childIds = childIdsOfHeader(header)
      if (header.phase === 'cleanup_pending') {
        for (const id of childIds) abortChildIds.add(id)
        plan.push({ kind: 'cleanup_only', header, childIds })
        continue
      }
      const detail = repo.loadDetail(header)
      if (!autoRecover) {
        const subagentExec = header.kind === 'subagent' ? (header.execution ?? detail.subagentMeta?.execution) : undefined
        const reason =
          header.kind === 'subagent'
            ? subagentExec?.conversationId === undefined && subagentExec?.executionId !== undefined
              ? `subagent run interrupted by process restart（可凭 executionId ${subagentExec.executionId} 通过 resume 或 resumeFromRunId 续接）`
              : 'subagent run interrupted by process restart（可凭 conversationId 通过 resume 续接）'
            : `run interrupted by process restart（账本完好，可经 resumeFromRunId 恢复）：${header.error ?? ''}`.trim()
        addFail(header, detail, 'interrupted', reason, childIds)
        continue
      }

      const verdict = inspectRunResumability(header, detail, this.core.resumabilityContext(), { mode: 'startup_in_place' })
      if (!verdict.resumable) {
        addFail(header, detail, verdict.code, verdict.reason, childIds)
        continue
      }

      const parentCheckId =
        header.kind === 'subagent' ? header.conversationId : (header.conversationId ?? header.carrierConversationId)
      if (parentCheckId !== undefined) {
        try {
          host.getConversation(parentCheckId)
        } catch (error) {
          const kindLabel = header.kind === 'subagent' ? 'subagent' : '工作流'
          const code = error instanceof HelmxError && error.code !== '' ? error.code : 'parent_conversation_unavailable'
          addFail(
            header,
            detail,
            code,
            `${kindLabel} 所属${header.conversationId === undefined ? '载体' : '父'}会话 ${parentCheckId} 不可用，无法恢复：${errorMessageOf(error)}`,
            childIds,
          )
          continue
        }
      }

      if (header.kind === 'subagent') {
        plan.push({ kind: 'reattach_subagent', header, detail })
      } else if (verdict.kind === 'workflow' && verdict.script !== undefined) {
        plan.push({
          kind: 'reattach_workflow',
          header,
          detail,
          script: verdict.script,
          journal: verdict.journal,
          ...(verdict.inheritedEntries !== undefined ? { inheritedEntries: verdict.inheritedEntries } : {}),
        })
      } else {
        addFail(header, detail, 'missing_script_source', 'run interrupted by process restart（未持久化脚本源，无法原位续跑）', childIds)
      }
    }

    for (const id of abortChildIds) {
      try {
        await host.abortConversationGuarded(id)
      } catch (error) {
        if (error instanceof HelmxError && (error.code === 'not_found' || error.code === 'ownership_conflict')) {
          process.stderr.write(`workflow prepareRecovery: skip conversation ${id} (${error.code})\n`)
          continue
        }
        throw error
      }
    }
    for (const id of abortChildIds) this.preparedChildIds.add(id)
    this.plannedItems = plan
    this.recoveryPrepared = true
  }

  /** Read-only declaration of remote nodes required by upcoming `reattach_subagent` / `reattach_workflow` recovery. */
  collectRecoveryNodeIds(): Set<string> {
    const { host } = this.core.deps
    const nodeIds = new Set<string>()
    const addRemote = (nodeId: string | undefined): void => {
      if (typeof nodeId === 'string' && nodeId !== '' && nodeId !== 'local') {
        nodeIds.add(nodeId)
      }
    }
    const addConversationNode = (conversationId: number | undefined): void => {
      if (conversationId === undefined) return
      try {
        addRemote(host.getConversation(conversationId).nodeId)
      } catch (err) {
        if (err instanceof HelmxError && (err.code === 'not_found' || err.status === 404)) return
        throw err
      }
    }
    for (const item of this.plannedItems) {
      if (item.kind !== 'reattach_subagent' && item.kind !== 'reattach_workflow') continue
      const { header, detail } = item
      addConversationNode(header.conversationId)
      if (header.kind === 'workflow') {
        addConversationNode(header.carrierConversationId)
        addRemote(header.nodeId)
      } else {
        addRemote(header.execution?.nodeId)
        addRemote(detail.subagentMeta?.execution?.nodeId)
        addRemote(detail.subagentSpec?.nodeId)
        addConversationNode(detail.subagentMeta?.execution?.conversationId)
      }
      for (const childId of childIdsOfHeader(header)) {
        addConversationNode(childId)
      }
      for (const node of header.nodes ?? []) {
        addRemote(node.nodeId)
      }
      for (const node of detail.nodes ?? []) {
        addRemote(node.nodeId)
        addConversationNode(node.conversationId)
      }
      if (item.kind === 'reattach_workflow') {
        for (const entry of item.journal.entries) {
          if (entry.type === 'agent_started') {
            addRemote(entry.execution.nodeId)
            addConversationNode(entry.execution.conversationId)
          }
        }
      }
    }
    return nodeIds
  }

  /** Phase 2 (service.start, before harness.resume): fail unrecoverable items, register ActiveRuns & pre-reattach native children. */
  async init(): Promise<void> {
    if (this.recovered) return
    if (this.initPromise !== undefined) return this.initPromise
    this.initPromise = (async () => {
      const { repo, redact } = this.core.deps
      const maybeQueueOutbox = (header: RunHeader, loadDetail: () => RunDetail): void => {
        if (header.conversationId !== undefined && header.notifyParentOnSettle === true && header.notifiedAt === undefined) {
          this.queueOutboxNotify(header, loadDetail())
        }
      }
      try {
        await this.prepareRecovery()
        const reattachHorizons: Promise<void>[] = []
        let changed = false

        for (const header of repo.listHeaders()) {
          if (header.phase === 'settled') maybeQueueOutbox(header, () => repo.loadDetail(header))
        }

        for (const item of this.plannedItems) {
          if (item.kind === 'cleanup_only') {
            for (const id of item.childIds) this.pendingSettlementChildIds.add(id)
            item.header.phase = 'settled'
            item.header.updatedAt = Date.now()
            repo.saveHeader(item.header)
            maybeQueueOutbox(item.header, () => repo.loadDetail(item.header))
            changed = true
            continue
          }

          if (item.kind === 'fail_and_abort') {
            for (const id of item.childIds) this.pendingSettlementChildIds.add(id)
            const now = Date.now()
            item.header.status = 'failed'
            item.header.phase = 'settled'
            item.header.updatedAt = now
            if (item.header.settledAt === undefined) item.header.settledAt = now
            item.header.errorCode = item.code
            item.header.error = redact(item.reason)
            if (item.code === 'crash_recovery_limit') {
              item.header.crashRecoveries = (item.header.crashRecoveries ?? 0) + 1
            }
            const settle = (nodes: WorkflowNodeState[] | undefined) =>
              nodes !== undefined ? settleInflightNodes(nodes, { status: 'failed', settledAt: now, error: item.header.error }) : undefined
            item.header.nodes = settle(item.header.nodes)
            item.detail.nodes = settle(item.detail.nodes)
            applyTerminalResumability(item.header, item.detail, this.core.resumabilityContext())
            await repo.saveDetail(item.detail)
            repo.saveHeader(item.header)
            changed = true
            maybeQueueOutbox(item.header, () => item.detail)
            this.core.emitEventSafe('workflow.updated', { run: repo.summaryOfHeader(item.header) })
            continue
          }

          if (item.header.phase !== 'suspended') {
            item.header.crashRecoveries = (item.header.crashRecoveries ?? 0) + 1
          }
          item.header.phase = 'running'
          delete item.header.resumable
          delete item.header.nonResumableCode
          item.header.updatedAt = Date.now()
          repo.saveHeader(item.header)
          changed = true

          if (item.kind === 'reattach_subagent') {
            const horizon = this.subagentDriver.reattachSubagentRun(item.header, item.detail)
            if (horizon !== undefined) reattachHorizons.push(horizon)
          } else {
            reattachHorizons.push(
              this.dslDriver.reattachWorkflowRun(item.header, item.detail, item.script, item.journal, item.inheritedEntries),
            )
          }
        }

        if (changed) await repo.flush()
        this.plannedItems = []
        if (reattachHorizons.length > 0) await Promise.allSettled(reattachHorizons)
        this.recovered = true

        if (!this.options.deferReconcile) {
          this.options.releaseRuntimeReady()
          await this.awaitPreparedChildrenSettled()
          await this.flushOutboxNotifies()
        }
      } catch (error) {
        this.recoveryPrepared = false
        this.plannedItems = []
        this.pendingOutboxNotifies = []
        repo.invalidate()
        throw error
      } finally {
        if (!this.recovered) this.initPromise = undefined
      }
    })()
    return this.initPromise
  }

  /** Phase 3 (service.reconcile, after harness.resume): release live DSL gate, settle aborted children, flush outbox, and purge orphaned terminal runs. */
  async reconcile(): Promise<void> {
    this.options.releaseRuntimeReady()
    await this.awaitPreparedChildrenSettled()
    await this.flushOutboxNotifies()
    if (this.core.closed) return
    const { host, repo } = this.core.deps
    const isConversationAlive = (id: number): boolean => {
      try {
        host.getConversation(id)
        return true
      } catch (err) {
        if (err instanceof HelmxError && (err.status === 404 || err.code === 'not_found')) return false
        return true
      }
    }
    const excludeIds = new Set<string>([...this.core.active.keys(), ...this.core.settling.keys()])
    await repo.purgeOrphanedTerminalRuns(isConversationAlive, excludeIds)
  }

  async awaitPreparedChildrenSettled(): Promise<void> {
    const { host, redact } = this.core.deps
    const ids = new Set<number>([...this.preparedChildIds, ...this.pendingSettlementChildIds])
    if (ids.size === 0) return
    await Promise.all(
      [...ids].map(async (id) => {
        try {
          await host.abortConversationGuarded(id)
          this.preparedChildIds.delete(id)
          this.pendingSettlementChildIds.delete(id)
        } catch (error) {
          if (error instanceof HelmxError && (error.code === 'not_found' || error.code === 'ownership_conflict')) {
            this.preparedChildIds.delete(id)
            this.pendingSettlementChildIds.delete(id)
            return
          }
          writeRedactedStderr(redact, `workflow reconcile: guarded abort conversation ${id} failed`, error)
        }
      }),
    )
  }

  private queueOutboxNotify(header: RunHeader, detail: RunDetail): void {
    const parentConversationId = header.conversationId
    if (parentConversationId === undefined) return
    const { host, repo } = this.core.deps
    this.pendingOutboxNotifies.push(async () => {
      if (host.onBackgroundAgentSettled === undefined) return
      const summary = repo.fullSummaryOf(header, detail)
      const exec = header.kind === 'subagent' ? (header.execution ?? detail.subagentMeta?.execution) : undefined
      const info =
        header.kind === 'subagent'
          ? {
              parentConversationId,
              ...(header.agentType !== undefined ? { agentType: header.agentType } : {}),
              ...(exec !== undefined ? { execution: exec } : {}),
            }
          : { parentConversationId }
      await host.onBackgroundAgentSettled(summary, info)
      header.notifiedAt = Date.now()
      repo.saveHeader(header)
    })
  }

  private async flushOutboxNotifies(): Promise<void> {
    const { repo, redact } = this.core.deps
    const notifies = this.pendingOutboxNotifies
    this.pendingOutboxNotifies = []
    if (notifies.length === 0) return
    for (const fn of notifies) {
      try {
        await fn()
      } catch (error) {
        writeRedactedStderr(redact, 'workflow outbox notify failed', error)
      }
    }
    try {
      await repo.flush()
    } catch (error) {
      writeRedactedStderr(redact, 'workflow outbox flush failed', error)
    }
  }
}
