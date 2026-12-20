/**
 * builtin:workflow 统一动作注册（HTTP / CLI / run_action / Workflow / Web UI 五端复用）。
 */
import {
  HelmxError,
  SCHEMA_PRIMITIVES,
  isPlainObject,
  matchesSearchQuery,
  s,
  type HelmxPluginContext,
  type Infer,
  type PluginSessionDocHandle,
  type PluginActionCliPositionalSpec,
} from '@helmx/protocol'
import { WORKFLOW_DATE_RULES_SCHEMA, type WorkflowRequestSessionState, type WorkflowRunSummary } from '../contracts.js'
import type { BackgroundPolicy } from './background.js'
import {
  InflightSubagentRegistry,
  executeSubagentDispatch,
  executeWorkflowGraphDispatch,
  subagentInputSchema,
  subagentOutputSchema,
  workflowOutputSchema,
  workflowToolInputSchema,
} from './dispatch-core.js'
import type { RunsProjection } from './projection.js'
import { WORKFLOW_SKILL_SOURCE_SCHEMA, type WorkflowService } from './runs/index.js'
import { compactObj } from './runs/run-repository.js'
import { steerBackgroundSubagent } from './steer.js'
import { switchWorkflowModel, type SwitchModelActionOutput } from './switch-model.js'

export const WORKFLOW_STEER_TOOL_NAME = 'workflow_steer' as const
export const WORKFLOW_SWITCH_MODEL_TOOL_NAME = 'workflow_switch_model' as const

const switchModelPresentationMetaSchema = s.object({
  runId: s.string(),
  nodeId: s.string(),
  conversationId: s.number(),
  model: s.string(),
  effort: s.optional(s.string()),
  appliedMode: s.enum(['live', 'restarted', 'idle'] as const),
  attempt: s.optional(s.number()),
})

const RUN_ID_INPUT_SCHEMA = s.object({ runId: s.string({ description: 'Run ID' }) })
const RUN_OUTPUT_SCHEMA = s.object({ run: s.anyObject() })
const WORKFLOW_NAME_INPUT_SCHEMA = s.object({ name: s.string({ description: 'Saved workflow name' }) })
const WORKFLOW_COMPLETION_INPUT_SCHEMA = s.object({
  query: s.optional(s.string({ description: 'Slash-command query, including the workflow command prefix' })),
  conversationId: s.optional(s.integer({ minimum: 1, description: 'Calling conversation ID supplied by Composer' })),
  profileId: s.optional(s.string({ minLength: 1, description: 'Calling standby Profile ID supplied by Composer' })),
})
const WORKFLOW_COMPLETION_OUTPUT_SCHEMA = s.object({
  items: s.array(s.object({
    id: s.string(), label: s.string(), insertText: s.string(), hint: s.optional(s.string()), icon: s.optional(s.string()),
  })),
})
const LIST_OUTPUT_SCHEMA = s.object({ workflows: s.array(s.anyObject()) })
const GET_OUTPUT_SCHEMA = s.object({ workflow: s.anyObject() })
const SAVE_OUTPUT_SCHEMA = s.object({ created: s.boolean(), workflow: s.anyObject() })
const DELETE_OUTPUT_SCHEMA = s.object({ deleted: s.literal(true), name: s.string(), path: s.string() })
const PRESET_LIST_OUTPUT_SCHEMA = s.object({ presets: s.array(s.anyObject()) })
const PRESET_SAVE_OUTPUT_SCHEMA = s.object({ created: s.boolean(), preset: s.anyObject() })
const PRESET_DELETE_INPUT_SCHEMA = s.object({ id: s.string({ minLength: 1, description: 'Preset ID to delete' }) })
const PRESET_DELETE_OUTPUT_SCHEMA = s.object({ deleted: s.literal(true), id: s.string() })
const RUNS_OUTPUT_SCHEMA = s.object({
  runs: s.array(s.anyObject()),
  hasMore: s.boolean({ description: 'Whether additional matching runs exist beyond offset + runs.length' }),
})
const MARK_READ_OUTPUT_SCHEMA = s.object({
  cleared: s.integer({ minimum: 0, description: 'Number of unread standalone runs cleared' }),
})

const SAVE_INPUT_SCHEMA = s.object({
  script: s.optional(s.string({ minLength: 1, description: 'Full inline script source (mutually exclusive with scriptPath and skill)' })),
  scriptPath: s.optional(
    s.string({ minLength: 1, description: 'Script file path to read on target node (relative paths resolve against conversation or explicit cwd; mutually exclusive with script and skill)' }),
  ),
  skill: s.optional(WORKFLOW_SKILL_SOURCE_SCHEMA),
  name: s.optional(s.string({ description: 'Save name (optional; defaults to meta.name; rejected when it disagrees with meta.name)' })),
  overwrite: s.optional(s.boolean({ description: 'Overwrite a definition with the same name (refused by default)' })),
  nodeId: s.optional(
    s.string({ minLength: 1, description: 'Target compute node ID for standalone scriptPath or skill reads (defaults to local; forbidden in conversation context)' }),
  ),
  cwd: s.optional(
    s.string({ minLength: 1, description: 'Absolute working directory for standalone scriptPath or workspace skill reads (forbidden in conversation context)' }),
  ),
})

