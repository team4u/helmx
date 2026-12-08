/**
 * builtin:workflow 模型工具注册：subagent 与 SubagentWorkflow。
 *
 * - subagent：单子代理派生（人类默认后台建 Run，自动化同步走 ctx.host.spawnAgent 不污染 runs）；
 * - SubagentWorkflow：DSL 确定性编排脚本执行（内联 / 文件 / 已保存定义 / 续跑）。
 */
import {
  HelmxError,
  NODE_ID_PATTERN,
  agentTypeSyntaxError,
  isValidNodeId,
  redactJsonValue,
  s,
  safeResultText,
  type AgentExecutionInfo,
  type AgentSpawnRequest,
  type HelmxPluginContext,
} from '@helmx/protocol'
import {
  DEFAULT_MAX_SUBAGENT_DEPTH,
  HARD_MAX_SUBAGENT_DEPTH,
  extractWorktreeExecutionMeta,
  withWorkflowSpawnMeta,
  type WorkflowRunSummary,
} from '../contracts.js'
import {
  BACKGROUND_DELEGATION_GUIDELINE,
  BACKGROUND_STARTED_INSTRUCTION,
  DIRECT_WORK_GUIDELINE,
} from '../dispatch-guidelines.js'
import type { BackgroundPolicy } from './background.js'
import { canonicalJsonStringify, EFFORT_LEVELS, normalizeWorkflowArgs } from './dsl/index.js'
import {
  WORKFLOW_SKILL_SOURCE_SCHEMA,
  deriveSubagentNameFromPrompt,
  type RunHeader,
  type WorkflowService,
} from './runs/index.js'

/** 插件结构化结果仅保留执行底座实际回传的字段（worktree 经业务 meta 提取）。 */
export function executionOf(info: AgentExecutionInfo): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (info.nodeId !== undefined) out['nodeId'] = info.nodeId
  if (info.conversationId !== undefined) out['conversationId'] = info.conversationId
  if (info.executionId !== undefined) out['executionId'] = info.executionId
  if (info.effectiveCwd !== undefined) out['effectiveCwd'] = info.effectiveCwd
  const worktree = extractWorktreeExecutionMeta(info).worktree
  if (worktree !== undefined) out['worktree'] = { ...worktree }
  return out
}

interface SubagentSignatureInput {
  prompt: string
  label?: string
  agentType?: string
  nodeId?: string
  cwd?: string
  isolation?: string
  fork?: boolean
  resume?: string
  model?: string
  effort?: string
  gate?: string
  maxSubagentDepth?: number
  schema?: Record<string, unknown>
  attachments?: readonly string[]
}

function subagentCallSignature(input: SubagentSignatureInput, redact: (text: string) => string): string {
  const nonEmpty = (v: string | undefined) => (v !== undefined && v !== '' ? v : undefined)
  const nonEmptyRedacted = (v: string | undefined) => (v !== undefined && v !== '' ? redact(v) : undefined)
  const trimmedLabel = input.label?.trim() ?? ''
  const label = trimmedLabel !== '' ? redact(trimmedLabel) : undefined
  const attachments =
    input.attachments !== undefined && input.attachments.length > 0
      ? input.attachments.map((item) => redact(item))
      : undefined
  return canonicalJsonStringify({
    prompt: redact(input.prompt),
    ...(label !== undefined ? { label } : {}),
    ...(nonEmpty(input.agentType) !== undefined ? { agentType: input.agentType } : {}),
    ...(nonEmpty(input.nodeId) !== undefined ? { nodeId: input.nodeId } : {}),
    ...(nonEmptyRedacted(input.cwd) !== undefined ? { cwd: nonEmptyRedacted(input.cwd) } : {}),
    ...(input.isolation === 'worktree' ? { isolation: 'worktree' } : {}),
    ...(input.fork === true ? { fork: true } : {}),
    ...(nonEmpty(input.resume) !== undefined ? { resume: input.resume } : {}),
    ...(nonEmptyRedacted(input.model) !== undefined ? { model: nonEmptyRedacted(input.model) } : {}),
    ...(nonEmpty(input.effort) !== undefined ? { effort: input.effort } : {}),
    ...(nonEmptyRedacted(input.gate) !== undefined ? { gate: nonEmptyRedacted(input.gate) } : {}),
    ...(input.maxSubagentDepth !== undefined ? { maxSubagentDepth: input.maxSubagentDepth } : {}),
    ...(input.schema !== undefined ? { schema: redactJsonValue(input.schema, redact) } : {}),
    ...(attachments !== undefined ? { attachments } : {}),
  })
}

class InflightSubagentRegistry {
  private readonly entries = new Map<string, { readonly token: symbol; readonly callId?: string }>()

  findConflict(key: string, callId: string | undefined): { callId?: string } | undefined {
    const existing = this.entries.get(key)
    if (existing === undefined) return undefined
    if (callId !== undefined && existing.callId === callId) return undefined
    return existing.callId !== undefined ? { callId: existing.callId } : {}
  }

  claim(key: string, callId: string | undefined): () => void {
    const token = Symbol('subagent-claim')
    this.entries.set(key, { token, ...(callId !== undefined ? { callId } : {}) })
    return () => {
      if (this.entries.get(key)?.token === token) this.entries.delete(key)
    }
  }
}

