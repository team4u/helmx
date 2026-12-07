/**
 * runs/resumability.ts — Structured failure classification and single authoritative resumability evaluator.
 */
import { HelmxError } from '@helmx/protocol'
import { isWorkflowNonResumableCode, type WorkflowSkillRef } from '../../contracts.js'
import {
  journalCoordKey,
  readJournal,
  WorkflowMetaError,
  WorkflowRuntimeError,
  type JournalReadResult,
  type WorkflowJournalEntry,
} from '../dsl/index.js'
import type { PersistedSubagentSpec, RunDetail, RunHeader } from './types.js'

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
  if (detail.script !== undefined) {
    return {
      ok: true,
      script: detail.script,
      ...(header.scriptPath !== undefined ? { scriptPath: header.scriptPath } : {}),
      ...(header.savedName !== undefined ? { savedName: header.savedName } : {}),
      ...(header.skillSource !== undefined ? { skillSource: header.skillSource } : {}),
    }
  }
  if (header.scriptPath !== undefined) {
    if (ctx.readScriptFile === undefined) {
      return {
        ok: true,
        script: '',
        scriptPath: header.scriptPath,
        ...(header.savedName !== undefined ? { savedName: header.savedName } : {}),
        ...(header.skillSource !== undefined ? { skillSource: header.skillSource } : {}),
      }
    }
    try {
      const script = ctx.readScriptFile(header.scriptPath)
      return {
        ok: true,
        script,
        scriptPath: header.scriptPath,
        ...(header.savedName !== undefined ? { savedName: header.savedName } : {}),
        ...(header.skillSource !== undefined ? { skillSource: header.skillSource } : {}),
      }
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

/**
 * Read-only merge of un-caught-up deterministic prefix from `replayedFrom` onto `currentEntries`.
 * Current entries take precedence at every coordinate; once a scope diverges (override or live retry),
 * trailing inherited entries for that scope (and its unvisited descendant scopes) are excluded.
 */
function mergeInheritedJournalEntries(
  currentEntries: readonly WorkflowJournalEntry[],
  priorEntries: readonly WorkflowJournalEntry[],
): { entries: WorkflowJournalEntry[]; inheritedEntries: ReadonlySet<WorkflowJournalEntry> } {
  const priorByCoord = new Map<string, TerminalJournalEntry>()
  for (const entry of priorEntries) {
    if (entry.type !== 'agent' && entry.type !== 'action' && entry.type !== 'sleep') continue
    priorByCoord.set(entryCoordKey(entry), entry)
  }

  const currentCoords = new Set<string>()
  const divergedAtByScope = new Map<string, number>()
  for (const ce of currentEntries) {
    const coord = entryCoordKey(ce)
    currentCoords.add(coord)
    const pe = priorByCoord.get(coord)
    let diverges = false
    if (pe === undefined) {
      diverges = true
    } else if (ce.type === 'action' || ce.type === 'action_started') {
      diverges = pe.type !== 'action' || ce.key !== pe.key || !pe.ok
    } else if (ce.type === 'sleep' || ce.type === 'sleep_started') {
      diverges = pe.type !== 'sleep' || ce.key !== pe.key
    } else {
      diverges =
        pe.type !== 'agent' ||
        ce.key !== pe.key ||
        (ce.type === 'agent_started' && !pe.ok) ||
        (ce.type === 'agent' && ce.ok !== pe.ok)
    }
    if (diverges) {
      const prevMin = divergedAtByScope.get(ce.scopePath) ?? Infinity
      if (ce.scopeCallIndex < prevMin) divergedAtByScope.set(ce.scopePath, ce.scopeCallIndex)
    }
  }

  const inheritedEntries = new Set<WorkflowJournalEntry>()
  const merged: WorkflowJournalEntry[] = [...currentEntries]
  for (const [coord, pe] of priorByCoord) {
    if (currentCoords.has(coord)) continue
    const scopeDivergedAt = divergedAtByScope.get(pe.scopePath) ?? Infinity
    if (pe.scopeCallIndex >= scopeDivergedAt) continue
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

/** Positive verdict for a workflow run whose script source resolved: gated on its journal being healthy. */
function workflowResumableVerdict(
  header: Extract<RunHeader, { kind: 'workflow' }>,
  scriptRes: { ok: true; script: string; scriptPath?: string; savedName?: string; skillSource?: WorkflowSkillRef },
  ctx: ResumabilityContext,
): RunResumabilityVerdict {
  const j = resolveMergedWorkflowJournal(header, ctx)
  if (!j.ok) return { resumable: false, code: j.code, reason: j.reason, journal: j.journal }
  return {
    resumable: true,
    kind: 'workflow',
    script: scriptRes.script,
    ...(scriptRes.scriptPath !== undefined ? { scriptPath: scriptRes.scriptPath } : {}),
    ...(scriptRes.savedName !== undefined ? { savedName: scriptRes.savedName } : {}),
    ...(scriptRes.skillSource !== undefined ? { skillSource: scriptRes.skillSource } : {}),
    journal: j.journal,
    ...(j.inheritedEntries.size > 0 ? { inheritedEntries: j.inheritedEntries } : {}),
  }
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

    let script: string | undefined
    let scriptPath: string | undefined
    let savedName: string | undefined
    let skillSource: WorkflowSkillRef | undefined
    if (!options.hasExplicitScriptOverride) {
      const scriptRes = resolvePersistedScript(header, detail, ctx)
      if (!scriptRes.ok) {
        return {
          resumable: false,
          code: 'validation_error',
          reason: `工作流 ${header.id} 未持久化脚本源，无法 resume；请显式提供 script/scriptPath/skill`,
        }
      }
      script = scriptRes.script
      scriptPath = scriptRes.scriptPath
      savedName = scriptRes.savedName
      skillSource = scriptRes.skillSource
    }
    const j = resolveMergedWorkflowJournal(header, ctx)
    if (!j.ok) return { resumable: false, code: j.code, reason: j.reason, journal: j.journal }
    return {
      resumable: true,
      kind: 'workflow',
      ...(script !== undefined ? { script } : {}),
      ...(scriptPath !== undefined ? { scriptPath } : {}),
      ...(savedName !== undefined ? { savedName } : {}),
      ...(skillSource !== undefined ? { skillSource } : {}),
      journal: j.journal,
      ...(j.inheritedEntries.size > 0 ? { inheritedEntries: j.inheritedEntries } : {}),
    }
  }

  // mode === 'terminal' (evaluates both failed and aborted terminal runs)
  if (header.status !== 'failed' && header.status !== 'aborted') {
    return { resumable: false, code: 'not_resumable_status', reason: `状态为 ${header.status}（仅 failed/aborted 支持续跑）` }
  }
  if (header.status === 'failed' && header.errorCode !== undefined && NON_RETRYABLE_ERROR_CODES.has(header.errorCode)) {
    return {
      resumable: false,
      code: header.errorCode,
      reason: `不可自动恢复错误：${header.error ?? header.errorCode}`,
    }
  }
  const takenOverBy = ctx.getTakenOverBy?.(header.id)
  if (takenOverBy !== undefined) {
    return { resumable: false, code: 'already_resumed', reason: `已被 ${takenOverBy} 接管续跑` }
  }

  if (header.kind === 'subagent') {
    if (detail.subagentSpec === undefined) {
      return {
        resumable: false,
        code: 'missing_subagent_spec',
        reason: '缺少持久化规格 subagentSpec',
      }
    }
    const exec = header.execution ?? detail.subagentMeta?.execution
    const hasHandle = exec?.conversationId !== undefined || exec?.executionId !== undefined
    if (!hasHandle) {
      return {
        resumable: false,
        code: 'missing_execution_handle',
        reason: '子会话尚未建立，无可执行续接句柄',
      }
    }
    return { resumable: true, kind: 'subagent', spec: detail.subagentSpec }
  }

  const scriptRes = resolvePersistedScript(header, detail, ctx)
  if (!scriptRes.ok) {
    return { resumable: false, code: 'missing_script_source', reason: '未持久化脚本源' }
  }
  return workflowResumableVerdict(header, scriptRes, ctx)
}

/**
 * Evaluates and writes authoritative `resumable` and `nonResumableCode` onto a settled RunHeader.
 * Non-interrupted (`running` / `completed`) headers have both fields cleared.
 */
export function applyTerminalResumability(
  header: RunHeader,
  detail: RunDetail,
  ctx: ResumabilityContext,
): void {
  if (header.status !== 'failed' && header.status !== 'aborted') {
    delete header.resumable
    delete header.nonResumableCode
    return
  }
  const verdict = inspectRunResumability(header, detail, ctx, { mode: 'terminal' })
  header.resumable = verdict.resumable
  if (!verdict.resumable && isWorkflowNonResumableCode(verdict.code)) {
    header.nonResumableCode = verdict.code
  } else {
    delete header.nonResumableCode
  }
}
