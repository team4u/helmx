import { createKeyedMutex } from '@helmx/env-io'
import { hold, wakeAfter } from './task-lifetime.js'
import { createSwarmAdmission } from './swarm/admission.js'
/**
 * builtin:swarm — on-demand single-board multi-agent peer collaboration plugin.
 */
import {
  s,
  HELMX_CONTEXT_RESOLVER_CAPABILITY_ID, HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID, HelmxError,
  type ConversationSummary, type ExternalAgentContextCapability,
  type MaybePromise, type PluginContextResolver, type PluginDefinition,
} from '@helmx/protocol'
import { loadManagedSkillAsset, resolvePluginClientAssets } from './asset-paths.js'
import { asDeletedConversationId, getConversationOrUndefined, reportPluginError } from './shared-helpers.js'
import {
  CONVERSATION_ACTIVITY_CAPABILITY_ID, workIdentity, type ConversationActivityCapability, type ConversationExecution,
  CONVERSATION_DEPTH_CAPABILITY_ID, CONVERSATION_SPAWN_GUARD_CAPABILITY_ID, DISPATCH_TOOLS_CAPABILITY_ID, roleDispatchTools,
  EXTERNAL_MCP_EXTRA_ACTIONS_CAPABILITY_ID, PLANNING_ORCHESTRATION_TOOLS_CAPABILITY_ID, WORKFLOW_PLUGIN_ID, WORKTREE_PLUGIN_ID,
  type ConversationDepthCapability, type ConversationSpawnGuardCapability, type ExternalMcpExtraActionsCapability,
  type PlanningOrchestrationToolsCapability,
} from './contracts.js'
import {
  ACTIVE_SWARM_GROUP_SECTION_ID, BOARD_BADGES_DOC_NAME, BOARD_STATE_DOC_NAME, DEFAULT_SWARM_CONFIG, INDEX_DOC_NAME, SWARM_PLUGIN_ID, SWARM_SKILL_ID, SWARM_TOOL_NAMES,
  asConversationUpsertEvent, assertIndexDoc, coordinatorActiveSpawnError, isStatusActiveRun, memberRuntimeKeyOf, nativeRuntimeKey, resolveSwarmConfig,
  type BoardBadgesDoc, type BoardStateDoc, type CollabGroupRecord, type MemberRuntimeKey,
  type SwarmConfig, type SwarmCoordinator, type SwarmDocs, type SwarmIndexDoc, type WaitForWorkerSettledInput,
} from './swarm/contracts.js'
import { assertSwarmStateAvailable } from './swarm/recovery.js'
import { createCollabGroupRuntime } from './swarm/group-store.js'
import { registerSwarmActions } from './swarm/actions.js'
import { createSwarmDispatchGuard, isWorkerBusy } from './swarm/actions-group.js'
import { activeSwarmGroupExternalCoordinatorSection, activeSwarmGroupExternalWorkerSection, registerSwarmHooks } from './swarm/hooks.js'
import { registerSwarmUi } from './swarm/ui.js'
import { resolveSwarmMemberContextReference } from './swarm/context-reference.js'

const DEFAULT_ABORT_SETTLE_TIMEOUT_MS = 5_000
const SWARM_WORKER_EXTRA_MCP_ACTIONS = [
  `${SWARM_PLUGIN_ID}.board_read`, `${SWARM_PLUGIN_ID}.board_post`, `${SWARM_PLUGIN_ID}.board_status`, `${SWARM_PLUGIN_ID}.inspect_worker`,
] as const

