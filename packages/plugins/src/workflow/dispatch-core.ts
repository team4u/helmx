/**
 * Shared execution core for `builtin:workflow` single-subagent and deterministic DSL graph dispatch.
 *
 * Consumed by both:
 * - Native model tools (`ctx.tool('subagent')` & `ctx.tool('SubagentWorkflow')` in `./tools.ts`,
 *   preserving `callId` dedup, restart `reattach`, `setAbortFallback`, and `<ExecutionCard>` presentationMeta);
 * - Public `exposeToPrompt: false` actions (`builtin:workflow.subagent` & `builtin:workflow.run_graph`
 *   in `./actions.ts`, projecting parity onto `/api/mcp`, CLI, and HTTP without duplicating LLM tool prompts).
 */
import {
  HelmxError,
  NODE_ID_PATTERN,
  agentTypeSyntaxError,
  isValidNodeId,
  redactJsonValue,
  s,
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

export function presentationExecutionOf(info: AgentExecutionInfo): Record<string, unknown> | undefined {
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

export class InflightSubagentRegistry {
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

export const subagentOutputSchema = s.object(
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

export const subagentPresentationMetaSchema = s.object({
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

export const workflowOutputSchema = s.object(
  {
    ok: s.boolean(),
    background: s.optional(s.boolean()),
    summary: s.optional(s.unknown()),
  },
  { additionalProperties: true },
)

export const workflowPresentationMetaSchema = s.object({
  ok: s.boolean(),
  background: s.optional(s.boolean()),
  runId: s.optional(s.string()),
  status: s.optional(s.string()),
  label: s.optional(s.string()),
})

export const subagentInputSchema = s.object({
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

export const workflowToolInputSchema = s.object({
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

/**
 * Structured dispatch failure carrying both the HTTP/CLI/MCP `HelmxError` code/status
 * and the exact tool-surface message/result pair for `ctx.tool` adapters.
 */
export class WorkflowDispatchError extends HelmxError {
  readonly toolMessage: string
  readonly toolResult: string

  constructor(code: string, message: string, status: number, toolResult = message, toolMessage = message) {
    super(code, message, status)
    this.name = 'WorkflowDispatchError'
    this.toolMessage = toolMessage
    this.toolResult = toolResult
  }
}

export interface WorkflowDispatchCoreDeps {
  workflows: WorkflowService
  assertCanSpawn(conversationId: number): void
  resolveBackground: BackgroundPolicy['resolveBackground']
  inflightSubagents: InflightSubagentRegistry
  syncRunsDoc?: () => void
}

export interface WorkflowDispatchCallContext {
  conversationId: number
  callId?: string
  signal?: AbortSignal
  onResolved?: (info: AgentExecutionInfo) => void
}

export type SubagentDispatchOutcome =
  | {
      kind: 'background'
      runId: string
      status: string
      execution?: AgentExecutionInfo
      payload: {
        ok: true
        background: true
        runId: string
        status: string
        execution?: Record<string, unknown>
      }
    }
  | {
      kind: 'sync'
      result: unknown
      execution?: AgentExecutionInfo
      payload: {
        ok: true
        result: unknown
        execution?: Record<string, unknown>
      }
    }

export type WorkflowGraphDispatchOutcome =
  | {
      kind: 'background'
      run: WorkflowRunSummary
      payload: { ok: true; background: true; summary: WorkflowRunSummary }
    }
  | {
      kind: 'sync'
      run: WorkflowRunSummary
      payload: { ok: boolean; summary: WorkflowRunSummary }
    }

function buildBackgroundSubagentOutcome(
  workflows: WorkflowService,
  runId: string,
  exec?: AgentExecutionInfo,
): SubagentDispatchOutcome {
  const summary = workflows.getRun(runId)
  const headerExec =
    exec ??
    (() => {
      const loaded = workflows.loadRunHeaderAndDetail(runId)
      return loaded.header.kind === 'subagent' ? loaded.header.execution : undefined
    })()
  const payload = {
    ok: true as const,
    background: true as const,
    runId: summary.id,
    status: summary.status,
    ...(headerExec !== undefined ? { execution: executionOf(headerExec) } : {}),
  }
  return {
    kind: 'background',
    runId: summary.id,
    status: summary.status,
    ...(headerExec !== undefined ? { execution: headerExec } : {}),
    payload,
  }
}

export async function executeSubagentDispatch(
  ctx: HelmxPluginContext,
  deps: WorkflowDispatchCoreDeps,
  args: Record<string, unknown>,
  execCtx: WorkflowDispatchCallContext,
): Promise<SubagentDispatchOutcome> {
  const { workflows, assertCanSpawn, resolveBackground, inflightSubagents, syncRunsDoc } = deps

  let label: string | undefined
  if (args['label'] !== undefined) {
    if (typeof args['label'] !== 'string') {
      throw new WorkflowDispatchError('validation_error', 'label 必须为 string', 400, 'invalid label: 必须为 string')
    }
    const trimmed = args['label'].trim()
    if (trimmed !== '') label = trimmed
  }
  if (args['maxSubagentDepth'] !== undefined) {
    const raw = args['maxSubagentDepth']
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > HARD_MAX_SUBAGENT_DEPTH) {
      throw new WorkflowDispatchError(
        'validation_error',
        `maxSubagentDepth 必须是 1..${HARD_MAX_SUBAGENT_DEPTH} 的整数（收到 ${JSON.stringify(raw)}）`,
        400,
        `invalid maxSubagentDepth: ${JSON.stringify(raw)}`,
      )
    }
  }
  if (args['isolation'] !== undefined && args['isolation'] !== 'worktree') {
    throw new WorkflowDispatchError(
      'validation_error',
      `isolation 仅允许 'worktree'（收到 ${JSON.stringify(args['isolation'])}），不合法值绝不静默丢弃`,
      400,
      `invalid isolation: ${JSON.stringify(args['isolation'])}`,
    )
  }
  if (args['attachments'] !== undefined) {
    const list = args['attachments']
    if (!Array.isArray(list) || list.some((item) => typeof item !== 'string' || item.trim().length === 0)) {
      throw new WorkflowDispatchError(
        'validation_error',
        'attachments 需为非空字符串数组（产物 ID 列表）',
        400,
        'invalid attachments: 需为非空字符串数组',
      )
    }
  }
  if (args['background'] !== undefined && typeof args['background'] !== 'boolean') {
    throw new WorkflowDispatchError(
      'validation_error',
      'background 必须为 boolean',
      400,
      'invalid background: 必须为 boolean',
    )
  }
  if (args['fork'] !== undefined && typeof args['fork'] !== 'boolean') {
    throw new WorkflowDispatchError('validation_error', 'fork 必须为 boolean', 400, 'invalid fork: 必须为 boolean')
  }
  let rawResume: string | undefined
  if (args['resume'] !== undefined) {
    if (typeof args['resume'] !== 'string' || args['resume'].trim() === '') {
      throw new WorkflowDispatchError(
        'validation_error',
        'resume 必须为非空字符串',
        400,
        'invalid resume: 必须为非空字符串',
      )
    }
    rawResume = args['resume'].trim()
  }
  if (args['fork'] === true && rawResume !== undefined) {
    throw new WorkflowDispatchError(
      'validation_error',
      'fork 与 resume 互斥，不能同时从父会话分叉并续接既有子会话',
      400,
      'fork 与 resume 互斥',
    )
  }
  let nodeId: string | undefined
  if (args['nodeId'] !== undefined) {
    if (!isValidNodeId(args['nodeId'])) {
      throw new WorkflowDispatchError(
        'validation_error',
        `nodeId 非法（收到 ${JSON.stringify(args['nodeId'])}），需匹配 ${NODE_ID_PATTERN}`,
        400,
        `invalid nodeId: ${JSON.stringify(args['nodeId'])}`,
      )
    }
    if (rawResume !== undefined) {
      throw new WorkflowDispatchError(
        'validation_error',
        'nodeId 与 resume 互斥，不能在续接既有子会话时切换计算节点',
        400,
        'nodeId 与 resume 互斥',
      )
    }
    nodeId = args['nodeId']
  }
  let explicitAgentType: string | undefined
  if (args['agentType'] !== undefined) {
    if (typeof args['agentType'] !== 'string') {
      const err = `agentType must be a string (received ${args['agentType'] === null ? 'null' : typeof args['agentType']})`
      throw new WorkflowDispatchError('validation_error', err, 400, err)
    }
    const err = agentTypeSyntaxError(args['agentType'])
    if (err !== undefined) {
      throw new WorkflowDispatchError('validation_error', err, 400, err)
    }
    explicitAgentType = args['agentType']
  }

  const backgroundChoice = resolveBackground(
    execCtx.conversationId,
    args['background'] === undefined ? undefined : args['background'] === true,
  )
  if (!backgroundChoice.ok) {
    throw new WorkflowDispatchError(backgroundChoice.reason, backgroundChoice.message, 400, backgroundChoice.reason)
  }

  const redact = (text: string) => ctx.host.redact(text)
  const hasCallId = typeof execCtx.callId === 'string' && execCtx.callId !== ''
  const existingBgRun =
    backgroundChoice.background && hasCallId
      ? workflows.findRunByParentToolCall(execCtx.conversationId, execCtx.callId!)
      : undefined
  if (existingBgRun !== undefined) {
    if (
      existingBgRun.notifyParentOnSettle === false &&
      (existingBgRun.status === 'failed' || existingBgRun.status === 'aborted')
    ) {
      const message = existingBgRun.error ?? '后台子代理启动前失败'
      throw new WorkflowDispatchError('subagent_failed', message, 500, message)
    }
    syncRunsDoc?.()
    return buildBackgroundSubagentOutcome(
      workflows,
      existingBgRun.id,
      existingBgRun.kind === 'subagent' ? existingBgRun.execution : undefined,
    )
  }

  const existingSyncChild =
    !backgroundChoice.background && hasCallId && rawResume === undefined
      ? ctx.host
          .listConversations()
          .find((c) => c.parentConversationId === execCtx.conversationId && c.parentToolCallId === execCtx.callId)
      : undefined

  let resolvedResume: string | undefined
  let effectiveAgentType = explicitAgentType
  if (rawResume !== undefined && existingSyncChild === undefined) {
    const hostWithOwnership = ctx.host as HelmxPluginContext['host'] & {
      getConversationOwnership?: (id: number) => 'helmx' | 'human'
    }
    const isHumanOwner =
      typeof hostWithOwnership.getConversationOwnership === 'function'
        ? hostWithOwnership.getConversationOwnership(execCtx.conversationId) === 'human'
        : backgroundChoice.background
    const resumeResolution = resolveSubagentResume({
      rawResume,
      conversationId: execCtx.conversationId,
      callId: execCtx.callId,
      explicitAgentType,
      isHumanOwner,
      findRunHeader: (runId) => workflows.findRunHeader?.(runId),
      listActiveSubagentRuns: (convId) => workflows.listActiveSubagentRuns?.(convId) ?? [],
    })
    if (!resumeResolution.ok) {
      throw new WorkflowDispatchError('validation_error', resumeResolution.reason, 400, resumeResolution.reason)
    }
    resolvedResume = resumeResolution.resume
    effectiveAgentType = explicitAgentType ?? resumeResolution.inheritedAgentType
  }

  let releaseClaim: (() => void) | undefined
  if (existingSyncChild === undefined) {
    const signature = subagentCallSignature(
      {
        prompt: String(args['prompt']),
        ...(label !== undefined ? { label } : {}),
        ...(effectiveAgentType !== undefined ? { agentType: effectiveAgentType } : {}),
        ...(nodeId !== undefined ? { nodeId } : {}),
        ...(args['cwd'] !== undefined ? { cwd: String(args['cwd']) } : {}),
        ...(args['isolation'] !== undefined ? { isolation: 'worktree' } : {}),
        ...(args['fork'] === true ? { fork: true } : {}),
        ...(resolvedResume !== undefined ? { resume: resolvedResume } : {}),
        ...(args['model'] !== undefined ? { model: String(args['model']) } : {}),
        ...(args['effort'] !== undefined ? { effort: String(args['effort']) } : {}),
        ...(args['gate'] !== undefined ? { gate: String(args['gate']) } : {}),
        ...(args['maxSubagentDepth'] !== undefined ? { maxSubagentDepth: Number(args['maxSubagentDepth']) } : {}),
        ...(args['schema'] !== undefined ? { schema: args['schema'] as Record<string, unknown> } : {}),
        ...(Array.isArray(args['attachments']) ? { attachments: args['attachments'] as string[] } : {}),
      },
      redact,
    )
    const dedupKey = `${execCtx.conversationId}\u0000${signature}`
    const inflightConflict = inflightSubagents.findConflict(dedupKey, execCtx.callId)
    if (inflightConflict !== undefined) {
      const reason =
        inflightConflict.callId !== undefined
          ? `duplicate_subagent_call: identical subagent call is already in flight (callId=${inflightConflict.callId}); wait for it or pass a distinct label for intentional parallel copies`
          : 'duplicate_subagent_call: identical subagent call is already in flight; wait for it or pass a distinct label for intentional parallel copies'
      throw new WorkflowDispatchError('duplicate_subagent_call', reason, 409, reason)
    }
    const activeDuplicate = (workflows.listActiveSubagentRuns?.(execCtx.conversationId) ?? []).find(
      (run) =>
        (execCtx.callId === undefined || run.parentToolCallId !== execCtx.callId) &&
        subagentCallSignature(run.spec, redact) === signature,
    )
    if (activeDuplicate !== undefined) {
      const reason = `duplicate_subagent_call: identical subagent run ${activeDuplicate.runId} is already running; wait for its completion report or pass a distinct label for intentional parallel copies`
      throw new WorkflowDispatchError('duplicate_subagent_call', reason, 409, reason)
    }
    releaseClaim = inflightSubagents.claim(dedupKey, execCtx.callId)
  }

  let resolved: AgentExecutionInfo | undefined
  try {
    if (backgroundChoice.background) {
      assertCanSpawn(execCtx.conversationId)
      const request: AgentSpawnRequest = {
        parentConversationId: execCtx.conversationId,
        ...(execCtx.callId !== undefined ? { parentToolCallId: execCtx.callId } : {}),
        prompt: String(args['prompt']),
        ...(label !== undefined && resolvedResume === undefined ? { title: label } : {}),
        ...(effectiveAgentType !== undefined ? { agentType: effectiveAgentType } : {}),
        ...(nodeId !== undefined ? { nodeId } : {}),
        ...(args['cwd'] !== undefined ? { cwd: String(args['cwd']) } : {}),
        ...(args['fork'] === true ? { fork: true } : {}),
        ...(args['isolation'] !== undefined ? { isolation: 'worktree' } : {}),
        ...(args['schema'] !== undefined ? { schema: args['schema'] as Record<string, unknown> } : {}),
        ...(args['gate'] !== undefined ? { gate: String(args['gate']) } : {}),
        ...(resolvedResume !== undefined ? { resume: resolvedResume } : {}),
        ...(args['model'] !== undefined ? { model: String(args['model']) } : {}),
        ...(args['effort'] !== undefined ? { effort: String(args['effort']) } : {}),
        ...(args['maxSubagentDepth'] !== undefined
          ? { meta: withWorkflowSpawnMeta(undefined, { maxSubagentDepth: Number(args['maxSubagentDepth']) }) }
          : {}),
        ...(Array.isArray(args['attachments']) ? { attachments: args['attachments'] as string[] } : {}),
        onResolved: (info) => {
          resolved = info
          execCtx.onResolved?.(info)
        },
        signal: execCtx.signal,
      }
      const started = await workflows.startBackgroundAgent(request, {
        parentToolCallId: execCtx.callId,
        ...(label !== undefined ? { label } : {}),
        notifyParentOnSettle: true,
      })
      syncRunsDoc?.()
      return buildBackgroundSubagentOutcome(workflows, started.run.id, started.execution)
    }

    // 同步路径：直调 ctx.host.spawnAgent，不落 WorkflowRun；优雅重启重放时按 (parent, callId) 原位 reattach。
    const existingChild = existingSyncChild
    if (existingChild === undefined) assertCanSpawn(execCtx.conversationId)

    const requestId = hasCallId ? `helmx:spawn:${execCtx.conversationId}:${execCtx.callId}` : undefined
    const syncTitle =
      existingChild === undefined && resolvedResume === undefined
        ? label !== undefined
          ? redact(label)
          : deriveSubagentNameFromPrompt(String(args['prompt']), redact)
        : undefined
    const syncRequest: AgentSpawnRequest = {
      parentConversationId: execCtx.conversationId,
      ...(execCtx.callId !== undefined ? { parentToolCallId: execCtx.callId } : {}),
      ...(requestId !== undefined ? { requestId } : {}),
      prompt: String(args['prompt']),
      ...(effectiveAgentType !== undefined ? { agentType: effectiveAgentType } : {}),
      ...(args['isolation'] !== undefined ? { isolation: 'worktree' } : {}),
      ...(args['schema'] !== undefined ? { schema: args['schema'] as Record<string, unknown> } : {}),
      ...(args['gate'] !== undefined ? { gate: String(args['gate']) } : {}),
      ...(args['maxSubagentDepth'] !== undefined
        ? { meta: withWorkflowSpawnMeta(undefined, { maxSubagentDepth: Number(args['maxSubagentDepth']) }) }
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
            ...(args['cwd'] !== undefined ? { cwd: String(args['cwd']) } : {}),
            ...(args['fork'] === true ? { fork: true } : {}),
            ...(resolvedResume !== undefined ? { resume: resolvedResume } : {}),
            ...(args['model'] !== undefined ? { model: String(args['model']) } : {}),
            ...(args['effort'] !== undefined ? { effort: String(args['effort']) } : {}),
            ...(Array.isArray(args['attachments']) ? { attachments: args['attachments'] as string[] } : {}),
          }),
      onResolved: (info) => {
        resolved = info
        execCtx.onResolved?.(info)
      },
      signal: execCtx.signal,
    }
    const raw = await ctx.host.spawnAgent(syncRequest)
    return {
      kind: 'sync',
      result: raw,
      ...(resolved !== undefined ? { execution: resolved } : {}),
      payload: {
        ok: true,
        result: raw,
        ...(resolved !== undefined ? { execution: executionOf(resolved) } : {}),
      },
    }
  } finally {
    releaseClaim?.()
  }
}

export async function executeWorkflowGraphDispatch(
  deps: Pick<WorkflowDispatchCoreDeps, 'workflows' | 'assertCanSpawn' | 'resolveBackground' | 'syncRunsDoc'>,
  args: Record<string, unknown>,
  execCtx: Pick<WorkflowDispatchCallContext, 'conversationId' | 'callId' | 'signal'>,
): Promise<WorkflowGraphDispatchOutcome> {
  const { workflows, assertCanSpawn, resolveBackground, syncRunsDoc } = deps

  if (args['label'] !== undefined && (typeof args['label'] !== 'string' || args['label'].trim() === '')) {
    throw new WorkflowDispatchError(
      'validation_error',
      'label 必须为非空字符串',
      400,
      'invalid label: 必须为非空字符串',
    )
  }
  if (args['background'] !== undefined && typeof args['background'] !== 'boolean') {
    throw new WorkflowDispatchError(
      'validation_error',
      'background 必须为 boolean',
      400,
      'invalid background: 必须为 boolean',
    )
  }
  const backgroundChoice = resolveBackground(
    execCtx.conversationId,
    args['background'] === undefined ? undefined : args['background'] === true,
  )
  if (!backgroundChoice.ok) {
    throw new WorkflowDispatchError(backgroundChoice.reason, backgroundChoice.message, 400, backgroundChoice.reason)
  }

  const waitAndFinishSync = async (runId: string): Promise<WorkflowGraphDispatchOutcome> => {
    const current = workflows.getRun(runId)
    if (current.status !== 'running') {
      syncRunsDoc?.()
      const failed = current.status === 'failed' || current.status === 'aborted'
      return { kind: 'sync', run: current, payload: { ok: !failed, summary: current } }
    }
    const onAbort = () => {
      if (workflows.isAutoRecoverOnRestart() && workflows.isHostClosing()) return
      void workflows.abort(runId).catch(() => {})
    }
    execCtx.signal?.addEventListener('abort', onAbort, { once: true })
    if (execCtx.signal?.aborted) onAbort()
    try {
      await workflows.wait(runId)
      if (workflows.isHostClosing() && workflows.isAutoRecoverOnRestart() && execCtx.signal?.aborted) {
        throw new HelmxError('aborted', '宿主优雅关停挂起，等待重启后重放', 409)
      }
      const terminal = workflows.getRun(runId)
      const failed = terminal.status === 'failed' || terminal.status === 'aborted'
      return { kind: 'sync', run: terminal, payload: { ok: !failed, summary: terminal } }
    } finally {
      execCtx.signal?.removeEventListener('abort', onAbort)
      syncRunsDoc?.()
    }
  }

  if (typeof execCtx.callId === 'string' && execCtx.callId !== '') {
    const existing = workflows.findRunByParentToolCall(execCtx.conversationId, execCtx.callId)
    if (existing !== undefined) {
      if (backgroundChoice.background) {
        syncRunsDoc?.()
        const run = workflows.getRun(existing.id)
        return { kind: 'background', run, payload: { ok: true, background: true, summary: run } }
      }
      return await waitAndFinishSync(existing.id)
    }
  }

  assertCanSpawn(execCtx.conversationId)
  const input: Record<string, unknown> = {}
  if (args['script'] !== undefined) input['script'] = String(args['script'])
  if (args['scriptPath'] !== undefined) input['scriptPath'] = String(args['scriptPath'])
  if (args['name'] !== undefined) input['name'] = String(args['name'])
  if (args['skill'] !== undefined) input['skill'] = args['skill']
  if (args['label'] !== undefined) input['label'] = (args['label'] as string).trim()
  if (args['args'] !== undefined) input['args'] = normalizeWorkflowArgs(args['args'])
  if (args['resumeFromRunId'] !== undefined) input['resumeFromRunId'] = String(args['resumeFromRunId'])
  const started = await workflows.run(
    { ...input, conversationId: execCtx.conversationId },
    {
      ...(execCtx.callId !== undefined ? { parentToolCallId: execCtx.callId } : {}),
      notifyParentOnSettle: backgroundChoice.background,
    },
  )
  if (backgroundChoice.background) {
    syncRunsDoc?.()
    return { kind: 'background', run: started, payload: { ok: true, background: true, summary: started } }
  }
  return await waitAndFinishSync(started.id)
}
