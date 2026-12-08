/**
 * builtin:workflow — Deterministic multi-agent orchestration & subagent plugin.
 *
 * Layered internal architecture (zero static dependency on sibling builtin:worktree):
 * - ./workflow/dsl/    — Pure JS DSL runtime, metadata extractor, canonical JSONL journal & worker
 * - ./workflow/runs/   — KV RunHeader + lazy RunDetail repository, RunCoordinator, StartupRecovery, library
 * - ./workflow/{config,depth,projection,background,steer,hooks,tools,actions,ui,assets}.ts — Plugin adapters
 * - ./workflow/client/ — React UI surfaces (timelineRenderer / toolView / slot / workbenchPanel / screen)
 */
import {
  HELMX_SEARCH_CAPABILITY_ID,
  HelmxError,
  type DispatchToolsCapability,
  type PluginDefinition,
  type PluginSearchProvider,
} from '@helmx/protocol'
import { resolvePluginClientAssets } from './asset-paths.js'
import {
  CONVERSATION_DEPTH_CAPABILITY_ID,
  CONVERSATION_SPAWN_GUARD_CAPABILITY_ID,
  DISPATCH_TOOLS_CAPABILITY_ID,
  PLANNING_ORCHESTRATION_TOOLS_CAPABILITY_ID,
  WORKFLOW_PLUGIN_ID,
  WORKFLOW_RUNS_DOC,
  WORKFLOW_RUNS_SIGNAL_DOC,
  WORKFLOW_RUN_BADGES_DOC,
  WORKFLOW_SKILL_ID,
  type ConversationDepthCapability,
  type ConversationSpawnGuardCapability,
  type PlanningOrchestrationToolsCapability,
  type WorkflowRunSessionDocState,
  type WorkflowRunsSignalDocState,
} from './contracts.js'
import { registerWorkflowActions, WORKFLOW_STEER_TOOL_NAME, WORKFLOW_SWITCH_MODEL_TOOL_NAME } from './workflow/actions.js'
import { readWorkflowSkillAsset } from './workflow/assets.js'
import { createBackgroundPolicy, createBackgroundReporter } from './workflow/background.js'
import {
  isEffectiveAutoRecover,
  readAutoRecoverOnRestart,
  readMaxConcurrentAgents,
  readMaxSubagentDepth,
  registerWorkflowConfigSchema,
} from './workflow/config.js'
import { createManagedSubagentRegistry, type ManagedSubagentEntry } from './workflow/depth.js'
import { registerWorkflowHooks } from './workflow/hooks.js'
import { createRunsProjection, type WorkflowLocalizedBadgesDocState } from './workflow/projection.js'
import {
  createWorkflowEngineHost,
  WorkflowService,
  type RunHeader,
} from './workflow/runs/index.js'
import { createWorkflowSearchProvider } from './workflow/search.js'
import { registerWorkflowTools, WORKFLOW_DISPATCH_TOOL_NAMES } from './workflow/tools.js'
import { registerWorkflowUi } from './workflow/ui.js'

export { WORKFLOW_PLUGIN_ID, WORKFLOW_SKILL_ID }

