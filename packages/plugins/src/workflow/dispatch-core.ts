/**
 * Shared execution core for `builtin:workflow` single-subagent and deterministic DSL graph dispatch.
 */
import { watchTask } from '../task-lifetime.js'
import {
  HelmxError,
  NODE_ID_PATTERN,
  agentTypeSyntaxError,
  isValidNodeId,
  redactJsonValue,
  s,
  type AgentExecutionInfo,
  type AgentSpawnRequest,
  type PluginToolContext,
  type HelmxPluginContext,
} from '@helmx/protocol'
import {
  DEFAULT_MAX_SUBAGENT_DEPTH,
  HARD_MAX_SUBAGENT_DEPTH,
  WORKFLOW_DATE_RULES_SCHEMA,
  WORK_ID_INPUT,
  workIdentity,
  extractWorktreeExecutionMeta,
  withWorkflowSpawnMeta,
  type WorkflowRunSummary,
} from '../contracts.js'
import type { BackgroundPolicy } from './background.js'
import { canonicalJsonStringify, EFFORT_LEVELS, executionResumeRef, isValidAttachments } from './dsl/boundary.js'
import { WORKFLOW_REFERENCE_INPUT } from './references.js'
import { WORKFLOW_SKILL_SOURCE_SCHEMA, deriveSubagentNameFromPrompt, type PersistedSubagentSpec, type WorkflowService } from './runs/index.js'
import { compactObj, subagentExecutionOf } from './runs/run-repository.js'

export function executionOf(info: AgentExecutionInfo) {
  const { worktree } = extractWorktreeExecutionMeta(info)
  return compactObj({
    nodeId: info.nodeId,
    conversationId: info.conversationId,
    executionId: info.executionId,
    effectiveCwd: info.effectiveCwd,
    worktree: worktree && { ...worktree },
  })
}

export function presentationExecutionOf(fields: ReturnType<typeof executionOf> | undefined) {
  if (!fields || Object.keys(fields).length === 0) return undefined
  const { worktree } = fields
  if (!worktree) return fields
  return { ...fields, worktree: compactObj({ id: worktree.id || undefined, path: worktree.path, branch: worktree.branch }) }
}

type SubagentSignatureInput = Omit<PersistedSubagentSpec, 'agentId' | 'requestId' | 'gateTimeoutMs'>

function subagentCallSignature(input: SubagentSignatureInput, redact: (text: string) => string): string {
  const nonEmpty = (v: string | undefined) => (v !== undefined && v !== '' ? v : undefined)
  const nonEmptyRedacted = (v: string | undefined) => (v !== undefined && v !== '' ? redact(v) : undefined)
  const trimmedLabel = input.label?.trim() ?? ''
  return canonicalJsonStringify(
    compactObj({
      prompt: redact(input.prompt),
      label: trimmedLabel !== '' ? redact(trimmedLabel) : undefined,
      agentType: nonEmpty(input.agentType),
      nodeId: nonEmpty(input.nodeId),
      cwd: nonEmptyRedacted(input.cwd),
      isolation: input.isolation === 'worktree' ? 'worktree' : undefined,
      fork: input.fork === true ? true : undefined,
      resume: nonEmpty(input.resume),
      model: nonEmptyRedacted(input.model),
      effort: nonEmpty(input.effort),
      gate: nonEmptyRedacted(input.gate),
      maxSubagentDepth: input.maxSubagentDepth,
      schema: input.schema !== undefined ? redactJsonValue(input.schema, redact) : undefined,
      attachments: input.attachments !== undefined && input.attachments.length > 0 ? input.attachments.map(redact) : undefined,
    }),
  )
}

export class InflightSubagentRegistry {
  private readonly entries = new Map<string, { readonly callId?: string }>()

  findConflict(key: string, callId: string | undefined): { callId?: string } | undefined {
    const existing = this.entries.get(key)
    if (existing === undefined || (callId !== undefined && existing.callId === callId)) return undefined
    return existing.callId !== undefined ? { callId: existing.callId } : {}
  }

