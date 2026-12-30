/**
 * builtin:workflow — Deterministic multi-agent orchestration & subagent plugin.
 */
import { randomUUID } from 'node:crypto'
import { defaultWorkflowConcurrency } from './workflow/dsl/index.js'
import {
  errorMessageOf,
  COMPOSER_DOCK_SLOT, SKILL_CATALOG_SLOT, SKILL_BADGE_SLOT,
  HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID,
  HELMX_SEARCH_CAPABILITY_ID,
  HelmxError,
  type ExternalAgentContextCapability,
  type HelmxPluginContext,
  type PluginDefinition,
  type PluginSearchProvider,
} from '@helmx/protocol'
import { loadManagedSkillAsset, resolvePluginClientAssets } from './asset-paths.js'
import {
  CONVERSATION_ACTIVITY_CAPABILITY_ID, type ConversationActivityCapability,
  CONVERSATION_DEPTH_CAPABILITY_ID,
  CONVERSATION_SPAWN_GUARD_CAPABILITY_ID, assertCanDispatch,
  DEFAULT_MAX_SUBAGENT_DEPTH,
  DISPATCH_TOOLS_CAPABILITY_ID, roleDispatchTools,
  HARD_MAX_SUBAGENT_DEPTH,
  PLANNING_ORCHESTRATION_TOOLS_CAPABILITY_ID,
  WORKFLOW_PLUGIN_ID,
  WORKFLOW_RUNS_DOC,
  WORKFLOW_RUNS_SIGNAL_DOC,
  WORKFLOW_RUN_BADGES_DOC,
  WORKFLOW_SKILL_ID,
  assertIndependentBrief, sameSource,
  type ConversationDepthCapability,
  type ConversationSpawnGuardCapability,
  type PlanningOrchestrationToolsCapability,
  type WorkflowPreset,
  type WorkflowRunSessionDocState,
  type WorkflowRunsSignalDocState,
} from './contracts.js'
import { createActionOrigins } from './workflow/action-origin.js'
import { AUTOMATION_CAPABILITY_ID, type WorkflowAutomation } from './workflow-automation.js'
import { registerWorkflowActions, WORKFLOW_STEER_TOOL_NAME, WORKFLOW_SWITCH_MODEL_TOOL_NAME } from './workflow/actions.js'
import { BACKGROUND_REPORT_RENDERER, createBackgroundPolicy, createBackgroundReporter } from './workflow/background.js'
import { InflightSubagentRegistry } from './workflow/dispatch-core.js'
import {
  createManagedSubagentRegistry,
  registerWorkflowHooks,
  WORKFLOW_FORKED_CONTEXT_SECTION,
  WORKFLOW_FORKED_CONTEXT_SECTION_ID,
  type ManagedSubagentEntry,
} from './workflow/hooks.js'
import { canReadRun } from './workflow/runs/access.js'
import { createRunsProjection, type RunsSignalSnapshot, type WorkflowLocalizedBadgesDocState } from './workflow/projection.js'
import { WORKFLOW_TASK_SCOPE_DOC, type WorkflowTaskScope } from './workflow/task-scope.js'
import { childIdsOfHeader, createWorkflowEngineHost, isAutoRecoverEnvDisabled, WorkflowService, type RunHeader } from './workflow/runs/index.js'
import { WORKFLOW_LIBRARY_TARGET } from './workflow/reference-model.js'
import { confirmWorkflowLaunch, registerWorkflowReferences } from './workflow/references.js'
import { createWorkflowSearchProvider } from './workflow/search.js'
import { SUBAGENT_STEER_RENDERER } from './workflow/steer.js'
import { registerWorkflowTools, SUBAGENT_TOOL_NAME, SUBAGENT_WORKFLOW_TOOL_NAME } from './workflow/tools.js'

export { WORKFLOW_PLUGIN_ID, WORKFLOW_SKILL_ID }

const WORKFLOW_LIBRARY_SCREEN_ID = 'library' as const
const WORKFLOW_ACTIVITY_DOC = 'run-activity'

function readIntConfig(ctx: HelmxPluginContext, key: string, min: number, max: number, fallback: number): number {
  const raw = ctx.getConfig()[key]
  if (raw === undefined) return fallback
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < min || raw > max) {
    throw new HelmxError('validation_error', `builtin:workflow 配置 ${key} 非法：${JSON.stringify(raw)}（需 ${min}..${max} 的整数）`, 500, {
      configured: raw,
    })
  }
  return raw
}

