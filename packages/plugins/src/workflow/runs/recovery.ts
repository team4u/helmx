/**
 * runs/recovery.ts — Failure classification, single authoritative resumability evaluator,
 * two-phase safe StartupRecovery (prepare -> init -> reconcile), and settlement outbox flushing.
 */
import { HelmxError, compareCodeUnit, errorMessageOf } from '@helmx/protocol'
import { isWorkflowNonResumableCode, type WorkflowNodeState } from '../../contracts.js'
import { getConversationOrUndefined, isConversationNotFoundError } from '../../shared-helpers.js'
import { automationSourceHash } from '../automation.js'
import {
  journalCoordKey,
  readJournal,
  settleInflightNodes,
  WorkflowMetaError,
  WorkflowRuntimeError,
  type JournalReadResult,
  type WorkflowJournalEntry,
} from '../dsl/index.js'
import { executionResumeRef } from '../dsl/boundary.js'
import { MAX_JOURNAL_ANCESTORS, MAX_JOURNAL_BYTES, MAX_JOURNAL_ROWS } from '../budgets.js'
import { assertRunAccess, DSL_VERSION, indexJournalReceipt, receiptBindings, receiptDigest } from './access.js'
import type { DslRunDriver } from './dsl-driver.js'
import { writeRedactedStderr } from './diagnostics.js'
import type { RunCoordinatorCore } from './run-coordinator.js'
import { childIdsOfHeader, compactObj, hasRedactedArgs, progressOf, subagentExecutionOf } from './run-repository.js'
import type { ResolvedWorkflowScriptSource } from './script-source.js'
import type { SubagentRunDriver } from './subagent-driver.js'
import type { ActiveRun, DslWorkflowRunHeader, PersistedSubagentSpec, RunDetail, RunHeader, SubagentRunHeader } from './types.js'

export const MAX_CRASH_RECOVERIES = 3

// A recovered node can appear in a phase or failure event before its receipt is replayed.
export function recoveredNode(node: WorkflowNodeState): WorkflowNodeState {
  if (node.kind !== 'action') return { ...node }
  const { output: _output, outputPreview: _preview, ...pending } = node
  return pending
}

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
  assertRead?(runId: string): void
  getHeader?(runId: string): RunHeader | undefined
}

export interface InspectResumabilityOptions {
  mode?: 'terminal' | 'startup_in_place' | 'explicit_resume'
  hasExplicitScriptOverride?: boolean
}

export interface RecoveryJournal extends JournalReadResult {
  historyBytes: number
  historyRows: number
  historyFiles: number
  nextLocalSeq: number
  receiptOrdinals: Map<string, number>
}

export type RunResumabilityVerdict =
  | (Partial<ResolvedWorkflowScriptSource> & { resumable: true; kind: 'workflow'; journal: RecoveryJournal })
  | { resumable: true; kind: 'subagent'; spec: PersistedSubagentSpec; resumeRef?: string }
  | { resumable: false; code: string; reason: string; journal?: JournalReadResult }

const notResumable = (code: string, reason: string, journal?: JournalReadResult): RunResumabilityVerdict =>
  compactObj({ resumable: false as const, code, reason, journal })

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
): WorkflowJournalEntry[] {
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
  const merged: WorkflowJournalEntry[] = [...currentEntries]
  for (const [coord, pe] of priorByCoord) {
    if (currentCoords.has(coord) || pe.scopeCallIndex >= (divergedAtByScope.get(pe.scopePath) ?? Infinity) || isAncestorDiverged(pe.scopePath, divergedAtByScope)) {
      continue
    }
    merged.push(pe)
  }
  return merged
}