  claim(key: string, callId: string | undefined): () => void {
    const claim = { callId }
    this.entries.set(key, claim)
    return () => {
      if (this.entries.get(key) === claim) this.entries.delete(key)
    }
  }
}

function activeRunMatchesTarget(run: ReturnType<WorkflowService['listActiveSubagentRuns']>[number], target: string): boolean {
  return (
    (run.execution?.conversationId !== undefined && String(run.execution.conversationId) === target) ||
    run.childConversationIds?.some((id) => String(id) === target) === true ||
    run.execution?.executionId === target ||
    run.spec.resume === target
  )
}

function rejectRunning(subject: string, notify: boolean | undefined, steer = false, workflow = false): never {
  const constraint = workflow ? 'settled single-subagent runs' : 'settled subagents'
  const steerHint = steer ? '; use workflow_steer for mid-run guidance' : ''
  badArg(`${subject} is still running (resume only continues ${constraint}); ${settlementNote(notify)}${steerHint}`)
}

function settlementNote(notify: boolean | undefined): string {
  return notify === true ? 'its result will be delivered automatically upon settlement' : 'this run has no parent settlement notification'
}

function resolveSubagentResume(
  workflows: WorkflowService,
  { conversationId, callId }: WorkflowDispatchCallContext,
  resume: string,
  agentType: string | undefined,
  isHumanOwner: boolean,
) {
  const header = workflows.findRunHeader?.(resume) ?? workflows.findResumedExecution?.(conversationId,resume)
  if (header !== undefined) {
    if (header.conversationId !== conversationId) {
      badArg(`Run '${resume}' belongs to conversation ${header.conversationId}, not current conversation ${conversationId}; refusing cross-conversation resume`)
    }
    if (header.status === 'running' || header.phase !== 'settled') {
      if (header.kind !== 'subagent') rejectRunning(`Workflow run '${header.id}'`, header.notifyParentOnSettle, false, true)
      rejectRunning(`Subagent run '${header.id}'`, header.notifyParentOnSettle, isHumanOwner && header.execution?.conversationId !== undefined)
    }
    if (header.kind !== 'subagent') {
      badArg(`Run '${header.id}' is a DSL workflow run, not a single subagent; use SubagentWorkflow({ resumeFromRunId: "${header.id}" }) to replay from checkpoint`)
    }
    const exec = header.execution
    resume = executionResumeRef(exec) ?? badArg(`Subagent run '${header.id}' (${header.status}) has no resumable execution handle (child execution was never established); start a fresh subagent call instead`)
    if (exec?.conversationId === undefined && exec?.executionId !== undefined) agentType ??= header.agentType
  }

  const active = workflows.listActiveSubagentRuns?.(conversationId)?.find(
    (run) => (callId === undefined || run.parentToolCallId !== callId) && activeRunMatchesTarget(run, resume),
  )
  if (active) {
    const native = active.execution?.conversationId !== undefined || (active.execution?.executionId === undefined && /^\d+$/.test(resume))
    rejectRunning(`Subagent target '${resume}' (active run '${active.runId}')`,
      active.notifyParentOnSettle ?? workflows.findRunHeader?.(active.runId)?.notifyParentOnSettle, isHumanOwner && native)
  }
  return { resume, agentType, prior: header }
}

const executionBaseFields = {
  nodeId: s.optional(s.string()),
  conversationId: s.optional(s.number()),
  executionId: s.optional(s.string()),
  effectiveCwd: s.optional(s.string()),
}

const dispatchStatusFields = {
  ok: s.boolean(),
  background: s.optional(s.boolean()),
  runId: s.optional(s.string()),
  status: s.optional(s.string()),
}

export const subagentOutputSchema = s.object(
  {
    ...dispatchStatusFields,
    result: s.optional(s.unknown()),
    execution: s.optional(
      s.object(
        {
          ...executionBaseFields,
          worktree: s.optional(s.object({ path: s.string(), branch: s.string() }, { additionalProperties: true })),
        },
        { additionalProperties: true },
      ),
    ),
  },
  { additionalProperties: true },
)