/** 派工模型工具名：注册、派工能力声明与 UI 投影的唯一来源（消费者不得散落硬编码）。 */
export const SUBAGENT_TOOL_NAME = 'subagent' as const
export const SUBAGENT_WORKFLOW_TOOL_NAME = 'SubagentWorkflow' as const
export const WORKFLOW_DISPATCH_TOOL_NAMES: readonly string[] = [SUBAGENT_TOOL_NAME, SUBAGENT_WORKFLOW_TOOL_NAME]

type SubagentResumeResolution =
  | { ok: true; resume: string; inheritedAgentType?: string }
  | { ok: false; reason: string }

function activeRunMatchesTarget(
  run: ReturnType<WorkflowService['listActiveSubagentRuns']>[number],
  target: string,
): boolean {
  if (run.execution?.conversationId !== undefined && String(run.execution.conversationId) === target) return true
  if (run.childConversationIds?.some((id) => String(id) === target) === true) return true
  if (run.execution?.executionId === target) return true
  return run.spec.resume === target
}

/**
 * Resolve `subagent.resume` in `builtin:workflow` without leaking `wf_*` runIds into kernel:
 * - maps settled same-conversation subagent `runId`s to `executionId` / `conversationId` (and inherits
 *   external `agentType` when omitted);
 * - explicitly rejects running runs, active target collisions, cross-conversation runs, DSL workflows,
 *   and settled runs that never established an execution handle;
 * - passes unrecognized refs (`conversationId`, `agentId`, external `executionId`) through to kernel.
 */
function resolveSubagentResume(input: {
  rawResume: string
  conversationId: number
  callId: string | undefined
  explicitAgentType: string | undefined
  isHumanOwner: boolean
  findRunHeader?: (runId: string) => RunHeader | undefined
  listActiveSubagentRuns?: WorkflowService['listActiveSubagentRuns']
}): SubagentResumeResolution {
  const {
    rawResume,
    conversationId,
    callId,
    explicitAgentType,
    isHumanOwner,
    findRunHeader,
    listActiveSubagentRuns,
  } = input

  let normalizedResume = rawResume
  let inheritedAgentType: string | undefined

  const header = findRunHeader?.(rawResume)
  if (header !== undefined) {
    if (header.conversationId !== conversationId) {
      return {
        ok: false,
        reason: `Run '${rawResume}' belongs to conversation ${header.conversationId}, not current conversation ${conversationId}; refusing cross-conversation resume`,
      }
    }
    if (header.kind !== 'subagent') {
      if (header.status === 'running' || header.phase !== 'settled') {
        return {
          ok: false,
          reason: `Workflow run '${header.id}' is still running; do not poll or call resume — its result will be steered back to this conversation automatically upon settlement`,
        }
      }
      return {
        ok: false,
        reason: `Run '${header.id}' is a DSL workflow run, not a single subagent; use SubagentWorkflow({ resumeFromRunId: "${header.id}" }) to replay from checkpoint`,
      }
    }
    if (header.status === 'running' || header.phase !== 'settled') {
      const steerHint =
        isHumanOwner && header.execution?.conversationId !== undefined
          ? '; to send mid-run guidance, use workflow_steer'
          : ''
      return {
        ok: false,
        reason: `Subagent run '${header.id}' is still running; do not poll or call resume — its result will be steered back to this conversation automatically upon settlement${steerHint}`,
      }
    }

    const exec = header.execution
    const targetRef = exec?.executionId ?? (exec?.conversationId !== undefined ? String(exec.conversationId) : undefined)
    if (targetRef === undefined) {
      return {
        ok: false,
        reason: `Subagent run '${header.id}' (${header.status}) has no resumable execution handle (child execution was never established); start a fresh subagent call instead`,
      }
    }
    normalizedResume = targetRef
    if (
      exec?.conversationId === undefined &&
      exec?.executionId !== undefined &&
      explicitAgentType === undefined &&
      header.agentType !== undefined
    ) {
      inheritedAgentType = header.agentType
    }
  }

  const activeMatch = (listActiveSubagentRuns?.(conversationId) ?? []).find(
    (run) => (callId === undefined || run.parentToolCallId !== callId) && activeRunMatchesTarget(run, normalizedResume),
  )
  if (activeMatch !== undefined) {
    const isNativeActive =
      activeMatch.execution?.conversationId !== undefined ||
      (activeMatch.execution?.executionId === undefined && /^\d+$/.test(normalizedResume))
    const steerHint = isHumanOwner && isNativeActive ? '; to send mid-run guidance, use workflow_steer' : ''
    return {
      ok: false,
      reason: `Subagent target '${normalizedResume}' is currently executing in active run '${activeMatch.runId}'; do not poll or call resume — its result will be steered back to this conversation automatically upon settlement${steerHint}`,
    }
  }

  return {
    ok: true,
    resume: normalizedResume,
    ...(inheritedAgentType !== undefined ? { inheritedAgentType } : {}),
  }
}

export interface WorkflowToolDeps {
  workflows: WorkflowService
  assertCanSpawn(conversationId: number): void
  resolveBackground: BackgroundPolicy['resolveBackground']
  syncRunsDoc?: () => void
}