export function createWorkflowPlugin(): PluginDefinition {
  return {
    id: WORKFLOW_PLUGIN_ID,
    name: { en: 'Workflows & Subagents', 'zh-CN': '工作流与子代理' },
    description: {
      en: 'Deterministic multi-agent orchestration: subagent / SubagentWorkflow tools, run records and the task panel (managed Git worktrees live in builtin:worktree).',
      'zh-CN': '确定性多智能体编排：subagent / SubagentWorkflow 工具、运行记录与任务面板（受管 Git 工作树由 builtin:worktree 提供）。',
    },
    icon: 'workflow',
    version: '0.1.0',
    ...resolvePluginClientAssets(WORKFLOW_PLUGIN_ID, 'workflow', 'workflow_plugin_client_missing'),
    definePlugin(ctx) {
      // Transient in-memory UI projections (zero SQLite write amplification).
      const runsDoc = ctx.sessionDoc<WorkflowRunSessionDocState>(
        WORKFLOW_RUNS_DOC,
        { runs: [] },
        { public: true, durable: false },
      )
      const badgesDoc = ctx.doc<WorkflowLocalizedBadgesDocState>(
        WORKFLOW_RUN_BADGES_DOC,
        { byConversation: {} },
        { public: true, durable: false },
      )
      const runsSignalDoc = ctx.doc<WorkflowRunsSignalDocState>(
        WORKFLOW_RUNS_SIGNAL_DOC,
        { rev: 0, runningCount: 0, standaloneRunningCount: 0, tone: 'neutral', updatedAt: 0 },
        { public: true, durable: false },
      )

      // Durable per-key KV namespaces (O(1) SQLite row UPSERT, auto-redacted).
      const runsKv = ctx.kv<RunHeader>('runs')
      const presetsKv = ctx.kv<import('./contracts.js').WorkflowPreset>('presets')
      const depthKv = ctx.kv<ManagedSubagentEntry>('depth')

      // Validate config at definition time (fail fast, never run sick).
      registerWorkflowConfigSchema(ctx)
      readMaxConcurrentAgents(ctx)
      readMaxSubagentDepth(ctx)
      readAutoRecoverOnRestart(ctx)

      const registry = createManagedSubagentRegistry({
        kv: depthKv,
        configuredMaxSubagentDepth: () => readMaxSubagentDepth(ctx),
        externalDepthSources: () => ctx.consume<ConversationDepthCapability>(CONVERSATION_DEPTH_CAPABILITY_ID),
        externalSpawnGuards: () => ctx.consume<ConversationSpawnGuardCapability>(CONVERSATION_SPAWN_GUARD_CAPABILITY_ID),
      })

      const backgroundPolicy = createBackgroundPolicy({
        getConversationOwnership: (id) => ctx.host.getConversationOwnership(id),
      })
      const backgroundReporter = createBackgroundReporter({
        getConversation: (id) => ctx.host.getConversation(id),
        emitEvent: (type, payload) => ctx.host.emitEvent(type, payload),
        deliverAgentReport: (conversationId, text, opts) =>
          ctx.host.deliverAgentReport(conversationId, text, opts),
        isConversationCancelling: (id) => workflows.isConversationCancelling(id),
        listActiveRuns: () => workflows.listActiveRuns(),
      })

      const projection = createRunsProjection({
        runsDoc,
        badgesDoc,
        runsSignalDoc,
        listRuns: () => workflows.listRuns(),
        listConversations: () => ctx.host.listConversations(),
      })

      const workflows = new WorkflowService({
        dataDir: ctx.dataDir,
        kv: runsKv,
        presetsKv,
        concurrency: readMaxConcurrentAgents(ctx),
        autoRecoverOnRestart: () => isEffectiveAutoRecover(ctx),
        deferReconcile: true,
        redact: (text) => ctx.host.redact(text),
        onTakeoverUpdated: (prior) => projection.upsertRun(prior),
        host: createWorkflowEngineHost({
          host: {
            spawnAgent: (request) => ctx.host.spawnAgent(request),
            invokeAction: (pluginId, actionId, input, invokeContext) =>
              ctx.host.invokeAction(pluginId, actionId, input, invokeContext),
            prepareAction: (pluginId, actionId, input, prepareContext) =>
              ctx.host.prepareAction(pluginId, actionId, input, prepareContext),
            execEnv: (req, opts) => ctx.host.execEnv(req, opts),
            executionEnv: (nodeId, cwd) => ctx.host.executionEnv(nodeId, cwd),
            isNodeOnline: (nodeId) => ctx.host.nodeIpc.isOnline(nodeId),
            readSkillFile: (skillId, path, options) => ctx.host.skills.readFile(skillId, path, options),
            listActions: () => ctx.host.listActions(),
            getConversation: (id) => ctx.host.getConversation(id),
            createConversation: (init) => ctx.host.createConversation(init),
            hasProfile: async (id) => (await ctx.host.profiles.get(id)) !== undefined,
            isProfileRestrictedToCwd: async (profileId) => {
              try {
                return (await ctx.host.profiles.get(profileId))?.restrictToCwd === true
              } catch (error) {
                throw new HelmxError(
                  'profile_read_failed',
                  `cannot determine restrictToCwd for profile '${profileId}': ${error instanceof Error ? error.message : String(error)}`,
                  500,
                  { profileId },
                )
              }
            },
            getConversationOwnership: (id) => ctx.host.getConversationOwnership(id),
            abortConversationGuarded: (id, guard) => ctx.host.abortConversationGuarded(id, guard),
            emitEvent(type: string, payload: unknown, options?: { broadcast?: boolean }) {
              return ctx.host.emitEvent(type, payload, options)
            },
            runGate: (command, options) => ctx.host.runGate(command, options),
            get isClosing() {
              return ctx.host.isClosing
            },
          },
          projection,
          deliverBackgroundReport: (run, info) => backgroundReporter.deliver(run, info),
        }),
      })

      registerWorkflowHooks(ctx, { registry, workflows, projection })

      ctx.service({
        id: 'workflow-engine',
        async prepare() {
          await workflows.prepareRecovery()
        },
        async start() {
          await ctx.host.skills.ensureSkill(readWorkflowSkillAsset())
          await workflows.init()
          projection.sync()
        },
        async reconcile() {
          await workflows.reconcile()
        },
        async stop() {
          projection.beginStopping()
          if (ctx.host.isClosing && isEffectiveAutoRecover(ctx)) {
            await workflows.suspend()
          } else {
            await workflows.close()
          }
          await runsKv.flush()
          await presetsKv.flush()
          await depthKv.flush()
        },
        liveTasks() {
          return workflows
            .listActiveRuns()
            .filter((r) => r.status === 'running')
            .map((r) => `workflow:${r.id}`)
        },
      })

      registerWorkflowTools(ctx, {
        workflows,
        assertCanSpawn: (conversationId) => registry.assertCanSpawn(conversationId),
        resolveBackground: (conversationId, explicit) => backgroundPolicy.resolveBackground(conversationId, explicit),
      })
      // 派工 / 规划协调能力清单：叶子剥离、Swarm 单轨守卫与 mentions 目录均由此单一来源消费。
      ctx.provide<DispatchToolsCapability>(DISPATCH_TOOLS_CAPABILITY_ID, {
        toolNames: [...WORKFLOW_DISPATCH_TOOL_NAMES],
      })
      ctx.provide<PlanningOrchestrationToolsCapability>(PLANNING_ORCHESTRATION_TOOLS_CAPABILITY_ID, {
        toolNames: [...WORKFLOW_DISPATCH_TOOL_NAMES, WORKFLOW_STEER_TOOL_NAME, WORKFLOW_SWITCH_MODEL_TOOL_NAME],
      })

      ctx.provide<PluginSearchProvider>(
        HELMX_SEARCH_CAPABILITY_ID,
        createWorkflowSearchProvider({
          listPresets: () => workflows.listPresets(),
          listDefinitions: () => workflows.list(),
          listRuns: () => workflows.listRuns(),
          redact: (text) => ctx.host.redact(text),
        }),
      )

      registerWorkflowActions(ctx, {
        workflows,
        assertCanSpawn: (conversationId) => registry.assertCanSpawn(conversationId),
      })

      registerWorkflowUi(ctx)
    },
  }
}