export function workflowResumableVerdict(
  header: DslWorkflowRunHeader,
  source: Partial<ResolvedWorkflowScriptSource>,
  ctx: ResumabilityContext,
): RunResumabilityVerdict {
  const chain: JournalReadResult[] = []
  const visited = new Set<string>()
  let historyBytes = 0
  let historyRows = 0
  let ioErrors = 0
  let current = header
  for (;;) {
    ctx.assertRead?.(current.id)
    const journal = readJournal(current.journalPath, MAX_JOURNAL_BYTES - historyBytes, MAX_JOURNAL_ROWS - historyRows)
    const reject = (reason: string, id = header.id) =>
      notResumable('journal_read_failed', `[journal_read_failed] 工作流 ${id} ${reason}`, journal)
    if (journal.missing) return reject(`账本文件缺失（ENOENT）：${current.journalPath}，拒绝空账本盲重跑`, current.id)
    if (journal.readFailed) return reject(`账本不可读（${journal.readFailed.code}）：${journal.readFailed.message}`, current.id)
    const wrongRun = journal.entries.some(row => (row.type === 'action' || row.type === 'action_started') &&
      typeof row.binding === 'object' && row.binding.runId !== current.id)
    if (wrongRun || journal.actionUncertain) {
      const why = journal.failedActions > 0 ? '存在失败（ok:false）的动作终态行' : '账本存在已开始但未确认完成或无法判定的动作调用'
      return notResumable('workflow_action_uncertain',
        `[workflow_action_uncertain] 工作流 ${current.id} ${wrongRun ? '动作回执归属不匹配' : why}（failedActions=${journal.failedActions}），请保留账本并核对提供方回执`, journal)
    }
    chain.push(journal)
    historyBytes += journal.bytes
    historyRows += journal.rows
    ioErrors += journal.ioErrors
    visited.add(current.id)
    if (current.replayedFrom === undefined || ctx.getHeader === undefined) break
    if (visited.has(current.replayedFrom)) return reject(`的 replayedFrom 链存在循环（${current.replayedFrom}）`)
    if (chain.length >= MAX_JOURNAL_ANCESTORS) return reject(`的回放链超过 ${MAX_JOURNAL_ANCESTORS} 份账本`)
    const prior = ctx.getHeader(current.replayedFrom)
    if (prior === undefined || prior.kind !== 'workflow') return reject(`的前驱运行 ${current.replayedFrom} 不存在或类型不匹配，无法安全合成前序账本`)
    current = prior
  }

  // readJournal sorts by sequence. Ancestor rows must never advance the leaf writer.
  const leaf = chain[0]!
  const nextLocalSeq = (leaf.entries.at(-1)?.seq ?? -1) + 1
  const receiptOrdinals = new Map<string, number>()
  let entries: WorkflowJournalEntry[] = []
  while (chain.length > 0) {
    const currentEntries = chain.pop()!.entries
    for (const entry of currentEntries) indexJournalReceipt(receiptOrdinals, entry)
    entries = entries.length ? mergeInheritedJournalEntries(currentEntries, entries) : currentEntries
  }
  return compactObj({
    resumable: true as const,
    kind: 'workflow' as const,
    ...source,
    journal: { ...leaf, entries, ioErrors, historyBytes, historyRows, historyFiles: visited.size, nextLocalSeq, receiptOrdinals },
  })
}

function restoreReceipts(header: DslWorkflowRunHeader, detail: RunDetail, journal: RecoveryJournal): Pick<ActiveRun, 'detail' | 'receipts'> {
  const { receiptIndexes, receiptDigest: expected } = header
  if (expected === undefined && receiptIndexes === undefined && detail.receiptKeys === undefined) return { detail }
  const corrupt = () => new HelmxError('workflow_record_corrupt', '无法核实恢复前的回执索引与委托', 409)
  if (!Array.isArray(receiptIndexes) || !receiptIndexes.length) throw corrupt()
  const keys = [...journal.receiptOrdinals.keys()]
  const bindings = receiptBindings(journal.entries)
  const receipts: NonNullable<ActiveRun['receipts']> = new Map()
  for (const index of receiptIndexes) {
    if (!Number.isSafeInteger(index)) throw corrupt()
    const key = keys[index]
    if (key === undefined) throw corrupt()
    const binding = bindings.get(key)
    if (!binding || receipts.has(key)) throw corrupt()
    receipts.set(key, binding)
  }
  const receiptKeys = [...receipts.keys()]
  // A stale detail may only lack a suffix. Never rewrite the cached file snapshot.
  if (detail.receiptKeys !== undefined && (!Array.isArray(detail.receiptKeys) || detail.receiptKeys.some((key, i) => key !== receiptKeys[i]))) throw corrupt()
  if ((header.snapshotSeq ?? 0) <= (detail.snapshotSeq ?? 0) && detail.receiptKeys?.length !== receiptKeys.length) throw corrupt()
  const restored = { ...detail, receiptKeys }
  if (receiptDigest(restored) !== expected) throw corrupt()
  return { detail: restored, receipts }
}