const RUNS_INPUT_SCHEMA = s.object({
  conversationId: s.optional(s.integer({ minimum: 1, description: 'Filter by conversation' })),
  savedName: s.optional(s.string({ minLength: 1, description: 'Filter by saved workflow name' })),
  presetId: s.optional(s.string({ minLength: 1, description: 'Filter by workflow preset ID' })),
  standalone: s.optional(s.boolean({ description: 'Filter standalone runs (mutually exclusive with conversationId)' })),
  status: s.optional(s.enum(['running', 'completed', 'failed', 'aborted'] as const, { description: 'Filter by run status' })),
  q: s.optional(
    s.string({ minLength: 1, description: 'Optional case-insensitive whitespace-tokenized AND filter matching id, name, savedName, presetId, presetName, error, or status' }),
  ),
  limit: s.optional(s.integer({ minimum: 1, maximum: 200, description: 'Maximum number of runs to return' })),
  offset: s.optional(s.integer({ minimum: 0, maximum: 10_000, description: 'Number of matching runs to skip for pagination (default 0)' })),
})

const RUN_ACTION_INPUT_SCHEMA = s.object({
  name: s.optional(s.string({ description: 'Saved workflow name (mutually exclusive with script / scriptPath / skill / preset / rerunFromRunId / resumeFromRunId)' })),
  script: s.optional(s.string({ description: 'Orchestration script source (inline)' })),
  scriptPath: s.optional(s.string({ description: 'Script file path on target node (relative paths resolve against conversation or standalone cwd; read via EnvFabric)' })),
  skill: s.optional(WORKFLOW_SKILL_SOURCE_SCHEMA),
  preset: s.optional(s.string({ minLength: 1, description: 'Saved workflow preset ID to launch with its stored workflow, target (nodeId/cwd/profileId), and default args' })),
  rerunFromRunId: s.optional(s.string({ minLength: 1, description: 'Existing DSL workflow runId to launch a fresh re-run from (copies source, target, and unredacted args without reusing prior ledger)' })),
  label: s.optional(s.string({ minLength: 1, description: 'Optional display label for this run (overrides meta.name / preset.name / skillId/path / scriptPath basename)' })),
  args: s.optional(s.unknown({ description: 'Arbitrary JSON args passed to the script (merged onto preset args when preset is specified: nested objects declared in meta.inputSchema merge recursively; arrays, undeclared keys, and null replace wholesale)' })),
  dateRules: s.optional(WORKFLOW_DATE_RULES_SCHEMA),
  resumeFromRunId: s.optional(s.string({ description: 'Existing runId to resume either a DSL workflow run from its last checkpoint or a failed/aborted background subagent run' })),
  conversationId: s.optional(s.integer({ minimum: 1, description: 'Target conversation (omit for standalone run; CLI uses --current; mutually exclusive with nodeId/cwd/profileId)' })),
  nodeId: s.optional(s.string({ description: 'Target node ID for standalone runs (defaults to local; mutually exclusive with conversationId)' })),
  cwd: s.optional(s.string({ description: 'Working directory for standalone runs (mutually exclusive with conversationId)' })),
  profileId: s.optional(s.string({ description: 'Profile ID for standalone runs (mutually exclusive with conversationId)' })),
  wait: s.optional(s.boolean({ description: 'Wait for the terminal state and return the latest run (failed/aborted throw)' })),
  confirm: s.optional(s.boolean({ description: 'Required when launching a workflow selected through /workflow: after the user explicitly confirms the final arguments' })),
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
  confirmBeforeRun: s.optional(s.boolean({ description: 'Require explicit confirmation dialog before launching in Web UI' })),
  pinned: s.optional(s.boolean({ description: 'Pin this preset to the top of Quick Presets and Omnibox suggestions' })),
  overwrite: s.optional(s.boolean({ description: 'Allow updating an existing preset with the same ID' })),
  fromRunId: s.optional(s.string({ minLength: 1, description: 'Clone workflowName, target, and unredacted args from an existing workflow run' })),
})

const STEER_INPUT_SCHEMA = s.object({
  runId: s.string({ description: 'Running background subagent runId' }),
  text: s.string({ description: 'Non-empty guidance text to inject' }),
})

