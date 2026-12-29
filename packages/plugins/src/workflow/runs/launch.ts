import { HelmxError, isPlainObject } from '@helmx/protocol'
import type { WorkflowPreset, WorkflowRunRequest } from '../../contracts.js'
import { automationTarget } from '../automation.js'
import { MAX_JOURNAL_ANCESTORS, MAX_JOURNAL_BYTES, MAX_JOURNAL_ROWS } from '../budgets.js'
import { materializeWorkflowDateRules } from '../date-rules.js'
import { mergeWorkflowArgs, normalizeWorkflowArgs, type WorkflowMeta } from '../dsl/index.js'
import type { PresetStore } from './library-store.js'
import { inspectRunResumability, type ResumabilityContext } from './recovery.js'
import { hasRedactedArgs } from './run-repository.js'
import type { ResolvedWorkflowScriptSource } from './script-source.js'
import type { DslWorkflowRunHeader, RunDetail, RunHeader, SubagentRunHeader } from './types.js'

type WorkflowOrigin =
  | { kind: 'direct' }
  | { kind: 'preset'; preset: WorkflowPreset }
  | { kind: 'rerun'; header: DslWorkflowRunHeader; detail: RunDetail }
  | { kind: 'resume'; header: DslWorkflowRunHeader; detail: RunDetail }

type LaunchOrigin = WorkflowOrigin | { kind: 'subagent'; header: SubagentRunHeader; detail: RunDetail; hasSources: boolean }

type LaunchTarget = Pick<DslWorkflowRunHeader, 'nodeId' | 'cwd' | 'profileId'>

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

export function resolveLaunchOrigin(
  request: WorkflowRunRequest,
  presets: PresetStore,
  loadRun: (id: string) => { header: RunHeader; detail: RunDetail },
): LaunchOrigin {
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

  if (request.preset !== undefined) {
    if (typeof request.preset !== 'string' || request.preset.trim() === '') throw new HelmxError('validation_error', 'preset 必须为非空字符串', 400)
    return { kind: 'preset', preset: presets.getRaw(request.preset.trim()) }
  }
  const priorId = request.rerunFromRunId !== undefined ? request.rerunFromRunId : request.resumeFromRunId
  if (priorId === undefined) return { kind: 'direct' }
  const { header, detail } = loadRun(priorId)
  if (request.rerunFromRunId !== undefined && header.kind === 'subagent') {
    throw new HelmxError('validation_error', `单子代理运行 ${header.id} 不支持 rerunFromRunId，请重新派工或对失败任务使用 resumeFromRunId`, 400, { runId: header.id })
  }
  assertResumeConversationMatch(header, request.conversationId)
  if (header.kind === 'subagent') return { kind: 'subagent', header, detail, hasSources: explicitSources.length > 0 }
  if (request.resumeFromRunId !== undefined) return { kind: 'resume', header, detail }
  if (request.args === undefined && hasRedactedArgs(detail)) {
    throw new HelmxError('redacted_args_cannot_replay', `运行 ${header.id} 的参数包含已脱敏的敏感字段，无法直接全新重跑；请显式传入 args 覆盖`, 409, { runId: header.id })
  }
  return { kind: 'rerun', header, detail }
}

export function hasLaunchTarget(target: LaunchTarget): boolean {
  return target.nodeId !== undefined || target.cwd !== undefined || target.profileId !== undefined
}

export function resolveWorkflowLocation(request: Pick<LaunchTarget, 'nodeId' | 'cwd'>, base?: Pick<LaunchTarget, 'nodeId' | 'cwd'>) {
  if (request.nodeId !== undefined && request.nodeId !== (base?.nodeId ?? 'local') && base?.cwd !== undefined && request.cwd === undefined) {
    throw new HelmxError('validation_error', `切换到节点 ${request.nodeId} 时请指定该节点上的绝对工作目录`, 400, { nodeId: request.nodeId })
  }
  return { nodeId: request.nodeId ?? base?.nodeId, cwd: request.cwd ?? base?.cwd }
}