export function isExternalSubagentWithoutConversation(header: SubagentRunHeader, detail: RunDetail): boolean {
  const exec = subagentExecutionOf(header, detail)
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
        const execId = subagentExecutionOf(header, detail)?.executionId
        return execId !== undefined
          ? notResumable(
              'interrupted',
              `外部运行时子代理因进程重启中断（executionId: ${execId}，已保留原执行句柄与工作树现场，禁止静默重跑非幂等任务；请检视改动后按需显式调用 resume 或 resumeFromRunId 续接）`,
            )
          : notResumable('missing_execution_handle', '外部运行时子代理因进程重启中断（尚未记录 executionId 执行句柄，禁止静默重跑非幂等任务）')
      }
      return { resumable: true, kind: 'subagent', spec: detail.subagentSpec }
    }
  } else if (mode === 'explicit_resume') {
    if (header.kind === 'subagent') {
      if (header.status !== 'failed' && header.status !== 'aborted') {
        return notResumable('validation_error', `后台子代理 ${header.id} 当前状态为 ${header.status}，仅 failed/aborted 状态支持 resumeFromRunId 续接`)
      }
      const exec = subagentExecutionOf(header, detail)
      const resumeRef = executionResumeRef(exec)
      if (detail.subagentSpec === undefined || resumeRef === undefined) {
        return notResumable('validation_error', `后台子代理 ${header.id} 缺少可续接执行句柄或持久化规格（无法执行 resumeFromRunId）`)
      }
      return { resumable: true, kind: 'subagent', spec: detail.subagentSpec, resumeRef }
    }
  } else {
    if (header.status !== 'failed' && header.status !== 'aborted') {
      return notResumable('not_resumable_status', `状态为 ${header.status}（仅 failed/aborted 支持续跑）`)
    }
    if (header.status === 'failed' && header.errorCode !== undefined && NON_RETRYABLE_ERROR_CODES.has(header.errorCode)) {
      const reason = header.kind === 'workflow' && header.receiptDigest !== undefined ? header.errorCode : header.error ?? header.errorCode
      return notResumable(header.errorCode, `不可自动恢复错误：${reason}`)
    }
    const takenOverBy = ctx.getTakenOverBy?.(header.id)
    if (takenOverBy !== undefined) return notResumable('already_resumed', `已被 ${takenOverBy} 接管续跑`)

    if (header.kind === 'subagent') {
      if (detail.subagentSpec === undefined) return notResumable('missing_subagent_spec', '缺少持久化规格 subagentSpec')
      const exec = subagentExecutionOf(header, detail)
      if (exec?.conversationId === undefined && exec?.executionId === undefined) {
        return notResumable('missing_execution_handle', '子会话尚未建立，无可执行续接句柄')
      }
      return { resumable: true, kind: 'subagent', spec: detail.subagentSpec }
    }
  }

  const { scriptPath, savedName, skillSource } = header
  const { script, delegation } = detail
  const override = mode === 'explicit_resume' && options.hasExplicitScriptOverride
  if (typeof script !== 'string') return notResumable('missing_script_source', `工作流 ${header.id} 缺少脚本快照`)
  if (detail.dslVersion !== DSL_VERSION || !delegation || !Array.isArray(delegation.subjects) || !delegation.subjects.length || typeof delegation.query !== 'boolean') {
    return notResumable('validation_error', `工作流 ${header.id} 缺少有效的 DSL 版本或委托快照`)
  }
  if (mode !== 'startup_in_place' && (header.receiptDigest !== undefined || detail.receiptKeys !== undefined) &&
      (!Array.isArray(detail.receiptKeys) || receiptDigest(detail) !== header.receiptDigest)) {
    return notResumable('workflow_record_corrupt', `工作流 ${header.id} 的回执索引或委托快照不一致`)
  }
  if (override) return workflowResumableVerdict(header, {}, ctx)
  const hash = automationSourceHash(script)
  if ((header.trigger && hash !== header.automationSourceHash) || (header.nesting && hash !== header.nesting.scripts.at(-1))) {
    return notResumable('missing_script_source', `工作流 ${header.id} 的脚本快照与原运行不匹配`)
  }
  if (header.trigger && hasRedactedArgs(detail)) {
    return notResumable('validation_error', `工作流 ${header.id} 的参数快照包含脱敏数据，无法按已批准参数恢复`)
  }
  return workflowResumableVerdict(header, { script, scriptPath, savedName, skillSource }, ctx)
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

