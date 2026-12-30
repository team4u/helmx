/**
 * builtin:workflow 统一动作注册（HTTP / CLI / run_action / Workflow / Web UI 五端复用）。
 */
import { createHash } from 'node:crypto'
import {
  errorMessageOf,
  HelmxError,
  SCHEMA_PRIMITIVES,
  s,
  type HelmxPluginContext,
  type Infer,
  type PluginActionCliPositionalSpec,
  type PluginActionContext,
  type PluginActionSpec,
  type Schema,
} from '@helmx/protocol'
import { turnSource, WORKFLOW_DATE_RULES_SCHEMA, WORKFLOW_NOTIFY_SCHEMA, type WorkflowRunSummary } from '../contracts.js'
import {
  type WorkflowDispatchDeps,
  executeSubagentDispatch,
  executeWorkflowGraphDispatch,
  subagentInputSchema,
  subagentOutputSchema,
  workflowOutputSchema,
  workflowToolInputSchema,
} from './dispatch-core.js'
import { actionOrigin } from './action-origin.js'
import { assertRunAccess, canReadRun, runResources } from './runs/access.js'
import { WORKFLOW_PLUGIN_ID, workflowDefinitionRef } from './reference-model.js'
import { hasLaunchTarget } from './runs/launch.js'
import { launchReferences, WORKFLOW_REFERENCE_INPUT } from './references.js'
import type { RunsProjection } from './projection.js'
import { isResumableFailedRun } from './execution-status.js'
import { compareRunPagePositions, RunConversationStates, runPageFingerprint, selectRunPage, workflowRunMatchesQuery, workflowRunPosition } from './run-pages.js'
import { WORKFLOW_SKILL_SOURCE_SCHEMA, type WorkflowService } from './runs/index.js'
import { compactObj } from './runs/run-repository.js'
import { STEER_INPUT_SCHEMA, STEER_OUTPUT_SCHEMA, steerBackgroundSubagent } from './steer.js'
import { SWITCH_MODEL_INPUT_SCHEMA, SWITCH_MODEL_OUTPUT_SCHEMA, switchModelPresentationMetaSchema, switchWorkflowModel } from './switch-model.js'

export const WORKFLOW_STEER_TOOL_NAME = 'workflow_steer' as const
export const WORKFLOW_SWITCH_MODEL_TOOL_NAME = 'workflow_switch_model' as const

const RUN_ID_INPUT_SCHEMA = s.object({ runId: s.string({ description: 'Run ID' }) })
// Summary interfaces intentionally have no index signature. The wire schema only requires an object.
const summaryObject: Schema<object> = s.anyObject()
const RUN_OUTPUT_SCHEMA = s.object({ run: summaryObject })
const WORKFLOW_NAME_INPUT_SCHEMA = s.object({ name: s.string({ description: 'Saved workflow name' }) })
const LIST_OUTPUT_SCHEMA = s.object({ workflows: s.array(summaryObject) })
const GET_OUTPUT_SCHEMA = s.object({ workflow: summaryObject })
const SAVE_OUTPUT_SCHEMA = s.object({ created: s.boolean(), workflow: summaryObject })
const DELETE_OUTPUT_SCHEMA = s.object({ deleted: s.literal(true), name: s.string(), path: s.string() })
const PRESET_LIST_OUTPUT_SCHEMA = s.object({ presets: s.array(summaryObject) })
const PRESET_SAVE_OUTPUT_SCHEMA = s.object({ created: s.boolean(), preset: summaryObject })
const PRESET_DELETE_INPUT_SCHEMA = s.object({ id: s.string({ minLength: 1, description: 'Preset ID to delete' }) })
const PRESET_DELETE_OUTPUT_SCHEMA = s.object({ deleted: s.literal(true), id: s.string() })
const BEFORE_SCHEMA = s.optional(s.string({ minLength: 1, maxLength: 512, description: 'Opaque cursor from the previous page' }))
const RUNS_OUTPUT_SCHEMA = s.object({
  runs: s.array(summaryObject),
  total: s.integer({ minimum: 0 }),
  resumableStandaloneCount: s.integer({ minimum: 0 }),
  runningCount: s.integer({ minimum: 0 }),
  version: s.string({ description: 'Version of the matching run order; compare it across pages' }),
  nextCursor: BEFORE_SCHEMA,
  hasMore: s.boolean({ description: 'Whether additional matching runs exist' }),
})
const TASK_SCOPE_SCHEMA = s.object({
  epoch: s.string({ minLength: 1 }), tasks: s.integer({ minimum: 0 }), links: s.integer({ minimum: 0 }),
})
const CONVERSATION_ID_SCHEMA = s.integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })
const CHILD_LINK_SCHEMA = s.union([
  s.object({ match: s.enum(['none', 'multiple'] as const) }),
  s.object({ match: s.literal('unique'), conversationId: CONVERSATION_ID_SCHEMA }),
] as const)
const MARK_READ_OUTPUT_SCHEMA = s.object({
  cleared: s.integer({ minimum: 0, description: 'Number of unread standalone runs cleared' }),
})