export function resolveLaunchTarget(
  requested: LaunchTarget,
  conversationId: number | undefined,
  origin: WorkflowOrigin,
  automated: boolean,
): LaunchTarget {
  if (conversationId !== undefined) {
    if (hasLaunchTarget(requested)) {
      throw new HelmxError('validation_error', 'conversationId 与 nodeId/cwd/profileId 互斥：关联会话运行时靶点由会话继承，独立运行请省略 conversationId', 400, {
        conversationId, ...requested,
      })
    }
    if (origin.kind === 'preset' && hasLaunchTarget(origin.preset)) {
      throw new HelmxError('validation_error', `预设 "${origin.preset.id}" 绑定了独立运行靶点（nodeId/cwd/profileId），不能在指定会话下静默忽略；请省略 conversationId 以独立模式运行`, 400, {
        presetId: origin.preset.id, conversationId,
      })
    }
    return {}
  }
  if (origin.kind === 'direct') return requested
  if (origin.kind === 'resume') {
    for (const field of ['nodeId', 'cwd', 'profileId'] as const) {
      const reqVal = requested[field]
      const recVal = origin.header[field]
      if (reqVal !== undefined && reqVal !== recVal) {
        const cap = field[0]!.toUpperCase() + field.slice(1)
        throw new HelmxError('validation_error', `独立工作流 ${origin.header.id} 的 ${field}（${recVal ?? '默认'}）与请求的 ${reqVal} 不一致`, 400, {
          runId: origin.header.id,
          [`recorded${cap}`]: recVal,
          [`requested${cap}`]: reqVal,
        })
      }
    }
  }
  const inherited = origin.kind === 'preset' ? (automated ? automationTarget(origin.preset) : origin.preset) : origin.header
  return {
    ...resolveWorkflowLocation(requested, inherited),
    profileId: requested.profileId ?? inherited.profileId,
  }
}

export function resolveReplay(
  origin: Extract<WorkflowOrigin, { kind: 'resume' }>,
  override: ResolvedWorkflowScriptSource | undefined,
  context: ResumabilityContext,
) {
  const { header, detail } = origin
  const verdict = inspectRunResumability(header, detail, context, {
    mode: 'explicit_resume', hasExplicitScriptOverride: override !== undefined,
  })
  if (!verdict.resumable) {
    throw new HelmxError(verdict.code, verdict.reason, verdict.code === 'validation_error' ? 400 : 409, {
      priorRunId: header.id,
      ...(verdict.journal?.readFailed ?? {}),
    })
  }
  if (verdict.kind !== 'workflow') throw new Error('Expected workflow recovery journal')
  const { journal, script, scriptPath, savedName, skillSource } = verdict
  if (journal.historyFiles >= MAX_JOURNAL_ANCESTORS || journal.historyBytes >= MAX_JOURNAL_BYTES || journal.historyRows >= MAX_JOURNAL_ROWS) {
    throw new HelmxError('journal_read_failed', `运行 ${header.id} 的回放链已用完账本预算，无法追加续跑记录`, 409, { runId: header.id })
  }
  if (override) return { source: override, journal }
  if (script === undefined) throw new Error('Expected workflow recovery script')
  return { source: { script, scriptPath, savedName, skillSource }, journal }
}

export function prepareLaunchArgs(
  request: WorkflowRunRequest,
  origin: WorkflowOrigin,
  schema: WorkflowMeta['inputSchema'],
  checkedAt?: number,
  payload?: unknown,
) {
  const explicitArgs = normalizeWorkflowArgs(request.args)
  const preset = origin.kind === 'preset' ? origin.preset : undefined
  const reuseArgs = 'detail' in origin && request.args === undefined
  let args = reuseArgs ? origin.detail.args : explicitArgs
  if (preset !== undefined) {
    if (request.args === undefined) args = preset.args
    else if (preset.args !== undefined && isPlainObject(explicitArgs)) {
      const merged = mergeWorkflowArgs(preset.args, explicitArgs, schema)
      if (!merged.ok) throw new HelmxError('validation_error', `预设 "${preset.id}" 参数与本次 args 合并失败：${merged.message}`, 400, { presetId: preset.id })
      args = merged.args
    }
  }
  const createdAt = checkedAt ?? Date.now()
  args = materializeWorkflowDateRules({
    dateRules: request.dateRules === undefined ? preset?.dateRules : request.dateRules,
    inherited: request.dateRules === undefined,
    schema, args, explicitArgs, now: createdAt,
  })
  if (payload !== undefined) args = { ...(isPlainObject(args) ? args : {}), webhook: payload }
  return { args, createdAt, reuseArgs }
}