export const subagentPresentationMetaSchema = s.object({
  ...dispatchStatusFields,
  label: s.optional(s.string({ maxLength: 200 })),
  model: s.optional(s.string({ minLength: 1 })),
  effort: s.optional(s.string({ minLength: 1, maxLength: 32 })),
  execution: s.optional(
    s.object({
      ...executionBaseFields,
      worktree: s.optional(s.object({ id: s.optional(s.string()), path: s.string(), branch: s.string() })),
    }),
  ),
})

export const workflowOutputSchema = s.object(
  { ok: s.boolean(), background: s.optional(s.boolean()), summary: s.optional(s.unknown()) },
  { additionalProperties: true },
)

export const workflowPresentationMetaSchema = s.object({
  ...dispatchStatusFields,
  label: s.optional(s.string()),
})

const BACKGROUND_PARAM_DESC =
  'Omit by default (human conversations start in background and auto-report on settlement; automated/worker sessions run synchronously with parallel calls in one turn already concurrent). Never pass background: true; only pass background: false in top-level human conversations for seconds-long read-only queries'

export const subagentInputSchema = s.object({
  workId: WORK_ID_INPUT,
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
  cwd: s.optional(s.string({ description: 'Absolute working directory override (never pass a manual git worktree path)' })),
  fork: s.optional(
    s.boolean({
      description:
        'Fork from parent context (native only; mutually exclusive with resume; defaults to leaf unless maxSubagentDepth is set)',
    }),
  ),
  background: s.optional(s.boolean({ description: BACKGROUND_PARAM_DESC })),
  isolation: s.optional(
    s.enum(['worktree'] as const, {
      description: 'Allocate a managed Git worktree (always use this for isolated edits instead of manual git worktree add + cwd)',
    }),
  ),
  schema: s.optional(s.anyObject({ description: 'JSON Schema for structured output' })),
  gate: s.optional(s.string({ description: 'Acceptance shell command (exit != 0 fails)' })),
  resume: s.optional(
    s.string({
      description:
        'Prior runId (wf_*), execution.conversationId, or executionId to continue a finished subagent (only for settled runs; never resume a still-running run — use workflow_steer for mid-run guidance or workflow_switch_model to change its model)',
    }),
  ),
  model: s.optional(
    s.string({
      description:
        "Model override: semantic tier 'tier/<id>' (see <available_model_tiers>) or 'provider/model'; inherits tier effort unless effort is set",
    }),
  ),
  effort: s.optional(s.enum(EFFORT_LEVELS, { description: 'Reasoning effort override (overrides tier preset)' })),
  maxSubagentDepth: s.optional(
    s.number({
      minimum: 1,
      maximum: HARD_MAX_SUBAGENT_DEPTH,
      description: `Subtree spawn-depth ceiling (1..${HARD_MAX_SUBAGENT_DEPTH}; default ${DEFAULT_MAX_SUBAGENT_DEPTH})`,
    }),
  ),
  attachments: s.optional(s.array(s.string(), { description: 'Artifact IDs passed to the subagent' })),
})

export const workflowToolInputSchema = s.object({
  workId: WORK_ID_INPUT,
  script: s.optional(s.string({ description: 'Inline DSL script source' })),
  scriptPath: s.optional(
    s.string({ description: 'Script file path on the conversation node (relative paths resolve against conversation cwd)' }),
  ),
  name: s.optional(s.string({ description: 'Saved workflow name' })),
  reference: WORKFLOW_REFERENCE_INPUT,
  skill: s.optional(WORKFLOW_SKILL_SOURCE_SCHEMA),
  label: s.optional(s.string({ description: 'Display label override' })),
  args: s.optional(s.unknown({ description: 'JSON input passed as args' })),
  dateRules: s.optional(WORKFLOW_DATE_RULES_SCHEMA),
  resumeFromRunId: s.optional(s.string({ description: 'Existing runId to replay from checkpoint' })),
  background: s.optional(s.boolean({ description: BACKGROUND_PARAM_DESC })),
})

