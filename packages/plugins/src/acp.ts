/**
 * `builtin:acp`: External ACP (Agent Client Protocol) coding-agent catalog & first-class runtime model plugin.
 *
 * Responsibilities:
 * - Explicit Opt-In agent & model-whitelist governance (`ctx.doc('agents')` + `ctx.host.secrets`);
 * - First-class runtime model provider (`provider: 'acp'`, `executionMode: 'agent_turn'`,
 *   `disableAutoCompaction: true`) projecting `acp/<agentId>/<modelId>` (and `acp/<agentId>/default`);
 * - Non-system cursor sync (`acp_session`), 32 KiB handoff, crash recovery, side-effect non-replay guard,
 *   and dual-channel tool trace projection (`acp_turns`, `acp_runtime`) + <=2 KiB LLM switchback summary;
 * - `onAgentSpawn` `priority: 250` model-inheritance target alignment (`defaultNodeId`/`defaultCwd`) &
 *   same-agent nested synchronous pool capacity guard (`429 acp_nested_capacity_risk`);
 * - 5 public `ctx.action` endpoints (`list`, `probe`, `save`, `remove`, `park`);
 * - `helmx.model-mcp-readiness` capability pre-checking HTTP MCP & remote Hub URL readiness;
 * - Quiet Surface management screen (`acp`), settings summary panel, and composer/model-center slots.
 */