const EXECUTION_TARGET = {
  conversationId: s.optional(s.integer({ minimum: 1, description: 'Use this conversation’s execution environment. Defaults to the caller for new launches and reads.' })),
  standalone: s.optional(s.boolean({ description: 'Use an independent environment even in a conversation. Implied by nodeId, cwd or profileId. Mutually exclusive with conversationId.' })),
  nodeId: s.optional(s.string({ minLength: 1, description: 'Standalone compute node ID (default local)' })),
  cwd: s.optional(s.string({ minLength: 1, description: 'Absolute standalone working directory on the target node' })),
  profileId: s.optional(s.string({ minLength: 1, description: 'Standalone profile ID for skill visibility and agent execution' })),
}

const SAVE_INPUT_SCHEMA = s.object({
  ...EXECUTION_TARGET,
  script: s.optional(s.string({ minLength: 1, description: 'Full inline script source (mutually exclusive with scriptPath and skill)' })),
  scriptPath: s.optional(
    s.string({ minLength: 1, description: 'Script file path to read on target node (relative paths resolve against conversation or explicit cwd; mutually exclusive with script and skill)' }),
  ),
  skill: s.optional(WORKFLOW_SKILL_SOURCE_SCHEMA),
  name: s.optional(s.string({ description: 'Save name (optional; defaults to meta.name; rejected when it disagrees with meta.name)' })),
  overwrite: s.optional(s.boolean({ description: 'Overwrite a definition with the same name (refused by default)' })),
})

const RUNS_INPUT_SCHEMA = s.object({
  conversationId: s.optional(s.integer({ minimum: 1, description: 'Filter by conversation (defaults to caller)' })),
  all: s.optional(s.boolean({ description: 'Search across all conversations and standalone runs' })),
  savedName: s.optional(s.string({ minLength: 1, description: 'Filter by saved workflow name' })),
  presetId: s.optional(s.string({ minLength: 1, description: 'Filter by workflow preset ID' })),
  triggerKind: s.optional(s.enum(['cron', 'webhook'], { description: 'Filter by automation trigger kind' })),
  triggerId: s.optional(s.string({ minLength: 1, maxLength: 64, description: 'Filter by automation trigger ID' })),
  standalone: s.optional(s.boolean({ description: 'Filter standalone runs (mutually exclusive with conversationId)' })),
  status: s.optional(s.enum(['running', 'completed', 'failed', 'aborted'] as const, { description: 'Filter by run status' })),
  q: s.optional(
    s.string({ minLength: 1, description: 'Optional case-insensitive whitespace-tokenized AND filter matching id, name, savedName, presetId, presetName, error, or status' }),
  ),
  limit: s.optional(s.integer({ minimum: 1, maximum: 200, description: 'Maximum number of runs to return' })),
  before: BEFORE_SCHEMA,
  order: s.optional(s.literal('display', { description: 'Order by approval, active runs, and latest settlement' })),
  offset: s.optional(s.integer({ minimum: 0, maximum: 10_000, description: 'Number of matching runs to skip for pagination (default 0)' })),
})

const RUN_ACTION_INPUT_SCHEMA = s.object({
  name: s.optional(s.string({ description: 'Saved workflow name (mutually exclusive with reference / script / scriptPath / skill / preset / rerunFromRunId / resumeFromRunId)' })),
  reference: WORKFLOW_REFERENCE_INPUT,
  script: s.optional(s.string({ description: 'Orchestration script source (inline)' })),
  scriptPath: s.optional(s.string({ description: 'Script file path on target node (relative paths resolve against conversation or standalone cwd; read via EnvFabric)' })),
  skill: s.optional(WORKFLOW_SKILL_SOURCE_SCHEMA),
  preset: s.optional(s.string({ minLength: 1, description: 'Saved workflow preset ID to launch with its stored workflow, target (nodeId/cwd/profileId), and default args' })),
  rerunFromRunId: s.optional(s.string({ minLength: 1, description: 'Existing DSL workflow runId to launch a fresh re-run from (copies source, target, and unredacted args without reusing prior ledger)' })),
  label: s.optional(s.string({ minLength: 1, description: 'Optional display label for this run (overrides meta.name / preset.name / skillId/path / scriptPath basename)' })),
  args: s.optional(s.unknown({ description: 'Arbitrary JSON args passed to the script (merged onto preset args when preset is specified: nested objects declared in meta.inputSchema merge recursively; arrays, undeclared keys, and null replace wholesale)' })),
  dateRules: s.optional(WORKFLOW_DATE_RULES_SCHEMA),
  notify: s.optional(WORKFLOW_NOTIFY_SCHEMA),
  resumeFromRunId: s.optional(s.string({ description: 'Existing runId to resume either a DSL workflow run from its last checkpoint or a failed/aborted background subagent run' })),
  ...EXECUTION_TARGET,
  wait: s.optional(s.boolean({ description: 'Wait for the terminal state and return the latest run (failed/aborted throw)' })),
})

