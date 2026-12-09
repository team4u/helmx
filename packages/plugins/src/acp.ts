/**
 * `builtin:acp`: External ACP (Agent Client Protocol) coding-agent catalog & runtime plugin.
 *
 * Responsibilities:
 * - Explicit Opt-In agent & model-whitelist governance (`ctx.doc('agents')` + `ctx.host.secrets`);
 * - Single-track `onAgentSpawn` driver for `agentType: 'acp:<id>'` (`priority: 250` defaultNodeId
 *   pre-worktree alignment + `priority: 100` execution handler);
 * - Byte-constant `<available_acp_agents>` `before_turn` catalog injection (zero noise when 0 agents);
 * - 6 public `ctx.action` endpoints (`list`, `probe`, `save`, `remove`, `park`, `inspect`);
 * - Phase 2 `helmx.swarm-member-driver` provider for heterogeneous external Swarm members via `/api/mcp`;
 * - Quiet Surface management screen (`acp`) & settings summary panel.
 */
import {
  HelmxError,
  SCHEMA_PRIMITIVES,
  type Infer,
  type PluginDefinition,
} from '@helmx/protocol'
import { loadManagedSkillAsset, resolvePluginClientAssets } from './asset-paths.js'
import { asDeletedConversationId } from './shared-helpers.js'
import { renderAvailableAcpAgentsSection } from './acp/catalog-prompt.js'
import {
  ACP_AGENTS_DOC,
  ACP_CATALOG_SECTION_ID,
  ACP_DEFAULT_IDLE_TIMEOUT_SEC,
  ACP_DEFAULT_MAX_CONCURRENT_SESSIONS,
  ACP_EXECUTIONS_KV,
  ACP_INSPECT_INPUT_SCHEMA,
  ACP_INSPECT_OUTPUT_SCHEMA,
  ACP_LIST_OUTPUT_SCHEMA,
  ACP_MAX_AGENTS,
  ACP_PARK_INPUT_SCHEMA,
  ACP_PARK_OUTPUT_SCHEMA,
  ACP_PLUGIN_ID,
  ACP_PROBE_INPUT_SCHEMA,
  ACP_PROBE_OUTPUT_SCHEMA,
  ACP_REMOVE_INPUT_SCHEMA,
  ACP_REMOVE_OUTPUT_SCHEMA,
  ACP_SAVE_INPUT_SCHEMA,
  ACP_SAVE_OUTPUT_SCHEMA,
  ACP_SCREEN_ID,
  ACP_SKILL_ID,
  ACP_STATUS_DOC,
  assertNoSecretEnvFromConversation,
  assertValidAgentId,
  assertValidEnvRecord,
  assertValidNodeIdOrDefault,
  assertValidOptionalCwd,
  defaultArgsForDialect,
  resolveAcpRequestedTarget,
  sanitizeAgentsDoc,
  sanitizeModelOptions,
  secretEnvKey,
  type AcpAgentConfig,
  type AcpAgentSummary,
  type AcpAgentsDoc,
  type AcpApprovalMode,
  type AcpDialect,
  type AcpExecutionRecord,
  type AcpInspectInput,
  type AcpInspectOutput,
  type AcpListOutput,
  type AcpModelOption,
  type AcpParkInput,
  type AcpParkOutput,
  type AcpProbeInput,
  type AcpProbeOutput,
  type AcpRemoveInput,
  type AcpRemoveOutput,
  type AcpSaveInput,
  type AcpSaveOutput,
  type AcpStatusDoc,
  type AcpToolCallRecord,
  type AcpUsage,
} from './acp/contracts.js'
import { isAgentConfigDirtyForPool } from './acp/dialects.js'
import { AcpProcessPool } from './acp/pool.js'
import {
  SWARM_MEMBER_DRIVER_CAPABILITY_ID,
  WORKFLOW_PLUGIN_ID,
  type SwarmMemberDriverCapability,
  type SwarmMemberDriverDefaultTarget,
} from './contracts.js'
import {
  AcpSwarmMemberDriver,
  type PersistedSwarmMemberState,
} from './acp/swarm-driver.js'