export function createSwarmPlugin(): PluginDefinition {
  return {
    id: SWARM_PLUGIN_ID,
    name: { en: 'Swarm Peer Collaboration', 'zh-CN': 'Swarm 对等协同' },
    description: {
      en: 'On-demand multi-agent peer collaboration inside a conversation: dynamic author/verifier squads, worktree-isolated handoffs, event-driven stall recovery, and a per-conversation orchestration panel.',
      'zh-CN': '会话内按需多智能体对等协同：动态拆分执行与审阅小队、工作树隔离交接、事件驱动防掉棒自愈与按会话的编排面板。',
    },
    icon: 'network', version: '0.1.0',
    ...resolvePluginClientAssets(SWARM_PLUGIN_ID, 'swarm', 'swarm_plugin_client_missing'),
    definePlugin(ctx) {
      let lifecycle: 'inactive' | 'active' | 'stopped' = 'inactive'
      const isActive = () => lifecycle === 'active'
      const isShutdown = () => lifecycle === 'stopped'
      const dispatchQueue = createKeyedMutex()
      const admitDispatch = createSwarmAdmission({ count: 128, bytes: 1024 * 1024, groupCount: 24, groupBytes: 128 * 1024 })
      const liveTasks = new Map<string, number>()
      const settlingWorkers = new Map<MemberRuntimeKey, number>()
      const settledCompletionSeq = new Map<MemberRuntimeKey, number>()
      const settleWaiters = new Map<MemberRuntimeKey, Set<() => void>>()
      let upsertUnsub: (() => void) | undefined, deletedUnsub: (() => void) | undefined, reconcilePromise: Promise<void> | undefined

      const notifySettleWaiters = (memberKey?: MemberRuntimeKey): void => {
        if (memberKey !== undefined) {
          for (const wake of settleWaiters.get(memberKey) ?? []) wake()
        } else {
          for (const waiters of settleWaiters.values()) for (const wake of waiters) wake()
        }
      }

      const noteTurnSettled = (memberKey: MemberRuntimeKey, completionSeq: number): void => {
        const prev = settledCompletionSeq.get(memberKey)
        if (prev === undefined || completionSeq > prev) settledCompletionSeq.set(memberKey, completionSeq)
        notifySettleWaiters(memberKey)
      }

      async function track<T>(label: string, task: () => MaybePromise<T>): Promise<T> {
        if (isShutdown()) throw new HelmxError('plugin_disabled', `${SWARM_PLUGIN_ID} 已停用，拒绝后台任务 ${label}`, 409, { pluginId: SWARM_PLUGIN_ID })
        const release = hold(liveTasks, label)
        try { return await task() } finally { release() }
      }

      const reportError = (title: string, detail: unknown): void => { reportPluginError(ctx.host, { logTag: 'swarm', title, detail, log: false }) }
      const getConfig = (): SwarmConfig => resolveSwarmConfig(ctx.getConfig() as Record<string, unknown>)
      const docs: SwarmDocs = {
        index: ctx.doc<SwarmIndexDoc>(INDEX_DOC_NAME, { workers: [], groups: [] }, { public: true, durable: false }),
        boardBadges: ctx.doc<BoardBadgesDoc>(BOARD_BADGES_DOC_NAME, { byConversation: {} }, { public: true, durable: false }),
        boardState: ctx.sessionDoc<BoardStateDoc | null>(BOARD_STATE_DOC_NAME, null, { public: true, durable: false }),
      }
      const readIndex = (): SwarmIndexDoc => assertIndexDoc(docs.index.get())
      const writeIndex = (next: SwarmIndexDoc): SwarmIndexDoc => { assertIndexDoc(next); docs.index.set(next); return next }
      const readConversationOrUndefined = (id: number | undefined): ConversationSummary | undefined =>
        id === undefined ? undefined : getConversationOrUndefined(ctx.host, id)

      const dispatchGuard = createSwarmDispatchGuard()
      const groupsRuntime = createCollabGroupRuntime(ctx, () => coordinator, dispatchGuard.isDispatching)

      const isWorkerSettledFor = (input: WaitForWorkerSettledInput, requireActive: boolean): boolean => {
        if (requireActive && !isActive()) return true
        const member = groupsRuntime.getGroup(input.groupId)?.members.find((m) => m.name === input.memberName)
        if (!member) return true
        const summary = readConversationOrUndefined(member.conversationId)
        if (!summary) return true
        if (isWorkerBusy(coordinator, member, summary.status, input.groupId)) return false
        return input.minCompletionSeq === undefined || (settledCompletionSeq.get(input.memberKey) ?? -1) >= input.minCompletionSeq
      }

      const waitForWorkerSettled = async (input: WaitForWorkerSettledInput): Promise<boolean> => {
        const deadline = Date.now() + Math.max(0, input.timeoutMs ?? DEFAULT_ABORT_SETTLE_TIMEOUT_MS)
        while (!isWorkerSettledFor(input, true)) {
          const remaining = deadline - Date.now()
          if (input.signal?.aborted || remaining <= 0) break
          const inflightPromise = groupsRuntime.hasInflightWakeup(input.groupId, input.memberName)
            ? groupsRuntime.awaitInflightWakeup(input.groupId, input.memberName) : undefined
          const { memberKey, signal } = input
          const queue = settleWaiters.get(memberKey) ?? new Set<() => void>()
          const wait = wakeAfter(queue, remaining, { signal })
          settleWaiters.set(memberKey, queue)
          if (inflightPromise) void inflightPromise.then(wait.resolve, wait.resolve)
          await wait.promise
          if (!queue.size && settleWaiters.get(memberKey) === queue) settleWaiters.delete(memberKey)
        }
        return isWorkerSettledFor(input, false)
      }

      const activityDoc = 'execution-activity'
      const activity = ctx.doc(activityDoc, 0, { public: true, durable: false })
      const signatures = new Map<string, string>()
      function execution(group: CollabGroupRecord): ConversationExecution {
        const { id, title, coordinatorConversationId, members } = group
        const workers = members.filter(m => m.lifecycle === 'active')
        const busy = workers.some(m => isWorkerBusy(coordinator, m, undefined, id))
        return {
          ...workIdentity(group), childConversationIds: workers.map(m => m.conversationId),
          kind: 'swarm', id, title, status: busy ? 'running' : 'idle', target: `conversation:${coordinatorConversationId}`,
        }
      }
      // Membership, title and busy transitions can all leave the board badge unchanged.
      function syncActivity(groupId: string) {
        if (!isActive()) return
        try {
          const group = groupsRuntime.getGroup(groupId)
          const signature = group?.status === 'active' ? JSON.stringify(execution(group)) : undefined
          if (signatures.get(groupId) === signature) return
          activity.update(n => n + 1)
          if (signature === undefined) signatures.delete(groupId)
          else signatures.set(groupId, signature)
        } catch (err) { reportError(`同步协作组 ${groupId} 执行状态失败`, err) }
      }

      const coordinator: SwarmCoordinator = {
        isActive, isShutdown, getConfig, getDocs: () => docs,
        readIndex, writeIndex, readConversationOrUndefined, reportError,
        enqueueDispatch: (key, task) => admitDispatch(key, 4096, () => dispatchQueue.run(key, task)), track, noteTurnSettled, waitForWorkerSettled,
        groups: groupsRuntime, settlingWorkers, syncActivity,
      }

      const { closeGroup } = registerSwarmActions(ctx, coordinator, dispatchGuard)
      ctx.provide<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID, {
        resolve({ reference, conversation, maxBytes, signal }) {
          return Promise.resolve(
            resolveSwarmMemberContextReference({
              reference,
              conversation,
              maxBytes,
              signal,
              coordinator,
              redact: (text) => (typeof ctx.host.redact === 'function' ? ctx.host.redact(text) : text),
            }),
          )
        },
      })
      ctx.provide<ConversationActivityCapability>(CONVERSATION_ACTIVITY_CAPABILITY_ID, {
        ownsRun(workId, revision, runId, conversationId) {
          const group = groupsRuntime.getGroup(runId)
          return group !== undefined && group.workId === workId && group.revision === revision &&
            (conversationId === undefined || group.coordinatorConversationId === conversationId || groupsRuntime.findMember(group, conversationId) !== undefined)
        },
        async abortWork(workId, revision) {
          const matches = [...groupsRuntime.activeGroups()].filter(group => group.workId === workId && group.revision === revision)
          await Promise.all(matches.map(group => closeGroup({ groupId: group.id, abortRunning: true, keepWorktree: true }, group.coordinatorConversationId)))
        },
        activityDoc,
        active: (ids) => [...groupsRuntime.activeGroups()].flatMap(group => ids.has(group.coordinatorConversationId)
          ? [{ conversationId: group.coordinatorConversationId, execution: execution(group) }] : []),
      })
      ctx.provide(DISPATCH_TOOLS_CAPABILITY_ID, roleDispatchTools({
        swarm_dispatch_worker: { parameter: 'profileId', purpose: 'ongoing collaboration on an active board' },
      }))
      ctx.provide<PlanningOrchestrationToolsCapability>(PLANNING_ORCHESTRATION_TOOLS_CAPABILITY_ID, { toolNames: [...SWARM_TOOL_NAMES] })
      ctx.provide<ConversationDepthCapability>(CONVERSATION_DEPTH_CAPABILITY_ID, {
        depthOf(conversationId) {
          if (!isActive()) return undefined
          const found = groupsRuntime.findWorkerMember(conversationId)
          return found ? { depth: 1, ...(found.member.forked === true ? { leaf: true } : {}) } : undefined
        },
      })
      ctx.provide<ConversationSpawnGuardCapability>(CONVERSATION_SPAWN_GUARD_CAPABILITY_ID, {
        assertCanSpawn(conversationId) {
          if (!isActive()) return
          const activeCoordGroup = groupsRuntime.findActiveGroupByCoordinator(conversationId)
          if (activeCoordGroup) throw coordinatorActiveSpawnError(conversationId, activeCoordGroup.id)
        },
      })
      ctx.provide<ExternalMcpExtraActionsCapability>(EXTERNAL_MCP_EXTRA_ACTIONS_CAPABILITY_ID, {
        resolveExtraActions({ conversationId }) {
          if (!isActive()) return []
          return groupsRuntime.findGroupByParticipant(conversationId)?.role === 'worker' ? SWARM_WORKER_EXTRA_MCP_ACTIONS : []
        },
      })
      ctx.provide<ExternalAgentContextCapability>(HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID, {
        buildContext(input) {
          if (!isActive()) return []
          const activeCoordGroup = groupsRuntime.findActiveGroupByCoordinator(input.conversation.id)
          if (activeCoordGroup !== undefined) {
            return [{
              id: ACTIVE_SWARM_GROUP_SECTION_ID, scope: 'turn_constraint', priority: 80,
              text: activeSwarmGroupExternalCoordinatorSection(activeCoordGroup.id, {
                maxWorkers: getConfig().maxWorkersPerGroup,
                ...(input.mcp.connected ? {
                  skillsReadTool: input.mcp.resolveActionTool('core:skills.read'),
                  dispatchTool: input.mcp.resolveActionTool(`${SWARM_PLUGIN_ID}.dispatch_worker`),
                  archiveTool: input.mcp.resolveActionTool(`${SWARM_PLUGIN_ID}.archive_worker`),
                  closeTool: input.mcp.resolveActionTool(`${SWARM_PLUGIN_ID}.close_group`),
                  boardReadTool: input.mcp.resolveActionTool(`${SWARM_PLUGIN_ID}.board_read`),
                  boardStatusTool: input.mcp.resolveActionTool(`${SWARM_PLUGIN_ID}.board_status`),
                  inspectTool: input.mcp.resolveActionTool(`${SWARM_PLUGIN_ID}.inspect_worker`),
                } : {}),
              }),
            }]
          }
          const participant = groupsRuntime.findGroupByParticipant(input.conversation.id)
          if (participant?.role === 'worker') {
            return [{
              id: ACTIVE_SWARM_GROUP_SECTION_ID, scope: 'session_open', priority: 80,
              text: activeSwarmGroupExternalWorkerSection(
                participant.group.id, participant.member.name, participant.member.access, participant.member.isolation,
                { forked: participant.member.forked === true, ...(input.mcp.connected ? { boardPostTool: input.mcp.resolveActionTool(`${SWARM_PLUGIN_ID}.board_post`) } : {}) },
              ),
            }]
          }
          return []
        },
      })
      registerSwarmHooks(ctx, coordinator)
      registerSwarmUi(ctx)

      ctx.configSchema(s.object({
        maxWorkersPerGroup: s.optional(s.number({
          default: DEFAULT_SWARM_CONFIG.maxWorkersPerGroup,
          'x-helmx': {
            title: { en: 'Max workers per group', 'zh-CN': '单组最大成员数' },
            description: { en: 'Maximum active peer members allowed in a single collaboration group (integer 2..32)', 'zh-CN': '单个协作组同时处于活跃生命周期的对等成员上限（整数 2..32）' },
          },
        })),
        maxPeerHopsWithoutCoordinator: s.optional(s.number({
          default: DEFAULT_SWARM_CONFIG.maxPeerHopsWithoutCoordinator,
          'x-helmx': {
            title: { en: 'Max peer hops without coordinator', 'zh-CN': '主控未介入最大互唤跳数' },
            description: { en: 'Maximum consecutive peer-to-peer wakeups allowed before tripping a blocker circuit breaker to the coordinator (integer 2..100)', 'zh-CN': '自上次主控介入起允许的连续对等成员互唤上限，超限自动熔断并向主控上报受阻（整数 2..100）' },
          },
        })),
      }))

      ctx.service({
        id: 'swarm-core',
        reconcileAfter: [WORKFLOW_PLUGIN_ID, WORKTREE_PLUGIN_ID],
        liveTasks() {
          const labels = [...liveTasks.keys(), ...groupsRuntime.liveTaskLabels()]
          if (!isActive()) return labels
          const seenKeys = new Set<string>()
          for (const g of groupsRuntime.activeGroups()) {
            if (g.status !== 'active') continue
            for (const m of g.members) {
              if (m.lifecycle !== 'active') continue
              const key = memberRuntimeKeyOf(m)
              if (seenKeys.has(key)) continue
              seenKeys.add(key)
              const s = readConversationOrUndefined(m.conversationId)
              if (isStatusActiveRun(s?.status)) labels.push(`worker-run:${key}`)
            }
          }
          for (const [key, count] of settlingWorkers) if (count > 0) labels.push(`worker-settle:${key}`)
          return labels
        },
        inUse: () => (isActive() ? groupsRuntime.inUseItems() : []),
        async prepare() {
          lifecycle = 'inactive'; getConfig(); readIndex()
          try {
            await groupsRuntime.hydrateFromDisk()
            await assertSwarmStateAvailable(ctx, groupsRuntime)
          } catch (err) {
            await groupsRuntime.stopAndClear()
            throw err
          }
        },
        recoveryNodeIds: () => groupsRuntime.collectRecoveryNodeIds(),
        async start() {
          lifecycle = 'inactive'; getConfig(); readIndex()
          await ctx.host.skills.ensureSkill(loadManagedSkillAsset({
            pluginId: SWARM_PLUGIN_ID, skillId: SWARM_SKILL_ID, relativeDir: `swarm/assets/${SWARM_SKILL_ID}`, missingErrorCode: 'swarm_asset_missing',
          }))
          upsertUnsub = ctx.host.onEvent('conversation.upsert', (p) => {
            if (!isActive()) return
            const ev = asConversationUpsertEvent(p)
            if (ev) { groupsRuntime.onConversationUpsert(ev.id); notifySettleWaiters(nativeRuntimeKey(ev.id)) }
          })
          deletedUnsub = ctx.host.onEvent('conversation.deleted', async (p) => {
            if (!isActive()) return
            const id = asDeletedConversationId(p)
            if (id !== undefined) { const key = nativeRuntimeKey(id); settledCompletionSeq.delete(key); notifySettleWaiters(key); await groupsRuntime.onConversationDeleted(id) }
          })
          lifecycle = 'active'
          await groupsRuntime.loadAllFromDisk()
          for (const group of groupsRuntime.activeGroups()) signatures.set(group.id, JSON.stringify(execution(group)))
          await groupsRuntime.reconcileOrphansOnBoot()
        },
        async reconcile() {
          if (!isActive()) return
          const task = track('reconcile-recovered-groups', () => groupsRuntime.reconcileRecoveredGroups()).catch((err) => { if (!isShutdown()) reportError('Swarm 启动恢复对账失败', err) })
          reconcilePromise = task
          try { await task } finally { if (reconcilePromise === task) reconcilePromise = undefined }
        },
        async stop() {
          lifecycle = 'stopped'
          upsertUnsub?.(); upsertUnsub = undefined; deletedUnsub?.(); deletedUnsub = undefined
          await groupsRuntime.stopAndClear()
          if (reconcilePromise) { await Promise.allSettled([reconcilePromise]); reconcilePromise = undefined }
          signatures.clear(); settlingWorkers.clear(); settledCompletionSeq.clear(); notifySettleWaiters()
        },
      })
    },
  }
}