const subagentOutputSchema = s.object(
  {
    ok: s.boolean(),
    background: s.optional(s.boolean()),
    runId: s.optional(s.string()),
    status: s.optional(s.string()),
    result: s.optional(s.unknown()),
    execution: s.optional(
      s.object(
        {
          nodeId: s.optional(s.string()),
          conversationId: s.optional(s.number()),
          executionId: s.optional(s.string()),
          effectiveCwd: s.optional(s.string()),
          worktree: s.optional(
            s.object({ path: s.string(), branch: s.string() }, { additionalProperties: true }),
          ),
        },
        { additionalProperties: true },
      ),
    ),
  },
  { additionalProperties: true },
)

const subagentPresentationMetaSchema = s.object({
  ok: s.boolean(),
  background: s.optional(s.boolean()),
  runId: s.optional(s.string()),
  status: s.optional(s.string()),
  execution: s.optional(
    s.object({
      nodeId: s.optional(s.string()),
      conversationId: s.optional(s.number()),
      executionId: s.optional(s.string()),
      effectiveCwd: s.optional(s.string()),
      worktree: s.optional(
        s.object({
          id: s.optional(s.string()),
          path: s.string(),
          branch: s.string(),
        }),
      ),
    }),
  ),
})

const workflowOutputSchema = s.object(
  {
    ok: s.boolean(),
    background: s.optional(s.boolean()),
    summary: s.optional(s.unknown()),
  },
  { additionalProperties: true },
)

const workflowPresentationMetaSchema = s.object({
  ok: s.boolean(),
  background: s.optional(s.boolean()),
  runId: s.optional(s.string()),
  status: s.optional(s.string()),
  label: s.optional(s.string()),
})

const subagentInputSchema = s.object({
  prompt: s.string({ description: 'Task instructions' }),
  label: s.optional(s.string({ description: 'Short descriptive label (4-40 chars)' })),
  agentType: s.optional(
    s.string({
      description:
        "Profile ID from <available_profiles> (default assistant; fork inherits parent) or plugin external runtime '<namespace>:<kind>'. Never pass tier/<id> or provider/model here.",
    }),
  ),
  nodeId: s.optional(
    s.string({
      minLength: 1,
      maxLength: 128,
      pattern: NODE_ID_PATTERN,
      description:
        'Optional target compute node ID (omit to inherit current/parent node; "local" refers to the Hub process host, not the Docker host if Hub runs in a container; mutually exclusive with resume)',
    }),
  ),
  cwd: s.optional(
    s.string({ description: 'Absolute working directory override (never pass a manual git worktree path)' }),
  ),
  fork: s.optional(
    s.boolean({
      description:
        'Fork from parent context (native only; mutually exclusive with resume; defaults to leaf unless maxSubagentDepth is set)',
    }),
  ),
  background: s.optional(
    s.boolean({
      description:
        'Omit by default (human conversations auto-run in background and auto-report; automated/worker sessions run synchronously with parallel calls in one turn already concurrent). Never pass background: true; only pass background: false in top-level human conversations for seconds-long read-only queries',
    }),
  ),
  isolation: s.optional(
    s.enum(['worktree'] as const, {
      description:
        'Allocate a managed Git worktree (always use this for isolated edits instead of manual git worktree add + cwd)',
    }),
  ),
  schema: s.optional(s.anyObject({ description: 'JSON Schema for structured output' })),
  gate: s.optional(s.string({ description: 'Acceptance shell command (exit != 0 fails)' })),
  resume: s.optional(
    s.string({
      description:
        'Prior runId (wf_*), execution.conversationId, or executionId to continue a finished subagent (do not resume a running subagent; wait for automatic steer report, use workflow_steer for guidance, or use workflow_switch_model to change its model live/restart)',
    }),
  ),
  model: s.optional(
    s.string({
      description:
        "Model override: semantic tier 'tier/<id>' (see <available_model_tiers>) or 'provider/model'; inherits tier effort unless effort is set",
    }),
  ),
  effort: s.optional(
    s.enum(EFFORT_LEVELS, { description: 'Reasoning effort override (overrides tier preset)' }),
  ),
  maxSubagentDepth: s.optional(
    s.number({
      minimum: 1,
      maximum: HARD_MAX_SUBAGENT_DEPTH,
      description: `Subtree spawn-depth ceiling (1..${HARD_MAX_SUBAGENT_DEPTH}; default ${DEFAULT_MAX_SUBAGENT_DEPTH})`,
    }),
  ),
  attachments: s.optional(
    s.array(s.string(), { description: 'Artifact IDs passed to the subagent' }),
  ),
})

const workflowToolInputSchema = s.object({
  script: s.optional(s.string({ description: 'Inline DSL script source' })),
  scriptPath: s.optional(
    s.string({
      description: 'Script file path on the conversation node (relative paths resolve against conversation cwd)',
    }),
  ),
  name: s.optional(s.string({ description: 'Saved workflow name' })),
  skill: s.optional(WORKFLOW_SKILL_SOURCE_SCHEMA),
  label: s.optional(s.string({ description: 'Display label override' })),
  args: s.optional(s.unknown({ description: 'JSON input passed as args' })),
  resumeFromRunId: s.optional(s.string({ description: 'Existing runId to replay from checkpoint' })),
  background: s.optional(
    s.boolean({
      description:
        'Omit by default (human conversations auto-run in background and auto-report; automated/worker sessions run synchronously with parallel calls in one turn already concurrent). Never pass background: true; only pass background: false in top-level human conversations for seconds-long read-only queries',
    }),
  ),
})