const STEER_OUTPUT_SCHEMA = s.object({
  steered: s.literal(true),
  runId: s.string(),
  targetKind: s.literal('native'),
  conversationId: s.number({ description: 'Steered native sub-conversation ID' }),
  ownership: s.literal('helmx'),
  stateChangeSeq: s.number({ description: 'Authoritative watermark that passed the recheck at commit' }),
  guardLevel: s.literal('cas', { description: 'Guard level (kernel CAS recheck)' }),
})

const SWITCH_MODEL_INPUT_SCHEMA = s.object({
  runId: s.string({ minLength: 1, description: 'Target subagent or workflow runId' }),
  model: s.string({ minLength: 1, maxLength: 200, description: "Target model: semantic tier 'tier/<id>' or concrete 'provider/model'" }),
  nodeId: s.optional(s.string({ minLength: 1, description: 'Optional target native agent nodeId inside a DSL workflow run (omit for single subagent or when only one native agent node is running)' })),
  effort: s.optional(s.string({ minLength: 1, maxLength: 32, description: 'Optional thinking/reasoning level override applied alongside the model switch' })),
  restart: s.optional(s.boolean({ description: 'Only for running kind=subagent runs: abort the current in-flight turn, switch model, and resume immediately under the same runId (defaults to false for live hot-switch)' })),
  prompt: s.optional(s.string({ minLength: 1, description: 'Optional resume prompt when restart: true (rejected when restart is false; use workflow_steer for mid-run guidance)' })),
})

const SWITCH_MODEL_OUTPUT_SCHEMA = s.extend(switchModelPresentationMetaSchema, { switched: s.literal(true) })

const RESUME_FAILED_INPUT_SCHEMA = s.object({
  conversationId: s.optional(s.integer({ minimum: 1, description: 'Target conversation ID (CLI supports --current auto-injection; mutually exclusive with all and standalone)' })),
  standalone: s.optional(s.boolean({ description: 'Scan recoverable failed standalone runs (mutually exclusive with conversationId and all)' })),
  all: s.optional(s.boolean({ description: 'Scan recoverable failed tasks across all conversations and standalone runs (mutually exclusive with conversationId and standalone)' })),
})