import {
  COMPOSER_STATUS_SLOT,
  HelmxError,
  MODEL_PROVIDER_DETAIL_SECTION_SLOT,
  SCHEMA_PRIMITIVES,
  isJsonObject,
  parseModelTierRef,
  type AgentSpawnRequest,
  type Infer,
  type ModelCatalog,
  type PluginDefinition,
} from '@helmx/protocol'
import { loadManagedSkillAsset, resolvePluginClientAssets } from './asset-paths.js'
import {
  asConversationEntryEvent,
  asDeletedConversationId,
  createSerialQueue,
  getConversationOrUndefined,
} from './shared-helpers.js'
import {
  ACP_AGENTS_DOC,
  ACP_DEFAULT_IDLE_TIMEOUT_SEC,
  ACP_DEFAULT_MAX_CONCURRENT_SESSIONS,
  ACP_EFFORT_ORDER,
  ACP_LIST_OUTPUT_SCHEMA,
  ACP_MAX_AGENTS,
  ACP_PARK_INPUT_SCHEMA,
  ACP_PARK_OUTPUT_SCHEMA,
  ACP_PLUGIN_ID,
  ACP_PROBE_INPUT_SCHEMA,
  ACP_PROBE_OUTPUT_SCHEMA,
  ACP_PROVIDER_ID,
  ACP_REMOVE_INPUT_SCHEMA,
  ACP_REMOVE_OUTPUT_SCHEMA,
  ACP_SAVE_INPUT_SCHEMA,
  ACP_SAVE_OUTPUT_SCHEMA,
  ACP_SCREEN_ID,
  ACP_SKILL_ID,
  ACP_STATUS_DOC,
  ACP_WORKSPACE_HANDOFF_SECTION_ID,
  assertNoSecretEnvFromConversation,
  assertValidAgentId,
  assertValidEnvRecord,
  assertValidNodeIdOrDefault,
  assertValidOptionalCwd,
  parseAcpCanonicalModelRef,
  resolveAcpRequestedTarget,
  sanitizeAgentsDoc,
  sanitizeModelOptions,
  secretEnvKey,
  type AcpAgentConfig,
  type AcpAgentSummary,
  type AcpAgentsDoc,
  type AcpApprovalMode,
  type AcpContextOccupancy,
  type AcpEffortLevel,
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
import { resolveOptionalHubUrlForNode } from './acp/mcp-config.js'
import { AcpProcessPool } from './acp/pool.js'
import {
  createAcpProvider,
  type AcpProviderHandle,
} from './acp/provider.js'
import {
  ACP_RUNTIME_DOC,
  ACP_SESSION_DOC,
  ACP_TURNS_DOC,
  type AcpBindingSummary,
  type AcpConversationBinding,
  type AcpMcpStatus,
  type AcpProcessState,
  type AcpSessionRuntimeDoc,
  type AcpTurnStatus,
  type AcpTurnTrace,
  type AcpTurnUsage,
  type AcpTurnsSessionDoc,
} from './acp/session-doc-types.js'
import {
  IDLE_PATH_RELEASE_CAPABILITY_ID,
  MODEL_MCP_READINESS_CAPABILITY_ID,
  WORKFLOW_PLUGIN_ID,
  type IdlePathReleaseCapability,
  type ModelMcpReadinessCapability,
} from './contracts.js'

export {
  ACP_AGENTS_DOC,
  ACP_EFFORT_ORDER,
  ACP_PLUGIN_ID,
  ACP_PROVIDER_ID,
  ACP_RUNTIME_DOC,
  ACP_SCREEN_ID,
  ACP_SESSION_DOC,
  ACP_SKILL_ID,
  ACP_STATUS_DOC,
  ACP_TURNS_DOC,
  ACP_WORKSPACE_HANDOFF_SECTION_ID,
  MODEL_MCP_READINESS_CAPABILITY_ID,
  type AcpAgentConfig,
  type AcpAgentSummary,
  type AcpAgentsDoc,
  type AcpApprovalMode,
  type AcpBindingSummary,
  type AcpContextOccupancy,
  type AcpConversationBinding,
  type AcpEffortLevel,
  type AcpListOutput,
  type AcpMcpStatus,
  type AcpModelOption,
  type AcpParkInput,
  type AcpParkOutput,
  type AcpProbeInput,
  type AcpProbeOutput,
  type AcpProcessState,
  type AcpRemoveInput,
  type AcpRemoveOutput,
  type AcpSaveInput,
  type AcpSaveOutput,
  type AcpSessionRuntimeDoc,
  type AcpStatusDoc,
  type AcpToolCallRecord,
  type AcpTurnStatus,
  type AcpTurnTrace,
  type AcpTurnUsage,
  type AcpTurnsSessionDoc,
  type AcpUsage,
  type ModelMcpReadinessCapability,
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
  /** Override FIFO capacity waiter timeout (ms) for deterministic testing (default 120_000). */
  capacityWaitTimeoutMs?: number
}

const ACP_SEARCH_KEYWORDS = ['acp', 'external', 'agent', 'agy', 'codex', 'claude', '外部代理']

export function createAcpPlugin(options?: CreateAcpPluginOptions): PluginDefinition {
  return {
    id: ACP_PLUGIN_ID,
    name: { en: 'External ACP Agents', 'zh-CN': '外部 ACP 代理' },
    description: {
      en: 'Explicit opt-in catalog and first-class runtime model provider for external ACP coding agents (Claude Code, Codex, Antigravity, or any standard ACP CLI) across main chats, tiers, subagents, workflows, and Swarm.',
      'zh-CN': '显式配置的外部 ACP 编码代理目录与一等模型运行时驱动（支持 Claude Code / Codex / Antigravity 及任意标准 ACP CLI），贯通主对话、模型档位、subagent、工作流与 Swarm 协作。',
    },
    icon: 'cpu',
    version: '0.1.0',
    ...resolvePluginClientAssets(ACP_PLUGIN_ID, 'acp', 'acp_plugin_client_missing'),
    definePlugin(ctx) {
      const agentsDoc = ctx.doc<AcpAgentsDoc>(ACP_AGENTS_DOC, { version: 1, agents: [] }, { public: true, durable: true })
      const statusDoc = ctx.doc<AcpStatusDoc>(ACP_STATUS_DOC, { byAgent: {} }, { public: true, durable: false })

      const sessionDoc = ctx.sessionDoc<AcpConversationBinding | null>(ACP_SESSION_DOC, null, {
        public: false,
        durable: true,
      })
      const turnsDoc = ctx.sessionDoc<AcpTurnsSessionDoc | null>(ACP_TURNS_DOC, null, {
        public: true,
        durable: true,
      })
      const runtimeDoc = ctx.sessionDoc<AcpSessionRuntimeDoc | null>(ACP_RUNTIME_DOC, null, {
        public: true,
        durable: false,
      })

      const writeQueue = createSerialQueue()
      let cachedAgents: AcpAgentConfig[] | undefined
      let unsubDeleted: (() => void) | undefined
      let unsubEntry: (() => void) | undefined
      let unsubUpsert: (() => void) | undefined
      let providerHandle: AcpProviderHandle | undefined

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
        onSlotClosed: (slot) => providerHandle?.handleSlotClosed(slot),
        ...(options?.inactivityTimeoutMs !== undefined ? { inactivityTimeoutMs: options.inactivityTimeoutMs } : {}),
        ...(options?.cancelDrainMs !== undefined ? { cancelDrainMs: options.cancelDrainMs } : {}),
        ...(options?.idleSweepIntervalMs !== undefined ? { idleSweepIntervalMs: options.idleSweepIntervalMs } : {}),
        ...(options?.probeTimeoutMs !== undefined ? { probeTimeoutMs: options.probeTimeoutMs } : {}),
        ...(options?.capacityWaitTimeoutMs !== undefined ? { capacityWaitTimeoutMs: options.capacityWaitTimeoutMs } : {}),
      })

      providerHandle = createAcpProvider({
        ctx,
        pool,
        getAgents: readAgents,
        getAgent,
        sessionDoc,
        turnsDoc,
        runtimeDoc,
        resolveTurnRequest: (signal) => ctx.host.resolveTurnRequest(signal),
      })

      // Register first-class runtime model provider (`provider: 'acp'`).
      ctx.provider(providerHandle.provider, {
        executionMode: 'agent_turn',
        disableAutoCompaction: true,
        statelessCompletionErrorCode: 'acp_stateless_completion_unsupported',
        turnTrace: {
          liveDoc: ACP_RUNTIME_DOC,
          archiveDoc: ACP_TURNS_DOC,
        },
      })

      const refreshAcpModelCatalog = async (): Promise<void> => {
        providerHandle?.syncModels()
        if (typeof ctx.host.refreshModels !== 'function') return
        try {
          await ctx.host.refreshModels({
            providers: [ACP_PROVIDER_ID],
            allowNetwork: false,
            force: true,
          })
        } catch (err) {
          if (
            err instanceof HelmxError &&
            (err.code === 'unsupported' ||
              err.code === 'not_supported' ||
              err.code === 'runtime_provider_unsupported' ||
              err.code === 'model_provider_not_found')
          ) {
            return
          }
          throw err
        }
      }

      const toSummary = (agent: AcpAgentConfig): AcpAgentSummary => {
        const counts = pool.countsForAgent(agent.id)
        return {
          ...agent,
          activeExecutions: counts.active,
          warmIdleProcesses: counts.idle,
        }
      }

      const loadCatalogSafe = async (): Promise<ModelCatalog | undefined> => {
        if (typeof ctx.host.listModels !== 'function') return undefined
        try {
          return await ctx.host.listModels()
        } catch {
          return undefined
        }
      }

      const resolveConcreteModelRef = async (
        rawRef: string | undefined,
        existingCatalog?: ModelCatalog,
      ): Promise<string | undefined> => {
        if (rawRef === undefined || rawRef.trim() === '') return undefined
        const trimmed = rawRef.trim()
        const tierId = parseModelTierRef(trimmed)
        if (tierId === undefined) return trimmed
        const cat = existingCatalog ?? (await loadCatalogSafe())
        const tier = cat?.modelTiers?.find((t) => t.id === tierId)
        return tier?.model && tier.model.trim() !== '' ? tier.model.trim() : undefined
      }

      const isAcpModelRef = async (rawRef: string | undefined): Promise<boolean> => {
        if (rawRef === undefined || rawRef.trim() === '') return false
        const trimmed = rawRef.trim()
        if (parseAcpCanonicalModelRef(trimmed) !== undefined) return true
        if (parseModelTierRef(trimmed) === undefined) return false
        const concrete = await resolveConcreteModelRef(trimmed)
        return concrete !== undefined && parseAcpCanonicalModelRef(concrete) !== undefined
      }

      const resolveEffectiveSpawnModel = async (
        request: AgentSpawnRequest,
      ): Promise<{ profileId: string; concreteModelRef?: string }> => {
        const parentConv = getConversationOrUndefined(ctx.host, request.parentConversationId)
        const explicitProfile =
          request.agentType !== undefined && request.agentType.trim() !== ''
            ? request.agentType.trim()
            : undefined
        const profileId =
          explicitProfile ??
          (request.fork === true && parentConv?.profileId !== undefined ? parentConv.profileId : 'assistant')
        const forkSameProfile = request.fork === true && profileId === parentConv?.profileId

        let profileModel: string | undefined
        if (typeof ctx.host.profiles?.get === 'function') {
          try {
            const profile = await ctx.host.profiles.get(profileId)
            if (profile?.model && profile.model.trim() !== '') {
              profileModel = profile.model.trim()
            }
          } catch {
            // Unwired/missing profile: native spawn handles authoritative validation.
          }
        }

        const rawExplicit =
          request.model !== undefined && request.model.trim() !== '' ? request.model.trim() : undefined
        const rawParent =
          parentConv?.model !== undefined && parentConv.model.trim() !== '' ? parentConv.model.trim() : undefined

        let winningRaw =
          request.fork === true
            ? (rawExplicit ?? (forkSameProfile ? (rawParent ?? profileModel) : (profileModel ?? rawParent)))
            : (rawExplicit ?? profileModel)

        let catalog: ModelCatalog | undefined
        if (winningRaw === undefined) {
          catalog = await loadCatalogSafe()
          if (catalog?.defaultModel && catalog.defaultModel.trim() !== '') {
            winningRaw = catalog.defaultModel.trim()
          }
        }
        const concreteModelRef = await resolveConcreteModelRef(winningRaw, catalog)
        return {
          profileId,
          ...(concreteModelRef !== undefined ? { concreteModelRef } : {}),
        }
      }

      // -----------------------------------------------------------------------
      // Service Lifecycle (`acp-pool`)
      // -----------------------------------------------------------------------

      ctx.service({
        id: 'acp-pool',
        prepare() {
          cachedAgents = sanitizeAgentsDoc(agentsDoc.get()).agents
          providerHandle?.syncModels()
        },
        async start() {
          const rawAgentsDoc = agentsDoc.get()
          const sanitizedDoc = sanitizeAgentsDoc(rawAgentsDoc)
          cachedAgents = sanitizedDoc.agents
          if (JSON.stringify(rawAgentsDoc) !== JSON.stringify(sanitizedDoc)) {
            await persistAgents(sanitizedDoc.agents)
          }
          providerHandle?.syncModels()
          await pool.start()
          unsubDeleted = ctx.host.onEvent('conversation.deleted', async (payload) => {
            const convId = asDeletedConversationId(payload)
            if (convId !== undefined) {
              providerHandle?.forgetConversation(convId)
              await pool.handleConversationDeleted(convId)
            }
          })
          unsubUpsert = ctx.host.onEvent('conversation.upsert', async (payload) => {
            if (!isJsonObject(payload) || payload['type'] !== 'conversation.upsert') return
            const conv = isJsonObject(payload['conversation']) ? payload['conversation'] : undefined
            if (!conv) return
            const convId = conv['id']
            if (typeof convId !== 'number' || !Number.isSafeInteger(convId) || convId < 1) return

            // Gracefully park any idle warm ACP slot when a worker archives or loses extra MCP actions.
            const existingSlot = pool.getConversationSlot(convId)
            if (existingSlot && existingSlot.status === 'idle') {
              const tags = Array.isArray(conv['tags'])
                ? conv['tags'].filter((tag): tag is string => typeof tag === 'string')
                : []
              const archivedWorker =
                tags.includes('swarm-worker-archived') && !tags.includes('swarm-worker')
              const lostExtraMcpActions =
                existingSlot.hadExtraMcpActions === true &&
                !pool.hasExtraMcpActionsForConversation(convId)
              if (archivedWorker || lostExtraMcpActions) {
                pool.parkConversationIfIdle(convId)
              }
            }

            const completionSeq = typeof conv['completionSeq'] === 'number' ? conv['completionSeq'] : 0
            if (completionSeq > 0) return
            const forkedFrom = isJsonObject(conv['forkedFrom']) ? conv['forkedFrom'] : undefined
            if (!forkedFrom) return
            const sourceId = forkedFrom['conversationId']
            if (typeof sourceId !== 'number' || !Number.isSafeInteger(sourceId) || sourceId < 1) return
            const rawEntryId = forkedFrom['entryId']
            const forkEntryId =
              typeof rawEntryId === 'number' && Number.isFinite(rawEntryId) ? rawEntryId : undefined
            await providerHandle?.inheritForkedTurns(convId, sourceId, forkEntryId)
          })
          unsubEntry = ctx.host.onEvent('conversation.entry', (payload) => {
            const entry = asConversationEntryEvent(payload)
            if (!entry) return
            const rawEntry =
              isJsonObject(payload) && isJsonObject(payload['entry']) ? payload['entry'] : undefined
            if (entry.kind === 'pi.assistant' && rawEntry) {
              const rawId = rawEntry['id']
              const entryId =
                typeof rawId === 'string' && rawId.trim() !== ''
                  ? rawId.trim()
                  : typeof rawId === 'number' && Number.isFinite(rawId)
                    ? String(rawId)
                    : undefined
              const model0 =
                Array.isArray(rawEntry['model']) && isJsonObject(rawEntry['model'][0])
                  ? rawEntry['model'][0]
                  : undefined
              const responseId =
                typeof model0?.['responseId'] === 'string' && model0['responseId'].trim() !== ''
                  ? model0['responseId'].trim()
                  : undefined
              if (entryId !== undefined && responseId !== undefined) {
                providerHandle?.attachAssistantEntryId(entry.conversationId, responseId, entryId)
              }
            } else if (entry.kind === 'pi.reset') {
              providerHandle?.handleConversationReset(entry.conversationId)
            } else if (entry.kind === 'helmx.rewind') {
              const data = rawEntry && isJsonObject(rawEntry['data']) ? rawEntry['data'] : undefined
              const rawOmitted = Array.isArray(data?.['omittedEntryIds']) ? data['omittedEntryIds'] : []
              const omittedEntryIds = rawOmitted
                .filter((id): id is string | number => typeof id === 'string' || typeof id === 'number')
                .map((id) => String(id))
              providerHandle?.handleConversationRewind(entry.conversationId, omittedEntryIds)
            } else if (entry.kind === 'pi.compaction') {
              providerHandle?.invalidateConversationContextOccupancy(entry.conversationId, {
                clearSize: false,
              })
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
        async stop() {
          unsubUpsert?.()
          unsubUpsert = undefined
          unsubEntry?.()
          unsubEntry = undefined
          unsubDeleted?.()
          unsubDeleted = undefined
          await pool.stop()
          providerHandle?.resetDispatchedGuards()
          await writeQueue.drain()
          cachedAgents = undefined
        },
        liveTasks: () => pool.liveTasks(),
        nodeBusyReason: (nodeId) => pool.nodeBusyReason(nodeId),
      })

      // -----------------------------------------------------------------------
      // `onAgentSpawn` (`priority: 250` before `builtin:worktree` `priority: 200`):
      // - Resolves full effective model inheritance chain (`request.model` -> `Profile.model` ->
      //   parent model on fork -> global `defaultModel`, dereferencing `tier/*`);
      // - Enforces `429 acp_nested_capacity_risk` for synchronous nested same-agent spawns;
      // - Pre-fills missing `nodeId`/`cwd` from `agent.defaultNodeId` & same-node `agent.defaultCwd`
      //   (validating parent `Profile.restrictToCwd` via `resolveSpawnTarget`).
      // -----------------------------------------------------------------------

      ctx.hook.onAgentSpawn(
        async (request) => {
          const { profileId, concreteModelRef } = await resolveEffectiveSpawnModel(request)
          if (concreteModelRef === undefined) {
            return { action: 'continue' }
          }
          const parsedAcp = parseAcpCanonicalModelRef(concreteModelRef)
          if (!parsedAcp) {
            return { action: 'continue' }
          }
          const agent = getAgent(parsedAcp.agentId)
          if (!agent) {
            return { action: 'continue' }
          }

          // Guard against same-agent synchronous nested pool self-starvation.
          // Background human subagent dispatches carry `meta['builtin:workflow'].runId` and do not block the parent turn.
          const parentConv = getConversationOrUndefined(ctx.host, request.parentConversationId)
          const workflowMeta = isJsonObject(request.meta?.[WORKFLOW_PLUGIN_ID])
            ? request.meta![WORKFLOW_PLUGIN_ID]
            : undefined
          const hasBackgroundRunId =
            typeof workflowMeta?.['runId'] === 'string' && workflowMeta['runId'].trim() !== ''
          const isNonBlockingHumanBackground =
            parentConv?.ownedBy === 'human' && hasBackgroundRunId
          if (!isNonBlockingHumanBackground) {
            pool.assertNestedSpawnCapacity(agent, request.parentConversationId)
          }

          if (request.resume !== undefined || request.reattach !== undefined) {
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
            profileId,
            requestNodeId: target.nodeId,
            ...(target.cwd !== undefined ? { requestCwd: target.cwd } : {}),
            ...(request.fork === true ? { fork: true } : {}),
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

      // -----------------------------------------------------------------------
      // `before_turn`: when a non-`acp/*` LLM runs and archived ACP turns have not been handed over yet,
      // inject a concise <= 2 KiB read-only workspace summary; zero injection otherwise. The hand-over is
      // recorded on the archived turns before the summary leaves, so no later run can receive them twice,
      // however soon it starts. The receiving run keeps the summary on each of its model requests
      // (`completionSeq` only advances when a run settles), also across a Hub restart or plugin reload.
      // Known limit: a run that fails before its model request goes out still counts as handed over.
      // -----------------------------------------------------------------------

      ctx.hook.onBeforeTurn(
        async (turn) => {
          const withoutHandoff = turn.sections.filter((sec) => sec.id !== ACP_WORKSPACE_HANDOFF_SECTION_ID)
          const hadHandoff = withoutHandoff.length !== turn.sections.length

          if (await isAcpModelRef(turn.conversation.model)) {
            return hadHandoff
              ? { action: 'transform', value: { ...turn, sections: withoutHandoff } }
              : { action: 'continue' }
          }

          const summary = providerHandle?.buildBeforeTurnHandoffSection(turn.conversation.id, turn.conversation)
          if (summary === undefined) {
            return hadHandoff
              ? { action: 'transform', value: { ...turn, sections: withoutHandoff } }
              : { action: 'continue' }
          }

          return {
            action: 'transform',
            value: {
              ...turn,
              sections: [...withoutHandoff, { id: ACP_WORKSPACE_HANDOFF_SECTION_ID, text: summary }],
            },
          }
        },
        { priority: -100 },
      )

      // -----------------------------------------------------------------------
      // Model MCP Readiness Capability (`helmx.model-mcp-readiness`)
      // -----------------------------------------------------------------------

      ctx.provide<ModelMcpReadinessCapability>(MODEL_MCP_READINESS_CAPABILITY_ID, {
        assertConversationMcpReady: async ({ modelRef, nodeId }) => {
          const concrete = await resolveConcreteModelRef(modelRef)
          if (concrete === undefined) return
          const parsed = parseAcpCanonicalModelRef(concrete)
          if (!parsed) return
          const agent = getAgent(parsed.agentId)
          if (!agent) {
            throw new HelmxError(
              'acp_agent_not_found',
              `ACP agent '${parsed.agentId}' is not configured`,
              404,
              { agentId: parsed.agentId },
            )
          }
          if (!agent.enabled) {
            throw new HelmxError(
              'acp_agent_disabled',
              `ACP agent '${parsed.agentId}' is disabled`,
              409,
              { agentId: parsed.agentId },
            )
          }
          if (agent.lastProbe?.supportsMcpHttp === false) {
            throw new HelmxError(
              'acp_mcp_http_unsupported',
              `ACP agent '${agent.id}' does not support Streamable HTTP MCP required for blackboard collaboration`,
              409,
              { agentId: agent.id },
            )
          }
          if (resolveOptionalHubUrlForNode(ctx, nodeId) === undefined) {
            throw new HelmxError(
              'acp_remote_hub_url_missing',
              `Remote compute node '${nodeId}' has no reachable Hub URL reported; cannot mount /api/mcp for ACP agent '${agent.id}'`,
              409,
              { agentId: agent.id, nodeId },
            )
          }
        },
      })

      ctx.provide<IdlePathReleaseCapability>(IDLE_PATH_RELEASE_CAPABILITY_ID, {
        releaseIdleHolders: async ({ nodeId, path: dirPath, conversationId }) => {
          await pool.releaseIdleHoldersForPath(nodeId, dirPath, conversationId)
        },
      })

      // -----------------------------------------------------------------------
      // 5 Public `ctx.action` Endpoints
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
          const rawResult = await pool.probe(input, actionCtx.signal)
          const result: AcpProbeOutput = {
            ...rawResult,
            availableModels: sanitizeModelOptions(rawResult.availableModels),
          }

          if (input.id) {
            const targetId = input.id.trim()
            await writeQueue.enqueue(async () => {
              const current = readAgents()
              const idx = current.findIndex((a) => a.id === targetId)
              if (idx === -1) return
              const existingAgent = current[idx]!
              const probedById = new Map(result.availableModels.map((m) => [m.id, m]))
              const refreshedSelectedModels =
                existingAgent.selectedModels.length > 0
                  ? sanitizeModelOptions(
                      existingAgent.selectedModels.map((selected) => probedById.get(selected.id) ?? selected),
                    )
                  : existingAgent.selectedModels
              const activeDefaultModel =
                existingAgent.defaultModelId !== undefined
                  ? refreshedSelectedModels.find((m) => m.id === existingAgent.defaultModelId)
                  : refreshedSelectedModels[0]
              const supportedForDefault = activeDefaultModel?.supportedThinkingValues
              const keepDefaultThinking =
                existingAgent.defaultThinkingLevel !== undefined &&
                (refreshedSelectedModels.length === 0 ||
                  (supportedForDefault !== undefined &&
                    supportedForDefault.some(
                      (v) => v.toLowerCase() === existingAgent.defaultThinkingLevel!.toLowerCase(),
                    )))
              const updatedAgent: AcpAgentConfig = {
                ...existingAgent,
                selectedModels: refreshedSelectedModels,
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
              if (!keepDefaultThinking) {
                delete updatedAgent.defaultThinkingLevel
              }
              const updated = [...current]
              updated[idx] = updatedAgent
              await persistAgents(updated)
              await refreshAcpModelCatalog()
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
          writeQueue.enqueue(async () => {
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
            const activeDefaultModel =
              defaultModelId !== undefined
                ? selectedModels.find((m) => m.id === defaultModelId)
                : selectedModels[0]
            const activeSupportsThinking =
              activeDefaultModel?.supportedThinkingValues !== undefined &&
              activeDefaultModel.supportedThinkingValues.length > 0
            const defaultThinkingLevel =
              input.defaultThinkingLevel !== undefined &&
              input.defaultThinkingLevel.trim() !== '' &&
              (selectedModels.length === 0 || activeSupportsThinking)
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

            if (existing && pool.hasActiveExecutionsForAgent(id)) {
              throw new HelmxError(
                'acp_agent_busy',
                `ACP agent '${id}' currently has active executions; wait for them to finish before modifying configuration`,
                409,
                { id },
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
              enabled: input.enabled !== false,
              defaultNodeId,
              ...(defaultCwd !== undefined ? { defaultCwd } : {}),
              command,
              args: input.args ?? [],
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

            await refreshAcpModelCatalog()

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
          writeQueue.enqueue(async () => {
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
            await refreshAcpModelCatalog()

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
        id: 'acp-composer-status',
        target: COMPOSER_STATUS_SLOT,
        order: 6,
        client: { module: 'composer-status.tsx', export: 'AcpComposerStatus' },
      })

      ctx.ui.slot({
        id: 'acp-provider-detail-section',
        target: MODEL_PROVIDER_DETAIL_SECTION_SLOT,
        order: 20,
        client: { module: 'provider-detail-section.tsx', export: 'AcpProviderDetailSection' },
      })
    },
  }
}