function presentationExecutionOf(info: AgentExecutionInfo): Record<string, unknown> | undefined {
  const full = executionOf(info)
  const out: Record<string, unknown> = {}
  if (full['nodeId'] !== undefined) out['nodeId'] = full['nodeId']
  if (full['conversationId'] !== undefined) out['conversationId'] = full['conversationId']
  if (full['executionId'] !== undefined) out['executionId'] = full['executionId']
  if (full['effectiveCwd'] !== undefined) out['effectiveCwd'] = full['effectiveCwd']
  const wt = full['worktree']
  if (wt !== null && typeof wt === 'object' && !Array.isArray(wt)) {
    const wtRec = wt as Record<string, unknown>
    out['worktree'] = {
      ...(typeof wtRec['id'] === 'string' && wtRec['id'] !== '' ? { id: wtRec['id'] } : {}),
      path: wtRec['path'],
      branch: wtRec['branch'],
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function subagentError(text: string, result: string) {
  return {
    output: [{ type: 'text' as const, text }],
    isError: true,
    structuredOutput: { ok: false, result },
    presentationMeta: { ok: false },
  }
}

function workflowError(text: string, summary: string, status?: string) {
  return {
    output: [{ type: 'text' as const, text }],
    isError: true,
    structuredOutput: { ok: false, summary },
    presentationMeta: status !== undefined ? { ok: false, status } : { ok: false },
  }
}

function workflowPresentationMeta(
  run: Pick<WorkflowRunSummary, 'id' | 'status' | 'name'>,
  background = false,
): Record<string, unknown> {
  const failed = run.status === 'failed' || run.status === 'aborted'
  const trimmedName = run.name.trim()
  const label = trimmedName.length > 200 ? trimmedName.slice(0, 200) : trimmedName
  return {
    ok: background ? true : !failed,
    ...(background ? { background: true } : {}),
    runId: run.id,
    status: run.status,
    ...(label !== '' ? { label } : {}),
  }
}

/** 仅对仍在 running 的后台句柄追加「未完成、等自动汇报、不要轮询」提示；终态重放不得谎称仍在执行。 */
function backgroundStartedBlocks(status: string): Array<{ type: 'text'; text: string }> {
  return status === 'running' ? [{ type: 'text' as const, text: BACKGROUND_STARTED_INSTRUCTION }] : []
}

function workflowResultEnvelope(run: WorkflowRunSummary) {
  const failed = run.status === 'failed' || run.status === 'aborted'
  return {
    output: [{ type: 'text' as const, text: safeResultText(run) }],
    ...(failed ? { isError: true } : {}),
    structuredOutput: { ok: !failed, summary: run },
    presentationMeta: workflowPresentationMeta(run),
  }
}

function workflowBackgroundHandle(run: WorkflowRunSummary) {
  const payload = { ok: true, background: true, summary: run }
  return {
    // 第二段只面向模型：明确「已启动、未完成、等自动汇报、不要轮询」；structuredOutput/presentationMeta 保持纯数据。
    // 已终态的重放句柄不再谎称「仍在执行」。
    output: [
      { type: 'text' as const, text: safeResultText(payload) },
      ...backgroundStartedBlocks(run.status),
    ],
    structuredOutput: payload,
    presentationMeta: workflowPresentationMeta(run, true),
  }
}

export function registerWorkflowTools(ctx: HelmxPluginContext, deps: WorkflowToolDeps): void {
  const { workflows, assertCanSpawn, resolveBackground, syncRunsDoc } = deps
  const inflightSubagents = new InflightSubagentRegistry()

  // ---- 模型工具：subagent ----
  ctx.tool({
    name: SUBAGENT_TOOL_NAME,
    replay: 'safe',
    // 默认「自己做」必须留在每回合可见的指引里：技能手册按需加载，抵不过三个派工工具各自的无条件推荐。
    // 派工门槛与「人类后台 / 自动化同步」的区分由 dispatch-guidelines 单一来源提供，swarm 指引共用同一套规则。
    // background 操作细则由 background 参数描述与技能手册承载，不在此重复。
    promptGuidelines: [
      DIRECT_WORK_GUIDELINE,
      BACKGROUND_DELEGATION_GUIDELINE,
      'Use subagent for one self-contained subtask that returns a single result (for an isolated code change, pass isolation: "worktree" and give the child non-overlapping ownership); use SubagentWorkflow only when a fixed graph genuinely needs parallel branches, staged gates, reusable saved runs, or checkpoint replay; use a peer collaboration board when available for open-ended multi-round peer collaboration.',
    ],
    description:
      'Spawn a subagent for one self-contained task (use SubagentWorkflow for fixed graphs that truly need parallelism, gates, reuse, or replay). Omit background by default: human conversations auto-run in background and auto-report; automated sessions run synchronously (and parallel calls in one turn run concurrently); never pass background: true. A background call returns a started handle, not a completed result — wait for the automatic report instead of polling. Concurrent identical calls are rejected (pass distinct label values for parallel probes). See load_skill({ skillId: "workflow", path: "references/subagents.md" }).',
    inputSchema: subagentInputSchema,
    structuredOutputSchema: subagentOutputSchema,
    presentationMetaSchema: subagentPresentationMetaSchema,
    async execute(args, context) {
      const a = args as Record<string, unknown>
      let label: string | undefined
      if (a['label'] !== undefined) {
        if (typeof a['label'] !== 'string') {
          return subagentError('subagent_failed: label 必须为 string', 'invalid label: 必须为 string')
        }
        const trimmed = a['label'].trim()
        if (trimmed !== '') label = trimmed
      }
      if (a['maxSubagentDepth'] !== undefined) {
        const raw = a['maxSubagentDepth']
        if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > HARD_MAX_SUBAGENT_DEPTH) {
          return subagentError(
            `subagent_failed: maxSubagentDepth 必须是 1..${HARD_MAX_SUBAGENT_DEPTH} 的整数（收到 ${JSON.stringify(raw)}）`,
            `invalid maxSubagentDepth: ${JSON.stringify(raw)}`,
          )
        }
      }
      if (a['isolation'] !== undefined && a['isolation'] !== 'worktree') {
        return subagentError(
          `subagent_failed: isolation 仅允许 'worktree'（收到 ${JSON.stringify(a['isolation'])}），不合法值绝不静默丢弃`,
          `invalid isolation: ${JSON.stringify(a['isolation'])}`,
        )
      }
      if (a['attachments'] !== undefined) {
        const list = a['attachments']
        if (!Array.isArray(list) || list.some((item) => typeof item !== 'string' || item.trim().length === 0)) {
          return subagentError('subagent_failed: attachments 需为非空字符串数组（产物 ID 列表）', 'invalid attachments: 需为非空字符串数组')
        }
      }
      if (a['background'] !== undefined && typeof a['background'] !== 'boolean') {
        return subagentError('subagent_failed: background 必须为 boolean', 'invalid background: 必须为 boolean')
      }
      if (a['fork'] !== undefined && typeof a['fork'] !== 'boolean') {
        return subagentError('subagent_failed: fork 必须为 boolean', 'invalid fork: 必须为 boolean')
      }
      let rawResume: string | undefined
      if (a['resume'] !== undefined) {
        if (typeof a['resume'] !== 'string' || a['resume'].trim() === '') {
          return subagentError('subagent_failed: resume 必须为非空字符串', 'invalid resume: 必须为非空字符串')
        }
        rawResume = a['resume'].trim()
      }
      if (a['fork'] === true && rawResume !== undefined) {
        return subagentError('subagent_failed: fork 与 resume 互斥，不能同时从父会话分叉并续接既有子会话', 'fork 与 resume 互斥')
      }
      let nodeId: string | undefined
      if (a['nodeId'] !== undefined) {
        if (!isValidNodeId(a['nodeId'])) {
          return subagentError(
            `subagent_failed: nodeId 非法（收到 ${JSON.stringify(a['nodeId'])}），需匹配 ${NODE_ID_PATTERN}`,
            `invalid nodeId: ${JSON.stringify(a['nodeId'])}`,
          )
        }
        if (rawResume !== undefined) {
          return subagentError('subagent_failed: nodeId 与 resume 互斥，不能在续接既有子会话时切换计算节点', 'nodeId 与 resume 互斥')
        }
        nodeId = a['nodeId']
      }
      let explicitAgentType: string | undefined
      if (a['agentType'] !== undefined) {
        if (typeof a['agentType'] !== 'string') {
          const err = `agentType must be a string (received ${a['agentType'] === null ? 'null' : typeof a['agentType']})`
          return subagentError(`subagent_failed: ${err}`, err)
        }
        const err = agentTypeSyntaxError(a['agentType'])
        if (err !== undefined) {
          return subagentError(`subagent_failed: ${err}`, err)
        }
        explicitAgentType = a['agentType']
      }
      const backgroundChoice = resolveBackground(
        context.conversationId,
        a['background'] === undefined ? undefined : a['background'] === true,
      )
      if (!backgroundChoice.ok) {
        return subagentError(`subagent_failed: ${backgroundChoice.message}`, backgroundChoice.reason)
      }

      let resolved: AgentExecutionInfo | undefined
      const recordAbortFallback = (info: AgentExecutionInfo): void => {
        const exec = executionOf(info)
        const execMeta = presentationExecutionOf(info)
        context.setAbortFallback?.({
          output: safeResultText({ ok: false, status: 'aborted', execution: exec }),
          presentationMeta: {
            ok: false,
            status: 'aborted',
            ...(execMeta !== undefined ? { execution: execMeta } : {}),
          },
        })
      }
      const formatBackgroundHandle = (runId: string, exec?: AgentExecutionInfo) => {
        const summary = workflows.getRun(runId)
        const headerExec =
          exec ??
          (() => {
            const loaded = workflows.loadRunHeaderAndDetail(runId)
            return loaded.header.kind === 'subagent' ? loaded.header.execution : undefined
          })()
        const payload = {
          ok: true,
          background: true,
          runId: summary.id,
          status: summary.status,
          ...(headerExec !== undefined ? { execution: executionOf(headerExec) } : {}),
        }
        const execMeta = headerExec !== undefined ? presentationExecutionOf(headerExec) : undefined
        return {
          // 第二段只面向模型：后台句柄是「已启动」而非「已完成」，等自动汇报，不要轮询或 resume。
          output: [
            { type: 'text' as const, text: safeResultText(payload) },
            ...backgroundStartedBlocks(summary.status),
          ],
          structuredOutput: payload,
          presentationMeta: {
            ok: true,
            background: true,
            runId: summary.id,
            status: summary.status,
            ...(execMeta !== undefined ? { execution: execMeta } : {}),
          },
        }
      }

      const redact = (text: string) => ctx.host.redact(text)
      const hasCallId = typeof context.callId === 'string' && context.callId !== ''
      const existingBgRun =
        backgroundChoice.background && hasCallId
          ? workflows.findRunByParentToolCall(context.conversationId, context.callId!)
          : undefined
      if (existingBgRun !== undefined) {
        if (
          existingBgRun.notifyParentOnSettle === false &&
          (existingBgRun.status === 'failed' || existingBgRun.status === 'aborted')
        ) {
          const message = existingBgRun.error ?? '后台子代理启动前失败'
          return subagentError(`subagent_failed: ${message}`, message)
        }
        syncRunsDoc?.()
        return formatBackgroundHandle(existingBgRun.id, existingBgRun.kind === 'subagent' ? existingBgRun.execution : undefined)
      }
      const existingSyncChild =
        !backgroundChoice.background && hasCallId && rawResume === undefined
          ? ctx.host
              .listConversations()
              .find((c) => c.parentConversationId === context.conversationId && c.parentToolCallId === context.callId)
          : undefined

      let resolvedResume: string | undefined
      let effectiveAgentType = explicitAgentType
      if (rawResume !== undefined && existingSyncChild === undefined) {
        const hostWithOwnership = ctx.host as HelmxPluginContext['host'] & {
          getConversationOwnership?: (id: number) => 'helmx' | 'human'
        }
        const isHumanOwner =
          typeof hostWithOwnership.getConversationOwnership === 'function'
            ? hostWithOwnership.getConversationOwnership(context.conversationId) === 'human'
            : backgroundChoice.background
        const resumeResolution = resolveSubagentResume({
          rawResume,
          conversationId: context.conversationId,
          callId: context.callId,
          explicitAgentType,
          isHumanOwner,
          findRunHeader: (runId) => workflows.findRunHeader?.(runId),
          listActiveSubagentRuns: (convId) => workflows.listActiveSubagentRuns?.(convId) ?? [],
        })
        if (!resumeResolution.ok) {
          return subagentError(`subagent_failed: ${resumeResolution.reason}`, resumeResolution.reason)
        }
        resolvedResume = resumeResolution.resume
        effectiveAgentType = explicitAgentType ?? resumeResolution.inheritedAgentType
      }

      let releaseClaim: (() => void) | undefined
      if (existingSyncChild === undefined) {
        const signature = subagentCallSignature(
          {
            prompt: String(a['prompt']),
            ...(label !== undefined ? { label } : {}),
            ...(effectiveAgentType !== undefined ? { agentType: effectiveAgentType } : {}),
            ...(nodeId !== undefined ? { nodeId } : {}),
            ...(a['cwd'] !== undefined ? { cwd: String(a['cwd']) } : {}),
            ...(a['isolation'] !== undefined ? { isolation: 'worktree' } : {}),
            ...(a['fork'] === true ? { fork: true } : {}),
            ...(resolvedResume !== undefined ? { resume: resolvedResume } : {}),
            ...(a['model'] !== undefined ? { model: String(a['model']) } : {}),
            ...(a['effort'] !== undefined ? { effort: String(a['effort']) } : {}),
            ...(a['gate'] !== undefined ? { gate: String(a['gate']) } : {}),
            ...(a['maxSubagentDepth'] !== undefined ? { maxSubagentDepth: Number(a['maxSubagentDepth']) } : {}),
            ...(a['schema'] !== undefined ? { schema: a['schema'] as Record<string, unknown> } : {}),
            ...(Array.isArray(a['attachments']) ? { attachments: a['attachments'] as string[] } : {}),
          },
          redact,
        )
        const dedupKey = `${context.conversationId}\u0000${signature}`
        const inflightConflict = inflightSubagents.findConflict(dedupKey, context.callId)
        if (inflightConflict !== undefined) {
          const reason =
            inflightConflict.callId !== undefined
              ? `duplicate_subagent_call: identical subagent call is already in flight (callId=${inflightConflict.callId}); wait for it or pass a distinct label for intentional parallel copies`
              : 'duplicate_subagent_call: identical subagent call is already in flight; wait for it or pass a distinct label for intentional parallel copies'
          return subagentError(`subagent_failed: ${reason}`, reason)
        }
        const activeDuplicate = (workflows.listActiveSubagentRuns?.(context.conversationId) ?? []).find(
          (run) =>
            (context.callId === undefined || run.parentToolCallId !== context.callId) &&
            subagentCallSignature(run.spec, redact) === signature,
        )
        if (activeDuplicate !== undefined) {
          const reason = `duplicate_subagent_call: identical subagent run ${activeDuplicate.runId} is already running; wait for its completion report or pass a distinct label for intentional parallel copies`
          return subagentError(`subagent_failed: ${reason}`, reason)
        }
        releaseClaim = inflightSubagents.claim(dedupKey, context.callId)
      }

      try {
        if (backgroundChoice.background) {
          assertCanSpawn(context.conversationId)
          const request: AgentSpawnRequest = {
            parentConversationId: context.conversationId,
            ...(context.callId !== undefined ? { parentToolCallId: context.callId } : {}),
            prompt: String(a['prompt']),
            ...(label !== undefined && resolvedResume === undefined ? { title: label } : {}),
            ...(effectiveAgentType !== undefined ? { agentType: effectiveAgentType } : {}),
            ...(nodeId !== undefined ? { nodeId } : {}),
            ...(a['cwd'] !== undefined ? { cwd: String(a['cwd']) } : {}),
            ...(a['fork'] === true ? { fork: true } : {}),
            ...(a['isolation'] !== undefined ? { isolation: 'worktree' } : {}),
            ...(a['schema'] !== undefined ? { schema: a['schema'] as Record<string, unknown> } : {}),
            ...(a['gate'] !== undefined ? { gate: String(a['gate']) } : {}),
            ...(resolvedResume !== undefined ? { resume: resolvedResume } : {}),
            ...(a['model'] !== undefined ? { model: String(a['model']) } : {}),
            ...(a['effort'] !== undefined ? { effort: String(a['effort']) } : {}),
            ...(a['maxSubagentDepth'] !== undefined
              ? { meta: withWorkflowSpawnMeta(undefined, { maxSubagentDepth: Number(a['maxSubagentDepth']) }) }
              : {}),
            ...(Array.isArray(a['attachments']) ? { attachments: a['attachments'] as string[] } : {}),
            onResolved: (info) => {
              resolved = info
              recordAbortFallback(info)
            },
            signal: context.signal,
          }
          const started = await workflows.startBackgroundAgent(request, {
            parentToolCallId: context.callId,
            ...(label !== undefined ? { label } : {}),
            notifyParentOnSettle: true,
          })
          syncRunsDoc?.()
          return formatBackgroundHandle(started.run.id, started.execution)
        }

        // 同步路径：直调 ctx.host.spawnAgent，不落 WorkflowRun；优雅重启重放时按 (parent, callId) 原位 reattach。
        const existingChild = existingSyncChild
        if (existingChild === undefined) assertCanSpawn(context.conversationId)

        const requestId = hasCallId ? `helmx:spawn:${context.conversationId}:${context.callId}` : undefined
        const syncTitle =
          existingChild === undefined && resolvedResume === undefined
            ? label !== undefined
              ? redact(label)
              : deriveSubagentNameFromPrompt(String(a['prompt']), redact)
            : undefined
        const syncRequest: AgentSpawnRequest = {
          parentConversationId: context.conversationId,
          ...(context.callId !== undefined ? { parentToolCallId: context.callId } : {}),
          ...(requestId !== undefined ? { requestId } : {}),
          prompt: String(a['prompt']),
          ...(effectiveAgentType !== undefined ? { agentType: effectiveAgentType } : {}),
          ...(a['isolation'] !== undefined ? { isolation: 'worktree' } : {}),
          ...(a['schema'] !== undefined ? { schema: a['schema'] as Record<string, unknown> } : {}),
          ...(a['gate'] !== undefined ? { gate: String(a['gate']) } : {}),
          ...(a['maxSubagentDepth'] !== undefined
            ? { meta: withWorkflowSpawnMeta(undefined, { maxSubagentDepth: Number(a['maxSubagentDepth']) }) }
            : {}),
          ...(existingChild !== undefined
            ? {
                reattach: {
                  conversationId: existingChild.id,
                  ...(existingChild.cwd !== '' ? { effectiveCwd: existingChild.cwd } : {}),
                },
              }
            : {
                ...(syncTitle !== undefined ? { title: syncTitle } : {}),
                ...(nodeId !== undefined ? { nodeId } : {}),
                ...(a['cwd'] !== undefined ? { cwd: String(a['cwd']) } : {}),
                ...(a['fork'] === true ? { fork: true } : {}),
                ...(resolvedResume !== undefined ? { resume: resolvedResume } : {}),
                ...(a['model'] !== undefined ? { model: String(a['model']) } : {}),
                ...(a['effort'] !== undefined ? { effort: String(a['effort']) } : {}),
                ...(Array.isArray(a['attachments']) ? { attachments: a['attachments'] as string[] } : {}),
              }),
          onResolved: (info) => {
            resolved = info
            recordAbortFallback(info)
          },
          signal: context.signal,
        }
        const raw = await ctx.host.spawnAgent(syncRequest)
        const payload = {
          ok: true,
          result: raw,
          ...(resolved !== undefined ? { execution: executionOf(resolved) } : {}),
        }
        const execMeta = resolved !== undefined ? presentationExecutionOf(resolved) : undefined
        return {
          output: [{ type: 'text' as const, text: safeResultText(payload) }],
          structuredOutput: payload,
          presentationMeta: {
            ok: true,
            status: 'completed',
            ...(execMeta !== undefined ? { execution: execMeta } : {}),
          },
        }
      } catch (error) {
        if (workflows.isHostClosing() && workflows.isAutoRecoverOnRestart() && context.signal?.aborted) {
          throw error
        }
        const message = error instanceof Error ? error.message : String(error)
        const execMeta = resolved !== undefined ? presentationExecutionOf(resolved) : undefined
        const errorText =
          resolved !== undefined
            ? `subagent_failed: ${message}\n${safeResultText({ execution: executionOf(resolved) })}`
            : `subagent_failed: ${message}`
        return {
          output: [{ type: 'text' as const, text: errorText }],
          isError: true,
          structuredOutput: {
            ok: false,
            result: message,
            ...(resolved !== undefined ? { execution: executionOf(resolved) } : {}),
          },
          presentationMeta: {
            ok: false,
            status: 'failed',
            ...(execMeta !== undefined ? { execution: execMeta } : {}),
          },
        }
      } finally {
        releaseClaim?.()
      }
    },
  })

  // ---- 模型工具：SubagentWorkflow ----
  ctx.tool({
    name: SUBAGENT_WORKFLOW_TOOL_NAME,
    replay: 'safe',
    promptGuidelines: [
      DIRECT_WORK_GUIDELINE,
      BACKGROUND_DELEGATION_GUIDELINE,
      'Reserve SubagentWorkflow for a fixed graph that genuinely needs parallel branches, staged gates, reusable saved runs, or checkpoint replay; a fixed sequence of steps alone is not a reason — do the steps in the current turn. Not for a single self-contained subtask (subagent) or open-ended peer negotiation (peer collaboration board when available). Read load_skill({ skillId: "workflow", path: "references/dsl.md" }) before writing non-trivial scripts.',
    ],
    description:
      'Run a deterministic SubagentWorkflow JS script when the execution graph is fixed upfront and genuinely needs parallelism, gates, reuse, or checkpoint replay (not merely a fixed sequence of steps). Provide exactly one of script, scriptPath, name, or skill ({ skillId, path }) (or only resumeFromRunId to replay). Omit background by default: human conversations auto-run in background and auto-report; automated sessions run synchronously (and parallel calls in one turn run concurrently); never pass background: true. A background call returns a started handle, not a completed result — wait for the automatic report instead of polling.',
    inputSchema: workflowToolInputSchema,
    structuredOutputSchema: workflowOutputSchema,
    presentationMetaSchema: workflowPresentationMetaSchema,
    async execute(args, context) {
      const a = args as Record<string, unknown>
      if (a['label'] !== undefined && (typeof a['label'] !== 'string' || a['label'].trim() === '')) {
        return workflowError('workflow_failed: label 必须为非空字符串', 'invalid label: 必须为非空字符串')
      }
      if (a['background'] !== undefined && typeof a['background'] !== 'boolean') {
        return workflowError('workflow_failed: background 必须为 boolean', 'invalid background: 必须为 boolean')
      }
      const backgroundChoice = resolveBackground(
        context.conversationId,
        a['background'] === undefined ? undefined : a['background'] === true,
      )
      if (!backgroundChoice.ok) {
        return workflowError(`workflow_failed: ${backgroundChoice.message}`, backgroundChoice.reason)
      }

      const waitAndFinishSync = async (runId: string) => {
        const current = workflows.getRun(runId)
        if (current.status !== 'running') {
          syncRunsDoc?.()
          return workflowResultEnvelope(current)
        }
        const onAbort = () => {
          if (workflows.isAutoRecoverOnRestart() && workflows.isHostClosing()) return
          void workflows.abort(runId).catch(() => {})
        }
        context.signal?.addEventListener('abort', onAbort, { once: true })
        if (context.signal?.aborted) onAbort()
        try {
          await workflows.wait(runId)
          if (workflows.isHostClosing() && workflows.isAutoRecoverOnRestart() && context.signal?.aborted) {
            throw new HelmxError('aborted', '宿主优雅关停挂起，等待重启后重放', 409)
          }
          return workflowResultEnvelope(workflows.getRun(runId))
        } finally {
          context.signal?.removeEventListener('abort', onAbort)
          syncRunsDoc?.()
        }
      }

      try {
        if (typeof context.callId === 'string' && context.callId !== '') {
          const existing = workflows.findRunByParentToolCall(context.conversationId, context.callId)
          if (existing !== undefined) {
            if (backgroundChoice.background) {
              syncRunsDoc?.()
              return workflowBackgroundHandle(workflows.getRun(existing.id))
            }
            return await waitAndFinishSync(existing.id)
          }
        }

        assertCanSpawn(context.conversationId)
        const input: Record<string, unknown> = {}
        if (a['script'] !== undefined) input['script'] = String(a['script'])
        if (a['scriptPath'] !== undefined) input['scriptPath'] = String(a['scriptPath'])
        if (a['name'] !== undefined) input['name'] = String(a['name'])
        if (a['skill'] !== undefined) input['skill'] = a['skill']
        if (a['label'] !== undefined) input['label'] = (a['label'] as string).trim()
        if (a['args'] !== undefined) input['args'] = normalizeWorkflowArgs(a['args'])
        if (a['resumeFromRunId'] !== undefined) input['resumeFromRunId'] = String(a['resumeFromRunId'])
        const started = await workflows.run(
          { ...input, conversationId: context.conversationId },
          {
            ...(context.callId !== undefined ? { parentToolCallId: context.callId } : {}),
            notifyParentOnSettle: backgroundChoice.background,
          },
        )
        if (backgroundChoice.background) {
          syncRunsDoc?.()
          return workflowBackgroundHandle(started)
        }
        return await waitAndFinishSync(started.id)
      } catch (error) {
        if (workflows.isHostClosing() && workflows.isAutoRecoverOnRestart() && context.signal?.aborted) {
          throw error
        }
        const message = error instanceof Error ? error.message : String(error)
        return workflowError(`workflow_failed: ${message}`, message, 'failed')
      }
    },
  })
}
