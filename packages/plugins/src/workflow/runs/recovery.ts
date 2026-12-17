/**
 * runs/recovery.ts — Failure classification, single authoritative resumability evaluator,
 * two-phase safe StartupRecovery (prepare -> init -> reconcile), and settlement outbox flushing.
 */
import { HelmxError, compareCodeUnit, errorMessageOf } from '@helmx/protocol'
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
import { MAX_JOURNAL_ANCESTORS, MAX_JOURNAL_BYTES, MAX_JOURNAL_ROWS, MAX_PROCESS_RUNS, tryReserveRun } from '../budgets.js'
import type { DslRunDriver } from './dsl-driver.js'
import { writeRedactedStderr, type RunCoordinatorCore } from './run-coordinator.js'
import { childIdsOfHeader, compactObj } from './run-repository.js'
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

export function classifyRunFailureCode(cause: unknown, errorText?: string, fallbackCode = 'workflow_failed'): string {
  if (cause instanceof HelmxError && cause.code !== '') return cause.code
  if (cause instanceof WorkflowMetaError) return 'validation_error'
  if (cause instanceof WorkflowRuntimeError) {
    return cause.message.toLowerCase().includes('workflow script has a syntax error') ? 'syntax_error' : 'validation_error'
  }
  if (errorText !== undefined) {
    const bracketCode = /^\[([a-z][a-z0-9_]*)\]/i.exec(errorText.trim())?.[1]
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
  | { resumable: true; kind: 'subagent'; spec: PersistedSubagentSpec; resumeRef?: string }
  | { resumable: false; code: string; reason: string; journal?: JournalReadResult }

const notResumable = (code: string, reason: string, journal?: JournalReadResult): RunResumabilityVerdict =>
  compactObj({ resumable: false as const, code, reason, journal })

function resolvePersistedScript(
  header: DslWorkflowRunHeader,
  detail: RunDetail,
  ctx: ResumabilityContext,
): { ok: true; script: string; scriptPath?: string; savedName?: string; skillSource?: WorkflowSkillRef } | { ok: false } {
  const metaFields = compactObj({ scriptPath: header.scriptPath, savedName: header.savedName, skillSource: header.skillSource })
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
  maxBytes: number,
  maxRows: number,
): { ok: true; journal: JournalReadResult } | { ok: false; code: string; reason: string; journal: JournalReadResult } {
  const journal = readJournal(journalPath, maxBytes, maxRows)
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
    const why = journal.failedActions > 0 ? '存在失败（ok:false）的动作终态行' : '账本存在已开始但未确认完成或无法判定的动作调用'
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

const entryCoordKey = (entry: WorkflowJournalEntry): string =>
  journalCoordKey(entry, entry.type === 'agent' || entry.type === 'agent_started' ? (entry.attempt ?? 1) : 1)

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
    if (entry.type === 'agent' || entry.type === 'action' || entry.type === 'sleep') priorByCoord.set(entryCoordKey(entry), entry)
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
            : pe.type !== 'agent' || ce.key !== pe.key || (ce.type === 'agent_started' && !pe.ok) || (ce.type === 'agent' && ce.ok !== pe.ok)
    if (diverges && ce.scopeCallIndex < (divergedAtByScope.get(ce.scopePath) ?? Infinity)) {
      divergedAtByScope.set(ce.scopePath, ce.scopeCallIndex)
    }
  }
  const inheritedEntries = new Set<WorkflowJournalEntry>()
  const merged: WorkflowJournalEntry[] = [...currentEntries]
  for (const [coord, pe] of priorByCoord) {
    if (currentCoords.has(coord) || pe.scopeCallIndex >= (divergedAtByScope.get(pe.scopePath) ?? Infinity) || isAncestorDiverged(pe.scopePath, divergedAtByScope)) {
      continue
    }
    inheritedEntries.add(pe)
    merged.push(pe)
  }
  return { entries: merged, inheritedEntries }
}

function resolveMergedWorkflowJournal(
  header: DslWorkflowRunHeader,
  ctx: ResumabilityContext,
):
  | { ok: true; journal: JournalReadResult; inheritedEntries: ReadonlySet<WorkflowJournalEntry> }
  | { ok: false; code: string; reason: string; journal: JournalReadResult } {
  const chain: JournalReadResult[] = []
  const visited = new Set<string>()
  let historyBytes = 0
  let historyRows = 0
  let current = header
  for (;;) {
    const health = inspectJournalHealth(current.id, current.journalPath, MAX_JOURNAL_BYTES - historyBytes, MAX_JOURNAL_ROWS - historyRows)
    if (!health.ok) return health
    chain.push(health.journal)
    historyBytes += health.journal.bytes
    historyRows += health.journal.rows
    visited.add(current.id)
    if (current.replayedFrom === undefined || current.status === 'completed' || ctx.getHeader === undefined) break
    const reject = (reason: string) => ({ ok: false as const, code: 'journal_read_failed', reason: `[journal_read_failed] 工作流 ${header.id} ${reason}`, journal: health.journal })
    if (visited.has(current.replayedFrom)) return reject(`的 replayedFrom 链存在循环（${current.replayedFrom}）`)
    if (chain.length >= MAX_JOURNAL_ANCESTORS) return reject(`的回放链超过 ${MAX_JOURNAL_ANCESTORS} 份账本`)
    const prior = ctx.getHeader(current.replayedFrom)
    if (prior === undefined || prior.kind !== 'workflow') return reject(`的前驱运行 ${current.replayedFrom} 不存在或类型不匹配，无法安全合成前序账本`)
    current = prior
  }

  let inheritedEntries: ReadonlySet<WorkflowJournalEntry> = new Set()
  let entries: WorkflowJournalEntry[] = []
  let ioErrors = 0
  while (chain.length > 0) {
    const journal = chain.pop()!
    ioErrors += journal.ioErrors
    if (entries.length === 0) entries = journal.entries
    else ({ entries, inheritedEntries } = mergeInheritedJournalEntries(journal.entries, entries))
    if (chain.length === 0) {
      return { ok: true, journal: { ...journal, entries, ioErrors, historyBytes, historyRows, historyFiles: visited.size }, inheritedEntries }
    }
  }
  throw new Error('Workflow journal chain must have a current journal')
}

function workflowResumableVerdict(
  header: DslWorkflowRunHeader,
  scriptRes: { script?: string; scriptPath?: string; savedName?: string; skillSource?: WorkflowSkillRef },
  ctx: ResumabilityContext,
): RunResumabilityVerdict {
  const j = resolveMergedWorkflowJournal(header, ctx)
  if (!j.ok) return notResumable(j.code, j.reason, j.journal)
  return compactObj({
    resumable: true as const,
    kind: 'workflow' as const,
    script: scriptRes.script,
    scriptPath: scriptRes.scriptPath,
    savedName: scriptRes.savedName,
    skillSource: scriptRes.skillSource,
    journal: j.journal,
    inheritedEntries: j.inheritedEntries.size > 0 ? j.inheritedEntries : undefined,
  })
}

export function isExternalSubagentWithoutConversation(header: SubagentRunHeader, detail: RunDetail): boolean {
  const exec = header.execution ?? detail.subagentMeta?.execution
  if (exec?.conversationId !== undefined) return false
  if (exec?.executionId !== undefined) return true
  const agentType = header.agentType ?? detail.subagentSpec?.agentType
  return agentType !== undefined && agentType.includes(':')
}

export function inspectRunResumability(
  header: RunHeader,
  detail: RunDetail,
  ctx: ResumabilityContext = {},
  options: InspectResumabilityOptions = {},
): RunResumabilityVerdict {
  const mode = options.mode ?? 'terminal'

  if (header.kind === 'workflow' && header.runtime === 'node') {
    return notResumable('missing_execution_handle', '目标节点原生脚本为单进程执行，不支持断点续跑，请使用重跑（rerunFromRunId）重新执行')
  }

  if (mode === 'startup_in_place') {
    const projectedCrashes = (header.crashRecoveries ?? 0) + (header.phase === 'suspended' ? 0 : 1)
    if (projectedCrashes > MAX_CRASH_RECOVERIES) {
      return notResumable('crash_recovery_limit', `[crash_recovery_limit] 连续异常崩溃恢复超过上限（${MAX_CRASH_RECOVERIES} 次），已触发熔断中止恢复`)
    }
    if (header.kind === 'subagent') {
      if (detail.subagentSpec === undefined) {
        return notResumable('missing_subagent_spec', 'subagent run interrupted by process restart（缺少持久化启动规格 subagentSpec，无法自动恢复）')
      }
      if (isExternalSubagentWithoutConversation(header, detail)) {
        const execId = (header.execution ?? detail.subagentMeta?.execution)?.executionId
        return execId !== undefined
          ? notResumable(
              'interrupted',
              `外部运行时子代理因进程重启中断（executionId: ${execId}，已保留原执行句柄与工作树现场，禁止静默重跑非幂等任务；请检视改动后按需显式调用 resume 或 resumeFromRunId 续接）`,
            )
          : notResumable('missing_execution_handle', '外部运行时子代理因进程重启中断（尚未记录 executionId 执行句柄，禁止静默重跑非幂等任务）')
      }
      return { resumable: true, kind: 'subagent', spec: detail.subagentSpec }
    }
    const scriptRes = resolvePersistedScript(header, detail, ctx)
    if (!scriptRes.ok) return notResumable('missing_script_source', 'run interrupted by process restart（未持久化脚本源，无法原位续跑）')
    return workflowResumableVerdict(header, scriptRes, ctx)
  }

  if (mode === 'explicit_resume') {
    if (header.kind === 'subagent') {
      if (header.status !== 'failed' && header.status !== 'aborted') {
        return notResumable('validation_error', `后台子代理 ${header.id} 当前状态为 ${header.status}，仅 failed/aborted 状态支持 resumeFromRunId 续接`)
      }
      const exec = header.execution ?? detail.subagentMeta?.execution
      const resumeRef = exec?.executionId ?? (exec?.conversationId !== undefined ? String(exec.conversationId) : undefined)
      if (detail.subagentSpec === undefined || resumeRef === undefined) {
        return notResumable('validation_error', `后台子代理 ${header.id} 缺少可续接执行句柄或持久化规格（无法执行 resumeFromRunId）`)
      }
      return { resumable: true, kind: 'subagent', spec: detail.subagentSpec, resumeRef }
    }
    let scriptInfo: { script?: string; scriptPath?: string; savedName?: string; skillSource?: WorkflowSkillRef } = {}
    if (!options.hasExplicitScriptOverride) {
      const scriptRes = resolvePersistedScript(header, detail, ctx)
      if (!scriptRes.ok) {
        return notResumable('validation_error', `工作流 ${header.id} 未持久化脚本源，无法 resume；请显式提供 script/scriptPath/skill`)
      }
      scriptInfo = scriptRes
    }
    return workflowResumableVerdict(header, scriptInfo, ctx)
  }

  if (header.status !== 'failed' && header.status !== 'aborted') {
    return notResumable('not_resumable_status', `状态为 ${header.status}（仅 failed/aborted 支持续跑）`)
  }
  if (header.status === 'failed' && header.errorCode !== undefined && NON_RETRYABLE_ERROR_CODES.has(header.errorCode)) {
    return notResumable(header.errorCode, `不可自动恢复错误：${header.error ?? header.errorCode}`)
  }
  const takenOverBy = ctx.getTakenOverBy?.(header.id)
  if (takenOverBy !== undefined) return notResumable('already_resumed', `已被 ${takenOverBy} 接管续跑`)

  if (header.kind === 'subagent') {
    if (detail.subagentSpec === undefined) return notResumable('missing_subagent_spec', '缺少持久化规格 subagentSpec')
    const exec = header.execution ?? detail.subagentMeta?.execution
    if (exec?.conversationId === undefined && exec?.executionId === undefined) {
      return notResumable('missing_execution_handle', '子会话尚未建立，无可执行续接句柄')
    }
    return { resumable: true, kind: 'subagent', spec: detail.subagentSpec }
  }

  const scriptRes = resolvePersistedScript(header, detail, ctx)
  if (!scriptRes.ok) return notResumable('missing_script_source', '未持久化脚本源')
  return workflowResumableVerdict(header, scriptRes, ctx)
}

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
  | { kind: 'fail_and_abort'; header: RunHeader; code: string; reason: string; childIds: number[]; unreadableDetail?: true }
  | { kind: 'reattach'; header: RunHeader; releaseAdmission: () => void }

type RecoverySource =
  | { kind: 'subagent'; header: SubagentRunHeader; detail: RunDetail }
  | { kind: 'workflow'; header: DslWorkflowRunHeader; detail: RunDetail; script: string; journal: JournalReadResult; inheritedEntries?: ReadonlySet<WorkflowJournalEntry> }

const isUnreadableDetail = (error: HelmxError): boolean =>
  error.code === 'workflow_detail_too_large' || error.code === 'workflow_record_corrupt'

const isIgnorableAbortError = (error: unknown): boolean =>
  error instanceof HelmxError && (error.code === 'not_found' || error.code === 'ownership_conflict')

export class StartupRecoveryCoordinator {
  private recoveryPrepared = false
  private preparePromise?: Promise<void>
  private readonly recoveryNodeIds = new Set<string>()
  private recovered = false
  private initPromise?: Promise<void>
  private plannedItems: RecoveryPlanItem[] = []
  private readonly preparedChildIds = new Set<number>()
  private readonly pendingSettlementChildIds = new Set<number>()
  private pendingOutboxNotifies: RunHeader[] = []

  constructor(
    private readonly core: RunCoordinatorCore,
    private readonly dslDriver: DslRunDriver,
    private readonly subagentDriver: SubagentRunDriver,
    private readonly options: { deferReconcile: boolean; releaseRuntimeReady: () => void },
  ) {}

  async prepareRecovery(): Promise<void> {
    if (this.recoveryPrepared) return
    if (this.preparePromise !== undefined) return this.preparePromise
    const prepare = this.planRecovery()
    this.preparePromise = prepare
    try { await prepare } finally { this.preparePromise = undefined }
  }

  async discardPreparedRecovery(): Promise<void> {
    await this.preparePromise?.catch(() => {})
    if (this.initPromise !== undefined) return
    for (const item of this.plannedItems) if (item.kind === 'reattach') item.releaseAdmission()
    this.plannedItems = []
    this.recoveryNodeIds.clear()
    this.recoveryPrepared = false
  }

  private readRecoverySource(header: RunHeader): RecoverySource {
    const { repo } = this.core.deps
    const detail = repo.loadDetail(header)
    const verdict = inspectRunResumability(header, detail, this.core.resumabilityContext(), { mode: 'startup_in_place' })
    if (!verdict.resumable) throw new HelmxError(verdict.code, verdict.reason, 409)
    if (header.kind === 'subagent') return { kind: 'subagent', header, detail }
    if (verdict.kind === 'workflow' && verdict.script !== undefined) {
      return { kind: 'workflow', header, detail, script: verdict.script, journal: verdict.journal, inheritedEntries: verdict.inheritedEntries }
    }
    throw new HelmxError('missing_script_source', 'run interrupted by process restart（未持久化脚本源，无法原位续跑）', 409)
  }

  private async planRecovery(): Promise<void> {
    this.core.assertNotClosed()
    this.recoveryNodeIds.clear()
    const { host, repo } = this.core.deps
    const autoRecover = this.core.isAutoRecoverOnRestart()
    const plan: RecoveryPlanItem[] = []
    const abortChildIds = new Set<number>()
    const addFail = (header: RunHeader, code: string, reason: string, childIds: number[], unreadableDetail?: true): void => {
      for (const id of childIds) abortChildIds.add(id)
      plan.push(compactObj({ kind: 'fail_and_abort' as const, header, code, reason, childIds, unreadableDetail }))
    }

    // Prefer older interrupted runs, with an ID tie-breaker independent of KV order.
    const candidates = repo.listHeaders().filter((header) => header.phase !== 'settled')
      .sort((a, b) => a.createdAt - b.createdAt || compareCodeUnit(a.id, b.id))
    const reservations = new Set<() => void>()
    try {
      for (const header of candidates) {
        const childIds = childIdsOfHeader(header)
        if (header.phase === 'cleanup_pending') {
          for (const id of childIds) abortChildIds.add(id)
          plan.push({ kind: 'cleanup_only', header, childIds })
          continue
        }
        if (!autoRecover) {
          const subExec = header.kind === 'subagent' ? header.execution : undefined
          const reason = header.kind === 'subagent'
            ? subExec?.conversationId === undefined && subExec?.executionId !== undefined
              ? `subagent run interrupted by process restart（可凭 executionId ${subExec.executionId} 通过 resume 或 resumeFromRunId 续接）`
              : 'subagent run interrupted by process restart（可凭 conversationId 通过 resume 续接）'
            : `run interrupted by process restart（可检查账本并尝试 resumeFromRunId）：${header.error ?? ''}`.trim()
          addFail(header, 'interrupted', reason, childIds)
          continue
        }
        const releaseAdmission = tryReserveRun()
        if (releaseAdmission === undefined) {
          addFail(header, 'workflow_recovery_capacity', `重启恢复超出进程运行上限（${MAX_PROCESS_RUNS}）；运行已中断，请检查记录后显式续跑`, childIds)
          continue
        }
        reservations.add(releaseAdmission)
        let source: RecoverySource
        try {
          source = this.readRecoverySource(header)
        } catch (error) {
          releaseAdmission()
          reservations.delete(releaseAdmission)
          if (!(error instanceof HelmxError)) throw error
          addFail(header, error.code, error.message, childIds, isUnreadableDetail(error) ? true : undefined)
          continue
        }
        const parentCheckId = header.kind === 'subagent' ? header.conversationId : (header.conversationId ?? header.carrierConversationId)
        if (parentCheckId !== undefined) {
          try {
            host.getConversation(parentCheckId)
          } catch (error) {
            const code = error instanceof HelmxError && error.code !== '' ? error.code : 'parent_conversation_unavailable'
            releaseAdmission()
            reservations.delete(releaseAdmission)
            addFail(
              header,
              code,
              `${header.kind === 'subagent' ? 'subagent' : '工作流'} 所属${header.conversationId === undefined ? '载体' : '父'}会话 ${parentCheckId} 不可用，无法恢复：${errorMessageOf(error)}`,
              childIds,
            )
            continue
          }
        }

        this.collectSourceNodeIds(source)
        plan.push({ kind: 'reattach', header, releaseAdmission })
      }

      for (const id of abortChildIds) {
        try {
          await host.abortConversationGuarded(id)
        } catch (error) {
          if (isIgnorableAbortError(error)) {
            process.stderr.write(`workflow prepareRecovery: skip conversation ${id} (${(error as HelmxError).code})\n`)
            continue
          }
          throw error
        }
      }
    } catch (error) {
      for (const release of reservations) release()
      throw error
    }

    for (const id of abortChildIds) this.preparedChildIds.add(id)
    this.plannedItems = plan
    this.recoveryPrepared = true
  }

  collectRecoveryNodeIds(): Set<string> {
    return new Set(this.recoveryNodeIds)
  }

  private collectSourceNodeIds(source: RecoverySource): void {
    const { host } = this.core.deps
    const { header, detail } = source
    const addRemote = (nodeId: string | undefined): void => {
      if (nodeId && nodeId !== 'local') this.recoveryNodeIds.add(nodeId)
    }
    const addConvNode = (conversationId: number | undefined): void => {
      if (conversationId === undefined) return
      try {
        addRemote(host.getConversation(conversationId).nodeId)
      } catch (err) {
        if (err instanceof HelmxError && (err.code === 'not_found' || err.status === 404)) return
        throw err
      }
    }
    addConvNode(header.conversationId)
    if (header.kind === 'workflow') {
      addConvNode(header.carrierConversationId)
      addRemote(header.nodeId)
    } else {
      addRemote(header.execution?.nodeId)
      addRemote(detail.subagentMeta?.execution?.nodeId)
      addRemote(detail.subagentSpec?.nodeId)
      addConvNode(detail.subagentMeta?.execution?.conversationId)
    }
    for (const childId of childIdsOfHeader(header)) addConvNode(childId)
    for (const node of header.nodes ?? []) addRemote(node.nodeId)
    for (const node of detail.nodes ?? []) {
      addRemote(node.nodeId)
      addConvNode(node.conversationId)
    }
    if (source.kind === 'workflow') {
      for (const entry of source.journal.entries) {
        if (entry.type === 'agent_started') {
          addRemote(entry.execution.nodeId)
          addConvNode(entry.execution.conversationId)
        }
      }
    }
  }

  async init(): Promise<void> {
    if (this.recovered) return
    if (this.initPromise !== undefined) return this.initPromise
    this.initPromise = (async () => {
      const { repo, redact } = this.core.deps
      const maybeQueueOutbox = (header: RunHeader): void => {
        if (header.conversationId !== undefined && header.notifyParentOnSettle === true && header.notifiedAt === undefined) {
          this.pendingOutboxNotifies.push(header)
        }
      }
      const startedRecovery = new Set<string>()
      try {
        await this.prepareRecovery()
        this.core.assertNotClosed()
        const reattachHorizons: Promise<void>[] = []
        let changed = false

        for (const header of repo.listHeaders()) {
          if (header.phase === 'settled') maybeQueueOutbox(header)
        }

        for (const planned of this.plannedItems) {
          this.core.assertNotClosed()
          let item = planned
          let source: RecoverySource | undefined
          if (planned.kind === 'reattach') {
            try { source = this.readRecoverySource(planned.header) }
            catch (error) {
              if (!(error instanceof HelmxError)) throw error
              planned.releaseAdmission()
              startedRecovery.add(planned.header.id)
              item = {
                kind: 'fail_and_abort', header: planned.header, code: error.code, reason: error.message,
                childIds: childIdsOfHeader(planned.header), unreadableDetail: isUnreadableDetail(error) ? true : undefined,
              }
              for (const id of item.childIds) {
                try { await this.core.deps.host.abortConversationGuarded(id) }
                catch (abortError) { if (!isIgnorableAbortError(abortError)) throw abortError }
              }
            }
          }
          if (item.kind === 'cleanup_only') {
            for (const id of item.childIds) this.pendingSettlementChildIds.add(id)
            item.header.phase = 'settled'
            item.header.updatedAt = Date.now()
            repo.saveHeader(item.header)
            maybeQueueOutbox(item.header)
            changed = true
            continue
          }
          if (item.kind === 'fail_and_abort') {
            for (const id of item.childIds) this.pendingSettlementChildIds.add(id)
            const now = Date.now()
            item.header.status = 'failed'
            item.header.phase = 'settled'
            item.header.updatedAt = now
            item.header.settledAt ??= now
            item.header.errorCode = item.code
            item.header.error = redact(item.reason)
            if (item.code === 'crash_recovery_limit') item.header.crashRecoveries = (item.header.crashRecoveries ?? 0) + 1
            const settle = (nodes: WorkflowNodeState[] | undefined) =>
              nodes !== undefined ? settleInflightNodes(nodes, { status: 'failed', settledAt: now, error: item.header.error }) : undefined
            item.header.nodes = settle(item.header.nodes)
            try {
              if (item.unreadableDetail) throw new HelmxError(item.code, item.reason, 413)
              const detail = repo.loadDetail(item.header)
              await repo.saveDetail({ ...detail, error: item.header.error, nodes: settle(detail.nodes) })
              applyTerminalResumability(item.header, detail, this.core.resumabilityContext())
            } catch (error) {
              if (!(error instanceof HelmxError) || (!isUnreadableDetail(error) && error.code !== 'workflow_budget_exceeded')) throw error
              item.header.resumable = false
              item.header.errorCode = error.code
              item.header.error = redact(error.message)
            }
            repo.saveHeader(item.header)
            changed = true
            maybeQueueOutbox(item.header)
            this.core.emitEventSafe('workflow.updated', { run: repo.summaryOfHeader(item.header) })
            continue
          }

          if (item.header.phase !== 'suspended') item.header.crashRecoveries = (item.header.crashRecoveries ?? 0) + 1
          item.header.phase = 'running'
          delete item.header.resumable
          delete item.header.nonResumableCode
          item.header.updatedAt = Date.now()
          repo.saveHeader(item.header)
          changed = true

          if (source === undefined) throw new Error('Prepared workflow recovery has no source')
          const horizon = source.kind === 'subagent'
            ? this.subagentDriver.reattachSubagentRun(source.header, source.detail, item.releaseAdmission)
            : this.dslDriver.reattachWorkflowRun(source.header, source.detail, source.script, source.journal, item.releaseAdmission, source.inheritedEntries)
          startedRecovery.add(item.header.id)
          if (horizon !== undefined) reattachHorizons.push(horizon)
        }

        if (changed) await repo.flush()
        this.plannedItems = []
        this.recoveryNodeIds.clear()
        if (reattachHorizons.length > 0) await Promise.allSettled(reattachHorizons)
        this.recovered = true

        if (!this.options.deferReconcile) {
          this.options.releaseRuntimeReady()
          await this.awaitPreparedChildrenSettled()
          await this.flushOutboxNotifies()
        }
      } catch (error) {
        this.recoveryPrepared = false
        for (const item of this.plannedItems) {
          if ('releaseAdmission' in item && !startedRecovery.has(item.header.id)) item.releaseAdmission()
        }
        this.plannedItems = []
        this.recoveryNodeIds.clear()
        this.pendingOutboxNotifies = []
        repo.invalidate()
        throw error
      } finally {
        if (!this.recovered) this.initPromise = undefined
      }
    })()
    return this.initPromise
  }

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
        return !(err instanceof HelmxError && (err.status === 404 || err.code === 'not_found'))
      }
    }
    const excludeIds = new Set<string>([...this.core.active.keys(), ...this.core.settling.keys()])
    await repo.purgeOrphanedTerminalRuns(isConversationAlive, excludeIds)
  }

  async awaitPreparedChildrenSettled(): Promise<void> {
    const { host, redact } = this.core.deps
    const ids = new Set<number>([...this.preparedChildIds, ...this.pendingSettlementChildIds])
    for (const id of ids) {
      try {
        await host.abortConversationGuarded(id)
      } catch (error) {
        if (!isIgnorableAbortError(error)) {
          writeRedactedStderr(redact, `workflow reconcile: guarded abort conversation ${id} failed`, error)
          continue
        }
      }
      this.preparedChildIds.delete(id)
      this.pendingSettlementChildIds.delete(id)
    }
  }

  private async notifyOutbox(header: RunHeader): Promise<void> {
    const { host, repo } = this.core.deps
    const parentConversationId = header.conversationId
    if (parentConversationId === undefined || host.onBackgroundAgentSettled === undefined) return
    let detail: RunDetail
    try {
      detail = repo.loadDetail(header)
    } catch (error) {
      if (!(error instanceof HelmxError) || !isUnreadableDetail(error)) throw error
      writeRedactedStderr(this.core.deps.redact, `workflow ${header.id}: outbox detail unavailable`, error)
      detail = { id: header.id }
    }
    const summary = repo.fullSummaryOf(header, detail)
    const exec = header.kind === 'subagent' ? (detail.subagentMeta?.execution ?? header.execution) : undefined
    const info = header.kind === 'subagent' ? compactObj({ parentConversationId, agentType: header.agentType, execution: exec }) : { parentConversationId }
    await host.onBackgroundAgentSettled(summary, info)
    header.notifiedAt = Date.now()
    repo.saveHeader(header)
  }

  private async flushOutboxNotifies(): Promise<void> {
    const { repo, redact } = this.core.deps
    const notifies = this.pendingOutboxNotifies
    this.pendingOutboxNotifies = []
    if (notifies.length === 0) return
    for (const header of notifies) {
      try {
        await this.notifyOutbox(header)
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