function readAutoRecoverOnRestart(ctx: HelmxPluginContext): boolean {
  const raw = ctx.getConfig().autoRecoverOnRestart
  if (raw === undefined) return true
  if (typeof raw !== 'boolean') {
    throw new HelmxError('validation_error', `builtin:workflow 配置 autoRecoverOnRestart 非法：${JSON.stringify(raw)}（需布尔值）`, 500, {
      configured: raw,
    })
  }
  return raw
}

function registerWorkflowUi(ctx: HelmxPluginContext): void {
  const libraryTarget = WORKFLOW_LIBRARY_TARGET
  const badge = { model: 'model', thinkingLevel: 'effort' }
  ctx.ui.timelineRenderer({ id: 'background-report', kinds: ['helmx.input'], matchMeta: { renderer: BACKGROUND_REPORT_RENDERER }, client: { module: 'index.tsx', export: 'BackgroundReportCard' } })
  ctx.ui.timelineRenderer({ id: 'subagent-steer', kinds: ['helmx.input'], matchMeta: { renderer: SUBAGENT_STEER_RENDERER }, client: { module: 'index.tsx', export: 'SubagentSteerCard' } })
  ctx.ui.toolView({
    id: 'subagent-card', actionId: 'subagent', toolNames: [SUBAGENT_TOOL_NAME], title: { en: 'Dispatch', 'zh-CN': '派工' },
    line: [{ source: 'meta', summary: 'label', ...badge }, { source: 'input', summary: 'label', ...badge }, { source: 'input', summary: 'agentType' }],
    detailClient: { module: 'index.tsx', export: 'SubagentToolDetail' },
  })
  ctx.ui.toolView({
    id: 'workflow-card', actionId: 'run_graph', toolNames: [SUBAGENT_WORKFLOW_TOOL_NAME], title: { en: 'Workflow', 'zh-CN': '工作流' },
    line: [{ source: 'meta', summary: 'label' }, { source: 'input', summary: 'label' }, { source: 'input', summary: 'name' }],
    detailClient: { module: 'index.tsx', export: 'WorkflowToolDetail' },
  })
  ctx.ui.toolView({
    id: 'switch-model-card', toolNames: [WORKFLOW_SWITCH_MODEL_TOOL_NAME], title: { en: 'Switch model', 'zh-CN': '切换模型' },
    actionId: 'switch_model', line: [{ source: 'meta', summary: 'summary', ...badge }, { source: 'input', ...badge }],
    detailClient: { module: 'index.tsx', export: 'WorkflowSwitchModelToolDetail' },
  })
  ctx.ui.slot({ id: 'skill-files', target: SKILL_CATALOG_SLOT, client: { module: 'skills.tsx', export: 'WorkflowSkillFiles' } })
  ctx.ui.slot({ id: 'skill-badge', target: SKILL_BADGE_SLOT, order: 10, client: { module: 'skills.tsx', export: 'WorkflowSkillBadge' } })
  ctx.ui.slot({ id: 'active-tray', target: COMPOSER_DOCK_SLOT, client: { module: 'index.tsx', export: 'WorkflowActiveTray' } })
  ctx.ui.workbenchPanel({
    id: 'tasks',
    label: { en: 'Workflows & Subagents', 'zh-CN': '工作流与子代理' },
    icon: 'git-branch',
    order: 10,
    badge: { doc: WORKFLOW_RUN_BADGES_DOC, byConversationField: 'byConversation' },
    client: { module: 'workbench.tsx', export: 'WorkflowWorkbenchPanel' },
  })
  ctx.ui.sidebarItem({
    id: 'workflow-library',
    label: { en: 'Workflow Library', 'zh-CN': '工作流库' },
    icon: 'workflow',
    target: libraryTarget,
    order: 21,
    quickEntry: true,
    badge: { doc: WORKFLOW_RUNS_SIGNAL_DOC, countField: 'standaloneRunningCount', toneField: 'tone' },
  })
  ctx.ui.screen({
    id: WORKFLOW_LIBRARY_SCREEN_ID,
    label: { en: 'Workflow Library', 'zh-CN': '工作流库' },
    description: {
      en: 'Browse saved multi-agent workflow definitions, inspect scripts, and launch runs.',
      'zh-CN': '浏览已保存的多智能体工作流定义、检视脚本源码并发起运行。',
    },
    keywords: ['workflow', 'workflows', 'library', 'template', 'subagent', 'orchestration', '工作流', '工作流库', '模板'],
    icon: 'workflow',
    activity: {
      doc: WORKFLOW_RUNS_SIGNAL_DOC,
      itemsField: 'activityItems',
      itemParam: 'run',
      defaultParams: { tab: 'runs' },
      quietNotify: false,
      markRead: { actionId: 'mark_read', itemIdParam: 'runId', tones: ['done', 'failed'] },
    },
    client: { module: 'library.tsx', export: 'WorkflowLibraryScreen' },
  })
  ctx.ui.composerCompleter({
    id: 'workflow-picker',
    label: { en: 'Workflows', 'zh-CN': '工作流' },
    icon: 'workflow',
    trigger: '@',
    priority: 90,
    source: { kind: 'action', actionId: 'complete_workflows' },
  })
  ctx.ui.command({
    id: 'view-definitions',
    title: { en: 'Show Workflow Definitions', 'zh-CN': '切换到工作流定义' },
    description: { en: 'Switch the Workflow Library view to saved workflow definitions.', 'zh-CN': '将工作流库切换到已保存的工作流定义列表。' },
    icon: 'workflow',
    target: libraryTarget,
    keywords: ['workflow', 'workflows', 'definitions', 'library', '工作流', '工作流定义', '工作流库'],
    screenIds: [WORKFLOW_LIBRARY_SCREEN_ID],
  })
  ctx.ui.command({
    id: 'view-runs',
    title: { en: 'Show Workflow Runs', 'zh-CN': '切换到工作流运行记录' },
    description: { en: 'Switch the Workflow Library view to workflow execution history and active runs.', 'zh-CN': '将工作流库切换到工作流运行历史与活跃任务列表。' },
    icon: 'git-branch',
    target: `${libraryTarget}?tab=runs`,
    keywords: ['workflow', 'workflows', 'runs', 'history', 'tasks', '工作流', '运行记录', '历史'],
    screenIds: [WORKFLOW_LIBRARY_SCREEN_ID],
  })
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
      const visible = (id: string) => canReadRun(ctx.host, id)
      const runsDoc = ctx.sessionDoc<WorkflowRunSessionDocState>(WORKFLOW_RUNS_DOC, { runs: [] }, {
        public: true, durable: false, project: value => ({ runs: value.runs.filter(run => visible(run.id)) }),
      })
      const badgesDoc = ctx.doc<WorkflowLocalizedBadgesDocState>(WORKFLOW_RUN_BADGES_DOC, { byConversation: {} }, {
        public: true, durable: false, project: (): WorkflowLocalizedBadgesDocState => projection.visibleBadges(visible),
      })
      const activityDoc = ctx.sessionDoc(WORKFLOW_ACTIVITY_DOC, { rev: 0 }, { public: true, durable: false })
      const runsSignalDoc = ctx.doc<RunsSignalSnapshot>(
        WORKFLOW_RUNS_SIGNAL_DOC,
        { rev: 0, runningCount: 0, standaloneRunningCount: 0, tone: 'neutral', activityItems: [], updatedAt: 0 },
        { public: true, durable: false, project: (value): WorkflowRunsSignalDocState => projection.visibleSignal(value, visible) },
      )
      const taskScopeDoc = ctx.sessionDoc<WorkflowTaskScope>(
        WORKFLOW_TASK_SCOPE_DOC, { epoch: randomUUID(), tasks: 0, links: 0 }, { public: true, durable: false },
      )
      const runsKv = ctx.kv<RunHeader>('runs')
      const presetsKv = ctx.kv<WorkflowPreset>('presets')
      const depthDoc = ctx.sessionDoc<ManagedSubagentEntry | null>('depth', null, { public: false, durable: true })

      const defaultConcurrency = defaultWorkflowConcurrency()
      ctx.configSchema({
        type: 'object',
        additionalProperties: false,
        properties: {
          maxConcurrentAgents: {
            type: 'integer',
            default: defaultConcurrency,
            minimum: 1,
            maximum: 128,
            'x-helmx': {
              title: { en: 'Concurrency per workflow run', 'zh-CN': '单次工作流最大并发数' },
              description: { en: 'Agents and actions share this limit within each run. Set 1–128. The default is twice CPU parallelism, bounded to 2–32.', 'zh-CN': '每次运行独立计数，子代理和动作共用。可设 1–128，默认取 CPU 并行度的两倍，最低 2、最高 32。' },
            },
          },
          maxSubagentDepth: {
            type: 'integer',
            default: DEFAULT_MAX_SUBAGENT_DEPTH,
            minimum: 1,
            maximum: HARD_MAX_SUBAGENT_DEPTH,
            'x-helmx': {
              title: { en: 'Max subagent depth', 'zh-CN': '子代理最大层级' },
              description: {
                en: `Integer 1..${HARD_MAX_SUBAGENT_DEPTH}, default ${DEFAULT_MAX_SUBAGENT_DEPTH}. The main conversation is depth 0; changes affect newly spawned task trees while existing ones keep their ceiling.`,
                'zh-CN': `1..${HARD_MAX_SUBAGENT_DEPTH} 的整数，默认 ${DEFAULT_MAX_SUBAGENT_DEPTH}。主会话为第 0 层；变更影响新派生的任务树，现有任务沿用其上限。`,
              },
            },
          },
          autoRecoverOnRestart: {
            type: 'boolean',
            default: true,
            'x-helmx': {
              title: { en: 'Auto-recover tasks on restart', 'zh-CN': '重启自动恢复任务' },
              description: {
                en: 'Automatically suspend and recover in-flight workflows and background subagents in place across Hub restarts; set to false to abort interrupted tasks on shutdown (can also be temporarily disabled via HELMX_AUTO_RECOVER=0).',
                'zh-CN': 'Hub 重启后自动原位恢复或挂起在途工作流与后台子代理；设为 false 时回退重启中止收敛模式（也可设环境变量 HELMX_AUTO_RECOVER=0 临时关闭）。',
              },
            },
          },
        },
      })

      const initialConcurrency = readIntConfig(ctx, 'maxConcurrentAgents', 1, 128, defaultConcurrency)
      const readMaxSubagentDepth = () => readIntConfig(ctx, 'maxSubagentDepth', 1, HARD_MAX_SUBAGENT_DEPTH, DEFAULT_MAX_SUBAGENT_DEPTH)
      // A worker can finish after host disposal starts but before this service enters its stop window.
      let recoverOnRestart = readAutoRecoverOnRestart(ctx)
      ctx.host.onEvent('plugin.changed', event => {
        if (!ctx.host.isClosing && event.plugin.id === WORKFLOW_PLUGIN_ID) recoverOnRestart = readAutoRecoverOnRestart(ctx)
      })
      const isEffectiveAutoRecover = () => recoverOnRestart && !isAutoRecoverEnvDisabled()
      readMaxSubagentDepth()

      const registry = createManagedSubagentRegistry({
        depthDoc,
        configuredMaxSubagentDepth: readMaxSubagentDepth,
        externalDepthSources: () => ctx.consume<ConversationDepthCapability>(CONVERSATION_DEPTH_CAPABILITY_ID),
      })
      ctx.provide<ConversationSpawnGuardCapability>(CONVERSATION_SPAWN_GUARD_CAPABILITY_ID, {
        assertCanSpawn: (id, inherited) => registry.spawnParent(id, undefined, inherited),
      })
      const backgroundPolicy = createBackgroundPolicy({ getConversationOwnership: (id) => ctx.host.getConversationOwnership(id) })
      const backgroundReporter = createBackgroundReporter({
        getConversation: (id) => ctx.host.getConversation(id),
        emitEvent: (type, payload) => ctx.host.emitEvent(type, payload),
        deliverAgentReport: (id, text, opts) => ctx.host.deliverAgentReport(id, text, opts),
        isConversationCancelling: (id) => workflows.isConversationCancelling(id),
        listActiveRuns: () => workflows.listActiveRuns(),
      })
      const projection = createRunsProjection({
        runsDoc,
        badgesDoc,
        runsSignalDoc,
        taskScopeDoc,
        listRuns: () => workflows.listRuns(),
        projectionOf: (run) => workflows.projectionOf(run),
        taskNodes: (run) => workflows.taskNodes(run),
        visitChildren: visit => ctx.host.visitConversations({ parent: id => visit(ctx.host.getConversation(id)) }),
        getConversation: id => ctx.host.getConversation(id),
      })

      // A journal may name a child that has since been resumed by a different run.
      const assertRunOwner = (id: number, runId: string | undefined) => {
        if (!runId || depthDoc.get(id)?.runId !== runId) throw new HelmxError('ownership_conflict', '子会话执行归属已改变', 409, { id, runId })
      }
      const origins = createActionOrigins()
      const workflows = new WorkflowService({
        dataDir: ctx.dataDir,
        kv: runsKv,
        ownsChild: (id, runId) => registry.ownerOf(id) === runId && ctx.host.getConversationOwnership(id) === 'helmx',
        spawnParent: registry.spawnParent,
        presetsKv,
        concurrency: initialConcurrency,
        autoRecoverOnRestart: isEffectiveAutoRecover,
        deferReconcile: true,
        getConversationSubmission: (id, requestId) => ctx.host.getConversationSubmission(id, requestId),
        assertIndependentBrief: (id, source, prompt) => assertIndependentBrief(ctx, id, source, prompt),
        async confirmLaunch(launch) {
          const args = await confirmWorkflowLaunch(ctx, launch)
          assertCanDispatch(ctx, launch.target.id, launch.callerConversationId)
          return args
        },
        redact: (text) => ctx.host.redact(text),
        onTakeoverUpdated: (prior) => projection.upsertRun(prior),
        onActivityChanged(id) {
          if (!projection.isStopping()) activityDoc.update(id, ({ rev }) => ({ rev: rev + 1 }))
        },
        host: createWorkflowEngineHost({
          host: {
            spawnAgent: (r) => ctx.host.spawnAgent(r),
            assertResourceAccess: (...args) => ctx.host.assertResourceAccess(...args),
            assertReceiptAccess: (...args) => ctx.host.assertReceiptAccess(...args),
            captureDelegation: () => ctx.host.captureDelegation(),
            invokeAction: (p, a, i, c, origin) => origins.run(origin, () => ctx.host.invokeAction(p, a, i, c)),
            prepareAction: (p, a, i, c) => ctx.host.prepareAction(p, a, i, c),
            execEnv: (r, o) => ctx.host.execEnv(r, o),
            executionEnv: (n, c) => ctx.host.executionEnv(n, c),
            isNodeOnline: (n) => ctx.host.nodeIpc.isOnline(n),
            readSkillFile: (s, p, o) => ctx.host.skills.readFile(s, p, o),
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
                  `cannot determine restrictToCwd for profile '${profileId}': ${errorMessageOf(error)}`,
                  500,
                  { profileId },
                )
              }
            },
            getConversationOwnership: (id) => ctx.host.getConversationOwnership(id),
            abortConversationGuarded: (id, guard, runId) => {
              assertRunOwner(id, runId)
              return ctx.host.abortConversationGuarded(id, guard)
            },
            emitEvent: (type: string, payload: unknown, options?: { broadcast?: boolean }) => ctx.host.emitEvent(type, payload, options),
            runGate: (cmd, options) => ctx.host.runGate(cmd, options),
            get isClosing() {
              return ctx.host.isClosing
            },
          },
          projection,
          async deliverBackgroundReport(run, info) {
            // A direct resume by child ID can take ownership without replaying the old run.
            const child = info.execution?.conversationId
            const superseded = () => {
              const owner = child === undefined ? undefined : registry.ownerOf(child)
              return (owner !== undefined && owner !== run.id) || workflows.hasSuccessor(run.id)
            }
            if (superseded()) return
            try {
              await backgroundReporter.deliver(run, info, () => {
                if (superseded()) throw new HelmxError('run_superseded', '运行已被续接', 409)
              })
            } catch (error) {
              if (!(error instanceof HelmxError && error.code === 'run_superseded')) throw error
            }
          },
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
          await ctx.host.skills.ensureSkill(
            loadManagedSkillAsset({
              pluginId: WORKFLOW_PLUGIN_ID,
              skillId: WORKFLOW_SKILL_ID,
              relativeDir: 'workflow/skill',
              missingErrorCode: 'workflow_skill_asset_missing',
              references: ['dsl.md', 'subagents.md'],
            }),
          )
          await ctx.host.skills.ensureSkill(
            loadManagedSkillAsset({
              pluginId: WORKFLOW_PLUGIN_ID,
              skillId: 'lead',
              relativeDir: 'workflow/assets/lead',
              missingErrorCode: 'workflow_skill_asset_missing',
            }),
          )
          await workflows.init()
          projection.sync()
        },
        async reconcile() {
          await workflows.reconcile()
          if (!projection.isStopping()) projection.sync()
        },
        async stop() {
          projection.beginStopping()
          try {
            if (ctx.host.isClosing && isEffectiveAutoRecover()) await workflows.suspend()
            else await workflows.close()
          } finally { origins.stop() }
          await runsKv.flush()
          await presetsKv.flush()
          await depthDoc.flush()
        },
        liveTasks: () => workflows.liveTasks(),
      })

      const sharedDispatchDeps = {
        workflows,
        assertCanSpawn: (id: number) => assertCanDispatch(ctx, id),
        resolveBackground: (id: number, explicit: boolean | undefined) => backgroundPolicy.resolveBackground(id, explicit),
        inflightSubagents: new InflightSubagentRegistry(),
      }
      registerWorkflowTools(ctx, sharedDispatchDeps)
      ctx.provide<WorkflowAutomation>(AUTOMATION_CAPABILITY_ID, workflows.automation)
      ctx.provide<ConversationActivityCapability>(CONVERSATION_ACTIVITY_CAPABILITY_ID, {
        activityDocs: [WORKFLOW_ACTIVITY_DOC],
        actionOrigin: origins.current,
        parentExecutionId(id) {
          const owner = registry.ownerOf(id)
          return owner && workflows.findRunHeader(owner)?.status === 'running' ? owner : undefined
        },
        hasBrief: (id, source, brief) => workflows.listActiveSubagentRuns(id).some(run =>
          sameSource(source, run.source) && !run.spec.label && !run.spec.resume && run.spec.prompt.trim() === brief),
        active: (ids) => workflows.activeExecutions(ids).map(({ header, conversationId, childConversationIds }) => ({
          conversationId, execution: {
            kind: header.kind, id: header.id, title: header.name, status: 'running',
            target: `${WORKFLOW_LIBRARY_TARGET}?tab=runs&run=${encodeURIComponent(header.id)}`,
            ...(header.source && { source: header.source }), childConversationIds,
          },
        })),
        lookup(parent, runId, child) {
          const header = workflows.findRunHeader(runId)
          if (header?.conversationId !== parent || (child !== undefined && !childIdsOfHeader(header).includes(child))) return
          const { kind, status, source, guidance } = header
          return { kind, status, source, guidance }
        },
      })
      const dispatch = roleDispatchTools({
        [SUBAGENT_TOOL_NAME]: { parameter: 'agentType', purpose: 'one self-contained task or second opinion' },
        [SUBAGENT_WORKFLOW_TOOL_NAME]: { parameter: 'agentType', purpose: 'agent steps in a fixed workflow' },
      })
      ctx.provide(DISPATCH_TOOLS_CAPABILITY_ID, dispatch)
      ctx.provide<PlanningOrchestrationToolsCapability>(PLANNING_ORCHESTRATION_TOOLS_CAPABILITY_ID, {
        toolNames: [...dispatch.toolNames, WORKFLOW_STEER_TOOL_NAME, WORKFLOW_SWITCH_MODEL_TOOL_NAME],
      })
      ctx.provide<ExternalAgentContextCapability>(HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID, {
        buildContext(input) {
          const facts = registry.depthFactsOf(input.conversation.id)
          return facts.managed && facts.forked
            ? [{ id: WORKFLOW_FORKED_CONTEXT_SECTION_ID, scope: 'session_open', priority: 50, text: WORKFLOW_FORKED_CONTEXT_SECTION }]
            : []
        },
      })
      ctx.provide<PluginSearchProvider>(
        HELMX_SEARCH_CAPABILITY_ID,
        createWorkflowSearchProvider({
          assertResourceAccess: ctx.host.assertResourceAccess,
          listPresets: () => workflows.listPresets(),
          listDefinitions: () => workflows.list(),
          listRuns: () => workflows.listRuns(),
          redact: (text) => ctx.host.redact(text),
        }),
      )
      registerWorkflowReferences(ctx, workflows)
      registerWorkflowActions(ctx, { ...sharedDispatchDeps, projection, assertRunOwner })
      registerWorkflowUi(ctx)
    },
  }
}