export {
  ACP_AGENTS_DOC,
  ACP_CATALOG_SECTION_ID,
  ACP_EXECUTIONS_KV,
  ACP_PLUGIN_ID,
  ACP_SCREEN_ID,
  ACP_SKILL_ID,
  ACP_STATUS_DOC,
  SWARM_MEMBER_DRIVER_CAPABILITY_ID,
  type AcpAgentConfig,
  type AcpAgentSummary,
  type AcpAgentsDoc,
  type AcpApprovalMode,
  type AcpDialect,
  type AcpExecutionRecord,
  type AcpInspectInput,
  type AcpInspectOutput,
  type AcpListOutput,
  type AcpModelOption,
  type AcpParkInput,
  type AcpParkOutput,
  type AcpProbeInput,
  type AcpProbeOutput,
  type AcpRemoveInput,
  type AcpRemoveOutput,
  type AcpSaveInput,
  type AcpSaveOutput,
  type AcpStatusDoc,
  type AcpToolCallRecord,
  type AcpUsage,
  type SwarmMemberDriverCapability,
  type SwarmMemberDriverDefaultTarget,
}

export interface CreateAcpPluginOptions {
  /** Override inactivity watchdog timeout (ms) for deterministic testing (default 120_000). */
  inactivityTimeoutMs?: number
  /** Override cancel drain window (ms) for deterministic testing (default 1_500). */
  cancelDrainMs?: number
  /** Override idle sweep interval (ms) (default 60_000). */
  idleSweepIntervalMs?: number
  /** Override probe timeout (ms) (default 30_000). */
  probeTimeoutMs?: number
}

const ACP_SEARCH_KEYWORDS = ['acp', 'external', 'agent', 'agy', 'grok', 'codex', 'claude', '外部代理']