type RecoveryFailure = { kind: 'fail_and_abort'; header: RunHeader; code: string; reason: string; unreadableDetail?: true }

type RecoveryPlanItem =
  | { kind: 'cleanup_only'; header: RunHeader }
  | RecoveryFailure
  | { kind: 'reattach'; header: RunHeader }

type RecoverySource =
  | { kind: 'subagent'; header: SubagentRunHeader; detail: RunDetail }
  | { kind: 'workflow'; header: DslWorkflowRunHeader; detail: RunDetail; receipts?: ActiveRun['receipts']; script: string; journal: RecoveryJournal }

const isUnreadableDetail = (error: HelmxError): boolean =>
  error.code === 'workflow_detail_too_large' || error.code === 'workflow_record_corrupt'

// A run has one notification destination and one durable acknowledgement, including suppressed notices.
export function pendingSettlement(header: RunHeader) {
  if (header.notifiedAt !== undefined) return
  if (header.kind === 'workflow' && header.notify !== undefined) return 'standalone'
  if (header.conversationId !== undefined && header.notifyParentOnSettle === true) return 'parent'
}

export class StartupRecoveryCoordinator {
  private recoveryPrepared = false
  private preparePromise?: Promise<void>
  private readonly recoveryNodeIds = new Set<string>()
  private recovered = false
  private initPromise?: Promise<void>
  private plannedItems: RecoveryPlanItem[] = []
  private readonly pendingSettlementChildIds = new Map<number, string>()
  private pendingOutboxNotifies: Array<{ header: RunHeader; settledDuringRecovery: boolean }> = []

  constructor(
    private readonly core: RunCoordinatorCore,
    private readonly dslDriver: DslRunDriver,
    private readonly subagentDriver: SubagentRunDriver,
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
    this.plannedItems = []
    this.recoveryNodeIds.clear()
    this.recoveryPrepared = false
  }

  private readRecoverySource(header: RunHeader): RecoverySource {
    const { repo } = this.core
    const detail = repo.loadDetail(header)
    if (header.kind === 'workflow') {
      assertRunAccess(this.core.host, header.id, 'read', header.callerConversationId ?? header.conversationId, detail.delegation)
    }
    const verdict = inspectRunResumability(header, detail, this.core.resumabilityContext(detail), { mode: 'startup_in_place' })
    if (!verdict.resumable) throw new HelmxError(verdict.code, verdict.reason, 409)
    if (header.kind === 'subagent') return { kind: 'subagent', header, detail }
    if (verdict.kind === 'workflow' && verdict.script !== undefined) {
      const restored = restoreReceipts(header, detail, verdict.journal)
      return { kind: 'workflow', header, ...restored, script: verdict.script, journal: verdict.journal }
    }
    throw new HelmxError('missing_script_source', 'run interrupted by process restart（未持久化脚本源，无法原位续跑）', 409)
  }

  private async abortChild(id: number, runId: string) {
    try { await this.core.host.abortConversationGuarded(id, undefined, runId) }
    catch (error) {
      if (error instanceof HelmxError && (error.code === 'not_found' || error.code === 'ownership_conflict')) return error.code
      throw error
    }
  }

