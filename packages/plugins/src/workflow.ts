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
  HELMX_SEARCH_CAPABILITY_ID,
  HelmxError,
  type DispatchToolsCapability,
  type HelmxPluginContext,
  type PluginDefinition,
  type PluginSearchItem,
  type PluginSearchProvider,
  type PluginSkillAsset,
} from '@helmx/protocol'
import { loadManagedSkillAsset, resolvePluginClientAssets } from './asset-paths.js'
import {
  compactOneLine,
  descendingSuggestScore,
  normalizeSearchLimit,
  rankSearchCandidates,
} from './search-utils.js'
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
  type SavedWorkflowSummary,
  type WorkflowPreset,
  type WorkflowPresetView,
  type WorkflowRunSessionDocState,
  type WorkflowRunsSignalDocState,
} from './contracts.js'
import { registerWorkflowActions, WORKFLOW_STEER_TOOL_NAME, WORKFLOW_SWITCH_MODEL_TOOL_NAME } from './workflow/actions.js'
import { createBackgroundPolicy, createBackgroundReporter } from './workflow/background.js'
import { createManagedSubagentRegistry, type ManagedSubagentEntry } from './workflow/depth.js'
import { registerWorkflowHooks } from './workflow/hooks.js'
import { createRunsProjection, type WorkflowLocalizedBadgesDocState } from './workflow/projection.js'
import {
  createWorkflowEngineHost,
  isAutoRecoverEnvDisabled,
  WorkflowService,
  type RunHeader,
} from './workflow/runs/index.js'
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
        { rev: 0, runningCount: 0, standaloneRunningCount: 0, tone: 'neutral', updatedAt: 0 },
        { public: true, durable: false },
      )

      const runsKv = ctx.kv<RunHeader>('runs')
      const presetsKv = ctx.kv<WorkflowPreset>('presets')
      const depthKv = ctx.kv<ManagedSubagentEntry>('depth')

      const readMaxConcurrentAgents = () =>
        readIntConfig(ctx, 'maxConcurrentAgents', 1, 128, Math.max(2, Math.min(32, availableParallelism() * 2)))
      const readMaxSubagentDepth = () =>
        readIntConfig(ctx, 'maxSubagentDepth', 1, HARD_MAX_SUBAGENT_DEPTH, DEFAULT_MAX_SUBAGENT_DEPTH)

      registerWorkflowConfigSchema(ctx)
      const initialConcurrency = readMaxConcurrentAgents()
      readMaxSubagentDepth()
      readAutoRecoverOnRestart(ctx)

      const registry = createManagedSubagentRegistry({
        kv: depthKv,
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
          if (ctx.host.isClosing && isEffectiveAutoRecover(ctx)) await workflows.suspend()
          else await workflows.close()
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
      ctx.provide<DispatchToolsCapability>(DISPATCH_TOOLS_CAPABILITY_ID, {
        toolNames: [...WORKFLOW_DISPATCH_TOOL_NAMES],
      })
      ctx.provide<PlanningOrchestrationToolsCapability>(PLANNING_ORCHESTRATION_TOOLS_CAPABILITY_ID, {
        toolNames: [...WORKFLOW_DISPATCH_TOOL_NAMES, WORKFLOW_STEER_TOOL_NAME, WORKFLOW_SWITCH_MODEL_TOOL_NAME],
      })

      const toPresetSearchItem = (preset: WorkflowPresetView, score: number): PluginSearchItem => {
        const targetParts = [preset.workflowName, preset.nodeId, preset.cwd].filter(Boolean)
        const subtitle = compactOneLine(
          preset.description !== undefined ? ctx.host.redact(preset.description) : targetParts.join(' · '),
        )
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
        const description = wf.description !== undefined ? compactOneLine(ctx.host.redact(wf.description)) : undefined
        const whenToUse = wf.whenToUse !== undefined ? compactOneLine(ctx.host.redact(wf.whenToUse)) : undefined
        const phaseTitles = wf.phases?.map((phase) => ctx.host.redact(phase.title)) ?? []
        const subtitle =
          description ?? whenToUse ?? (phaseTitles.length > 0 ? compactOneLine(phaseTitles.join(' -> ')) : undefined)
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
        meta: { label: { en: 'Workflow Library', 'zh-CN': '工作流库' }, icon: 'git-branch' },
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
              return {
                primary: [wf.name],
                secondary: [
                  wf.description !== undefined ? compactOneLine(ctx.host.redact(wf.description)) : undefined,
                  wf.whenToUse !== undefined ? compactOneLine(ctx.host.redact(wf.whenToUse)) : undefined,
                  ...(wf.phases?.map((phase) => ctx.host.redact(phase.title)) ?? []),
                ],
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
          const results: PluginSearchItem[] = []
          for (const preset of presets) {
            if (signal.aborted) return []
            if (results.length >= maxResults) break
            results.push(toPresetSearchItem(preset, descendingSuggestScore(results.length)))
          }
          for (const wf of saved) {
            if (signal.aborted) return []
            if (results.length >= maxResults) break
            results.push(toWorkflowSearchItem(wf, descendingSuggestScore(results.length)))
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
