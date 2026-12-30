/**
 * `builtin:acp`: External ACP coding-agent catalog & first-class runtime model plugin (`executionMode: 'agent_turn'`).
 */
import {
  COMPOSER_STATUS_SLOT,
  HelmxError,
  MODEL_PROVIDER_DETAIL_SECTION_SLOT,
  SCHEMA_PRIMITIVES,
  isJsonObject,
  parseModelTierRef,
  type AgentSpawnRequest,
  type PluginActionSpec,
  type Schema,
  type ModelCatalog,
  type PluginDefinition,
} from '@helmx/protocol'
import { loadManagedSkillAsset, resolvePluginClientAssets } from './asset-paths.js'
import { asConversationEntryEvent, asDeletedConversationId, createSerialQueue, getConversationOrUndefined } from './shared-helpers.js'
import * as C from './acp/contracts.js'
import { canAccess } from './resource-access.js'
import { agentResource, assertAgent, assertNode, canReadAgent, canReadBinding, guardExecution, parkResource, probeResource } from './acp/access.js'
import { isAgentConfigDirtyForPool } from './acp/dialects.js'
import { resolveOptionalHubUrlForNode } from './acp/mcp-config.js'
import { AcpProcessPool } from './acp/pool.js'
import { createAcpProvider } from './acp/provider.js'
import {
  ACP_RUNTIME_DOC,
  ACP_SESSION_DOC,
  ACP_TURNS_DOC,
  type AcpConversationBinding,
  type AcpSessionRuntimeDoc,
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
  ACP_SCREEN_ID,
  ACP_SKILL_ID,
  ACP_STATUS_DOC,
  ACP_WORKSPACE_HANDOFF_SECTION_ID,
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
export {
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
export { MODEL_MCP_READINESS_CAPABILITY_ID, type ModelMcpReadinessCapability }

export interface CreateAcpPluginOptions {
  cancelDrainMs?: number
  idleSweepIntervalMs?: number
  probeTimeoutMs?: number
}

const ACP_SEARCH_KEYWORDS = ['acp', 'external', 'agent', 'agy', 'codex', 'claude', '外部代理']
const REFRESH_IGNORABLE_CODES = new Set(['unsupported', 'not_supported', 'runtime_provider_unsupported', 'model_provider_not_found'])

export function createAcpPlugin(options?: CreateAcpPluginOptions): PluginDefinition {
  return {
    id: C.ACP_PLUGIN_ID,
    name: { en: 'External ACP Agents', 'zh-CN': '外部 ACP 代理' },
    description: {
      en: 'Explicit opt-in catalog and first-class runtime model provider for external ACP coding agents (Claude Code, Codex, Antigravity, or any standard ACP CLI) across main chats, tiers, subagents, workflows, and Swarm.',
      'zh-CN': '显式配置的外部 ACP 编码代理目录与一等模型运行时驱动（支持 Claude Code / Codex / Antigravity 及任意标准 ACP CLI），贯通主对话、模型档位、subagent、工作流与 Swarm 协作。',
    },
    icon: 'cpu',
    version: '0.1.0',
    ...resolvePluginClientAssets(C.ACP_PLUGIN_ID, 'acp', 'acp_plugin_client_missing'),
    definePlugin(ctx) {
      const projectConfig = (agent: C.AcpAgentConfig): C.AcpAgentConfig => {
        const { lastProbe, ...config } = agent
        return lastProbe && !canAccess(() => assertNode(ctx.host, lastProbe.nodeId, 'read')) ? config : agent
      }
      const readable = (agent: C.AcpAgentConfig) => canReadAgent(ctx.host, agent)
      const visibleBinding = (binding: { agentId: string; nodeId: string }) => canReadBinding(ctx.host, binding)
      const readableSession = (id?: number) => id !== undefined && canAccess(() => ctx.host.guardConversationAccess(id, 'read'))
      const agentsDoc = ctx.doc<C.AcpAgentsDoc>(C.ACP_AGENTS_DOC, { version: 1, agents: [] }, {
        public: true, durable: true,
        project: value => ({ version: 1, agents: value.agents.filter(readable).map(projectConfig) }),
      })
      const statusDoc = ctx.doc<C.AcpStatusDoc>(C.ACP_STATUS_DOC, { byAgent: {} }, {
        public: true, durable: false,
        project: ({ byAgent }): C.AcpStatusDoc => ({ byAgent: Object.fromEntries(readAgents()
          .filter(agent => Object.hasOwn(byAgent, agent.id) && readable(agent))
          .map(agent => [agent.id, pool.visibleCounts(agent.id)])) }),
      })
      const sessionDoc = ctx.sessionDoc<AcpConversationBinding | null>(ACP_SESSION_DOC, null, { public: false, durable: true })
      const turnsDoc = ctx.sessionDoc<AcpTurnsSessionDoc | null>(ACP_TURNS_DOC, null, {
        public: true, durable: true, project: (value, id) => value && readableSession(id) ? {
          turns: value.turns.filter(visibleBinding),
          ...(value.lastBinding && visibleBinding(value.lastBinding) ? { lastBinding: value.lastBinding } : {}),
        } : null,
      })
      const runtimeDoc = ctx.sessionDoc<AcpSessionRuntimeDoc | null>(ACP_RUNTIME_DOC, null, {
        public: true, durable: false, project: (value, id) => value && readableSession(id) && visibleBinding(value)
          ? { ...value, activeTurn: value.activeTurn && visibleBinding(value.activeTurn) ? value.activeTurn : null } : null,
      })

      const writeQueue = createSerialQueue()
      let cachedAgents: C.AcpAgentConfig[] | undefined
      const unsubs: Array<() => void> = []

      const readAgents = (): C.AcpAgentConfig[] => (cachedAgents ??= C.sanitizeAgentsDoc(agentsDoc.get()).agents)
      const getAgent = (id: string): C.AcpAgentConfig | undefined => readAgents().find((a) => a.id === id)

      const persistAgents = async (agents: C.AcpAgentConfig[]): Promise<C.AcpAgentConfig[]> => {
        const sanitized = C.sanitizeAgentsDoc({ version: 1, agents })
        agentsDoc.set(sanitized)
        // Keep the identity pinned by concurrent probes/launches of untouched agents.
        const unchanged = new Map(cachedAgents?.filter(agent => agents.includes(agent)).map(agent => [agent.id, agent]))
        cachedAgents = sanitized.agents.map(agent => unchanged.get(agent.id) ?? agent)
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
        onSlotClosed: (slot): void => docs.handleSlotClosed(slot),
        ...(options?.cancelDrainMs !== undefined ? { cancelDrainMs: options.cancelDrainMs } : {}),
        ...(options?.idleSweepIntervalMs !== undefined ? { idleSweepIntervalMs: options.idleSweepIntervalMs } : {}),
        ...(options?.probeTimeoutMs !== undefined ? { probeTimeoutMs: options.probeTimeoutMs } : {}),
      })

      const { provider, docs, syncModels, resetDispatchedGuards } = createAcpProvider({
        ctx,
        pool,
        getAgents: readAgents,
        getAgent,
        sessionDoc,
        turnsDoc,
        runtimeDoc,
      })

      ctx.provider(provider, {
        executionMode: 'agent_turn',
        disableAutoCompaction: true,
        statelessCompletionErrorCode: 'acp_stateless_completion_unsupported',
        turnTrace: { liveDoc: ACP_RUNTIME_DOC, archiveDoc: ACP_TURNS_DOC },
      })

      const refreshAcpModelCatalog = async (): Promise<void> => {
        syncModels()
        if (typeof ctx.host.refreshModels !== 'function') return
        try {
          await ctx.host.refreshModels({ providers: [C.ACP_PROVIDER_ID], allowNetwork: false, force: true })
        } catch (err) {
          if (err instanceof HelmxError && REFRESH_IGNORABLE_CODES.has(err.code)) return
          throw err
        }
      }

      const toSummary = (agent: C.AcpAgentConfig): C.AcpAgentSummary => {
        assertAgent(ctx.host, agent.id, 'read')
        assertNode(ctx.host, agent.defaultNodeId, 'read')
        const counts = pool.visibleCounts(agent.id)
        return { ...projectConfig(agent), activeExecutions: counts.active, warmIdleProcesses: counts.idle }
      }

      const loadCatalogSafe = async (): Promise<ModelCatalog | undefined> => {
        if (typeof ctx.host.listModels !== 'function') return undefined
        try {
          return await ctx.host.listModels()
        } catch {
          return undefined
        }
      }

      const resolveConcreteModelRef = async (rawRef: string | undefined, existingCatalog?: ModelCatalog): Promise<string | undefined> => {
        const trimmed = rawRef?.trim()
        if (!trimmed) return undefined
        const tierId = parseModelTierRef(trimmed)
        if (tierId === undefined) return trimmed
        const cat = existingCatalog ?? (await loadCatalogSafe())
        const model = cat?.modelTiers?.find((t) => t.id === tierId)?.model?.trim()
        return model || undefined
      }

      const resolveEffectiveSpawnModel = async (request: AgentSpawnRequest): Promise<{ profileId: string; concreteModelRef?: string }> => {
        const parentConv = getConversationOrUndefined(ctx.host, request.parentConversationId)
        const profileId = request.agentType?.trim() || (request.fork === true && parentConv?.profileId ? parentConv.profileId : 'assistant')
        const forkSameProfile = request.fork === true && profileId === parentConv?.profileId

        let profileModel: string | undefined
        if (typeof ctx.host.profiles?.get === 'function') {
          try {
            profileModel = (await ctx.host.profiles.get(profileId))?.model?.trim() || undefined
          } catch {}
        }

        const rawExplicit = request.model?.trim() || undefined
        const rawParent = parentConv?.model?.trim() || undefined
        let winningRaw =
          request.fork === true
            ? (rawExplicit ?? (forkSameProfile ? (rawParent ?? profileModel) : (profileModel ?? rawParent)))
            : (rawExplicit ?? profileModel)

        let catalog: ModelCatalog | undefined
        if (!winningRaw) {
          catalog = await loadCatalogSafe()
          winningRaw = catalog?.defaultModel?.trim() || undefined
        }
        const concreteModelRef = await resolveConcreteModelRef(winningRaw, catalog)
        return { profileId, ...(concreteModelRef !== undefined ? { concreteModelRef } : {}) }
      }

      ctx.service({
        id: 'acp-pool',
        prepare() {
          cachedAgents = C.sanitizeAgentsDoc(agentsDoc.get()).agents
          syncModels()
        },
        async start() {
          const rawAgentsDoc = agentsDoc.get()
          const sanitizedDoc = C.sanitizeAgentsDoc(rawAgentsDoc)
          cachedAgents = sanitizedDoc.agents
          if (JSON.stringify(rawAgentsDoc) !== JSON.stringify(sanitizedDoc)) await persistAgents(sanitizedDoc.agents)
          syncModels()
          await pool.start()

          unsubs.push(
            ctx.host.onEvent('conversation.deleted', async (payload) => {
              const convId = asDeletedConversationId(payload)
              if (convId !== undefined) {
                docs.forgetConversation(convId)
                await pool.handleConversationDeleted(convId)
              }
            }),
            ctx.host.onEvent('conversation.upsert', async (payload) => {
              if (!isJsonObject(payload) || payload['type'] !== 'conversation.upsert') return
              const conv = isJsonObject(payload['conversation']) ? payload['conversation'] : undefined
              const convId = conv?.['id']
              if (!conv || typeof convId !== 'number' || !Number.isSafeInteger(convId) || convId < 1) return

              const existingSlot = pool.getConversationSlot(convId)
              if (existingSlot?.status === 'idle') {
                const tags = Array.isArray(conv['tags']) ? conv['tags'].filter((t): t is string => typeof t === 'string') : []
                const archivedWorker = tags.includes('swarm-worker-archived') && !tags.includes('swarm-worker')
                if (archivedWorker || (existingSlot.hadExtraMcpActions === true && !pool.hasExtraMcpActionsForConversation(convId))) {
                  pool.parkConversationIfIdle(convId)
                }
              }

              if (typeof conv['completionSeq'] === 'number' && conv['completionSeq'] > 0) return
              const forkedFrom = isJsonObject(conv['forkedFrom']) ? conv['forkedFrom'] : undefined
              const sourceId = forkedFrom?.['conversationId']
              if (!forkedFrom || typeof sourceId !== 'number' || !Number.isSafeInteger(sourceId) || sourceId < 1) return
              const rawEntryId = forkedFrom['entryId']
              await docs.inheritForkedTurns(convId, sourceId, typeof rawEntryId === 'number' && Number.isFinite(rawEntryId) ? rawEntryId : undefined)
            }),
            ctx.host.onEvent('conversation.entry', (payload) => {
              const entry = asConversationEntryEvent(payload)
              if (!entry) return
              const rawEntry = isJsonObject(payload) && isJsonObject(payload['entry']) ? payload['entry'] : undefined
              if (entry.kind === 'pi.assistant' && rawEntry) {
                const model0 = Array.isArray(rawEntry['model']) && isJsonObject(rawEntry['model'][0]) ? rawEntry['model'][0] : undefined
                const responseId = typeof model0?.['responseId'] === 'string' ? model0['responseId'].trim() : ''
                if (responseId) docs.attachAssistantEntryId(entry.conversationId, responseId, entry.entryId)
              } else if (entry.kind === 'pi.reset') {
                docs.handleConversationReset(entry.conversationId)
              } else if (entry.kind === 'helmx.rewind') {
                const data = rawEntry && isJsonObject(rawEntry['data']) ? rawEntry['data'] : undefined
                const omitted = Array.isArray(data?.['omittedEntryIds'])
                  ? data['omittedEntryIds'].filter((id): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0)
                  : []
                docs.handleConversationRewind(entry.conversationId, omitted)
              } else if (entry.kind === 'pi.compaction') {
                docs.invalidateProjection(entry.conversationId, false)
              }
            }),
          )

          await ctx.host.skills.ensureSkill(
            loadManagedSkillAsset({ pluginId: C.ACP_PLUGIN_ID, skillId: C.ACP_SKILL_ID, relativeDir: 'acp/skill', missingErrorCode: 'acp_skill_missing' }),
          )
        },
        async stop() {
          for (const unsub of unsubs.splice(0)) unsub()
          await pool.stop()
          resetDispatchedGuards()
          await writeQueue.drain()
          cachedAgents = undefined
        },
        liveTasks: () => pool.liveTasks(),
        nodeBusyReason: (nodeId) => pool.nodeBusyReason(nodeId),
      })

      ctx.hook.onAgentSpawn(
        async (request) => {
          const { profileId, concreteModelRef } = await resolveEffectiveSpawnModel(request)
          const parsedAcp = concreteModelRef ? C.parseAcpCanonicalModelRef(concreteModelRef) : undefined
          const agent = parsedAcp ? getAgent(parsedAcp.agentId) : undefined
          if (!agent) return { action: 'continue' }

          const parentConv = getConversationOrUndefined(ctx.host, request.parentConversationId)
          const target = C.resolveAcpRequestedTarget(agent, { nodeId: request.nodeId, cwd: request.cwd })
          const check = guardExecution(ctx.host, request.parentConversationId, agent.id, target.nodeId)
          check()
          const workflowMeta = isJsonObject(request.meta?.[WORKFLOW_PLUGIN_ID]) ? request.meta![WORKFLOW_PLUGIN_ID] : undefined
          const hasBackgroundRunId = typeof workflowMeta?.['runId'] === 'string' && workflowMeta['runId'].trim() !== ''
          if (!(parentConv?.ownedBy === 'human' && hasBackgroundRunId)) {
            pool.assertNestedSpawnCapacity(agent, request.parentConversationId)
          }
          if (request.resume !== undefined || request.reattach !== undefined) return { action: 'continue' }

          if ((request.nodeId !== undefined || target.nodeId === undefined) && (request.cwd !== undefined || target.cwd === undefined)) {
            return { action: 'continue' }
          }

          await ctx.host.resolveSpawnTarget({
            parentConversationId: request.parentConversationId,
            profileId,
            requestNodeId: target.nodeId,
            ...(target.cwd !== undefined ? { requestCwd: target.cwd } : {}),
            ...(request.fork === true ? { fork: true } : {}),
          })
          check()
          return {
            action: 'transform',
            value: { ...request, nodeId: target.nodeId, ...(target.cwd !== undefined ? { cwd: target.cwd } : {}) },
          }
        },
        { priority: 250 },
      )

      ctx.hook.onBeforeTurn(
        async (turn) => {
          const withoutHandoff = turn.sections.filter((sec) => sec.id !== C.ACP_WORKSPACE_HANDOFF_SECTION_ID)
          const hadHandoff = withoutHandoff.length !== turn.sections.length
          const model = await resolveConcreteModelRef(turn.conversation.model)
          const summary = model && C.parseAcpCanonicalModelRef(model)
            ? undefined
            : docs.buildBeforeTurnHandoffSection(turn.conversation.id, turn.conversation)
          if (summary === undefined) {
            return hadHandoff ? { action: 'transform', value: { ...turn, sections: withoutHandoff } } : { action: 'continue' }
          }
          return {
            action: 'transform',
            value: { ...turn, sections: [...withoutHandoff, { id: C.ACP_WORKSPACE_HANDOFF_SECTION_ID, text: summary }] },
          }
        },
        { priority: -100 },
      )

      ctx.provide<ModelMcpReadinessCapability>(MODEL_MCP_READINESS_CAPABILITY_ID, {
        assertConversationMcpReady: async ({ modelRef, nodeId }) => {
          const concrete = await resolveConcreteModelRef(modelRef)
          const parsed = concrete ? C.parseAcpCanonicalModelRef(concrete) : undefined
          if (!parsed) return
          assertAgent(ctx.host, parsed.agentId, 'run')
          assertNode(ctx.host, nodeId, 'run')
          const agent = getAgent(parsed.agentId)
          if (!agent) throw new HelmxError('acp_agent_not_found', `ACP agent '${parsed.agentId}' is not configured`, 404, { agentId: parsed.agentId })
          if (!agent.enabled) throw new HelmxError('acp_agent_disabled', `ACP agent '${parsed.agentId}' is disabled`, 409, { agentId: parsed.agentId })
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

      const register = <I, O>(
        id: string, idempotent: boolean, description: string,
        inputSchema: Schema<I>, outputSchema: Schema<O>,
        handler: PluginActionSpec<NoInfer<I>, NoInfer<O>>['handler'],
        resource?: PluginActionSpec<NoInfer<I>, NoInfer<O>>['resource'],
      ) => ctx.action<I, O>({ id, description, exposeToPrompt: false, idempotent, readOnly: idempotent, inputSchema, outputSchema, handler, resource })

      const deleteAgentSecrets = async (id: string, keys: readonly string[], checkAccess: () => void) => {
        for (const key of keys) {
          checkAccess()
          const storeKey = C.secretEnvKey(id, key)
          await ctx.host.secrets.delete(storeKey)
          pool.releaseSecretRedaction(storeKey)
        }
      }

      register(
        'list', true, 'List configured ACP agents and pool counts',
        SCHEMA_PRIMITIVES.emptyObject, C.ACP_LIST_OUTPUT_SCHEMA,
        () => {
          const agents = readAgents().filter(readable).map(toSummary)
          return {
            agents,
            activeExecutions: agents.reduce((sum, agent) => sum + agent.activeExecutions, 0),
            warmIdleProcesses: agents.reduce((sum, agent) => sum + agent.warmIdleProcesses, 0),
          }
        },
      )

      register(
        'probe', false, 'Probe an ACP CLI on a node for version, capabilities, and models',
        C.ACP_PROBE_INPUT_SCHEMA, C.ACP_PROBE_OUTPUT_SCHEMA,
        async (input, actionCtx) => {
          if (input.env) C.assertValidEnvRecord(input.env, 'env')
          if (input.secretEnv) C.assertValidEnvRecord(input.secretEnv, 'secretEnv')
          const id = input.id === undefined ? undefined : C.assertValidAgentId(input.id)
          const source = id ? getAgent(id) : undefined
          const caller = ctx.host.captureDelegation().conversationId
          const checkCaller = caller === undefined ? undefined : ctx.host.guardConversationAccess(caller, 'run')
          const nodeId = C.assertValidNodeIdOrDefault(input.nodeId ?? source?.defaultNodeId)
          const checkAccess = () => {
            checkCaller?.()
            ctx.host.assertResourceAccess(probeResource.resolve(input, actionCtx), 'manage')
            if (source) assertNode(ctx.host, source.defaultNodeId, 'run')
            assertNode(ctx.host, nodeId, 'run')
            if (id && getAgent(id) !== source) throw new HelmxError('resource_changed', 'ACP configuration changed during probe', 409)
          }
          const rawResult = await pool.probe({ ...input, id, nodeId }, checkAccess, actionCtx.signal)
          checkAccess()
          const result: C.AcpProbeOutput = { ...rawResult, availableModels: C.sanitizeModelOptions(rawResult.availableModels) }

          if (source) {
            await writeQueue.enqueue(async () => {
              checkAccess()
              const current = readAgents()
              const existingAgent = source
              const probedById = new Map(result.availableModels.map((m) => [m.id, m]))
              const refreshedSelected = C.sanitizeModelOptions(existingAgent.selectedModels.map((s) => probedById.get(s.id) ?? s))
              const activeDefault = existingAgent.defaultModelId
                ? refreshedSelected.find((m) => m.id === existingAgent.defaultModelId)
                : refreshedSelected[0]
              const keepDefaultThinking =
                existingAgent.defaultThinkingLevel !== undefined &&
                (refreshedSelected.length === 0 ||
                  Boolean(activeDefault?.supportedThinkingValues?.some((v) => v.toLowerCase() === existingAgent.defaultThinkingLevel!.toLowerCase())))
              const { diagnostics: _diagnostics, ...snapshot } = result
              const updatedAgent: C.AcpAgentConfig = {
                ...existingAgent,
                selectedModels: refreshedSelected,
                lastProbe: { at: Date.now(), ...snapshot },
              }
              if (!keepDefaultThinking) delete updatedAgent.defaultThinkingLevel
              await persistAgents(current.map(a => a === source ? updatedAgent : a))
              pool.publishStatus()
              await refreshAcpModelCatalog()
            })
          }
          checkCaller?.()
          assertNode(ctx.host, nodeId, 'read')
          return result
        }, probeResource,
      )

      register(
        'save', false, 'Create or update an ACP agent config and model whitelist',
        C.ACP_SAVE_INPUT_SCHEMA, C.ACP_SAVE_OUTPUT_SCHEMA,
        (input) =>
          writeQueue.enqueue(async () => {
            const id = C.assertValidAgentId(input.id)
            const name = input.name.trim()
            if (!name) throw new HelmxError('validation_error', 'Agent name must not be empty', 400)
            const command = input.command.trim()
            if (!command) throw new HelmxError('validation_error', 'Agent command must not be empty', 400)
            const defaultNodeId = C.assertValidNodeIdOrDefault(input.defaultNodeId)
            const defaultCwd = C.assertValidOptionalCwd(input.defaultCwd, 'defaultCwd')
            const env = C.assertValidEnvRecord(input.env, 'env')
            const selectedModels = C.sanitizeModelOptions(input.selectedModels)
            const defaultModelId = input.defaultModelId?.trim() || undefined
            if (defaultModelId && !selectedModels.some((m) => m.id === defaultModelId)) {
              throw new HelmxError('validation_error', `defaultModelId '${defaultModelId}' must be present in selectedModels`, 400, { defaultModelId })
            }
            const activeDefault = defaultModelId ? selectedModels.find((m) => m.id === defaultModelId) : selectedModels[0]
            const defaultThinkingLevel =
              input.defaultThinkingLevel?.trim() && (selectedModels.length === 0 || Boolean(activeDefault?.supportedThinkingValues?.length))
                ? input.defaultThinkingLevel.trim()
                : undefined

            if (input.secretEnv) {
              for (const [k, v] of Object.entries(input.secretEnv)) C.assertValidEnvRecord({ [k]: v ?? '' }, 'secretEnv')
            }

            const prevAgents = readAgents()
            const existingIdx = prevAgents.findIndex((a) => a.id === id)
            const existing = existingIdx === -1 ? undefined : prevAgents[existingIdx]
            const checkAccess = () => {
              assertAgent(ctx.host, id, 'manage')
              assertNode(ctx.host, defaultNodeId, 'run')
              if (existing) assertNode(ctx.host, existing.defaultNodeId, 'run')
            }
            checkAccess()
            if (!existing && prevAgents.length >= C.ACP_MAX_AGENTS) {
              throw new HelmxError('validation_error', `At most ${C.ACP_MAX_AGENTS} ACP agents are allowed`, 400, { maxAgents: C.ACP_MAX_AGENTS })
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
            const secretsToSet: Array<{ varName: string; value: string }> = []
            const secretsToDelete: string[] = []
            for (const [varName, rawVal] of Object.entries(input.secretEnv ?? {})) {
              if (rawVal === null) {
                if (secretEnvKeysSet.delete(varName)) secretsToDelete.push(varName)
              } else if (rawVal.length > 0) {
                secretEnvKeysSet.add(varName)
                secretsToSet.push({ varName, value: rawVal })
              }
            }

            const nextAgent: C.AcpAgentConfig = {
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
              idleTimeoutSec: input.idleTimeoutSec ?? C.ACP_DEFAULT_IDLE_TIMEOUT_SEC,
              maxConcurrentSessions: input.maxConcurrentSessions ?? C.ACP_DEFAULT_MAX_CONCURRENT_SESSIONS,
              selectedModels,
              ...(defaultModelId !== undefined ? { defaultModelId } : {}),
              ...(defaultThinkingLevel !== undefined ? { defaultThinkingLevel } : {}),
              ...(existing?.lastProbe !== undefined ? { lastProbe: existing.lastProbe } : {}),
            }

            const secretChanged = secretsToDelete.length + secretsToSet.length > 0
            const dirtyForPool = existing ? isAgentConfigDirtyForPool(existing, nextAgent, secretChanged) : false
            if (dirtyForPool) pool.assertParkAccess({ agentId: id })
            for (const { varName, value } of secretsToSet) {
              checkAccess()
              const storeKey = C.secretEnvKey(id, varName)
              await ctx.host.secrets.set(storeKey, value)
              pool.registerSecretRedaction(storeKey, value)
            }
            await deleteAgentSecrets(id, secretsToDelete, checkAccess)

            checkAccess()
            const persistedList = await persistAgents(
              existingIdx === -1 ? [...prevAgents, nextAgent] : prevAgents.map((a, idx) => (idx === existingIdx ? nextAgent : a)),
            )
            const saved = persistedList.find((a) => a.id === id) ?? nextAgent
            const parkedProcesses = dirtyForPool ? pool.park({ agentId: id }).parkedProcesses : (pool.publishStatus(), 0)
            await refreshAcpModelCatalog()
            return { agent: toSummary(saved), parkedProcesses }
          }), agentResource,
      )

      register(
        'remove', false, 'Remove an ACP agent config, park idle processes, and delete secrets',
        C.ACP_REMOVE_INPUT_SCHEMA, C.ACP_REMOVE_OUTPUT_SCHEMA,
        (input) =>
          writeQueue.enqueue(async () => {
            const id = C.assertValidAgentId(input.id)
            assertAgent(ctx.host, id, 'manage')
            const prevAgents = readAgents()
            const existing = prevAgents.find((a) => a.id === id)
            if (!existing) throw new HelmxError('not_found', `ACP agent '${id}' not found`, 404, { id })
            const checkAccess = () => {
              assertAgent(ctx.host, id, 'manage')
              assertNode(ctx.host, existing.defaultNodeId, 'run')
            }
            checkAccess()
            if (pool.hasActiveExecutionsForAgent(id)) {
              throw new HelmxError('acp_agent_busy', `ACP agent '${id}' has active executions in flight; wait or abort before removing`, 409, { id })
            }
            const { parkedProcesses } = pool.park({ agentId: id })
            await deleteAgentSecrets(id, existing.secretEnvKeys, checkAccess)
            checkAccess()
            await persistAgents(prevAgents.filter((a) => a.id !== id))
            pool.publishStatus()
            await refreshAcpModelCatalog()
            return { removed: true as const, id, parkedProcesses }
          }), agentResource,
      )

      register(
        'park', false, 'Close warm idle ACP processes (optional agentId/nodeId filter)',
        C.ACP_PARK_INPUT_SCHEMA, C.ACP_PARK_OUTPUT_SCHEMA,
        (input) => pool.park({
          agentId: input.agentId === undefined ? undefined : C.assertValidAgentId(input.agentId),
          nodeId: input.nodeId === undefined ? undefined : C.assertValidNodeIdOrDefault(input.nodeId),
        }), parkResource,
      )

      const label = { en: 'ACP Agents', 'zh-CN': 'ACP 代理' }
      ctx.ui.sidebarItem({ id: 'acp-agents', label, icon: 'cpu', target: `screen:${C.ACP_PLUGIN_ID}/${C.ACP_SCREEN_ID}`, order: 18 })
      ctx.ui.screen({
        id: C.ACP_SCREEN_ID,
        label,
        description: {
          en: 'Configure external ACP coding agents, probe real models, manage whitelists, and park warm idle processes.',
          'zh-CN': '配置外部 ACP 编码代理、探测目标节点真实模型与思考档位、管理模型白名单及回收空闲进程。',
        },
        keywords: ACP_SEARCH_KEYWORDS,
        icon: 'cpu',
        client: { module: 'screen.tsx', export: 'AcpAgentsScreen' },
      })
      ctx.ui.command({
        id: 'acp-create',
        title: { en: 'Add ACP Agent', 'zh-CN': '新建 ACP 代理' },
        description: {
          en: 'Open the drawer to configure and probe a new external ACP coding agent.',
          'zh-CN': '打开抽屉配置并探测一个新的外部 ACP 编码代理。',
        },
        icon: 'cpu',
        target: `screen:${C.ACP_PLUGIN_ID}/${C.ACP_SCREEN_ID}?create=1`,
        keywords: [...ACP_SEARCH_KEYWORDS, 'create', 'new', '新建'],
      })
      ctx.ui.slot({ id: 'acp-composer-status', target: COMPOSER_STATUS_SLOT, order: 6, client: { module: 'composer-status.tsx', export: 'AcpComposerStatus' } })
      ctx.ui.slot({ id: 'acp-provider-detail-section', target: MODEL_PROVIDER_DETAIL_SECTION_SLOT, order: 20, client: { module: 'provider-detail-section.tsx', export: 'AcpProviderDetailSection' } })
    },
  }
}