export {
  SWARM_PLUGIN_ID, SWARM_SKILL_ID, SWARM_TOOL_NAMES, COORDINATOR_TAG, WORKER_TAG, ARCHIVED_COORDINATOR_TAG, ARCHIVED_WORKER_TAG,
  COORDINATOR_SCOPE, PARTICIPANT_SCOPE, BOARD_REPORT_RENDERER, BOARD_WAKEUP_RENDERER,
  INDEX_DOC_NAME, BOARD_BADGES_DOC_NAME, BOARD_STATE_DOC_NAME,
  resolveSwarmConfig, assertIndexDoc, assertCollabGroupRecord, assertBoardPost, assertMemberName, assertGroupId,
  isMemberStandby, isStandbyBriefPost,
  type SwarmConfig, type WorkerAccess, type WorkerIsolation, type CollabGroupStatus, type BoardPostKind,
  type SwarmWorkerPointer, type SwarmIndexDoc, type CollabGroupSummary, type GroupMemberState,
  type RetainedWorktreeInfo, type CollabGroupRecord, type WorktreeHandoffSnapshot, type BoardPost, type BoardReceiptPost,
  type BoardBadgeEntry, type BoardBadgesDoc, type BoardMemberActivitySummary,
  type BoardViewHeadline, type MemberLiveState, type BoardStateMember, type BoardStateDoc, type BoardViewMember, type BoardViewDoc,
} from './swarm/contracts.js'

export {
  MAX_RECEIPT_POSTS, buildReceiptPostSnapshots, resolveDefaultWake, resolveBoardTargets,
  shouldFlushCoordinatorReport, findIdleCatchupAnchorPost, synthesizeHeadline, synthesizeBoardState, synthesizeBoardView,
} from './swarm/board-router.js'
export { evaluateSilentExit, diagnoseStallRootCause, computeStallWatermark, evaluateGroupQuiescence } from './swarm/board-stall.js'
export {
  activeSwarmGroupCoordinatorSection, activeSwarmGroupExternalCoordinatorSection,
  activeSwarmGroupExternalWorkerSection, activeSwarmGroupWorkerSection,
} from './swarm/hooks.js'
export { registerSwarmUi } from './swarm/ui.js'
