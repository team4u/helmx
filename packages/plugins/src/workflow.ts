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
  type PluginSearchItem,
  type PluginSearchProvider,
} from '@helmx/protocol'
import { resolvePluginClientAssets } from './asset-paths.js'
import {
  compactOneLine,
  descendingSuggestScore,
  normalizeSearchLimit,
  rankSearchCandidates,
} from './search-utils.js'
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
  type SavedWorkflowSummary,
  type WorkflowPresetView,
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

      const toPresetSearchItem = (preset: WorkflowPresetView, score: number): PluginSearchItem => {
        const targetParts = [preset.workflowName]
        if (preset.nodeId !== undefined) targetParts.push(preset.nodeId)
        if (preset.cwd !== undefined) targetParts.push(preset.cwd)
        const subtitle =
          preset.description !== undefined
            ? compactOneLine(ctx.host.redact(preset.description))
            : compactOneLine(targetParts.join(' · '))
        const badge =
          preset.health.status !== 'ok'
            ? { en: 'Needs attention', 'zh-CN': '配置异常' }
            : preset.lastRun?.status === 'running'
              ? { en: 'Running', 'zh-CN': '运行中' }
              : preset.lastRun?.status === 'failed'
                ? { en: 'Last failed', 'zh-CN': '上次失败' }
                : { en: 'Preset', 'zh-CN': '快捷预设' }
        return {
          id: `preset:${preset.id}`,
          kind: 'resource',
          title: preset.name,
          subtitle,
          breadcrumb: [
            { en: 'Workflow Library', 'zh-CN': '工作流库' },
            { en: 'Quick Presets', 'zh-CN': '快捷预设' },
          ],
          icon: 'zap',
          badge,
          target: `screen:${WORKFLOW_PLUGIN_ID}/library?preset=${encodeURIComponent(preset.id)}`,
          score,
        }
      }

      const toWorkflowSearchItem = (wf: SavedWorkflowSummary, score: number): PluginSearchItem => {
        const description =
          wf.description !== undefined ? compactOneLine(ctx.host.redact(wf.description)) : undefined
        const whenToUse =
          wf.whenToUse !== undefined ? compactOneLine(ctx.host.redact(wf.whenToUse)) : undefined
        const phaseTitles = wf.phases?.map((phase) => ctx.host.redact(phase.title)) ?? []
        const subtitle =
          description ??
          whenToUse ??
          (phaseTitles.length > 0 ? compactOneLine(phaseTitles.join(' -> ')) : undefined)
        const badge =
          wf.metadataError !== undefined
            ? { en: 'Metadata issue', 'zh-CN': '元数据异常' }
            : wf.phases !== undefined && wf.phases.length > 0
              ? { en: `${wf.phases.length} phases`, 'zh-CN': `${wf.phases.length} 阶段` }
              : undefined
        return {
          id: `workflow:${wf.name}`,
          kind: 'resource',
          title: wf.name,
          ...(subtitle !== undefined ? { subtitle } : {}),
          breadcrumb: [{ en: 'Workflow Library', 'zh-CN': '工作流库' }],
          icon: 'workflow',
          ...(badge !== undefined ? { badge } : {}),
          target: `screen:${WORKFLOW_PLUGIN_ID}/library?wf=${encodeURIComponent(wf.name)}`,
          score,
        }
      }

      type SearchCandidate =
        | { kind: 'preset'; preset: WorkflowPresetView }
        | { kind: 'workflow'; wf: SavedWorkflowSummary }

      ctx.provide<PluginSearchProvider>(HELMX_SEARCH_CAPABILITY_ID, {
        meta: {
          label: { en: 'Workflow Library', 'zh-CN': '工作流库' },
          icon: 'git-branch',
        },
        search(input, signal) {
          if (signal.aborted) return []
          const candidates: SearchCandidate[] = [
            ...workflows.listPresets().map((preset) => ({ kind: 'preset' as const, preset })),
            ...workflows.list().map((wf) => ({ kind: 'workflow' as const, wf })),
          ]
          return rankSearchCandidates<SearchCandidate, PluginSearchItem>({
            query: input.query,
            limit: input.limit,
            signal,
            items: candidates,
            fields: (item) => {
              if (item.kind === 'preset') {
                const p = item.preset
                return {
                  primary: [p.name, p.id],
                  secondary: [p.workflowName, p.description, p.nodeId, p.cwd],
                  keywords: ['preset', 'quick', 'shortcut', 'workflow', 'workflows', '预设', '快捷', '快捷预设', '工作流'],
                }
              }
              const wf = item.wf
              const description =
                wf.description !== undefined ? compactOneLine(ctx.host.redact(wf.description)) : undefined
              const whenToUse =
                wf.whenToUse !== undefined ? compactOneLine(ctx.host.redact(wf.whenToUse)) : undefined
              const phaseTitles = wf.phases?.map((phase) => ctx.host.redact(phase.title)) ?? []
              return {
                primary: [wf.name],
                secondary: [description, whenToUse, ...phaseTitles],
                keywords: ['workflow', 'workflows', 'library', 'template', 'subagent', '工作流', '工作流库', '模板'],
              }
            },
            tieBreaker: (item) => (item.kind === 'preset' ? `0:${item.preset.name}:${item.preset.id}` : `1:${item.wf.name}`),
            toResult: (item, score) =>
              item.kind === 'preset' ? toPresetSearchItem(item.preset, score) : toWorkflowSearchItem(item.wf, score),
          })
        },
        suggest(input, signal) {
          if (signal.aborted) return []
          const maxResults = normalizeSearchLimit(input.limit)
          if (maxResults === 0) return []
          const presets = workflows.listPresets()
          const saved = [...workflows.list()].sort((a, b) => a.name.localeCompare(b.name))
          if (signal.aborted) return []
          const results: PluginSearchItem[] = []
          for (let i = 0; i < presets.length && results.length < maxResults; i += 1) {
            if (signal.aborted) return []
            results.push(toPresetSearchItem(presets[i]!, descendingSuggestScore(results.length)))
          }
          for (let i = 0; i < saved.length && results.length < maxResults; i += 1) {
            if (signal.aborted) return []
            results.push(toWorkflowSearchItem(saved[i]!, descendingSuggestScore(results.length)))
          }
          return results
        },
      })

      registerWorkflowActions(ctx, {
        workflows,
        assertCanSpawn: (conversationId) => registry.assertCanSpawn(conversationId),
      })

      registerWorkflowUi(ctx)
    },
  }
}
