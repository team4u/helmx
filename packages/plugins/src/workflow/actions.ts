/**
 * builtin:workflow 10 个统一动作注册（五端复用：HTTP / CLI / run_action / Workflow / Web UI）：
 * - 工作流库：list / get / save / delete
 * - 运行观测与控制：runs / inspect / abort / run / steer / resume_failed
 */
import { HelmxError, type HelmxPluginContext, type JsonSchema, type PluginActionCliPositionalSpec } from '@helmx/protocol'
import type { WorkflowPresetSaveRequest, WorkflowRunStatus, WorkflowRunSummary, WorkflowSkillRef } from '../contracts.js'
import { WORKFLOW_SKILL_SOURCE_SCHEMA, type WorkflowService } from './runs/index.js'
import { steerBackgroundSubagent } from './steer.js'
import { switchWorkflowModel, type SwitchModelActionOutput } from './switch-model.js'

export const WORKFLOW_STEER_TOOL_NAME = 'workflow_steer' as const
export const WORKFLOW_SWITCH_MODEL_TOOL_NAME = 'workflow_switch_model' as const

const switchModelPresentationMetaSchema: JsonSchema = {
  type: 'object',
  properties: {
    runId: { type: 'string' },
    nodeId: { type: 'string' },
    conversationId: { type: 'number' },
    model: { type: 'string' },
    effort: { type: 'string' },
    appliedMode: { type: 'string', enum: ['live', 'restarted', 'idle'] },
    attempt: { type: 'number' },
  },
  required: ['runId', 'nodeId', 'conversationId', 'model', 'appliedMode'],
  additionalProperties: false,
}

/** Shared by the run-scoped actions (`inspect` / `abort` / `steer`): one required `runId` positional. */
const RUN_ID_INPUT_SCHEMA: JsonSchema = {
  type: 'object',
  properties: { runId: { type: 'string', description: 'Run ID' } },
  required: ['runId'],
  additionalProperties: false,
}

const RUN_OUTPUT_SCHEMA: JsonSchema = {
  type: 'object',
  properties: { run: { type: 'object' } },
  required: ['run'],
  additionalProperties: false,
}

const RUN_ID_POSITIONAL: PluginActionCliPositionalSpec[] = [{ field: 'runId', required: true }]

/** `{ run }` view; the repository's `not_found` is re-raised with the user-facing message. */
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
  syncRunsDoc?: () => void
}

function assertConversationIdConsistent(
  inputConvId: number | undefined,
  contextConvId: number | undefined,
): void {
  if (inputConvId !== undefined && contextConvId !== undefined && inputConvId !== contextConvId) {
    throw new HelmxError(
      'validation_error',
      `conversationId 冲突：输入指定 ${String(inputConvId)} 与调用上下文 ${contextConvId} 不一致，请显式统一`,
      400,
      { inputConversationId: inputConvId, contextConversationId: contextConvId },
    )
  }
}