const RESUME_FAILED_OUTPUT_SCHEMA = s.object({
  resumed: s.array(s.anyObject()),
  skipped: s.array(s.object({ runId: s.string(), reason: s.string() })),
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

export interface WorkflowActionDeps {
  workflows: WorkflowService
  assertCanSpawn(conversationId: number): void
  resolveBackground: BackgroundPolicy['resolveBackground']
  inflightSubagents?: InflightSubagentRegistry
  syncRunsDoc?: () => void
  projection?: Pick<RunsProjection, 'markStandaloneRunRead' | 'markAllStandaloneRunsRead'>
  workflowRequestDoc?: PluginSessionDocHandle<WorkflowRequestSessionState | null>
}

function assertConversationIdConsistent(inputConvId: number | undefined, contextConvId: number | undefined): void {
  if (inputConvId !== undefined && contextConvId !== undefined && inputConvId !== contextConvId) {
    throw new HelmxError(
      'validation_error',
      `conversationId 冲突：输入指定 ${String(inputConvId)} 与调用上下文 ${contextConvId} 不一致，请显式统一`,
      400,
      { inputConversationId: inputConvId, contextConversationId: contextConvId },
    )
  }
}

function stableJson(value: unknown): string {
  if (value === undefined) return 'undefined'
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (isPlainObject(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`
  return JSON.stringify(value) ?? 'null'
}

async function hasConfirmedWorkflowAsk(
  ctx: HelmxPluginContext, conversationId: number, inputId: string, workflowName: string, args: unknown,
): Promise<boolean> {
  const detail = await ctx.host.getConversationDetail(conversationId, { limit: 200, view: 'full' })
  const inputIndex = detail.entries.findIndex((entry) =>
    entry.kind === 'helmx.input' && isPlainObject(entry.data) && entry.data['id'] === inputId,
  )
  if (inputIndex < 0) return false
  const latestHumanInputIndex = detail.entries.findLastIndex((entry) =>
    entry.kind === 'helmx.input' && isPlainObject(entry.data) && entry.data['origin'] === 'human',
  )
  if (latestHumanInputIndex !== inputIndex) return false
  const calls = new Map<string, { question: string }>()
  const results = new Map<string, string>()
  for (const entry of detail.entries.slice(inputIndex + 1)) {
    if (!Array.isArray(entry.model)) continue
    for (const message of entry.model) {
      if (!isPlainObject(message)) continue
      if (message['role'] === 'assistant' && Array.isArray(message['content'])) {
        for (const block of message['content']) {
          if (!isPlainObject(block) || block['type'] !== 'toolCall' || block['name'] !== 'ask_user' || typeof block['id'] !== 'string') continue
          const input = block['arguments']
          if (!isPlainObject(input) || !Array.isArray(input['questions'])) continue
          const question = input['questions'][0]
          if (input['questions'].length === 1 && isPlainObject(question) && question['type'] === 'confirm' && typeof question['question'] === 'string') {
            calls.set(block['id'], { question: question['question'] })
          }
        }
      }
      if (message['role'] === 'toolResult' && message['toolName'] === 'ask_user' && message['isError'] !== true && typeof message['toolCallId'] === 'string') {
        const content = message['content']
        const text = typeof content === 'string'
          ? content
          : Array.isArray(content)
            ? content.filter((part) => isPlainObject(part) && typeof part['text'] === 'string').map((part) => part['text']).join('\n')
            : ''
        results.set(message['toolCallId'], text)
      }
    }
  }
  for (const [callId, call] of [...calls.entries()].reverse()) {
    const answerText = results.get(callId) ?? ''
    if (!/(?:^|\n)- .*:\s*Yes\s*$/im.test(answerText)) continue
    const marker = /<workflow_confirm>([\s\S]*?)<\/workflow_confirm>/.exec(call.question)
    if (!marker) continue
    try {
      const confirmation = JSON.parse(marker[1]!) as { name?: unknown; args?: unknown }
      if (Object.hasOwn(confirmation, 'args') && confirmation.name === workflowName && stableJson(confirmation.args) === stableJson(args ?? {})) return true
    } catch {
      continue
    }
  }
  return false
}

export function registerWorkflowActions(ctx: HelmxPluginContext, deps: WorkflowActionDeps): void {
  const { workflows, assertCanSpawn, resolveBackground, syncRunsDoc } = deps
  const inflightSubagents = deps.inflightSubagents ?? new InflightSubagentRegistry()
  const dispatchDeps = { workflows, assertCanSpawn, resolveBackground, inflightSubagents, syncRunsDoc }

  const requireTargetConversationId = (inputConvId: number | undefined, contextConvId: number | undefined): number => {
    assertConversationIdConsistent(inputConvId, contextConvId)
    const target = inputConvId ?? contextConvId
    if (target === undefined) {
      throw new HelmxError('validation_error', '缺少目标会话 conversationId（需在会话或 MCP 上下文调用，或显式传入 conversationId / --current）', 400)
    }
    return target
  }

  ctx.action<Infer<typeof WORKFLOW_COMPLETION_INPUT_SCHEMA>, Infer<typeof WORKFLOW_COMPLETION_OUTPUT_SCHEMA>>({
    id: 'complete_workflows',
    description: 'List saved workflows for the Composer slash-command picker',
    exposeToPrompt: false,
    visibility: 'ui',
    idempotent: true,
    inputSchema: WORKFLOW_COMPLETION_INPUT_SCHEMA,
    outputSchema: WORKFLOW_COMPLETION_OUTPUT_SCHEMA,
    handler: (input) => {
      const match = /^workflow:(.*)$/i.exec(input.query?.trim() ?? '')
      if (match === null) return { items: [] }
      const query = match[1]?.trim() ?? ''
      const items = workflows.list()
        .filter((workflow) => workflow.metadataError === undefined && matchesSearchQuery([workflow.name, workflow.description, workflow.whenToUse], query))
        .slice(0, 50)
        .map((workflow) => ({
          id: `workflow:${workflow.name}`,
          label: workflow.name,
          insertText: `/workflow:${workflow.name}`,
          ...(workflow.description !== undefined ? { hint: workflow.description } : {}),
          icon: 'workflow',
        }))
      return { items }
    },
  })

  ctx.action({
    id: 'list',
    description: 'List saved workflows',
    exposeToPrompt: false,
    idempotent: true,
    inputSchema: SCHEMA_PRIMITIVES.emptyObject,
    outputSchema: LIST_OUTPUT_SCHEMA,
    cli: { command: ['workflows', 'list'], description: 'List saved workflow definitions' },
    handler: async () => ({ workflows: workflows.list() }),
  })

  ctx.action<Infer<typeof WORKFLOW_NAME_INPUT_SCHEMA>, unknown>({
    id: 'get',
    description: 'Read the full definition of a saved workflow (read-only source and metadata; Web/AI are read-only, no editing)',
    exposeToPrompt: false,
    idempotent: true,
    inputSchema: WORKFLOW_NAME_INPUT_SCHEMA,
    outputSchema: GET_OUTPUT_SCHEMA,
    cli: { command: ['workflows', 'get'], description: 'Read a saved workflow definition (read-only source and metadata)', positional: [{ field: 'name', required: true }] },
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

  ctx.action<Infer<typeof SAVE_INPUT_SCHEMA>, unknown>({
    id: 'save',
    description: 'Save a workflow definition as a cross-conversation asset from exactly one of script (inline), scriptPath (cross-node file path), or skill ({ skillId, path }); default name comes from meta.name and overwriting is refused unless overwrite: true',
    exposeToPrompt: false,
    inputSchema: SAVE_INPUT_SCHEMA,
    outputSchema: SAVE_OUTPUT_SCHEMA,
    cli: {
      command: ['workflows', 'save'],
      description: 'Save a workflow definition (positional reads a local script file; also supports --script-path, --skill, --node-id, --cwd)',
      positional: [{ field: 'name', readFileInto: 'script' }],
    },
    handler: (input, context) =>
      workflows.save(input, context.conversationId !== undefined ? { conversationId: context.conversationId } : undefined),
  })

  ctx.action<Infer<typeof WORKFLOW_NAME_INPUT_SCHEMA>, unknown>({
    id: 'delete',
    description: 'Delete a saved workflow definition file (historical run records are unaffected)',
    exposeToPrompt: false,
    inputSchema: WORKFLOW_NAME_INPUT_SCHEMA,
    outputSchema: DELETE_OUTPUT_SCHEMA,
    cli: { command: ['workflows', 'delete'], description: 'Delete a saved workflow definition file (historical run records are unaffected)', positional: [{ field: 'name', required: true }] },
    handler: async (input) => workflows.delete(input.name),
  })

  ctx.action<Infer<typeof RUNS_INPUT_SCHEMA>, unknown>({
    id: 'runs',
    description: 'List workflow and subagent run records with optional conversationId, savedName, presetId, standalone, status, query, and pagination filters',
    exposeToPrompt: false,
    idempotent: true,
    inputSchema: RUNS_INPUT_SCHEMA,
    outputSchema: RUNS_OUTPUT_SCHEMA,
    cli: { command: ['workflows', 'runs'], description: 'List workflow run records' },
    async handler(input, context) {
      const { conversationId, savedName, presetId, standalone, status, q, limit, offset: rawOffset } = input
      assertConversationIdConsistent(conversationId, context.conversationId)
      if (standalone === true && (conversationId !== undefined || context.conversationId !== undefined)) {
        throw new HelmxError('validation_error', 'standalone 与 conversationId / --current 互斥，请仅指定其一', 400, {
          conversationId,
          contextConversationId: context.conversationId,
        })
      }
      const filter = conversationId ?? context.conversationId
      const trimmedQ = q?.trim()
      const runs = workflows.listRuns().filter((r) => {
        if (standalone !== undefined && (r.conversationId === undefined) !== standalone) return false
        if (filter !== undefined && r.conversationId !== filter) return false
        if (savedName !== undefined && r.savedName !== savedName) return false
        if (presetId !== undefined && r.presetId !== presetId) return false
        if (status !== undefined && r.status !== status) return false
        if (trimmedQ && !matchesSearchQuery([r.id, r.name, r.savedName, r.presetId, r.presetName, r.error, r.status], trimmedQ)) return false
        return true
      })
      const offset = rawOffset ?? 0
      if (limit !== undefined) return { runs: runs.slice(offset, offset + limit), hasMore: offset + limit < runs.length }
      return { runs: offset > 0 ? runs.slice(offset) : runs, hasMore: false }
    },
  })

  ctx.action<Infer<typeof RUN_ID_INPUT_SCHEMA>, unknown>({
    id: 'inspect',
    description: 'Inspect a single workflow or subagent run by runId (status, steps, child executions, result, and error)',
    exposeToPrompt: false,
    idempotent: true,
    inputSchema: RUN_ID_INPUT_SCHEMA,
    outputSchema: RUN_OUTPUT_SCHEMA,
    cli: { command: ['workflows', 'inspect'], description: 'Inspect a single workflow run', positional: RUN_ID_POSITIONAL },
    handler: async (input) => runViewById(workflows, input.runId),
  })

  ctx.action<Infer<typeof RUN_ID_INPUT_SCHEMA>, unknown>({
    id: 'abort',
    description: 'Abort an active workflow or background subagent run by runId and return its updated run state',
    exposeToPrompt: false,
    inputSchema: RUN_ID_INPUT_SCHEMA,
    outputSchema: RUN_OUTPUT_SCHEMA,
    cli: { command: ['workflows', 'abort'], description: 'Abort a workflow run', positional: RUN_ID_POSITIONAL },
    async handler(input) {
      await workflows.abort(input.runId)
      syncRunsDoc?.()
      return runViewById(workflows, input.runId)
    },
  })

  ctx.action<Infer<typeof RUN_ACTION_INPUT_SCHEMA>, unknown>({
    id: 'run',
    description: 'Start a workflow run (standalone by default when conversationId is omitted; pass conversationId or CLI --current to attach to a conversation)',
    exposeToPrompt: false,
    inputSchema: RUN_ACTION_INPUT_SCHEMA,
    outputSchema: RUN_OUTPUT_SCHEMA,
    cli: {
      command: ['workflows', 'run'],
      description: 'Start a workflow run (standalone by default; pass --current or --conversation-id to attach a conversation)',
      positional: [{ field: 'name', readFileInto: 'script' }],
      timeoutMs: 0,
      defaultCwd: { field: 'cwd', nodeIdField: 'nodeId', unlessFields: ['conversationId', 'resumeFromRunId', 'rerunFromRunId', 'preset'] },
      jsonFileFields: ['args'],
      resultExtract: { path: ['run', 'result'], requiresFlag: 'wait' },
    },
    async handler(input, context) {
      const { wait, confirm, ...request } = input
      const targetConversationId = request.conversationId ?? context.conversationId
      const pendingRequest = targetConversationId === undefined ? undefined : deps.workflowRequestDoc?.get(targetConversationId)
      if (pendingRequest !== undefined && pendingRequest !== null && targetConversationId !== undefined) {
        if (request.name !== pendingRequest.name || confirm !== true) {
          throw new HelmxError('workflow_confirmation_required', `工作流「${pendingRequest.name}」必须先由用户明确确认最终参数后才能运行`, 409, {
            conversationId: targetConversationId, name: pendingRequest.name,
          })
        }
        deps.workflowRequestDoc?.delete(targetConversationId)
        await deps.workflowRequestDoc?.flush()
        if (!(await hasConfirmedWorkflowAsk(ctx, targetConversationId, pendingRequest.inputId, pendingRequest.name, request.args))) {
          throw new HelmxError('workflow_confirmation_required', `工作流「${pendingRequest.name}」必须先由用户明确确认最终参数后才能运行`, 409, {
            conversationId: targetConversationId, name: pendingRequest.name,
          })
        }
      } else if (confirm === true) {
        throw new HelmxError('workflow_confirmation_required', 'confirm:true 只能用于当前会话中已确认的 /workflow:<name> 请求', 409, {
          conversationId: targetConversationId,
        })
      }
      if (request.label !== undefined && (typeof request.label !== 'string' || request.label.trim() === '')) {
        throw new HelmxError('validation_error', 'label 必须为非空字符串', 400, { label: request.label })
      }
      assertConversationIdConsistent(request.conversationId, context.conversationId)
      if (context.conversationId !== undefined) {
        if (request.nodeId !== undefined || request.cwd !== undefined || request.profileId !== undefined) {
          throw new HelmxError('validation_error', '在会话上下文中不允许指定 nodeId/cwd/profileId（目标由会话决定）', 400)
        }
        request.conversationId ??= context.conversationId
      }
      if (request.conversationId !== undefined) assertCanSpawn(request.conversationId)
      const started = await workflows.run(request)
      syncRunsDoc?.()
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

  ctx.action({
    id: 'preset_list',
    description: 'List saved workflow launch presets with O(1) lastRun summary and live health status',
    exposeToPrompt: false,
    idempotent: true,
    inputSchema: SCHEMA_PRIMITIVES.emptyObject,
    outputSchema: PRESET_LIST_OUTPUT_SCHEMA,
    cli: { command: ['workflows', 'presets'], description: 'List saved workflow launch presets' },
    handler: async () => ({ presets: workflows.listPresets() }),
  })

  ctx.action<Infer<typeof PRESET_SAVE_INPUT_SCHEMA>, unknown>({
    id: 'preset_save',
    description: 'Create or update a saved workflow launch preset (supports cloning target and unredacted args from an existing run via fromRunId)',
    exposeToPrompt: false,
    inputSchema: PRESET_SAVE_INPUT_SCHEMA,
    outputSchema: PRESET_SAVE_OUTPUT_SCHEMA,
    cli: { command: ['workflows', 'preset-save'], description: 'Save a workflow launch preset (or clone from an existing run via --from-run-id)', jsonFileFields: ['args'] },
    handler: (input) => workflows.savePreset(input),
  })

  ctx.action<Infer<typeof PRESET_DELETE_INPUT_SCHEMA>, unknown>({
    id: 'preset_delete',
    description: 'Delete a saved workflow launch preset (historical run records and workflow definitions are unaffected)',
    exposeToPrompt: false,
    inputSchema: PRESET_DELETE_INPUT_SCHEMA,
    outputSchema: PRESET_DELETE_OUTPUT_SCHEMA,
    cli: { command: ['workflows', 'preset-delete'], description: 'Delete a saved workflow launch preset', positional: [{ field: 'id', required: true }] },
    handler: (input) => workflows.deletePreset(input.id),
  })

  ctx.action<Infer<typeof STEER_INPUT_SCHEMA>, unknown>({
    id: 'steer',
    description: 'Add mid-run guidance to a running background subagent: native sub-conversations go through the kernel guarded port with atomic ownership and CAS watermark rechecks. Only runs with kind=subagent and status=running are supported; DSL workflows and human ownership are rejected. Within a conversation only the initiating conversation itself or its ancestors may steer. steered=true only means delivery succeeded, not that the guidance was executed; timeouts and disconnects are not retried automatically.',
    inputSchema: STEER_INPUT_SCHEMA,
    outputSchema: STEER_OUTPUT_SCHEMA,
    cli: { command: ['workflows', 'steer'], description: 'Steer a running background subagent back on course', positional: RUN_ID_POSITIONAL },
    exposeAsTool: {
      name: WORKFLOW_STEER_TOOL_NAME,
      description: 'Inject mid-run guidance into a running background subagent (kind=subagent, status=running) initiated by this conversation or a descendant.',
    },
    handler: (input, context) =>
      steerBackgroundSubagent(
        {
          getRun: (id) => workflows.getRun(id),
          isConversationCancelling: (id) => workflows.isConversationCancelling(id),
          getConversation: (id) => ctx.host.getConversation(id),
          getConversationOwnership: (id) => ctx.host.getConversationOwnership(id),
          submitInputGuarded: (id, prompt, opts, guard) => ctx.host.submitInputGuarded(id, prompt, opts, guard),
        },
        input,
        compactObj({ conversationId: context.conversationId, signal: context.signal }),
      ),
  })

  ctx.action<Infer<typeof SWITCH_MODEL_INPUT_SCHEMA>, unknown>({
    id: 'switch_model',
    description: 'Switch the model (and optional thinking effort) of a background subagent or a running native agent node inside a DSL workflow run. By default (restart: false) hot-switches live via kernel guarded update so the next LLM request uses the new model without interrupting in-flight tools (atomically rejecting 409 ask_pending if waiting on human approval). Pass restart: true on a running single subagent to abort only the in-flight turn, switch model, and resume immediately under the same runId while preserving worktree holds.',
    inputSchema: SWITCH_MODEL_INPUT_SCHEMA,
    outputSchema: SWITCH_MODEL_OUTPUT_SCHEMA,
    cli: { command: ['workflows', 'switch-model'], description: 'Switch the model of a subagent or running workflow agent node (live hot-switch or same-runId restart)', positional: RUN_ID_POSITIONAL },
    exposeAsTool: {
      name: WORKFLOW_SWITCH_MODEL_TOOL_NAME,
      description: 'Switch the model (or tier/<id>) and optional thinking effort of a background subagent (live hot-switch or restart: true under the same runId) or a running native agent node in a DSL workflow run.',
      formatOutput: (_i, raw) => {
        const r = raw as SwitchModelActionOutput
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
    projectPresentationMeta: (_i, raw) => {
      const r = raw as SwitchModelActionOutput
      return compactObj({ runId: r.runId, nodeId: r.nodeId, conversationId: r.conversationId, model: r.model, appliedMode: r.appliedMode, effort: r.effort, attempt: r.attempt })
    },
    async handler(input, context) {
      const result = await switchWorkflowModel(
        {
          getRun: (id) => workflows.getRun(id),
          isConversationCancelling: (id) => workflows.isConversationCancelling(id),
          syncNodeModel: (id, nodeId, spec) => workflows.syncNodeModel(id, nodeId, spec),
          restartActiveSubagent: (id, opts) => workflows.restartActiveSubagent(id, opts),
          getConversation: (id) => ctx.host.getConversation(id),
          getConversationOwnership: (id) => ctx.host.getConversationOwnership(id),
          updateConversationGuarded: (id, patch, guard) => ctx.host.updateConversationGuarded(id, patch, guard),
        },
        input,
        compactObj({ conversationId: context.conversationId, signal: context.signal }),
      )
      syncRunsDoc?.()
      return result
    },
  })

  ctx.action<Infer<typeof RESUME_FAILED_INPUT_SCHEMA>, unknown>({
    id: 'resume_failed',
    description: 'Batch resume recoverable failed workflows and background subagents for a conversation, standalone runs, or across all runs; non-recoverable items (non-failed, missing handle/spec, workflow_action_uncertain, crash_recovery_limit, or already superseded by resumedByRunId) are recorded in skipped without fabricating recovery.',
    exposeToPrompt: false,
    inputSchema: RESUME_FAILED_INPUT_SCHEMA,
    outputSchema: RESUME_FAILED_OUTPUT_SCHEMA,
    cli: { command: ['workflows', 'resume-failed'], description: 'Batch resume recoverable failed workflows and background subagents for a conversation, standalone runs, or globally' },
    async handler(input, context) {
      const { conversationId: reqConvId, standalone, all } = input
      assertConversationIdConsistent(reqConvId, context.conversationId)
      const explicitConvId = reqConvId ?? context.conversationId
      const selectedCount = (explicitConvId !== undefined ? 1 : 0) + (standalone === true ? 1 : 0) + (all === true ? 1 : 0)
      if (selectedCount > 1) {
        throw new HelmxError('validation_error', 'conversationId / --current、standalone 与 all 三者互斥，请仅指定其一', 400, { conversationId: reqConvId, standalone, all })
      }
      if (selectedCount === 0) {
        throw new HelmxError('validation_error', '缺少目标范围：需要提供 conversationId、standalone: true、all: true 或在 CLI 使用 --current', 400)
      }

      const summaries = workflows
        .listRuns()
        .filter((item) => item.status === 'failed' && (all === true || (standalone === true ? item.conversationId === undefined : item.conversationId === explicitConvId)))
        .sort((a, b) => a.createdAt - b.createdAt)

      const resumed: Array<Record<string, unknown>> = []
      const skipped: Array<{ runId: string; reason: string }> = []
      for (const item of summaries) {
        const verdict = workflows.inspectResumability(item.id)
        if (!verdict.resumable) {
          skipped.push({ runId: item.id, reason: verdict.reason })
          continue
        }
        try {
          if (item.conversationId !== undefined) assertCanSpawn(item.conversationId)
          resumed.push((await workflows.run({ resumeFromRunId: item.id })) as unknown as Record<string, unknown>)
        } catch (error) {
          skipped.push({ runId: item.id, reason: error instanceof Error ? error.message : String(error) })
        }
      }
      syncRunsDoc?.()
      return { resumed, skipped }
    },
  })

  ctx.action<Infer<typeof SUBAGENT_ACTION_INPUT_SCHEMA>, unknown>({
    id: 'subagent',
    description: 'Spawn a single subagent for a self-contained subtask (MCP/CLI/HTTP parity action for the native subagent tool; human-owned top-level conversations default to background async execution returning runId immediately and auto-reporting on completion, while automated sessions run synchronously)',
    exposeToPrompt: false,
    inputSchema: SUBAGENT_ACTION_INPUT_SCHEMA,
    outputSchema: subagentOutputSchema,
    cli: { command: ['workflows', 'subagent'], description: 'Spawn a subagent for a self-contained task attached to a conversation (--current or --conversation-id)', timeoutMs: 0 },
    async handler(input, context) {
      const { conversationId: inputConvId, ...rest } = input
      const outcome = await executeSubagentDispatch(
        ctx,
        dispatchDeps,
        rest as Record<string, unknown>,
        compactObj({ conversationId: requireTargetConversationId(inputConvId, context.conversationId), signal: context.signal }),
      )
      return outcome.payload
    },
  })

  ctx.action<Infer<typeof RUN_GRAPH_ACTION_INPUT_SCHEMA>, unknown>({
    id: 'run_graph',
    description: 'Execute a deterministic SubagentWorkflow JS graph in a conversation (MCP/CLI/HTTP parity action for the native SubagentWorkflow tool; human-owned conversations default to background async execution returning the run handle immediately and auto-reporting on completion, while automated sessions run synchronously)',
    exposeToPrompt: false,
    inputSchema: RUN_GRAPH_ACTION_INPUT_SCHEMA,
    outputSchema: workflowOutputSchema,
    cli: { command: ['workflows', 'run-graph'], description: 'Run a deterministic SubagentWorkflow graph attached to a conversation (--current or --conversation-id)', timeoutMs: 0, jsonFileFields: ['args'] },
    async handler(input, context) {
      const { conversationId: inputConvId, ...rest } = input
      const outcome = await executeWorkflowGraphDispatch(
        dispatchDeps,
        rest as Record<string, unknown>,
        compactObj({ conversationId: requireTargetConversationId(inputConvId, context.conversationId), signal: context.signal }),
      )
      return outcome.payload
    },
  })

  ctx.action<Infer<typeof MARK_READ_INPUT_SCHEMA>, Infer<typeof MARK_READ_OUTPUT_SCHEMA>>({
    id: 'mark_read',
    description: 'Mark one or all unread settled standalone workflow runs as read',
    exposeToPrompt: false,
    idempotent: true,
    inputSchema: MARK_READ_INPUT_SCHEMA,
    outputSchema: MARK_READ_OUTPUT_SCHEMA,
    cli: { command: ['workflows', 'mark-read'], description: 'Mark one or all unread settled standalone workflow runs as read', positional: [{ field: 'runId' }] },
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
      return {
        cleared: hasAll ? (deps.projection?.markAllStandaloneRunsRead() ?? 0) : (deps.projection?.markStandaloneRunRead(trimmedRunId!) ?? 0),
      }
    },
  })
}