const PRESET_SAVE_INPUT_SCHEMA = s.object({
  id: s.optional(s.string({ minLength: 1, description: 'Optional stable preset ID (auto-generated when omitted)' })),
  name: s.string({ minLength: 1, description: 'Human-readable preset display name' }),
  description: s.optional(s.string({ description: 'Optional short description' })),
  workflowName: s.optional(s.string({ minLength: 1, description: 'Saved workflow definition name (inferred when fromRunId is provided)' })),
  nodeId: s.optional(s.string({ minLength: 1, description: 'Target node ID (defaults to local)' })),
  cwd: s.optional(s.string({ minLength: 1, description: 'Absolute working directory on target node' })),
  profileId: s.optional(s.string({ minLength: 1, description: 'Optional profile ID for agent nodes' })),
  args: s.optional(s.anyObject({ description: 'Default JSON object arguments passed to the workflow (validated against meta.inputSchema with defaults applied, but stored exactly as given; defaults are applied at launch)' })),
  dateRules: s.optional(WORKFLOW_DATE_RULES_SCHEMA),
  notify: s.optional(WORKFLOW_NOTIFY_SCHEMA),
  confirmBeforeRun: s.optional(s.boolean({ description: 'Require explicit confirmation dialog before launching in Web UI' })),
  pinned: s.optional(s.boolean({ description: 'Pin this preset to the top of Quick Presets and Omnibox suggestions' })),
  overwrite: s.optional(s.boolean({ description: 'Allow updating an existing preset with the same ID' })),
  fromRunId: s.optional(s.string({ minLength: 1, description: 'Clone workflowName, target, notify policy and unredacted args from an existing workflow run' })),
})

const RESUME_FAILED_INPUT_SCHEMA = s.object({
  conversationId: s.optional(s.integer({ minimum: 1, description: 'Target conversation ID (CLI supports --current auto-injection; mutually exclusive with all and standalone)' })),
  standalone: s.optional(s.boolean({ description: 'Scan recoverable failed standalone runs (mutually exclusive with conversationId and all)' })),
  all: s.optional(s.boolean({ description: 'Scan recoverable failed tasks across all conversations and standalone runs (mutually exclusive with conversationId and standalone)' })),
})

const RESUME_FAILED_OUTPUT_SCHEMA = s.object({
  resumed: s.array(summaryObject),
  skipped: s.array(s.object({ runId: s.string(), reason: s.string(), kind: s.enum(['not_resumable', 'failed'] as const) })),
})

const MARK_READ_INPUT_SCHEMA = s.object({
  runId: s.optional(s.string({ minLength: 1, description: 'Standalone workflow run ID to mark as read (mutually exclusive with all)' })),
  all: s.optional(s.boolean({ description: 'Mark all unread settled standalone workflow runs as read (mutually exclusive with runId)' })),
})

const CONVERSATION_TARGET_FIELD = {
  conversationId: s.optional(s.integer({ minimum: 1, description: 'Parent conversation ID (inferred from current conversation or MCP token scope when omitted)' })),
}
const SUBAGENT_ACTION_INPUT_SCHEMA = s.extend(subagentInputSchema, CONVERSATION_TARGET_FIELD)
const RUN_GRAPH_ACTION_INPUT_SCHEMA = s.extend(workflowToolInputSchema, CONVERSATION_TARGET_FIELD)
const RUN_ID_POSITIONAL: PluginActionCliPositionalSpec[] = [{ field: 'runId', required: true }]

function runViewById(workflows: WorkflowService, runId: string): { run: WorkflowRunSummary } {
  try {
    return { run: workflows.getRun(runId) }
  } catch (error) {
    if (error instanceof HelmxError && error.code === 'not_found') {
      throw new HelmxError('not_found', `工作流运行不存在: ${runId}`, 404, { runId })
    }
    throw error
  }
}

export interface WorkflowActionDeps extends WorkflowDispatchDeps {
  assertRunOwner(id: number, runId: string): void
  projection?: Pick<RunsProjection, 'taskPage' | 'childLinks' | 'markStandaloneRunRead' | 'markAllStandaloneRunsRead'>
}

function checkScope(context: PluginActionContext, target: number | undefined): void {
  if (context.callerPrincipal && (target === undefined || target !== context.conversationId)) {
    throw new HelmxError('conversation_scope_violation', '受限主体只能操作绑定会话的工作流', 403)
  }
}

function historyTarget(input: Infer<typeof RESUME_FAILED_INPUT_SCHEMA>, context: PluginActionContext, byTrigger = false) {
  const { conversationId, standalone, all } = input
  if ((standalone === true && all) || (conversationId !== undefined && (standalone || all || byTrigger))) {
    throw new HelmxError('validation_error', 'conversationId、standalone 与 all 互斥，触发器仅支持独立运行', 400)
  }
  const target = standalone || all || byTrigger ? undefined : conversationId ?? context.conversationId
  checkScope(context, target)
  return target
}