export class WorkflowDispatchError extends HelmxError {
  constructor(code: string, message: string, status: number, readonly toolResult = message) {
    super(code, message, status)
    this.name = 'WorkflowDispatchError'
  }
}

export interface WorkflowDispatchDeps {
  workflows: WorkflowService
  assertCanSpawn(conversationId: number): void
  resolveBackground: BackgroundPolicy['resolveBackground']
  inflightSubagents: InflightSubagentRegistry
}

export interface WorkflowDispatchCallContext extends Pick<PluginToolContext, 'conversationId' | 'callId' | 'signal'> {
  callerConversationId?: number
  inputIds?: readonly string[]
  turnReferences?: PluginToolContext['turnReferences']
  onResolved?: (info: AgentExecutionInfo) => void
}

function buildBackgroundSubagentOutcome(
  workflows: WorkflowService,
  runId: string,
  exec?: AgentExecutionInfo,
) {
  const summary = workflows.getRun(runId)
  let headerExec = exec
  if (headerExec === undefined) {
    const { header, detail } = workflows.loadRunHeaderAndDetail(runId)
    if (header.kind === 'subagent') headerExec = subagentExecutionOf(header, detail)
  }
  return compactObj({
    ok: true as const,
    background: true as const,
    runId: summary.id,
    ...workIdentity(summary),
    status: summary.status,
    execution: headerExec !== undefined ? executionOf(headerExec) : undefined,
  })
}

function badArg(message: string, toolResult = message): never {
  throw new WorkflowDispatchError('validation_error', message, 400, toolResult)
}

function dispatchInBackground(resolve: BackgroundPolicy['resolveBackground'], conversationId: number, explicit?: boolean): boolean {
  const choice = resolve(conversationId, explicit)
  if (!choice.ok) throw new WorkflowDispatchError(choice.reason, choice.message, 400, choice.reason)
  return choice.background
}

const optionalString = (value: unknown): string | undefined => value === undefined ? undefined : String(value)