export function createAcpPlugin(options?: CreateAcpPluginOptions): PluginDefinition {
  return {
    id: ACP_PLUGIN_ID,
    name: { en: 'External ACP Agents', 'zh-CN': '外部 ACP 代理' },
    description: {
      en: 'Explicit opt-in catalog and runtime driver for external ACP coding agents (agy, grok, generic) via subagent, SubagentWorkflow, and Swarm.',
      'zh-CN': '显式配置的外部 ACP 编码代理目录与运行时驱动（支持 agy / grok / generic），单轨接入 subagent、工作流与 Swarm 协作。',
    },
    icon: 'cpu',
    version: '0.1.0',
    ...resolvePluginClientAssets(ACP_PLUGIN_ID, 'acp', 'acp_plugin_client_missing'),
    definePlugin(ctx) {
      const agentsDoc = ctx.doc<AcpAgentsDoc>(ACP_AGENTS_DOC, { version: 1, agents: [] }, { public: true, durable: true })
      const statusDoc = ctx.doc<AcpStatusDoc>(ACP_STATUS_DOC, { byAgent: {} }, { public: true, durable: false })
      const executionsKv = ctx.kv<AcpExecutionRecord>(ACP_EXECUTIONS_KV)
      const swarmMembersKv = ctx.kv<PersistedSwarmMemberState>('swarm_members')

      let writeChain: Promise<unknown> = Promise.resolve()
      let cachedAgents: AcpAgentConfig[] | undefined
      let unsubDeleted: (() => void) | undefined

      const enqueueWrite = <T>(op: () => Promise<T>): Promise<T> => {
        const run = writeChain.then(op, op)
        writeChain = run.then(
          () => undefined,
          () => undefined,
        )
        return run
      }

      const readAgents = (): AcpAgentConfig[] => (cachedAgents ??= sanitizeAgentsDoc(agentsDoc.get()).agents)
      const getAgent = (id: string): AcpAgentConfig | undefined => readAgents().find((a) => a.id === id)

      const persistAgents = async (agents: AcpAgentConfig[]): Promise<AcpAgentConfig[]> => {
        const sanitized = sanitizeAgentsDoc({ version: 1, agents })
        agentsDoc.set(sanitized)
        cachedAgents = sanitized.agents
        try {
          await agentsDoc.flush()
        } catch (err) {
          cachedAgents = undefined
          throw err
        }
        return sanitized.agents
      }

      const pool = new AcpProcessPool({
        ctx,
        getAgents: readAgents,
        getAgent,
        statusDoc,
        executionsKv,
        ...(options?.inactivityTimeoutMs !== undefined ? { inactivityTimeoutMs: options.inactivityTimeoutMs } : {}),
        ...(options?.cancelDrainMs !== undefined ? { cancelDrainMs: options.cancelDrainMs } : {}),
        ...(options?.idleSweepIntervalMs !== undefined ? { idleSweepIntervalMs: options.idleSweepIntervalMs } : {}),
        ...(options?.probeTimeoutMs !== undefined ? { probeTimeoutMs: options.probeTimeoutMs } : {}),
      })

      const swarmDriver = new AcpSwarmMemberDriver({
        ctx,
        pool,
        getAgent,
        swarmMembersKv,
      })

      const toSummary = (agent: AcpAgentConfig): AcpAgentSummary => {
        const counts = pool.countsForAgent(agent.id)
        return {
          ...agent,
          activeExecutions: counts.active,
          warmIdleProcesses: counts.idle,
        }
      }

      // -----------------------------------------------------------------------
      // Service Lifecycle (`acp-pool`)
      // -----------------------------------------------------------------------

      ctx.service({
        id: 'acp-pool',
        prepare() {
          cachedAgents = sanitizeAgentsDoc(agentsDoc.get()).agents
        },
        async start() {
          swarmDriver.start()
          await pool.start()
          unsubDeleted = ctx.host.onEvent('conversation.deleted', async (payload) => {
            const convId = asDeletedConversationId(payload)
            if (convId !== undefined) {
              await swarmDriver.handleConversationDeleted(convId)
              await pool.handleConversationDeleted(convId)
            }
          })
          await ctx.host.skills.ensureSkill(
            loadManagedSkillAsset({
              pluginId: ACP_PLUGIN_ID,
              skillId: ACP_SKILL_ID,
              relativeDir: 'acp/skill',
              missingErrorCode: 'acp_skill_missing',
            }),
          )
        },
        async reconcile() {
          await pool.reconcile()
          await swarmDriver.reconcile()
        },
        async stop() {
          unsubDeleted?.()
          unsubDeleted = undefined
          await swarmDriver.stop()
          await pool.stop()
          await writeChain
          cachedAgents = undefined
        },
        liveTasks: () => [...pool.liveTasks(), ...swarmDriver.liveTasks()],
        nodeBusyReason: (nodeId) => pool.nodeBusyReason(nodeId),
      })

      // -----------------------------------------------------------------------
      // `onAgentSpawn` Two Hooks:
      // 1) priority: 250 — pre-worktree `defaultNodeId`/`defaultCwd` fill + `Profile.restrictToCwd` check
      // 2) priority: 100 — `acp:<id>` execution handler
      // -----------------------------------------------------------------------

      ctx.hook.onAgentSpawn(
        async (request) => {
          if (
            request.resume !== undefined ||
            request.reattach !== undefined ||
            !request.agentType ||
            !request.agentType.startsWith('acp:')
          ) {
            return { action: 'continue' }
          }
          const agentId = request.agentType.slice(4)
          const agent = getAgent(agentId)
          if (!agent) {
            return { action: 'continue' }
          }
          const target = resolveAcpRequestedTarget(agent, {
            nodeId: request.nodeId,
            cwd: request.cwd,
          })
          const nodeFilled = request.nodeId === undefined && target.nodeId !== undefined
          const cwdFilled = request.cwd === undefined && target.cwd !== undefined
          if (!nodeFilled && !cwdFilled) {
            return { action: 'continue' }
          }
          await ctx.host.resolveSpawnTarget({
            parentConversationId: request.parentConversationId,
            profileId: request.agentType,
            requestNodeId: target.nodeId,
            ...(target.cwd !== undefined ? { requestCwd: target.cwd } : {}),
          })
          return {
            action: 'transform',
            value: {
              ...request,
              nodeId: target.nodeId,
              ...(target.cwd !== undefined ? { cwd: target.cwd } : {}),
            },
          }
        },
        { priority: 250 },
      )

      ctx.hook.onAgentSpawn(
        async (request) => {
          if (!request.agentType || !request.agentType.startsWith('acp:')) {
            return { action: 'continue' }
          }
          const agentId = request.agentType.slice(4)
          const result = await pool.executeAgentSpawn(request, agentId)
          return { action: 'handled', result }
        },
        { priority: 100 },
      )

      // -----------------------------------------------------------------------
      // `before_turn` Byte-Constant `<available_acp_agents>` Catalog Injection
      // -----------------------------------------------------------------------

      ctx.hook.onBeforeTurn(
        (turn) => {
          const withoutAcp = turn.sections.filter((sec) => sec.id !== ACP_CATALOG_SECTION_ID)
          const hadAcp = withoutAcp.length !== turn.sections.length
          const hasSubagent = turn.tools.some((tool) => tool.name === 'subagent')
          if (!hasSubagent) {
            return hadAcp
              ? { action: 'transform', value: { ...turn, sections: withoutAcp } }
              : { action: 'continue' }
          }
          const rendered = renderAvailableAcpAgentsSection(readAgents())
          if (rendered === undefined) {
            return hadAcp
              ? { action: 'transform', value: { ...turn, sections: withoutAcp } }
              : { action: 'continue' }
          }
          return {
            action: 'transform',
            value: {
              ...turn,
              sections: [...withoutAcp, { id: ACP_CATALOG_SECTION_ID, text: rendered }],
            },
          }
        },
        { priority: -100 },
      )

      // -----------------------------------------------------------------------
      // Phase 2 Swarm Member Driver Capability (`helmx.swarm-member-driver`)
      // -----------------------------------------------------------------------

      ctx.provide<SwarmMemberDriverCapability>(SWARM_MEMBER_DRIVER_CAPABILITY_ID, swarmDriver.capability)

      // -----------------------------------------------------------------------
      // 6 Public `ctx.action` Endpoints
      // -----------------------------------------------------------------------

      ctx.action<Infer<typeof SCHEMA_PRIMITIVES.emptyObject>, AcpListOutput>({
        id: 'list',
        description: 'List configured ACP agents and pool counts',
        exposeToPrompt: false,
        idempotent: true,
        inputSchema: SCHEMA_PRIMITIVES.emptyObject,
        outputSchema: ACP_LIST_OUTPUT_SCHEMA,
        handler: () => {
          const agents = readAgents().map(toSummary)
          const totals = pool.totalCounts()
          return {
            agents,
            activeExecutions: totals.activeExecutions,
            warmIdleProcesses: totals.warmIdleProcesses,
          }
        },
      })

      ctx.action<AcpProbeInput, AcpProbeOutput>({
        id: 'probe',
        description: 'Probe an ACP CLI on a node for version, capabilities, and models',
        exposeToPrompt: false,
        idempotent: true,
        inputSchema: ACP_PROBE_INPUT_SCHEMA,
        outputSchema: ACP_PROBE_OUTPUT_SCHEMA,
        handler: async (input, actionCtx) => {
          assertNoSecretEnvFromConversation(actionCtx.conversationId, input.secretEnv)
          if (input.env) assertValidEnvRecord(input.env, 'env')
          if (input.secretEnv) assertValidEnvRecord(input.secretEnv, 'secretEnv')
          const result = await pool.probe(input, actionCtx.signal)

          if (input.id) {
            const targetId = input.id.trim()
            await enqueueWrite(async () => {
              const current = readAgents()
              const idx = current.findIndex((a) => a.id === targetId)
              if (idx === -1) return
              const updated = [...current]
              updated[idx] = {
                ...current[idx]!,
                lastProbe: {
                  at: Date.now(),
                  nodeId: result.nodeId,
                  ok: result.ok,
                  ...(result.agentVersion !== undefined ? { agentVersion: result.agentVersion } : {}),
                  resumable: result.resumable,
                  loadable: result.loadable,
                  supportsImages: result.supportsImages,
                  ...(result.supportsMcpHttp !== undefined ? { supportsMcpHttp: result.supportsMcpHttp } : {}),
                  availableModels: result.availableModels,
                },
              }
              await persistAgents(updated)
            })
          }

          return result
        },
      })

      ctx.action<AcpSaveInput, AcpSaveOutput>({
        id: 'save',
        description: 'Create or update an ACP agent config and model whitelist',
        exposeToPrompt: false,
        idempotent: false,
        inputSchema: ACP_SAVE_INPUT_SCHEMA,
        outputSchema: ACP_SAVE_OUTPUT_SCHEMA,
        handler: (input, actionCtx) =>
          enqueueWrite(async () => {
            assertNoSecretEnvFromConversation(actionCtx.conversationId, input.secretEnv)

            const id = assertValidAgentId(input.id)
            const name = input.name.trim()
            if (name === '') {
              throw new HelmxError('validation_error', 'Agent name must not be empty', 400)
            }
            const command = input.command.trim()
            if (command === '') {
              throw new HelmxError('validation_error', 'Agent command must not be empty', 400)
            }
            const defaultNodeId = assertValidNodeIdOrDefault(input.defaultNodeId)
            const defaultCwd = assertValidOptionalCwd(input.defaultCwd, 'defaultCwd')
            const env = assertValidEnvRecord(input.env, 'env')
            const selectedModels = sanitizeModelOptions(input.selectedModels)
            const defaultModelId =
              input.defaultModelId !== undefined && input.defaultModelId.trim() !== ''
                ? input.defaultModelId.trim()
                : undefined
            if (defaultModelId !== undefined && !selectedModels.some((m) => m.id === defaultModelId)) {
              throw new HelmxError(
                'validation_error',
                `defaultModelId '${defaultModelId}' must be present in selectedModels`,
                400,
                { defaultModelId },
              )
            }
            const defaultThinkingLevel =
              input.defaultThinkingLevel !== undefined && input.defaultThinkingLevel.trim() !== ''
                ? input.defaultThinkingLevel.trim()
                : undefined

            if (input.secretEnv) {
              for (const [k, v] of Object.entries(input.secretEnv)) {
                assertValidEnvRecord({ [k]: v ?? '' }, 'secretEnv')
              }
            }

            const prevAgents = readAgents()
            const existingIdx = prevAgents.findIndex((a) => a.id === id)
            const existing = existingIdx === -1 ? undefined : prevAgents[existingIdx]

            if (!existing && prevAgents.length >= ACP_MAX_AGENTS) {
              throw new HelmxError(
                'validation_error',
                `At most ${ACP_MAX_AGENTS} ACP agents are allowed`,
                400,
                { maxAgents: ACP_MAX_AGENTS },
              )
            }

            const secretEnvKeysSet = new Set<string>(existing?.secretEnvKeys ?? [])
            let secretChanged = false
            const secretsToSet: Array<{ varName: string; value: string }> = []
            const secretsToDelete: string[] = []
            if (input.secretEnv) {
              for (const [varName, rawVal] of Object.entries(input.secretEnv)) {
                if (rawVal === null) {
                  if (secretEnvKeysSet.delete(varName)) {
                    secretsToDelete.push(varName)
                    secretChanged = true
                  }
                } else if (rawVal.length > 0) {
                  secretEnvKeysSet.add(varName)
                  secretsToSet.push({ varName, value: rawVal })
                  secretChanged = true
                }
              }
            }

            const nextAgent: AcpAgentConfig = {
              id,
              name,
              dialect: input.dialect,
              enabled: input.enabled !== false,
              defaultNodeId,
              ...(defaultCwd !== undefined ? { defaultCwd } : {}),
              command,
              args: input.args ?? defaultArgsForDialect(input.dialect),
              env,
              secretEnvKeys: [...secretEnvKeysSet].sort(),
              approvalMode: input.approvalMode ?? 'auto',
              idleTimeoutSec: input.idleTimeoutSec ?? ACP_DEFAULT_IDLE_TIMEOUT_SEC,
              maxConcurrentSessions: input.maxConcurrentSessions ?? ACP_DEFAULT_MAX_CONCURRENT_SESSIONS,
              selectedModels,
              ...(defaultModelId !== undefined ? { defaultModelId } : {}),
              ...(defaultThinkingLevel !== undefined ? { defaultThinkingLevel } : {}),
              ...(existing?.lastProbe !== undefined ? { lastProbe: existing.lastProbe } : {}),
            }

            const dirtyForPool = existing ? isAgentConfigDirtyForPool(existing, nextAgent, secretChanged) : false
            if (existing && dirtyForPool && pool.hasActiveExecutionsForAgent(id)) {
              throw new HelmxError(
                'acp_agent_busy',
                `ACP agent '${id}' currently has active executions; wait for them to finish before modifying runtime configuration`,
                409,
                { id },
              )
            }

            // Persist secrets and register SecretStash redactions first so nothing leaks.
            for (const { varName, value } of secretsToSet) {
              const storeKey = secretEnvKey(id, varName)
              await ctx.host.secrets.set(storeKey, value)
              pool.registerSecretRedaction(storeKey, value)
            }
            for (const varName of secretsToDelete) {
              const storeKey = secretEnvKey(id, varName)
              await ctx.host.secrets.delete(storeKey)
              pool.releaseSecretRedaction(storeKey)
            }

            const nextList =
              existingIdx === -1
                ? [...prevAgents, nextAgent]
                : prevAgents.map((a, idx) => (idx === existingIdx ? nextAgent : a))
            const persistedList = await persistAgents(nextList)
            const saved = persistedList.find((a) => a.id === id) ?? nextAgent

            let parkedProcesses = 0
            if (dirtyForPool) {
              parkedProcesses = pool.park({ agentId: id }).parkedProcesses
            } else {
              pool.publishStatus()
            }

            return {
              agent: toSummary(saved),
              parkedProcesses,
            }
          }),
      })

      ctx.action<AcpRemoveInput, AcpRemoveOutput>({
        id: 'remove',
        description: 'Remove an ACP agent config, park idle processes, and delete secrets',
        exposeToPrompt: false,
        idempotent: false,
        inputSchema: ACP_REMOVE_INPUT_SCHEMA,
        outputSchema: ACP_REMOVE_OUTPUT_SCHEMA,
        handler: (input) =>
          enqueueWrite(async () => {
            const id = input.id.trim()
            const prevAgents = readAgents()
            const existing = prevAgents.find((a) => a.id === id)
            if (!existing) {
              throw new HelmxError('not_found', `ACP agent '${id}' not found`, 404, { id })
            }
            if (pool.hasActiveExecutionsForAgent(id)) {
              throw new HelmxError(
                'acp_agent_busy',
                `ACP agent '${id}' has active executions in flight; wait or abort before removing`,
                409,
                { id },
              )
            }

            const { parkedProcesses } = pool.park({ agentId: id })

            for (const varName of existing.secretEnvKeys) {
              const storeKey = secretEnvKey(id, varName)
              await ctx.host.secrets.delete(storeKey)
              pool.releaseSecretRedaction(storeKey)
            }

            await persistAgents(prevAgents.filter((a) => a.id !== id))
            pool.publishStatus()

            return {
              removed: true as const,
              id,
              parkedProcesses,
            }
          }),
      })

      ctx.action<AcpParkInput, AcpParkOutput>({
        id: 'park',
        description: 'Close warm idle ACP processes (optional agentId/nodeId filter)',
        exposeToPrompt: false,
        idempotent: false,
        inputSchema: ACP_PARK_INPUT_SCHEMA,
        outputSchema: ACP_PARK_OUTPUT_SCHEMA,
        handler: (input) => pool.park({ agentId: input.agentId, nodeId: input.nodeId }),
      })

      ctx.action<AcpInspectInput, AcpInspectOutput>({
        id: 'inspect',
        description: 'Inspect an ACP execution trajectory, tool calls, output, and usage',
        exposeToPrompt: false,
        idempotent: true,
        inputSchema: ACP_INSPECT_INPUT_SCHEMA,
        outputSchema: ACP_INSPECT_OUTPUT_SCHEMA,
        handler: (input) => pool.inspectExecution(input.executionId.trim()),
      })

      // -----------------------------------------------------------------------
      // UI Contributions (Quiet Surface)
      // -----------------------------------------------------------------------

      const label = { en: 'ACP Agents', 'zh-CN': 'ACP 代理' }

      ctx.ui.sidebarItem({
        id: 'acp-agents',
        label,
        icon: 'cpu',
        target: `screen:${ACP_PLUGIN_ID}/${ACP_SCREEN_ID}`,
        order: 18,
      })

      ctx.ui.screen({
        id: ACP_SCREEN_ID,
        label,
        description: {
          en: 'Configure external ACP coding agents, probe real models, manage whitelists, and park warm idle processes.',
          'zh-CN': '配置外部 ACP 编码代理、探测目标节点真实模型与思考档位、管理模型白名单及回收空闲进程。',
        },
        keywords: ACP_SEARCH_KEYWORDS,
        icon: 'cpu',
        client: { module: 'screen.tsx', export: 'AcpAgentsScreen' },
      })

      ctx.ui.settingsPanel({
        id: 'acp-settings',
        label,
        description: {
          en: 'Summary of enabled external ACP agents and active/warm process pool counts.',
          'zh-CN': '查看已启用外部 ACP 代理数量及活跃/热保活进程概览。',
        },
        keywords: ACP_SEARCH_KEYWORDS,
        order: 46,
        client: { module: 'settings.tsx', export: 'AcpSettingsPanel' },
      })

      ctx.ui.command({
        id: 'acp-create',
        title: { en: 'Add ACP Agent', 'zh-CN': '新建 ACP 代理' },
        description: {
          en: 'Open the drawer to configure and probe a new external ACP coding agent.',
          'zh-CN': '打开抽屉配置并探测一个新的外部 ACP 编码代理。',
        },
        icon: 'cpu',
        target: `screen:${ACP_PLUGIN_ID}/${ACP_SCREEN_ID}?create=1`,
        keywords: [...ACP_SEARCH_KEYWORDS, 'create', 'new', '新建'],
      })

      ctx.ui.slot({
        id: 'workflow-external-execution-inspect',
        target: `${WORKFLOW_PLUGIN_ID}/external-execution-inspect`,
        priority: 100,
        client: { module: 'execution-slot.tsx', export: 'AcpExecutionInspectSlot' },
      })
    },
  }
}