export function registerWorkflowActions(ctx: HelmxPluginContext, deps: WorkflowActionDeps): void {
  const { workflows, assertCanSpawn, syncRunsDoc } = deps

  ctx.action({
    id: 'list',
    description: 'List saved workflow definitions',
    exposeToPrompt: false,
    idempotent: true,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    outputSchema: {
      type: 'object',
      properties: { workflows: { type: 'array', items: { type: 'object' } } },
      required: ['workflows'],
      additionalProperties: false,
    },
    cli: { command: ['workflows', 'list'], description: 'List saved workflow definitions' },
    async handler() {
      return { workflows: workflows.list() }
    },
  })

  ctx.action({
    id: 'get',
    description: 'Read the full definition of a saved workflow (read-only source and metadata; Web/AI are read-only, no editing)',
    exposeToPrompt: false,
    idempotent: true,
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string', description: 'Saved workflow name' } },
      required: ['name'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: { workflow: { type: 'object' } },
      required: ['workflow'],
      additionalProperties: false,
    },
    cli: {
      command: ['workflows', 'get'],
      description: 'Read a saved workflow definition (read-only source and metadata)',
      positional: [{ field: 'name', required: true }],
    },
    async handler(input) {
      const { name } = input as { name: string }
      try {
        return { workflow: workflows.get(name) }
      } catch (error) {
        if (error instanceof HelmxError && error.code === 'not_found') {
          throw new HelmxError('not_found', `工作流 ${name} 不存在`, 404, { name })
        }
        throw error
      }
    },
  })

  ctx.action({
    id: 'save',
    description:
      'Save a workflow definition as a cross-conversation asset from exactly one of script (inline), scriptPath (cross-node file path), or skill ({ skillId, path }); default name comes from meta.name and overwriting is refused unless overwrite: true',
    exposeToPrompt: false,
    inputSchema: {
      type: 'object',
      properties: {
        script: { type: 'string', minLength: 1, description: 'Full inline script source (mutually exclusive with scriptPath and skill)' },
        scriptPath: {
          type: 'string',
          minLength: 1,
          description: 'Script file path to read on target node (relative paths resolve against conversation or explicit cwd; mutually exclusive with script and skill)',
        },
        skill: WORKFLOW_SKILL_SOURCE_SCHEMA,
        name: { type: 'string', description: 'Save name (optional; defaults to meta.name; rejected when it disagrees with meta.name)' },
        overwrite: { type: 'boolean', description: 'Overwrite a definition with the same name (refused by default)' },
        nodeId: {
          type: 'string',
          minLength: 1,
          description: 'Target compute node ID for standalone scriptPath or skill reads (defaults to local; forbidden in conversation context)',
        },
        cwd: {
          type: 'string',
          minLength: 1,
          description: 'Absolute working directory for standalone scriptPath or workspace skill reads (forbidden in conversation context)',
        },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        created: { type: 'boolean' },
        workflow: { type: 'object' },
      },
      required: ['created', 'workflow'],
      additionalProperties: false,
    },
    cli: {
      command: ['workflows', 'save'],
      description: 'Save a workflow definition (positional reads a local script file; also supports --script-path, --skill, --node-id, --cwd)',
      positional: [{ field: 'name', readFileInto: 'script' }],
    },
    async handler(input, context) {
      const a = input as Record<string, unknown>
      return workflows.save(
        {
          ...(a['script'] !== undefined ? { script: a['script'] as string } : {}),
          ...(a['scriptPath'] !== undefined ? { scriptPath: a['scriptPath'] as string } : {}),
          ...(a['skill'] !== undefined ? { skill: a['skill'] as WorkflowSkillRef } : {}),
          ...(a['name'] !== undefined ? { name: String(a['name']) } : {}),
          ...(a['overwrite'] !== undefined ? { overwrite: a['overwrite'] === true } : {}),
          ...(a['nodeId'] !== undefined ? { nodeId: String(a['nodeId']) } : {}),
          ...(a['cwd'] !== undefined ? { cwd: String(a['cwd']) } : {}),
        },
        context.conversationId !== undefined ? { conversationId: context.conversationId } : undefined,
      )
    },
  })

  ctx.action({
    id: 'delete',
    description: 'Delete a saved workflow definition file (historical run records are unaffected)',
    exposeToPrompt: false,
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string', description: 'Saved workflow name' } },
      required: ['name'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        deleted: { type: 'boolean', const: true },
        name: { type: 'string' },
        path: { type: 'string' },
      },
      required: ['deleted', 'name', 'path'],
      additionalProperties: false,
    },
    cli: {
      command: ['workflows', 'delete'],
      description: 'Delete a saved workflow definition file (historical run records are unaffected)',
      positional: [{ field: 'name', required: true }],
    },
    async handler(input) {
      const { name } = input as { name: string }
      return workflows.delete(name)
    },
  })

  ctx.action({
    id: 'runs',
    description: 'List workflow run records',
    exposeToPrompt: false,
    idempotent: true,
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'integer', minimum: 1, description: 'Filter by conversation' },
        savedName: { type: 'string', minLength: 1, description: 'Filter by saved workflow name' },
        presetId: { type: 'string', minLength: 1, description: 'Filter by workflow preset ID' },
        standalone: { type: 'boolean', description: 'Filter standalone runs (mutually exclusive with conversationId)' },
        status: {
          type: 'string',
          enum: ['running', 'completed', 'failed', 'aborted'],
          description: 'Filter by run status',
        },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Maximum number of runs to return' },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: { runs: { type: 'array', items: { type: 'object' } } },
      required: ['runs'],
      additionalProperties: false,
    },
    cli: { command: ['workflows', 'runs'], description: 'List workflow run records' },
    async handler(input, context) {
      const { conversationId, savedName, presetId, standalone, status, limit } = input as {
        conversationId?: number
        savedName?: string
        presetId?: string
        standalone?: boolean
        status?: WorkflowRunStatus
        limit?: number
      }
      assertConversationIdConsistent(conversationId, context.conversationId)
      if (standalone === true && (conversationId !== undefined || context.conversationId !== undefined)) {
        throw new HelmxError(
          'validation_error',
          'standalone 与 conversationId / --current 互斥，请仅指定其一',
          400,
          { conversationId, contextConversationId: context.conversationId },
        )
      }
      const filter = conversationId ?? context.conversationId
      let runs = workflows.listRuns()
      if (standalone === true) {
        runs = runs.filter((r) => r.conversationId === undefined)
      } else if (standalone === false) {
        runs = runs.filter((r) => r.conversationId !== undefined && (filter === undefined || r.conversationId === filter))
      } else if (filter !== undefined) {
        runs = runs.filter((r) => r.conversationId === filter)
      }
      if (savedName !== undefined) {
        runs = runs.filter((r) => r.savedName === savedName)
      }
      if (presetId !== undefined) {
        runs = runs.filter((r) => r.presetId === presetId)
      }
      if (status !== undefined) {
        runs = runs.filter((r) => r.status === status)
      }
      if (limit !== undefined) {
        runs = runs.slice(0, limit)
      }
      return { runs }
    },
  })

  ctx.action({
    id: 'inspect',
    description: 'Inspect a single workflow run',
    exposeToPrompt: false,
    idempotent: true,
    inputSchema: RUN_ID_INPUT_SCHEMA,
    outputSchema: RUN_OUTPUT_SCHEMA,
    cli: {
      command: ['workflows', 'inspect'],
      description: 'Inspect a single workflow run',
      positional: RUN_ID_POSITIONAL,
    },
    async handler(input) {
      const { runId } = input as { runId: string }
      return runViewById(workflows, runId)
    },
  })

  ctx.action({
    id: 'abort',
    description: 'Abort a workflow run',
    exposeToPrompt: false,
    inputSchema: RUN_ID_INPUT_SCHEMA,
    outputSchema: RUN_OUTPUT_SCHEMA,
    cli: {
      command: ['workflows', 'abort'],
      description: 'Abort a workflow run',
      positional: RUN_ID_POSITIONAL,
    },
    async handler(input) {
      const { runId } = input as { runId: string }
      await workflows.abort(runId)
      syncRunsDoc?.()
      return runViewById(workflows, runId)
    },
  })

  ctx.action({
    id: 'run',
    description:
      'Start a workflow run (standalone by default when conversationId is omitted; pass conversationId or CLI --current to attach to a conversation)',
    exposeToPrompt: false,
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Saved workflow name (mutually exclusive with script / scriptPath / skill / preset / rerunFromRunId / resumeFromRunId)' },
        script: { type: 'string', description: 'Orchestration script source (inline)' },
        scriptPath: {
          type: 'string',
          description: 'Script file path on target node (relative paths resolve against conversation or standalone cwd; read via EnvFabric)',
        },
        skill: WORKFLOW_SKILL_SOURCE_SCHEMA,
        preset: {
          type: 'string',
          minLength: 1,
          description: 'Saved workflow preset ID to launch with its stored workflow, target (nodeId/cwd/profileId), and default args',
        },
        rerunFromRunId: {
          type: 'string',
          minLength: 1,
          description: 'Existing DSL workflow runId to launch a fresh re-run from (copies source, target, and unredacted args without reusing prior ledger)',
        },
        label: { type: 'string', minLength: 1, description: 'Optional display label for this run (overrides meta.name / preset.name / skillId/path / scriptPath basename)' },
        args: { description: 'Arbitrary JSON args passed to the script (shallow-merged onto preset args when preset is specified)' },
        resumeFromRunId: { type: 'string', description: 'Existing runId to resume either a DSL workflow run from its last checkpoint or a failed/aborted background subagent run' },
        conversationId: { type: 'integer', minimum: 1, description: 'Target conversation (omit for standalone run; CLI uses --current; mutually exclusive with nodeId/cwd/profileId)' },
        nodeId: { type: 'string', description: 'Target node ID for standalone runs (defaults to local; mutually exclusive with conversationId)' },
        cwd: { type: 'string', description: 'Working directory for standalone runs (mutually exclusive with conversationId)' },
        profileId: { type: 'string', description: 'Profile ID for standalone runs (mutually exclusive with conversationId)' },
        wait: { type: 'boolean', description: 'Wait for the terminal state and return the latest run (failed/aborted throw)' },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: { run: { type: 'object' } },
      required: ['run'],
      additionalProperties: false,
    },
    cli: {
      command: ['workflows', 'run'],
      description: 'Start a workflow run (standalone by default; pass --current or --conversation-id to attach a conversation)',
      positional: [{ field: 'name', readFileInto: 'script' }],
      timeoutMs: 0,
      defaultCwd: {
        field: 'cwd',
        nodeIdField: 'nodeId',
        unlessFields: ['conversationId', 'resumeFromRunId', 'rerunFromRunId', 'preset'],
      },
      jsonFileFields: ['args'],
      resultExtract: { path: ['run', 'result'], requiresFlag: 'wait' },
    },
    async handler(input, context) {
      const { wait, ...request } = input as {
        wait?: boolean
        conversationId?: number
        label?: string
        nodeId?: string
        cwd?: string
        profileId?: string
      } & Record<string, unknown>
      if (request.label !== undefined && (typeof request.label !== 'string' || request.label.trim() === '')) {
        throw new HelmxError('validation_error', 'label 必须为非空字符串', 400, { label: request.label })
      }
      assertConversationIdConsistent(request.conversationId, context.conversationId)
      if (context.conversationId !== undefined) {
        if (request.nodeId !== undefined || request.cwd !== undefined || request.profileId !== undefined) {
          throw new HelmxError(
            'validation_error',
            '在会话上下文中不允许指定 nodeId/cwd/profileId（目标由会话决定）',
            400,
          )
        }
        if (request.conversationId === undefined) {
          request.conversationId = context.conversationId
        }
      }
      const depthTarget = typeof request.conversationId === 'number' ? request.conversationId : context.conversationId
      if (depthTarget !== undefined) assertCanSpawn(depthTarget)
      const started = await workflows.run(request)
      syncRunsDoc?.()
      if (wait === true) {
        await workflows.wait(started.id)
        const terminal = workflows.getRun(started.id)
        if (terminal.status === 'failed' || terminal.status === 'aborted') {
          throw new HelmxError(
            `workflow_${terminal.status}`,
            terminal.error ?? `工作流运行 ${started.id} 终态为 ${terminal.status}`,
            500,
            { runId: started.id, status: terminal.status },
          )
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
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    outputSchema: {
      type: 'object',
      properties: { presets: { type: 'array', items: { type: 'object' } } },
      required: ['presets'],
      additionalProperties: false,
    },
    cli: {
      command: ['workflows', 'presets'],
      description: 'List saved workflow launch presets',
    },
    async handler() {
      return { presets: workflows.listPresets() }
    },
  })

  ctx.action({
    id: 'preset_save',
    description:
      'Create or update a saved workflow launch preset (supports cloning target and unredacted args from an existing run via fromRunId)',
    exposeToPrompt: false,
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', minLength: 1, description: 'Optional stable preset ID (auto-generated when omitted)' },
        name: { type: 'string', minLength: 1, description: 'Human-readable preset display name' },
        description: { type: 'string', description: 'Optional short description' },
        workflowName: { type: 'string', minLength: 1, description: 'Saved workflow definition name (inferred when fromRunId is provided)' },
        nodeId: { type: 'string', minLength: 1, description: 'Target node ID (defaults to local)' },
        cwd: { type: 'string', minLength: 1, description: 'Absolute working directory on target node' },
        profileId: { type: 'string', minLength: 1, description: 'Optional profile ID for agent nodes' },
        args: { type: 'object', description: 'Default JSON object arguments passed to the workflow' },
        confirmBeforeRun: { type: 'boolean', description: 'Require explicit confirmation dialog before launching in Web UI' },
        overwrite: { type: 'boolean', description: 'Allow updating an existing preset with the same ID' },
        fromRunId: {
          type: 'string',
          minLength: 1,
          description: 'Clone workflowName, target, and unredacted args from an existing workflow run',
        },
      },
      required: ['name'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        created: { type: 'boolean' },
        preset: { type: 'object' },
      },
      required: ['created', 'preset'],
      additionalProperties: false,
    },
    cli: {
      command: ['workflows', 'preset-save'],
      description: 'Save a workflow launch preset (or clone from an existing run via --from-run-id)',
      jsonFileFields: ['args'],
    },
    async handler(input) {
      const a = input as Record<string, unknown>
      const req: WorkflowPresetSaveRequest = {
        name: String(a['name']),
        ...(a['id'] !== undefined ? { id: String(a['id']) } : {}),
        ...(a['description'] !== undefined ? { description: String(a['description']) } : {}),
        ...(a['workflowName'] !== undefined ? { workflowName: String(a['workflowName']) } : {}),
        ...(a['nodeId'] !== undefined ? { nodeId: String(a['nodeId']) } : {}),
        ...(a['cwd'] !== undefined ? { cwd: String(a['cwd']) } : {}),
        ...(a['profileId'] !== undefined ? { profileId: String(a['profileId']) } : {}),
        ...(a['args'] !== undefined ? { args: a['args'] as Record<string, unknown> } : {}),
        ...(a['confirmBeforeRun'] !== undefined ? { confirmBeforeRun: a['confirmBeforeRun'] === true } : {}),
        ...(a['overwrite'] !== undefined ? { overwrite: a['overwrite'] === true } : {}),
        ...(a['fromRunId'] !== undefined ? { fromRunId: String(a['fromRunId']) } : {}),
      }
      return workflows.savePreset(req)
    },
  })

  ctx.action({
    id: 'preset_delete',
    description: 'Delete a saved workflow launch preset (historical run records and workflow definitions are unaffected)',
    exposeToPrompt: false,
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', minLength: 1, description: 'Preset ID to delete' } },
      required: ['id'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        deleted: { type: 'boolean', const: true },
        id: { type: 'string' },
      },
      required: ['deleted', 'id'],
      additionalProperties: false,
    },
    cli: {
      command: ['workflows', 'preset-delete'],
      description: 'Delete a saved workflow launch preset',
      positional: [{ field: 'id', required: true }],
    },
    async handler(input) {
      const { id } = input as { id: string }
      return workflows.deletePreset(id)
    },
  })

  ctx.action({
    id: 'steer',
    description:
      'Add mid-run guidance to a running background subagent: native sub-conversations go through the kernel guarded port with atomic ownership and CAS watermark rechecks. Only runs with kind=subagent and status=running are supported; DSL workflows and human ownership are rejected. Within a conversation only the initiating conversation itself or its ancestors may steer. steered=true only means delivery succeeded, not that the guidance was executed; timeouts and disconnects are not retried automatically.',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'Running background subagent runId' },
        text: { type: 'string', description: 'Non-empty guidance text to inject' },
      },
      required: ['runId', 'text'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        steered: { type: 'boolean', const: true },
        runId: { type: 'string' },
        targetKind: { type: 'string', const: 'native' },
        conversationId: { type: 'number', description: 'Steered native sub-conversation ID' },
        ownership: { type: 'string', const: 'helmx' },
        stateChangeSeq: { type: 'number', description: 'Authoritative watermark that passed the recheck at commit' },
        guardLevel: { type: 'string', const: 'cas', description: 'Guard level (kernel CAS recheck)' },
      },
      required: ['steered', 'runId', 'targetKind', 'conversationId', 'ownership', 'stateChangeSeq', 'guardLevel'],
      additionalProperties: false,
    },
    cli: {
      command: ['workflows', 'steer'],
      description: 'Steer a running background subagent back on course',
      positional: RUN_ID_POSITIONAL,
    },
    exposeAsTool: {
      name: WORKFLOW_STEER_TOOL_NAME,
      description:
        'Inject mid-run guidance into a running background subagent (kind=subagent, status=running) initiated by this conversation or a descendant.',
    },
    async handler(input, context) {
      const { runId, text } = input as { runId: string; text: string }
      return steerBackgroundSubagent(
        {
          getRun: (id) => workflows.getRun(id),
          isConversationCancelling: (id) => workflows.isConversationCancelling(id),
          getConversation: (id) => ctx.host.getConversation(id),
          getConversationOwnership: (id) => ctx.host.getConversationOwnership(id),
          submitInputGuarded: (id, prompt, opts, guard) =>
            ctx.host.submitInputGuarded(id, prompt, opts, guard),
        },
        { runId, text },
        {
          ...(context.conversationId !== undefined ? { conversationId: context.conversationId } : {}),
          ...(context.signal !== undefined ? { signal: context.signal } : {}),
        },
      )
    },
  })

  ctx.action({
    id: 'switch_model',
    description:
      'Switch the model (and optional thinking effort) of a background subagent or a running native agent node inside a DSL workflow run. By default (restart: false) hot-switches live via kernel guarded update so the next LLM request uses the new model without interrupting in-flight tools (atomically rejecting 409 ask_pending if waiting on human approval). Pass restart: true on a running single subagent to abort only the in-flight turn, switch model, and resume immediately under the same runId while preserving worktree holds.',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', minLength: 1, description: 'Target subagent or workflow runId' },
        model: {
          type: 'string',
          minLength: 1,
          maxLength: 200,
          description: "Target model: semantic tier 'tier/<id>' or concrete 'provider/model'",
        },
        nodeId: {
          type: 'string',
          minLength: 1,
          description: 'Optional target native agent nodeId inside a DSL workflow run (omit for single subagent or when only one native agent node is running)',
        },
        effort: {
          type: 'string',
          minLength: 1,
          maxLength: 32,
          description: 'Optional thinking/reasoning level override applied alongside the model switch',
        },
        restart: {
          type: 'boolean',
          description:
            'Only for running kind=subagent runs: abort the current in-flight turn, switch model, and resume immediately under the same runId (defaults to false for live hot-switch)',
        },
        prompt: {
          type: 'string',
          minLength: 1,
          description: 'Optional resume prompt when restart: true (rejected when restart is false; use workflow_steer for mid-run guidance)',
        },
      },
      required: ['runId', 'model'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        switched: { type: 'boolean', const: true },
        runId: { type: 'string' },
        nodeId: { type: 'string' },
        conversationId: { type: 'number' },
        model: { type: 'string' },
        effort: { type: 'string' },
        appliedMode: { type: 'string', enum: ['live', 'restarted', 'idle'] },
        attempt: { type: 'number' },
      },
      required: ['switched', 'runId', 'nodeId', 'conversationId', 'model', 'appliedMode'],
      additionalProperties: false,
    },
    cli: {
      command: ['workflows', 'switch-model'],
      description: 'Switch the model of a subagent or running workflow agent node (live hot-switch or same-runId restart)',
      positional: RUN_ID_POSITIONAL,
    },
    exposeAsTool: {
      name: WORKFLOW_SWITCH_MODEL_TOOL_NAME,
      description:
        'Switch the model (or tier/<id>) and optional thinking effort of a background subagent (live hot-switch or restart: true under the same runId) or a running native agent node in a DSL workflow run.',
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
      return {
        runId: r.runId,
        nodeId: r.nodeId,
        conversationId: r.conversationId,
        model: r.model,
        appliedMode: r.appliedMode,
        ...(r.effort !== undefined ? { effort: r.effort } : {}),
        ...(r.attempt !== undefined ? { attempt: r.attempt } : {}),
      }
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
          updateConversationGuarded: (id, patch, guard) =>
            ctx.host.updateConversationGuarded(id, patch, guard),
        },
        input as {
          runId: string
          model: string
          nodeId?: string
          effort?: string
          restart?: boolean
          prompt?: string
        },
        {
          ...(context.conversationId !== undefined ? { conversationId: context.conversationId } : {}),
          ...(context.signal !== undefined ? { signal: context.signal } : {}),
        },
      )
      syncRunsDoc?.()
      return result
    },
  })

  ctx.action({
    id: 'resume_failed',
    description:
      'Batch resume recoverable failed workflows and background subagents for a conversation, standalone runs, or across all runs; non-recoverable items (non-failed, missing handle/spec, workflow_action_uncertain, crash_recovery_limit, or already superseded by resumedByRunId) are recorded in skipped without fabricating recovery.',
    exposeToPrompt: false,
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: {
          type: 'integer',
          minimum: 1,
          description: 'Target conversation ID (CLI supports --current auto-injection; mutually exclusive with all and standalone)',
        },
        standalone: {
          type: 'boolean',
          description: 'Scan recoverable failed standalone runs (mutually exclusive with conversationId and all)',
        },
        all: {
          type: 'boolean',
          description: 'Scan recoverable failed tasks across all conversations and standalone runs (mutually exclusive with conversationId and standalone)',
        },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        resumed: { type: 'array', items: { type: 'object' } },
        skipped: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              runId: { type: 'string' },
              reason: { type: 'string' },
            },
            required: ['runId', 'reason'],
            additionalProperties: false,
          },
        },
      },
      required: ['resumed', 'skipped'],
      additionalProperties: false,
    },
    cli: {
      command: ['workflows', 'resume-failed'],
      description: 'Batch resume recoverable failed workflows and background subagents for a conversation, standalone runs, or globally',
    },
    async handler(input, context) {
      const { conversationId: requestedConvId, standalone, all } = input as {
        conversationId?: number
        standalone?: boolean
        all?: boolean
      }
      if (requestedConvId !== undefined && (!Number.isInteger(requestedConvId) || requestedConvId < 1)) {
        throw new HelmxError('validation_error', `conversationId 必须是正整数（收到 ${String(requestedConvId)}）`, 400, {
          conversationId: requestedConvId,
        })
      }
      if (standalone !== undefined && typeof standalone !== 'boolean') {
        throw new HelmxError('validation_error', `standalone 必须为 boolean（收到 ${String(standalone)}）`, 400, {
          standalone,
        })
      }
      if (all !== undefined && typeof all !== 'boolean') {
        throw new HelmxError('validation_error', `all 必须为 boolean（收到 ${String(all)}）`, 400, { all })
      }
      assertConversationIdConsistent(requestedConvId, context.conversationId)
      const explicitConvId = requestedConvId ?? context.conversationId
      const selectedCount =
        (explicitConvId !== undefined ? 1 : 0) + (standalone === true ? 1 : 0) + (all === true ? 1 : 0)
      if (selectedCount > 1) {
        throw new HelmxError(
          'validation_error',
          'conversationId / --current、standalone 与 all 三者互斥，请仅指定其一',
          400,
          { conversationId: requestedConvId, standalone, all },
        )
      }
      if (selectedCount === 0) {
        throw new HelmxError(
          'validation_error',
          '缺少目标范围：需要提供 conversationId、standalone: true、all: true 或在 CLI 使用 --current',
          400,
        )
      }

      const summaries = workflows
        .listRuns()
        .filter((item) => {
          if (item.status !== 'failed') return false
          if (all === true) return true
          if (standalone === true) return item.conversationId === undefined
          return item.conversationId === explicitConvId
        })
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
          const runSummary = await workflows.run({ resumeFromRunId: item.id })
          resumed.push(runSummary as unknown as Record<string, unknown>)
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error)
          skipped.push({ runId: item.id, reason })
        }
      }
      syncRunsDoc?.()
      return { resumed, skipped }
    },
  })
}