export async function executeSubagentDispatch(
  ctx: HelmxPluginContext,
  deps: WorkflowDispatchDeps,
  args: Record<string, unknown>,
  execCtx: WorkflowDispatchCallContext,
) {
  const { workflows, assertCanSpawn, resolveBackground, inflightSubagents } = deps

  let label: string | undefined
  if (args['label'] !== undefined) {
    if (typeof args['label'] !== 'string') badArg('label 必须为 string', 'invalid label: 必须为 string')
    const trimmed = args['label'].trim()
    if (trimmed !== '') label = trimmed
  }
  const maxSubagentDepth = args['maxSubagentDepth']
  if (maxSubagentDepth !== undefined && (typeof maxSubagentDepth !== 'number' || !Number.isInteger(maxSubagentDepth) || maxSubagentDepth < 1 || maxSubagentDepth > HARD_MAX_SUBAGENT_DEPTH)) {
    badArg(`maxSubagentDepth 必须是 1..${HARD_MAX_SUBAGENT_DEPTH} 的整数（收到 ${JSON.stringify(maxSubagentDepth)}）`, `invalid maxSubagentDepth: ${JSON.stringify(maxSubagentDepth)}`)
  }
  if (args['isolation'] !== undefined && args['isolation'] !== 'worktree') {
    badArg(`isolation 仅允许 'worktree'（收到 ${JSON.stringify(args['isolation'])}），不合法值绝不静默丢弃`, `invalid isolation: ${JSON.stringify(args['isolation'])}`)
  }
  const attachments = args['attachments']
  if (attachments !== undefined && !isValidAttachments(attachments)) {
    badArg('attachments 需为非空字符串数组（产物 ID 列表）', 'invalid attachments: 需为非空字符串数组')
  }
  if (args['background'] !== undefined && typeof args['background'] !== 'boolean') {
    badArg('background 必须为 boolean', 'invalid background: 必须为 boolean')
  }
  if (args['fork'] !== undefined && typeof args['fork'] !== 'boolean') badArg('fork 必须为 boolean', 'invalid fork: 必须为 boolean')

  let rawResume: string | undefined
  if (args['resume'] !== undefined) {
    if (typeof args['resume'] !== 'string' || args['resume'].trim() === '') badArg('resume 必须为非空字符串', 'invalid resume: 必须为非空字符串')
    rawResume = args['resume'].trim()
  }
  if (args['fork'] === true && rawResume !== undefined) {
    badArg('fork 与 resume 互斥，不能同时从父会话分叉并续接既有子会话', 'fork 与 resume 互斥')
  }

  const nodeId = args['nodeId']
  if (nodeId !== undefined) {
    if (!isValidNodeId(nodeId)) {
      badArg(`nodeId 非法（收到 ${JSON.stringify(nodeId)}），需匹配 ${NODE_ID_PATTERN}`, `invalid nodeId: ${JSON.stringify(nodeId)}`)
    }
    if (rawResume !== undefined) badArg('nodeId 与 resume 互斥，不能在续接既有子会话时切换计算节点', 'nodeId 与 resume 互斥')
  }

  const explicitAgentType = args['agentType']
  if (explicitAgentType !== undefined) {
    if (typeof explicitAgentType !== 'string') {
      badArg(`agentType must be a string (received ${explicitAgentType === null ? 'null' : typeof explicitAgentType})`)
    }
    const err = agentTypeSyntaxError(explicitAgentType)
    if (err !== undefined) badArg(err)
  }

  const background = dispatchInBackground(resolveBackground, execCtx.conversationId, args['background'])

  const redact = (text: string) => ctx.host.redact(text)
  const hasCallId = typeof execCtx.callId === 'string' && execCtx.callId !== ''
  const existing = hasCallId ? workflows.findRunByParentToolCall(execCtx.conversationId, execCtx.callId!) : undefined
  if (existing !== undefined && (background || existing.workId !== undefined)) {
    if (existing.kind !== 'subagent' || (args['workId'] !== undefined && args['workId'] !== existing.workId)) {
      badArg('重放请求与已有子代理运行不匹配')
    }
    if (!background) return foregroundSubagentOutcome(workflows, existing.id, execCtx.signal)
    if (existing.notifyParentOnSettle === false && (existing.status === 'failed' || existing.status === 'aborted')) {
      const message = existing.error ?? '后台子代理启动前失败'
      throw new WorkflowDispatchError('subagent_failed', message, 500, message)
    }
    return buildBackgroundSubagentOutcome(workflows, existing.id, existing.execution)
  }

  const { resume, agentType, prior } = rawResume === undefined
    ? { resume: undefined, agentType: explicitAgentType }
    : resolveSubagentResume(workflows, execCtx, rawResume, explicitAgentType,
        typeof ctx.host.getConversationOwnership === 'function'
          ? ctx.host.getConversationOwnership(execCtx.conversationId) === 'human'
          : background)

  const work = workflows.resolveWork(execCtx.conversationId, optionalString(args['workId']), prior, execCtx.inputIds)
  let existingSyncChild: { id: number; cwd: string } | undefined
  if (!work && !background && hasCallId && rawResume === undefined) {
    ctx.host.visitConversations({ parentConversationId: execCtx.conversationId, visit(c) {
      if (c.parentToolCallId !== execCtx.callId) return
      existingSyncChild = c
      return false
    } })
  }

  // Replay reattaches only the common fields. New calls use these same normalized
  // values for both the deduplication signature and the actual spawn.
  const common = {
    prompt: String(args['prompt']),
    agentType,
    isolation: args['isolation'],
    schema: args['schema'] as AgentSpawnRequest['schema'],
    gate: optionalString(args['gate']),
  } satisfies SubagentSignatureInput
  const fresh = {
    nodeId,
    cwd: optionalString(args['cwd']),
    fork: args['fork'] === true ? true : undefined,
    resume,
    model: optionalString(args['model']),
    effort: optionalString(args['effort']),
    attachments,
  }
  let releaseClaim: (() => void) | undefined
  if (existingSyncChild === undefined) {
    const signature = subagentCallSignature({ ...common, ...fresh, label, maxSubagentDepth }, redact)
    const dedupKey = `${execCtx.conversationId}\u0000${work?.workId ?? ''}:${work?.revision ?? ''}\u0000${signature}`
    const inflightConflict = inflightSubagents.findConflict(dedupKey, execCtx.callId)
    if (inflightConflict !== undefined) {
      const owner = inflightConflict.callId === undefined ? '' : ` (callId=${inflightConflict.callId})`
      throw new WorkflowDispatchError('duplicate_subagent_call',
        `duplicate_subagent_call: identical subagent call is already in flight${owner}; reuse that call or pass a distinct label for intentional parallel copies`, 409)
    }
    const activeDuplicate = (workflows.listActiveSubagentRuns?.(execCtx.conversationId) ?? []).find(
      (run) => (execCtx.callId === undefined || run.parentToolCallId !== execCtx.callId) &&
        run.workId === work?.workId && run.revision === work?.revision && subagentCallSignature(run.spec, redact) === signature,
    )
    if (activeDuplicate !== undefined) {
      const notifyOnSettle = activeDuplicate.notifyParentOnSettle ?? workflows.findRunHeader?.(activeDuplicate.runId)?.notifyParentOnSettle
      const reason = `duplicate_subagent_call: identical subagent run ${activeDuplicate.runId} is already running (${settlementNote(notifyOnSettle)}); pass a distinct label for intentional parallel copies`
      throw new WorkflowDispatchError('duplicate_subagent_call', reason, 409)
    }
    releaseClaim = inflightSubagents.claim(dedupKey, execCtx.callId)
  }

  let resolved: AgentExecutionInfo | undefined
  try {
    const baseSpawnRequest: AgentSpawnRequest = compactObj({
      parentConversationId: execCtx.conversationId,
      parentToolCallId: execCtx.callId,
      ...common,
      meta: maxSubagentDepth === undefined ? undefined : withWorkflowSpawnMeta(undefined, { maxSubagentDepth }),
      onResolved: (info: AgentExecutionInfo) => {
        resolved = info
        execCtx.onResolved?.(info)
      },
      signal: execCtx.signal,
    })

    if (background || work !== undefined) {
      assertCanSpawn(execCtx.conversationId)
      const started = await workflows.startBackgroundAgent(
        compactObj({ ...baseSpawnRequest, ...fresh, title: resume === undefined ? label : undefined }),
        compactObj({ parentToolCallId: execCtx.callId, label, notifyParentOnSettle: background, work, inputIds: execCtx.inputIds }),
      )
      if (!background) return await foregroundSubagentOutcome(workflows, started.run.id, execCtx.signal)
      return buildBackgroundSubagentOutcome(workflows, started.run.id, started.execution)
    }

    if (existingSyncChild === undefined) assertCanSpawn(execCtx.conversationId)
    const syncTitle =
      existingSyncChild === undefined && resume === undefined
        ? label !== undefined
          ? redact(label)
          : deriveSubagentNameFromPrompt(common.prompt, redact)
        : undefined
    const raw = await ctx.host.spawnAgent(
      compactObj({
        ...baseSpawnRequest,
        requestId: hasCallId ? `helmx:spawn:${execCtx.conversationId}:${execCtx.callId}` : undefined,
        ...(existingSyncChild !== undefined
          ? { reattach: compactObj({ conversationId: existingSyncChild.id, effectiveCwd: existingSyncChild.cwd !== '' ? existingSyncChild.cwd : undefined }) }
          : { ...fresh, title: syncTitle }),
      }),
    )
    return compactObj({ ok: true as const, result: raw, execution: resolved !== undefined ? executionOf(resolved) : undefined })
  } finally {
    releaseClaim?.()
  }
}