function launchContext(ctx: HelmxPluginContext, context: PluginActionContext) {
  return compactObj({
    callerConversationId: context.conversationId,
    upstream: actionOrigin(context),
    source: turnSource(ctx, context),
    turnReferences: launchReferences(context),
    signal: context.signal,
  })
}

export function registerWorkflowActions(ctx: HelmxPluginContext, deps: WorkflowActionDeps): void {
  const { workflows, assertCanSpawn } = deps

  function action<I, O>(
    id: string, inputSchema: Schema<I>, outputSchema: Schema<O>,
    spec: Omit<PluginActionSpec<NoInfer<I>, NoInfer<O>>, 'id' | 'inputSchema' | 'outputSchema'>,
  ): void {
    ctx.action<I, O>({
      id, inputSchema, outputSchema,
      ...(spec.exposeAsTool ? {} : { exposeToPrompt: false }),
      ...spec,
      cli: { command: ['workflows', id.replaceAll('_', '-')], ...spec.cli },
    })
  }

  async function checkEnvironment(context: PluginActionContext, target: number | undefined, operation: 'run' | 'save' = 'run') {
    checkScope(context, target)
    if (context.conversationId === undefined || context.conversationId === target) return
    if (operation === 'run') assertCanSpawn(context.conversationId)
    const { profileId } = ctx.host.getConversation(context.conversationId)
    if ((await ctx.host.profiles.get(profileId))?.restrictToCwd) {
      throw new HelmxError('path_outside_workspace', '当前 Profile 限制在工作目录内，不能改用其他执行环境', 403)
    }
  }

  async function executionTarget(operation: 'run' | 'save', input: Infer<typeof RUN_ACTION_INPUT_SCHEMA>, context: PluginActionContext) {
    const priorId = input.resumeFromRunId ?? input.rerunFromRunId
    const independent = input.standalone || hasLaunchTarget(input)
    const prior = priorId === undefined ? undefined : workflows.findRunHeader(priorId)
    if (independent && (input.conversationId !== undefined || prior?.conversationId !== undefined || input.standalone === false)) {
      throw new HelmxError('validation_error', '独立执行环境与会话目标互斥，不能更改历史运行的会话归属', 400)
    }
    // A replay belongs to its original target, including a standalone run without a parent.
    const implicit = priorId === undefined ? context.conversationId : prior?.conversationId
    const target = independent ? undefined : input.conversationId ?? implicit
    await checkEnvironment(context, target, operation)
    return target
  }

  const requireTargetConversationId = (inputConvId: number | undefined, context: PluginActionContext): number => {
    const target = inputConvId ?? context.conversationId
    checkScope(context, target)
    if (target === undefined) {
      throw new HelmxError('validation_error', '缺少目标会话 conversationId（需在会话或 MCP 上下文调用，或显式传入 conversationId / --current）', 400)
    }
    return target
  }

  action('list', SCHEMA_PRIMITIVES.emptyObject, LIST_OUTPUT_SCHEMA, {
    description: 'List saved workflows',
    idempotent: true, readOnly: true,
    cli: { description: 'List saved workflow definitions' },
    handler: async () => ({ workflows: workflows.list() }),
  })

  action('get', WORKFLOW_NAME_INPUT_SCHEMA, GET_OUTPUT_SCHEMA, {
    resource: { kind: 'definition', tick: 'read', resolve: input => [workflowDefinitionRef(input.name)] },
    description: 'Read the source and metadata of a saved workflow.',
    idempotent: true, readOnly: true,
    cli: { description: 'Read a saved workflow definition (read-only source and metadata)', positional: [{ field: 'name', required: true }] },
    async handler(input) {
      try {
        return { workflow: workflows.get(input.name) }
      } catch (error) {
        if (error instanceof HelmxError && error.code === 'not_found') {
          throw new HelmxError('not_found', `工作流 ${input.name} 不存在`, 404, { name: input.name })
        }
        throw error
      }
    },
  })

  action('save', SAVE_INPUT_SCHEMA, SAVE_OUTPUT_SCHEMA, {
    description: 'Save a workflow definition as a cross-conversation asset from exactly one of script (inline), scriptPath (cross-node file path), or skill ({ skillId, path }); default name comes from meta.name and overwriting is refused unless overwrite: true',
    cli: {
      description: 'Save a workflow definition (positional reads a local script file; also supports --script-path, --skill, --node-id, --cwd)',
      positional: [{ field: 'name', readFileInto: 'script' }],
    },
    async handler(input, context) {
      const conversationId = await executionTarget('save', input, context)
      return workflows.save(input, { conversationId })
    },
  })

  action('delete', WORKFLOW_NAME_INPUT_SCHEMA, DELETE_OUTPUT_SCHEMA, {
    resource: { kind: 'definition', tick: 'write', resolve: input => [workflowDefinitionRef(input.name)] },
    description: 'Delete a saved workflow definition file (historical run records are unaffected)',
    cli: { description: 'Delete a saved workflow definition file (historical run records are unaffected)', positional: [{ field: 'name', required: true }] },
    handler: async (input) => workflows.delete(input.name),
  })

  action('runs', RUNS_INPUT_SCHEMA, RUNS_OUTPUT_SCHEMA, {
    description: 'List workflow and subagent runs. Defaults to the current conversation. Choose conversationId, standalone=true or all=true to override the scope.',
    idempotent: true, readOnly: true,
    cli: { description: 'List workflow run records' },
    async handler(input, context) {
      const { savedName, presetId, triggerKind, triggerId, standalone, status, q, limit, before, order, offset: rawOffset } = input
      // An explicit trigger selects standalone runs even when the query came from a conversation.
      const byTrigger = triggerKind !== undefined || triggerId !== undefined
      if (byTrigger && standalone === false) {
        throw new HelmxError('validation_error', '触发器运行属于独立工作流，不能同时指定会话或 standalone=false', 400)
      }
      const filter = historyTarget(input, context, byTrigger)
      if (before !== undefined && (rawOffset !== undefined || limit === undefined)) {
        throw new HelmxError('validation_error', '使用 before 时须指定 limit，且不能指定 offset', 400)
      }
      const trimmedQ = q?.trim().toLowerCase().replace(/\s+/g, ' ')
      const scoped = workflows.listRuns().filter((r) => {
        if (standalone !== undefined && (r.conversationId === undefined) !== standalone) return false
        if (filter !== undefined && r.conversationId !== filter) return false
        if (savedName !== undefined && r.savedName !== savedName) return false
        if (presetId !== undefined && r.presetId !== presetId) return false
        if (triggerKind !== undefined && r.trigger?.kind !== triggerKind) return false
        if (triggerId !== undefined && r.trigger?.id !== triggerId) return false
        if (status !== undefined && r.status !== status) return false
        return true
      })
      const resumableStandaloneCount = scoped.filter(r => r.conversationId === undefined && isResumableFailedRun(r)).length
      const runs = trimmedQ ? scoped.filter(r => workflowRunMatchesQuery(r, trimmedQ)) : scoped
      const states = order === 'display' ? new RunConversationStates(ctx.host) : undefined
      const orderOf = new Map(runs.map(run => [run.id, workflowRunPosition(run, states)]))
      const position = (run: WorkflowRunSummary) => orderOf.get(run.id)!
      runs.sort((a, b) => compareRunPagePositions(position(a), position(b)))
      const total = runs.length
      const runningCount = runs.filter(run => run.status === 'running').length
      const version = runPageFingerprint(runs.map(run => [position(run), run.status, run.status === 'running' ? undefined : run.updatedAt]))
      const offset = rawOffset ?? 0
      if (limit === undefined) return { runs: runs.slice(offset), total, resumableStandaloneCount, runningCount, version, hasMore: false }
      const scope = runPageFingerprint(['runs', filter, savedName, presetId, triggerKind, triggerId, standalone, status, trimmedQ, order])
      const { rows, nextCursor } = selectRunPage(runs.slice(offset), position, { limit, scope, before })
      return { runs: rows, total, resumableStandaloneCount, runningCount, version, ...compactObj({ nextCursor }), hasMore: nextCursor !== undefined }
    },
  })

  action('task_page', s.object({
    ...CONVERSATION_TARGET_FIELD,
    before: BEFORE_SCHEMA,
    focusRunId: s.optional(s.string({ minLength: 1, maxLength: 128, description: 'Include the task containing this run on the first page' })),
  }), s.object({
    tasks: s.array(summaryObject), focusedTask: s.optional(summaryObject), focusKey: s.optional(s.string()), runs: s.array(summaryObject),
    total: s.integer({ minimum: 0 }), resumableCount: s.integer({ minimum: 0 }), nextCursor: BEFORE_SCHEMA, version: s.string(), scope: TASK_SCOPE_SCHEMA,
  }), {
    description: 'List top-level workflow and subagent tasks for a conversation, including their child tasks. The first page includes active tasks and the latest history.',
    idempotent: true, readOnly: true,
    handler(input, context) {
      const id = requireTargetConversationId(input.conversationId, context)
      ctx.host.getConversation(id)
      if (deps.projection === undefined) throw new HelmxError('workflow_projection_unavailable', '工作流任务索引不可用', 503)
      const page = deps.projection.taskPage(id, 20, input.before, input.focusRunId)
      for (const run of page.runs) assertRunAccess(ctx.host, run.id, 'read', context.conversationId)
      return compactObj(page)
    },
  })

  action('child_links', s.object({
    ...CONVERSATION_TARGET_FIELD,
    pairs: s.array(s.object({ parentConversationId: CONVERSATION_ID_SCHEMA, parentToolCallId: s.string({ minLength: 1 }) }), { minItems: 1, maxItems: 100 }),
  }), s.object({ links: s.array(CHILD_LINK_SCHEMA), scope: TASK_SCOPE_SCHEMA }), {
    description: 'Resolve child conversation candidates for exact parent conversation and tool call pairs within a task subtree',
    idempotent: true, readOnly: true,
    handler(input, context) {
      const id = requireTargetConversationId(input.conversationId, context)
      ctx.host.getConversation(id)
      if (deps.projection === undefined) throw new HelmxError('workflow_projection_unavailable', '工作流子会话关联索引不可用', 503)
      for (const pair of input.pairs) ctx.host.guardConversationAccess(pair.parentConversationId, 'read')
      const result = deps.projection.childLinks(id, input.pairs)
      for (const link of result.links) if (link.match === 'unique') ctx.host.guardConversationAccess(link.conversationId, 'read')
      return result
    },
  })

  function checkRunScope(context: PluginActionContext, runId: string, tick: 'control' | 'read' = 'control') {
    assertRunAccess(ctx.host, runId.trim(), tick, context.conversationId)
    if (context.callerPrincipal) checkScope(context, workflows.findRunHeader(runId.trim())?.conversationId)
  }

  const runBinding = (tick: 'read' | 'control') => ({ kind: 'run', tick, resolve: ({ runId }: { runId: string }) => runResources(runId.trim()) })
  action('inspect', RUN_ID_INPUT_SCHEMA, RUN_OUTPUT_SCHEMA, {
    resource: runBinding('read'),
    description: 'Inspect a single workflow or subagent run by runId (status, steps, child executions, result, and error)',
    idempotent: true, readOnly: true,
    cli: { description: 'Inspect a single workflow run', positional: RUN_ID_POSITIONAL },
    handler(input, context) {
      checkRunScope(context, input.runId, 'read')
      return runViewById(workflows, input.runId)
    },
  })

  action('abort', RUN_ID_INPUT_SCHEMA, RUN_OUTPUT_SCHEMA, {
    resource: runBinding('control'),
    description: 'Abort an active workflow or background subagent run by runId and return its updated run state',
    cli: { description: 'Abort a workflow run', positional: RUN_ID_POSITIONAL },
    async handler(input, context) {
      checkRunScope(context, input.runId)
      await workflows.abort(input.runId, context.authKind === 'user' ? undefined : context.conversationId, actionOrigin(context)?.source.upstreamExecutionId)
      return runViewById(workflows, input.runId)
    },
  })

  action('run', RUN_ACTION_INPUT_SCHEMA, RUN_OUTPUT_SCHEMA, {
    description: 'Run a workflow in the current or specified conversation, or independently with standalone=true or nodeId/cwd/profileId. Without a caller, new runs default to standalone. Replay uses the recorded target.',
    cli: {
      description: 'Start a workflow run (standalone by default; pass --current or --conversation-id to attach a conversation)',
      positional: [{ field: 'name', readFileInto: 'script' }],
      timeoutMs: 0,
      defaultCwd: { field: 'cwd', nodeIdField: 'nodeId', unlessFields: ['conversationId', 'resumeFromRunId', 'rerunFromRunId', 'preset'] },
      jsonFileFields: ['args'],
      resultExtract: { path: ['run', 'result'], requiresFlag: 'wait' },
    },
    async handler(input, context) {
      const target = await executionTarget('run', input, context)
      const { wait, standalone: _standalone, ...request } = input
      if (target !== undefined) {
        request.conversationId = target
        assertCanSpawn(target)
      }
      const localMessage = target === context.conversationId && context.turnInputs?.length
      const started = await workflows.run(request, {
        ...launchContext(ctx, context), notifyParentOnSettle: wait ? false : localMessage ? true : undefined,
      })
      if (wait === true) {
        await workflows.wait(started.id)
        const terminal = workflows.getRun(started.id)
        if (terminal.status === 'failed' || terminal.status === 'aborted') {
          throw new HelmxError(`workflow_${terminal.status}`, terminal.error ?? `工作流运行 ${started.id} 终态为 ${terminal.status}`, 500, {
            runId: started.id,
            status: terminal.status,
          })
        }
        return { run: terminal }
      }
      return { run: started }
    },
  })

  action('preset_list', SCHEMA_PRIMITIVES.emptyObject, PRESET_LIST_OUTPUT_SCHEMA, {
    description: 'List saved workflow launch presets with O(1) lastRun summary and live health status',
    idempotent: true, readOnly: true,
    cli: { command: ['workflows', 'presets'], description: 'List saved workflow launch presets' },
    handler: async () => ({ presets: workflows.listPresets() }),
  })

  action('preset_save', PRESET_SAVE_INPUT_SCHEMA, PRESET_SAVE_OUTPUT_SCHEMA, {
    description: 'Create or update a saved workflow launch preset (supports cloning target and unredacted args from an existing run via fromRunId)',
    cli: { description: 'Save a workflow launch preset (or clone from an existing run via --from-run-id)', jsonFileFields: ['args'] },
    handler: (input) => workflows.savePreset(input),
  })

  action('preset_delete', PRESET_DELETE_INPUT_SCHEMA, PRESET_DELETE_OUTPUT_SCHEMA, {
    resource: { kind: 'preset', tick: 'write', resolve: input => [{ provider: WORKFLOW_PLUGIN_ID, kind: 'preset', id: input.id }] },
    description: 'Delete a saved workflow launch preset (historical run records and workflow definitions are unaffected)',
    cli: { description: 'Delete a saved workflow launch preset', positional: [{ field: 'id', required: true }] },
    handler: (input) => workflows.deletePreset(input.id),
  })

  const runPorts = {
    getRun: (id: string) => workflows.getRun(id),
    isConversationCancelling: (id: number) => workflows.isConversationCancelling(id),
    getConversation: (id: number) => ctx.host.getConversation(id),
    getConversationOwnership: (id: number) => ctx.host.getConversationOwnership(id),
  }

  action('steer', STEER_INPUT_SCHEMA, STEER_OUTPUT_SCHEMA, {
    resource: runBinding('control'),
    description: 'Add mid-run guidance to a running background subagent: native sub-conversations go through the kernel guarded port with atomic ownership and CAS watermark rechecks. Only runs with kind=subagent and status=running are supported; DSL workflows and human ownership are rejected. steered=true only means delivery succeeded, not that the guidance was executed; timeouts and disconnects are not retried automatically.',
    cli: { description: 'Steer a running background subagent back on course', positional: RUN_ID_POSITIONAL },
    exposeAsTool: {
      name: WORKFLOW_STEER_TOOL_NAME,
      description: 'Inject mid-run guidance into a running background subagent (kind=subagent, status=running) by runId.',
    },
    handler(input, context) {
      checkRunScope(context, input.runId)
      return steerBackgroundSubagent(
        {
          ...runPorts,
          submitInputGuarded: (id, prompt, opts, guard) => {
            const runId = input.runId.trim()
            const inputId = context.turnInputs?.at(-1)?.id
            const requestId = inputId && `helmx:steer:${createHash('sha256').update(JSON.stringify([
              runId, id, context.conversationId, inputId, context.callId, prompt,
            ])).digest('hex')}`
            return workflows.submitGuidance(runId, context.conversationId, inputId, id, requestId, () => {
              deps.assertRunOwner(id, runId)
              return ctx.host.submitInputGuarded(id, prompt, { ...opts, ...(requestId && { requestId }) }, guard)
            })
          },
        },
        input,
        compactObj({ conversationId: context.conversationId, signal: context.signal }),
      )
    },
  })

  action('switch_model', SWITCH_MODEL_INPUT_SCHEMA, SWITCH_MODEL_OUTPUT_SCHEMA, {
    resource: runBinding('control'),
    description: 'Switch the model (and optional thinking effort) of a background subagent or a running native agent node inside a DSL workflow run. By default (restart: false) hot-switches live via kernel guarded update so the next LLM request uses the new model without interrupting in-flight tools (atomically rejecting 409 ask_pending if waiting on human approval). Pass restart: true on a running single subagent to abort only the in-flight turn, switch model, and resume immediately under the same runId while preserving worktree holds.',
    cli: { description: 'Switch the model of a subagent or running workflow agent node (live hot-switch or same-runId restart)', positional: RUN_ID_POSITIONAL },
    exposeAsTool: {
      name: WORKFLOW_SWITCH_MODEL_TOOL_NAME,
      description: 'Switch the model (or tier/<id>) and optional thinking effort of a background subagent (live hot-switch or restart: true under the same runId) or a running native agent node in a DSL workflow run.',
      formatOutput: (_i, r) => {
        const modeText =
          r.appliedMode === 'live'
            ? ' (live hot-switch: takes effect on the next LLM request)'
            : r.appliedMode === 'restarted'
              ? ` (restarted in place under same runId, attempt=${r.attempt ?? 2})`
              : ' (updated settled subagent configuration)'
        return `Switched run ${r.runId} node ${r.nodeId} (#${r.conversationId}) model to ${r.model}${r.effort ? ` (effort=${r.effort})` : ''}${modeText}.`
      },
    },
    presentationMetaSchema: switchModelPresentationMetaSchema,
    projectPresentationMeta: (_i, r) => {
      const { runId, nodeId, conversationId, model, appliedMode, effort, attempt } = r
      const [en, zh] = { live: ['Live switch', '热切换'], restarted: ['Restarted', '原地重启'], idle: ['Next turn', '下轮生效'] }[appliedMode]
      const summary = { en: `#${conversationId} · ${en}`, 'zh-CN': `#${conversationId} · ${zh}` }
      return compactObj({ runId, nodeId, conversationId, model, appliedMode, effort, attempt, summary })
    },
    async handler(input, context) {
      checkRunScope(context, input.runId)
      return switchWorkflowModel(
        {
          ...runPorts,
          syncNodeModel: (id, nodeId, spec) => workflows.syncNodeModel(id, nodeId, spec),
          restartActiveSubagent: (id, opts) => workflows.restartActiveSubagent(id, opts),
          updateConversationGuarded: (id, patch, guard) => {
            deps.assertRunOwner(id, input.runId.trim())
            return ctx.host.updateConversationGuarded(id, patch, { ...guard, expectedStateSeq: ctx.host.getConversation(id).stateChangeSeq })
          },
        },
        input,
        compactObj({ conversationId: context.conversationId, signal: context.signal }),
      )
    },
  })

  action('resume_failed', RESUME_FAILED_INPUT_SCHEMA, RESUME_FAILED_OUTPUT_SCHEMA, {
    description: 'Batch resume recoverable failed workflows and background subagents for a conversation, standalone runs, or across all runs. Entries in skipped include a reason and distinguish ineligible runs (not_resumable) from errors during recovery (failed).',
    cli: { description: 'Batch resume recoverable failed workflows and background subagents for a conversation, standalone runs, or globally' },
    async handler(input, context) {
      const { standalone, all } = input
      const target = historyTarget(input, context)
      if (!standalone && !all && target === undefined) {
        throw new HelmxError('validation_error', '缺少目标范围：需要提供 conversationId、standalone: true、all: true 或在 CLI 使用 --current', 400)
      }

      await checkEnvironment(context, target)
      const summaries = workflows
        .listRuns()
        .filter(item => item.status === 'failed' && (all || item.conversationId === target))
        .sort((a, b) => a.createdAt - b.createdAt)

      const resumed: WorkflowRunSummary[] = []
      const skipped: Infer<typeof RESUME_FAILED_OUTPUT_SCHEMA>['skipped'] = []
      for (const item of summaries) {
        try {
          const verdict = workflows.inspectResumability(item.id)
          if (!verdict.resumable) {
            skipped.push({ runId: item.id, reason: verdict.reason, kind: 'not_resumable' })
            continue
          }
          if (item.conversationId !== undefined) assertCanSpawn(item.conversationId)
          resumed.push(await workflows.run({ resumeFromRunId: item.id }, launchContext(ctx, context)))
        } catch (error) {
          skipped.push({ runId: item.id, reason: errorMessageOf(error), kind: 'failed' })
        }
      }
      return { resumed, skipped }
    },
  })

  action('subagent', SUBAGENT_ACTION_INPUT_SCHEMA, subagentOutputSchema, {
    description: 'Spawn a single subagent for a self-contained subtask (MCP/CLI/HTTP parity action for the native subagent tool; human-owned top-level conversations default to background async execution returning runId immediately and auto-reporting on completion, while automated sessions run synchronously)',
    cli: { description: 'Spawn a subagent for a self-contained task attached to a conversation (--current or --conversation-id)', timeoutMs: 0 },
    async handler(input, context) {
      const { conversationId: inputConvId, ...rest } = input
      const conversationId = requireTargetConversationId(inputConvId, context)
      await checkEnvironment(context, conversationId)
      return executeSubagentDispatch(
        ctx,
        deps,
        rest,
        { conversationId, ...launchContext(ctx, context) },
      )
    },
  })

  action('run_graph', RUN_GRAPH_ACTION_INPUT_SCHEMA, workflowOutputSchema, {
    description: 'Execute a deterministic SubagentWorkflow JS graph in a conversation (MCP/CLI/HTTP parity action for the native SubagentWorkflow tool; human-owned conversations default to background async execution returning the run handle immediately and auto-reporting on completion, while automated sessions run synchronously)',
    cli: { description: 'Run a deterministic SubagentWorkflow graph attached to a conversation (--current or --conversation-id)', timeoutMs: 0, jsonFileFields: ['args'] },
    async handler(input, context) {
      const { conversationId: inputConvId, ...rest } = input
      const conversationId = requireTargetConversationId(inputConvId, context)
      await checkEnvironment(context, conversationId)
      return executeWorkflowGraphDispatch(
        deps,
        rest,
        { conversationId, ...launchContext(ctx, context) },
      )
    },
  })

  action('mark_read', MARK_READ_INPUT_SCHEMA, MARK_READ_OUTPUT_SCHEMA, {
    description: 'Mark one or all unread settled standalone workflow runs as read',
    idempotent: true,
    cli: { description: 'Mark one or all unread settled standalone workflow runs as read', positional: [{ field: 'runId' }] },
    async handler(input) {
      const trimmedRunId = input.runId?.trim()
      const hasRunId = trimmedRunId !== undefined && trimmedRunId !== ''
      const hasAll = input.all === true
      if (input.runId !== undefined && !hasRunId) {
        throw new HelmxError('validation_error', 'runId must be a non-empty string', 400, { runId: input.runId })
      }
      if (hasRunId === hasAll) {
        throw new HelmxError('validation_error', 'Must specify exactly one of runId or all: true', 400, compactObj({ runId: input.runId, all: input.all }))
      }
      if (hasRunId) assertRunAccess(ctx.host, trimmedRunId, 'read')
      return {
        cleared: hasAll ? (deps.projection?.markAllStandaloneRunsRead(id => canReadRun(ctx.host, id)) ?? 0) : (deps.projection?.markStandaloneRunRead(trimmedRunId!) ?? 0),
      }
    },
  })
}