  private async planRecovery(): Promise<void> {
    this.core.assertNotClosed()
    this.recoveryNodeIds.clear()
    const { host, repo } = this.core
    const autoRecover = this.core.isAutoRecoverOnRestart()
    const plan: RecoveryPlanItem[] = []
    const abortChildIds = new Map<number, string>()
    const addFail = (header: RunHeader, code: string, reason: string, childIds: number[], unreadableDetail?: true): void => {
      for (const id of childIds) abortChildIds.set(id, header.id)
      plan.push(compactObj({ kind: 'fail_and_abort' as const, header, code, reason, unreadableDetail }))
    }

    // Prefer older interrupted runs, with an ID tie-breaker independent of KV order.
    const candidates = repo.listHeaders().filter((header) => header.phase !== 'settled')
      .sort((a, b) => a.createdAt - b.createdAt || compareCodeUnit(a.id, b.id))
    for (const header of candidates) {
      const childIds = childIdsOfHeader(header)
      if (header.phase === 'cleanup_pending') {
        for (const id of childIds) abortChildIds.set(id, header.id)
        plan.push({ kind: 'cleanup_only', header })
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
      let source: RecoverySource
      try {
        source = this.readRecoverySource(header)
      } catch (error) {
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
      plan.push({ kind: 'reattach', header })
    }

    for (const [id, runId] of abortChildIds) {
      const skipped = await this.abortChild(id, runId)
      if (skipped) process.stderr.write(`workflow prepareRecovery: skip conversation ${id} (${skipped})\n`)
    }

    for (const [id, runId] of abortChildIds) this.pendingSettlementChildIds.set(id, runId)
    this.plannedItems = plan
    this.recoveryPrepared = true
  }

  collectRecoveryNodeIds(): Set<string> {
    return new Set(this.recoveryNodeIds)
  }

  private collectSourceNodeIds(source: RecoverySource): void {
    const { host } = this.core
    const { header, detail } = source
    const addRemote = (nodeId: string | undefined): void => {
      if (nodeId && nodeId !== 'local') this.recoveryNodeIds.add(nodeId)
    }
    const addConvNode = (conversationId: number | undefined): void => {
      if (conversationId !== undefined) addRemote(getConversationOrUndefined(host, conversationId)?.nodeId)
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

  private reattach(source: RecoverySource): Promise<void> | undefined {
    const { header } = source
    if (header.phase !== 'suspended') header.crashRecoveries = (header.crashRecoveries ?? 0) + 1
    header.phase = 'running'
    delete header.resumable
    delete header.nonResumableCode
    header.updatedAt = Date.now()
    this.core.repo.saveHeader(header)
    return source.kind === 'subagent'
      ? this.subagentDriver.reattachSubagentRun(source.header, source.detail)
      : this.dslDriver.reattachWorkflowRun(source.header, source.detail, source.script, source.journal, source.receipts)
  }

  private async settleFailure({ header, code, reason, unreadableDetail }: RecoveryFailure): Promise<RunHeader> {
    const { repo, redact } = this.core
    const now = Date.now()
    header.updatedAt = now
    header.settledAt ??= now
    if (code === 'crash_recovery_limit') header.crashRecoveries = (header.crashRecoveries ?? 0) + 1
    const settle = (nodes: RunHeader['nodes']) =>
      nodes?.length ? settleInflightNodes(nodes.map(recoveredNode), { status: 'failed', settledAt: now, error: header.error }) : undefined
    // Keep the original file for diagnosis when the detail cannot safely be read or rewritten.
    const saveHeaderOnly = (errorCode: string, message: string) => {
      header.status = 'failed'
      header.phase = 'settled'
      header.resumable = false
      delete header.nonResumableCode
      header.errorCode = errorCode
      header.error = redact(message)
      return repo.checkpointHeader({ ...header, nodes: settle(header.nodes) })
    }
    if (unreadableDetail) return saveHeaderOnly(code, reason)
    try {
      const detail = repo.loadDetail(header)
      this.core.applyOutcome(header, detail, { kind: 'terminated', status: 'failed', errorCode: code, error: reason })
      const graph = progressOf(header, detail)
      graph.nodes = settle(graph.nodes)
      return await repo.checkpointRun({ ...header, ...graph }, { ...detail, ...graph, error: header.error })
    } catch (error) {
      if (!(error instanceof HelmxError) || (!isUnreadableDetail(error) && error.code !== 'workflow_budget_exceeded')) throw error
      return saveHeaderOnly(error.code, error.message)
    }
  }

  private queueSettlement(header: RunHeader, settledDuringRecovery = false): void {
    if (pendingSettlement(header)) this.pendingOutboxNotifies.push({ header, settledDuringRecovery })
  }

  async init(): Promise<void> {
    if (this.recovered) return
    if (this.initPromise !== undefined) return this.initPromise
    this.initPromise = (async () => {
      const { repo } = this.core
      try {
        await this.prepareRecovery()
        this.core.assertNotClosed()
        const reattachHorizons: Promise<void>[] = []

        for (const header of repo.listHeaders()) {
          if (header.phase === 'settled') {
            if (header.kind === 'subagent' && header.pendingGuidance) await this.core.reconcileGuidance(header)
            this.queueSettlement(header)
          }
        }

        for (const planned of this.plannedItems) {
          this.core.assertNotClosed()
          const { header } = planned
          await this.core.reconcileGuidance(header)
          if (planned.kind === 'cleanup_only') {
            header.phase = 'settled'
            header.updatedAt = Date.now()
            repo.saveHeader(header)
            this.queueSettlement(header)
            continue
          }

          let next: RecoverySource | RecoveryFailure
          if (planned.kind === 'fail_and_abort') next = planned
          else {
            try {
              next = this.readRecoverySource(header)
            } catch (error) {
              if (!(error instanceof HelmxError)) throw error
              next = {
                kind: 'fail_and_abort', header, code: error.code, reason: error.message,
                unreadableDetail: isUnreadableDetail(error) ? true : undefined,
              }
              for (const id of childIdsOfHeader(header)) {
                this.pendingSettlementChildIds.set(id, header.id)
                await this.abortChild(id, header.id)
              }
            }
          }
          if (next.kind === 'fail_and_abort') {
            const saved = await this.settleFailure(next)
            this.queueSettlement(saved, true)
            this.core.emitEventSafe('workflow.updated', { run: repo.summaryOfHeader(saved) })
          } else {
            const horizon = this.reattach(next)
            if (horizon !== undefined) reattachHorizons.push(horizon)
          }
        }

        if (this.plannedItems.length > 0) await repo.flush()
        this.plannedItems = []
        this.recoveryNodeIds.clear()
        if (reattachHorizons.length > 0) await Promise.allSettled(reattachHorizons)
        this.recovered = true

        if (!this.core.deferReconcile) await this.flushOutboxNotifies()
      } catch (error) {
        this.recoveryPrepared = false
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
    this.core.runtimeReady.resolve()
    await this.flushOutboxNotifies()
    if (this.core.closed) return
    const { host, repo } = this.core
    const isConversationAlive = (id: number): boolean => {
      try {
        host.getConversation(id)
        return true
      } catch (err) {
        return !isConversationNotFoundError(err)
      }
    }
    const excludeIds = new Set(this.core.live.keys())
    await repo.purgeOrphanedTerminalRuns(isConversationAlive, excludeIds)
  }

  async awaitPreparedChildrenSettled(): Promise<void> {
    for (const [id, runId] of this.pendingSettlementChildIds) {
      try {
        await this.abortChild(id, runId)
        this.pendingSettlementChildIds.delete(id)
      } catch (error) {
        writeRedactedStderr(this.core.redact, `workflow reconcile: guarded abort conversation ${id} failed`, error)
      }
    }
  }

  private loadOutboxDetail(header: RunHeader): RunDetail {
    try {
      return this.core.repo.loadDetail(header)
    } catch (error) {
      if (!(error instanceof HelmxError) || !isUnreadableDetail(error)) throw error
      writeRedactedStderr(this.core.redact, `workflow ${header.id}: outbox detail unavailable`, error)
      return { id: header.id }
    }
  }

  private async notifyOutbox(header: RunHeader, settledDuringRecovery: boolean): Promise<void> {
    const { host, repo } = this.core
    if (header.kind === 'workflow' && header.notify !== undefined) {
      const { notify } = header
      const summary = repo.summaryOfHeader(header)
      if (settledDuringRecovery) await host.onRunSettled?.(summary)
      await this.core.notifyStandaloneSettlement(header.id, () => {
        if (header.status !== 'completed' || !header.hasResult || notify === 'never') return summary
        const detail = this.loadOutboxDetail(header)
        if (detail.result === undefined && notify === 'auto') {
          throw new HelmxError('workflow_record_corrupt', `workflow ${header.id}: outbox result unavailable`, 500)
        }
        return repo.fullSummaryOf(header, detail, false)
      })
      return
    }
    if (header.conversationId === undefined || host.onBackgroundAgentSettled === undefined) return
    const detail = this.loadOutboxDetail(header)
    await this.core.notifyParent(header, detail, () => repo.fullSummaryOf(header, detail))
  }

  private async flushOutboxNotifies(): Promise<void> {
    await this.awaitPreparedChildrenSettled()
    const { repo, redact } = this.core
    const notifies = this.pendingOutboxNotifies
    this.pendingOutboxNotifies = []
    if (notifies.length === 0) return
    for (const { header, settledDuringRecovery } of notifies) {
      try {
        await this.notifyOutbox(header, settledDuringRecovery)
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