export async function executeWorkflowGraphDispatch(
  deps: Pick<WorkflowDispatchDeps, 'workflows' | 'assertCanSpawn' | 'resolveBackground'>,
  args: Record<string, unknown>,
  execCtx: WorkflowDispatchCallContext,
) {
  const { workflows, assertCanSpawn, resolveBackground } = deps
  if (args['label'] !== undefined && (typeof args['label'] !== 'string' || args['label'].trim() === '')) {
    badArg('label 必须为非空字符串', 'invalid label: 必须为非空字符串')
  }
  if (args['background'] !== undefined && typeof args['background'] !== 'boolean') {
    badArg('background 必须为 boolean', 'invalid background: 必须为 boolean')
  }
  const background = dispatchInBackground(resolveBackground, execCtx.conversationId, args['background'])

  const { conversationId, callId, signal, turnReferences } = execCtx
  const existing = typeof callId === 'string' && callId !== '' ? workflows.findRunByParentToolCall(conversationId, callId) : undefined
  let runId: string
  let started: WorkflowRunSummary | undefined
  if (existing) {
    if (args['workId'] !== undefined && args['workId'] !== existing.workId) badArg('重放请求与已有工作流运行不匹配')
    runId = existing.id
  } else {
    assertCanSpawn(conversationId)
    started = await workflows.run(
      compactObj({
        workId: optionalString(args['workId']),
        script: optionalString(args['script']),
        scriptPath: optionalString(args['scriptPath']),
        name: optionalString(args['name']),
        reference: optionalString(args['reference']),
        skill: args['skill'] as Parameters<WorkflowService['run']>[0]['skill'],
        label: args['label']?.trim(),
        args: args['args'],
        dateRules: args['dateRules'] as Parameters<WorkflowService['run']>[0]['dateRules'],
        resumeFromRunId: optionalString(args['resumeFromRunId']),
        conversationId,
      }),
      compactObj({ callerConversationId: execCtx.callerConversationId, parentToolCallId: callId, notifyParentOnSettle: background, inputIds: execCtx.inputIds, turnReferences, signal }),
    )
    runId = started.id
  }
  if (background) {
    return { ok: true, background: true as const, summary: started ?? workflows.getRun(runId) }
  }

  const summary = await waitForForeground(workflows, runId, signal)
  return { ok: summary.status !== 'failed' && summary.status !== 'aborted', summary }
}

