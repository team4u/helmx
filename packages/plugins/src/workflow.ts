/**
 * builtin:workflow — Deterministic multi-agent orchestration & subagent plugin.
 *
 * Layered internal architecture (zero static dependency on sibling builtin:worktree):
 * - ./workflow/dsl/    — Pure JS DSL runtime, metadata extractor, canonical JSONL journal & worker
 * - ./workflow/runs/   — KV RunHeader + lazy RunDetail repository, RunCoordinator, StartupRecovery, library & presets
 * - ./workflow/{depth,projection,background,steer,lineage,switch-model,hooks,tools,actions,ui}.ts — Plugin adapters
 * - ./workflow/client/ — React UI surfaces (timelineRenderer / toolView / slot / workbenchPanel / screen)
 */
import { availableParallelism } from 'node:os'
import {
  HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID,
  HELMX_SEARCH_CAPABILITY_ID,
  HelmxError,
  type DispatchToolsCapability,
  type ExternalAgentContextCapability,
  type HelmxPluginContext,
  type PluginDefinition,
  type PluginSearchProvider,
  type PluginSkillAsset,
} from '@helmx/protocol'
import { loadManagedSkillAsset, resolvePluginClientAssets } from './asset-paths.js'
import {
  CONVERSATION_DEPTH_CAPABILITY_ID,
  CONVERSATION_SPAWN_GUARD_CAPABILITY_ID,
  DEFAULT_MAX_SUBAGENT_DEPTH,
  DISPATCH_TOOLS_CAPABILITY_ID,
  HARD_MAX_SUBAGENT_DEPTH,
  PLANNING_ORCHESTRATION_TOOLS_CAPABILITY_ID,
  WORKFLOW_PLUGIN_ID,
  WORKFLOW_RUNS_DOC,
  WORKFLOW_RUNS_SIGNAL_DOC,
  WORKFLOW_RUN_BADGES_DOC,
  WORKFLOW_SKILL_ID,
  type ConversationDepthCapability,
  type ConversationSpawnGuardCapability,
  type PlanningOrchestrationToolsCapability,
  type WorkflowPreset,
  type WorkflowRunSessionDocState,
  type WorkflowRunsSignalDocState,
} from './contracts.js'
import { registerWorkflowActions, WORKFLOW_STEER_TOOL_NAME, WORKFLOW_SWITCH_MODEL_TOOL_NAME } from './workflow/actions.js'
import { createBackgroundPolicy, createBackgroundReporter } from './workflow/background.js'
import { createManagedSubagentRegistry, type ManagedSubagentEntry } from './workflow/depth.js'
import { InflightSubagentRegistry } from './workflow/dispatch-core.js'
import {
  registerWorkflowHooks,
  WORKFLOW_FORKED_CONTEXT_SECTION,
  WORKFLOW_FORKED_CONTEXT_SECTION_ID,
} from './workflow/hooks.js'
import { createRunsProjection, type WorkflowLocalizedBadgesDocState } from './workflow/projection.js'
import {
  createWorkflowEngineHost,
  isAutoRecoverEnvDisabled,
  WorkflowService,
  type RunHeader,
} from './workflow/runs/index.js'
import { createWorkflowSearchProvider } from './workflow/search.js'
import { registerWorkflowTools, WORKFLOW_DISPATCH_TOOL_NAMES } from './workflow/tools.js'
import { registerWorkflowUi } from './workflow/ui.js'

export { WORKFLOW_PLUGIN_ID, WORKFLOW_SKILL_ID }

function readWorkflowSkillAsset(): PluginSkillAsset {
  return loadManagedSkillAsset({
    pluginId: WORKFLOW_PLUGIN_ID,
    skillId: WORKFLOW_SKILL_ID,
    relativeDir: 'workflow/skill',
    missingErrorCode: 'workflow_skill_asset_missing',
    references: ['dsl.md', 'subagents.md'],
  })
}

function registerWorkflowConfigSchema(ctx: HelmxPluginContext): void {
  const defaultMaxConcurrentAgents = Math.max(2, Math.min(32, availableParallelism() * 2))
  ctx.configSchema({
    maxConcurrentAgents: {
      type: 'number',
      label: { en: 'Max concurrent subagents per workflow', 'zh-CN': '工作流最大并发子代理数' },
      minimum: 1,
      maximum: 128,
      integer: true,
      description: {
        en: 'Per-run concurrent agent cap; defaults to CPU parallelism clamped to 2..32.',
        'zh-CN': '单个工作流 Run 的并发 agent 上限，默认按 CPU 并行度计算并限制在 2..32。',
      },
      default: defaultMaxConcurrentAgents,
    },
    maxSubagentDepth: {
      type: 'number',
      label: { en: 'Max subagent depth', 'zh-CN': '子代理最大层级' },
      minimum: 1,
      maximum: HARD_MAX_SUBAGENT_DEPTH,
      integer: true,
      description: {
        en: `Integer 1..${HARD_MAX_SUBAGENT_DEPTH}, default ${DEFAULT_MAX_SUBAGENT_DEPTH}. The main conversation is depth 0; changes affect newly spawned task trees while existing ones keep their ceiling.`,
        'zh-CN': `1..${HARD_MAX_SUBAGENT_DEPTH} 的整数，默认 ${DEFAULT_MAX_SUBAGENT_DEPTH}。主会话为第 0 层；变更影响新派生的任务树，现有任务沿用其上限。`,
      },
      default: DEFAULT_MAX_SUBAGENT_DEPTH,
    },
    autoRecoverOnRestart: {
      type: 'boolean',
      label: { en: 'Auto-recover tasks on restart', 'zh-CN': '重启自动恢复任务' },
      description: {
        en: 'Automatically suspend and recover in-flight workflows and background subagents in place across Hub restarts; set to false to abort interrupted tasks on shutdown (can also be temporarily disabled via HELMX_AUTO_RECOVER=0).',
        'zh-CN': 'Hub 重启后自动原位恢复或挂起在途工作流与后台子代理；设为 false 时回退重启中止收敛模式（也可设环境变量 HELMX_AUTO_RECOVER=0 临时关闭）。',
      },
      default: true,
    },
  })
}

function readIntConfig(ctx: HelmxPluginContext, key: string, min: number, max: number, fallback: number): number {
  const raw = ctx.getConfig()[key]
  if (raw === undefined) return fallback
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < min || raw > max) {
    throw new HelmxError(
      'validation_error',
      `builtin:workflow 配置 ${key} 非法：${JSON.stringify(raw)}（需 ${min}..${max} 的整数）`,
      500,
      { configured: raw },
    )
  }
  return raw
}

function readAutoRecoverOnRestart(ctx: HelmxPluginContext): boolean {
  const raw = ctx.getConfig().autoRecoverOnRestart
  if (raw === undefined) return true
  if (typeof raw !== 'boolean') {
    throw new HelmxError(
      'validation_error',
      `builtin:workflow 配置 autoRecoverOnRestart 非法：${JSON.stringify(raw)}（需布尔值）`,
      500,
      { configured: raw },
    )
  }
  return raw
}