async function foregroundSubagentOutcome(workflows: WorkflowService, runId: string, signal?: AbortSignal) {
  const summary = await waitForForeground(workflows, runId, signal)
  if (summary.status !== 'completed') {
    throw new WorkflowDispatchError(summary.errorCode ?? summary.status, summary.error ?? `子代理 ${runId} 未完成`, 409)
  }
  const { header, detail } = workflows.loadRunHeaderAndDetail(runId)
  const execution = header.kind === 'subagent' ? subagentExecutionOf(header, detail) : undefined
  return compactObj({ ok: true as const, runId, ...workIdentity(summary), result: summary.result, execution: execution && executionOf(execution) })
}

async function waitForForeground(workflows: WorkflowService, runId: string, signal?: AbortSignal) {
  let summary = workflows.getRun(runId)
  const onAbort = () => {
    if (workflows.isAutoRecoverOnRestart() && workflows.isHostClosing()) return
    void workflows.abort(runId).catch(() => {})
  }
  if (summary.status === 'running') {
    using _wait = watchTask({ signal, onAbort })
    if (signal?.aborted) onAbort()
    await workflows.wait(runId)
    if (workflows.isHostClosing() && workflows.isAutoRecoverOnRestart() && signal?.aborted) {
      throw new HelmxError('aborted', '宿主优雅关停挂起，等待重启后重放', 409)
    }
    summary = workflows.getRun(runId)
  }
  return summary
}