function isEffectiveAutoRecover(ctx: HelmxPluginContext): boolean {
  return readAutoRecoverOnRestart(ctx) && !isAutoRecoverEnvDisabled()
}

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
        { rev: 0, runningCount: 0, standaloneRunningCount: 0, tone: 'neutral', activityItems: [], updatedAt: 0 },
        { public: true, durable: false },
      )

      const runsKv = ctx.kv<RunHeader>('runs')
      const presetsKv = ctx.kv<WorkflowPreset>('presets')
      const depthDoc = ctx.sessionDoc<ManagedSubagentEntry | null>('depth', null, {
        public: false,
        durable: true,
      })

      const readMaxConcurrentAgents = () =>
        readIntConfig(ctx, 'maxConcurrentAgents', 1, 128, Math.max(2, Math.min(32, availableParallelism() * 2)))
      const readMaxSubagentDepth = () =>
        readIntConfig(ctx, 'maxSubagentDepth', 1, HARD_MAX_SUBAGENT_DEPTH, DEFAULT_MAX_SUBAGENT_DEPTH)

      registerWorkflowConfigSchema(ctx)
      const initialConcurrency = readMaxConcurrentAgents()
      readMaxSubagentDepth()
      readAutoRecoverOnRestart(ctx)

      const registry = createManagedSubagentRegistry({
        depthDoc,
        configuredMaxSubagentDepth: readMaxSubagentDepth,
        externalDepthSources: () => ctx.consume<ConversationDepthCapability>(CONVERSATION_DEPTH_CAPABILITY_ID),
        externalSpawnGuards: () => ctx.consume<ConversationSpawnGuardCapability>(CONVERSATION_SPAWN_GUARD_CAPABILITY_ID),
      })

      const backgroundPolicy = createBackgroundPolicy({
        getConversationOwnership: (id) => ctx.host.getConversationOwnership(id),
      })
      const backgroundReporter = createBackgroundReporter({
        getConversation: (id) => ctx.host.getConversation(id),
        emitEvent: (type, payload) => ctx.host.emitEvent(type, payload),
        deliverAgentReport: (conversationId, text, opts) => ctx.host.deliverAgentReport(conversationId, text, opts),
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
        concurrency: initialConcurrency,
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
          registry.hydrate()
          await workflows.prepareRecovery()
        },
        recoveryNodeIds: () => workflows.collectRecoveryNodeIds(),
        async start() {
          await ctx.host.skills.ensureSkill(readWorkflowSkillAsset())
          await workflows.init()
          projection.sync()
        },
        async reconcile() {
          await workflows.reconcile()
          if (!projection.isStopping()) projection.sync()
        },
        async stop() {
          projection.beginStopping()
          if (ctx.host.isClosing && isEffectiveAutoRecover(ctx)) await workflows.suspend()
          else await workflows.close()
          await runsKv.flush()
          await presetsKv.flush()
          await depthDoc.flush()
        },
        liveTasks() {
          return workflows
            .listActiveRuns()
            .filter((r) => r.status === 'running')
            .map((r) => `workflow:${r.id}`)
        },
      })

      const inflightSubagents = new InflightSubagentRegistry()
      registerWorkflowTools(ctx, {
        workflows,
        assertCanSpawn: (conversationId) => registry.assertCanSpawn(conversationId),
        resolveBackground: (conversationId, explicit) => backgroundPolicy.resolveBackground(conversationId, explicit),
        inflightSubagents,
      })
      ctx.provide<DispatchToolsCapability>(DISPATCH_TOOLS_CAPABILITY_ID, {
        toolNames: [...WORKFLOW_DISPATCH_TOOL_NAMES],
      })
      ctx.provide<PlanningOrchestrationToolsCapability>(PLANNING_ORCHESTRATION_TOOLS_CAPABILITY_ID, {
        toolNames: [...WORKFLOW_DISPATCH_TOOL_NAMES, WORKFLOW_STEER_TOOL_NAME, WORKFLOW_SWITCH_MODEL_TOOL_NAME],
      })
      ctx.provide<ExternalAgentContextCapability>(HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID, {
        buildContext(input) {
          const facts = registry.depthFactsOf(input.conversation.id)
          if (!facts.managed || !facts.forked) return []
          return [
            {
              id: WORKFLOW_FORKED_CONTEXT_SECTION_ID,
              scope: 'session_open',
              priority: 50,
              text: WORKFLOW_FORKED_CONTEXT_SECTION,
            },
          ]
        },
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
        resolveBackground: (conversationId, explicit) => backgroundPolicy.resolveBackground(conversationId, explicit),
        inflightSubagents,
        projection,
      })

      registerWorkflowUi(ctx)
    },
  }
}
