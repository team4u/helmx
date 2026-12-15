/**
 * builtin:swarm — on-demand single-board multi-agent peer collaboration plugin.
 */
import {
  HELMX_CONTEXT_RESOLVER_CAPABILITY_ID,
  HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID,
  HelmxError,
  type ConversationSummary,
  type DispatchToolsCapability,
  type ExternalAgentContextCapability,
  type MaybePromise,
  type PluginContextResolver,
  type PluginDefinition,
} from '@helmx/protocol'
import { loadManagedSkillAsset, resolvePluginClientAssets } from './asset-paths.js'
import { asDeletedConversationId, createKeyedQueue, getConversationOrUndefined, reportPluginError } from './shared-helpers.js'
import {
  CONVERSATION_DEPTH_CAPABILITY_ID, CONVERSATION_SPAWN_GUARD_CAPABILITY_ID, DISPATCH_TOOLS_CAPABILITY_ID,
  EXTERNAL_MCP_EXTRA_ACTIONS_CAPABILITY_ID, PLANNING_ORCHESTRATION_TOOLS_CAPABILITY_ID,
  WORKFLOW_PLUGIN_ID, WORKTREE_PLUGIN_ID,
  type ConversationDepthCapability, type ConversationSpawnGuardCapability, type ExternalMcpExtraActionsCapability,
  type PlanningOrchestrationToolsCapability,
} from './contracts.js'
import {
  ACTIVE_SWARM_GROUP_SECTION_ID,
  BOARD_BADGES_DOC_NAME, BOARD_VIEW_DOC_NAME, INDEX_DOC_NAME, SWARM_PLUGIN_ID, SWARM_SKILL_ID, SWARM_TOOL_NAMES,
  asConversationUpsertEvent, assertIndexDoc, coordinatorActiveSpawnError,
  memberRuntimeKeyOf, nativeRuntimeKey, resolveSwarmConfig,
  type BoardBadgesDoc, type BoardViewDoc, type GroupMemberState, type MemberRuntimeKey, type MemberRuntimeSummary,
  type SwarmConfig, type SwarmCoordinator, type SwarmDocs, type SwarmIndexDoc, type WaitForWorkerSettledInput,
} from './swarm/contracts.js'
import { createCollabGroupRuntime } from './swarm/group-store.js'
import { registerSwarmActions } from './swarm/actions.js'
import { isWorkerBusy } from './swarm/actions-group.js'
import {
  activeSwarmGroupExternalCoordinatorSection,
  activeSwarmGroupExternalWorkerSection,
  registerSwarmHooks,
} from './swarm/hooks.js'
import { registerSwarmUi } from './swarm/ui.js'
import { resolveSwarmMemberContextReference } from './swarm/context-reference.js'

const DEFAULT_ABORT_SETTLE_TIMEOUT_MS = 5_000
const SWARM_WORKER_EXTRA_MCP_ACTIONS = [
  `${SWARM_PLUGIN_ID}.board_read`,
  `${SWARM_PLUGIN_ID}.board_post`,
  `${SWARM_PLUGIN_ID}.board_status`,
  `${SWARM_PLUGIN_ID}.inspect_worker`,
] as const

export function createSwarmPlugin(): PluginDefinition {
  return {
    id: SWARM_PLUGIN_ID,
    name: { en: 'Swarm Peer Collaboration', 'zh-CN': 'Swarm 对等协同' },
    description: {
      en: 'On-demand multi-agent peer collaboration inside a conversation: dynamic author/verifier squads, worktree-isolated handoffs, event-driven stall recovery, and a per-conversation orchestration panel.',
      'zh-CN': '会话内按需多智能体对等协同：动态拆分执行与审阅小队、工作树隔离交接、事件驱动防掉棒自愈与按会话的编排面板。',
    },
    icon: 'network',
    version: '0.1.0',
    ...resolvePluginClientAssets(SWARM_PLUGIN_ID, 'swarm', 'swarm_plugin_client_missing'),
    definePlugin(ctx) {
      let active = false
      let shutdown = false
      const dispatchQueue = createKeyedQueue()
      const liveTasks = new Map<string, number>()
      const settlingWorkers = new Map<MemberRuntimeKey, number>()
      const settledCompletionSeq = new Map<MemberRuntimeKey, number>()
      const settleWaiters = new Map<MemberRuntimeKey, Set<() => void>>()
      let upsertUnsub: (() => void) | undefined
      let deletedUnsub: (() => void) | undefined
      let reconcilePromise: Promise<void> | undefined

      const notifySettleWaiters = (memberKey?: MemberRuntimeKey): void => {
        if (memberKey === undefined) {
          for (const waiters of settleWaiters.values()) for (const wake of waiters) wake()
          settleWaiters.clear()
          return
        }
        const waiters = settleWaiters.get(memberKey)
        if (!waiters) return
        settleWaiters.delete(memberKey)
        for (const wake of waiters) wake()
      }

      const noteTurnSettled = (memberKey: MemberRuntimeKey, completionSeq: number): void => {
        const prev = settledCompletionSeq.get(memberKey)
        if (prev === undefined || completionSeq > prev) settledCompletionSeq.set(memberKey, completionSeq)
        notifySettleWaiters(memberKey)
      }

      async function track<T>(label: string, task: () => MaybePromise<T>): Promise<T> {
        if (shutdown) throw new HelmxError('plugin_disabled', `${SWARM_PLUGIN_ID} 已停用，拒绝后台任务 ${label}`, 409, { pluginId: SWARM_PLUGIN_ID })
        liveTasks.set(label, (liveTasks.get(label) ?? 0) + 1)
        try {
          return await task()
        } finally {
          const next = (liveTasks.get(label) ?? 1) - 1
          if (next > 0) liveTasks.set(label, next)
          else liveTasks.delete(label)
        }
      }

      const reportError = (title: string, detail: unknown): void => { reportPluginError(ctx.host, { logTag: 'swarm', title, detail, log: false }) }
      const getConfig = (): SwarmConfig => resolveSwarmConfig(ctx.getConfig() as Record<string, unknown>)
      const docs: SwarmDocs = {
        index: ctx.doc<SwarmIndexDoc>(INDEX_DOC_NAME, { workers: [], groups: [] }, { public: true, durable: false }),
        boardBadges: ctx.doc<BoardBadgesDoc>(BOARD_BADGES_DOC_NAME, { byConversation: {} }, { public: true, durable: false }),
        boardView: ctx.sessionDoc<BoardViewDoc | null>(BOARD_VIEW_DOC_NAME, null, { public: true, durable: false }),
      }
      const readIndex = (): SwarmIndexDoc => assertIndexDoc(docs.index.get())
      const writeIndex = (next: SwarmIndexDoc): SwarmIndexDoc => { assertIndexDoc(next); docs.index.set(next); return next }
      const readConversationOrUndefined = (id: number | undefined): ConversationSummary | undefined =>
        id === undefined ? undefined : getConversationOrUndefined(ctx.host, id)

      let coordinatorRef!: SwarmCoordinator
      const groupsRuntime = createCollabGroupRuntime(ctx, () => coordinatorRef)

      const readMemberRuntime = (
        member: Pick<GroupMemberState, 'conversationId'>,
      ): MemberRuntimeSummary | undefined => {
        const s = readConversationOrUndefined(member.conversationId)
        if (!s) return undefined
        return {
          status: s.status,
          ...(s.stateChangeSeq !== undefined ? { stateChangeSeq: s.stateChangeSeq } : {}),
          completionSeq: s.completionSeq,
          model: s.model,
          ...(s.thinkingLevel !== undefined ? { thinkingLevel: s.thinkingLevel } : {}),
          doing: s.doing ?? null,
          ...(s.lastError !== undefined ? { lastError: s.lastError } : {}),
          ...(s.runDurationMs !== undefined ? { runDurationMs: s.runDurationMs } : {}),
          ...(s.runStartedAt !== undefined ? { runStartedAt: s.runStartedAt } : {}),
          ...(s.pendingAskSince !== undefined ? { pendingAskSince: s.pendingAskSince } : {}),
          ...(s.pendingAskCount !== undefined ? { pendingAskCount: s.pendingAskCount } : {}),
        }
      }

      const isWorkerSettledFor = (input: WaitForWorkerSettledInput, requireActive: boolean): boolean => {
        if (requireActive && (!active || shutdown)) return true
        const member = groupsRuntime.getGroup(input.groupId)?.members.find((m) => m.name === input.memberName)
        if (!member) return true
        const summary = readMemberRuntime(member)
        if (!summary) return true
        if (isWorkerBusy(coordinatorRef, member, summary.status, input.groupId)) return false
        return input.minCompletionSeq === undefined || (settledCompletionSeq.get(input.memberKey) ?? -1) >= input.minCompletionSeq
      }

      const waitForWorkerSettled = async (input: WaitForWorkerSettledInput): Promise<boolean> => {
        const deadline = Date.now() + Math.max(0, input.timeoutMs ?? DEFAULT_ABORT_SETTLE_TIMEOUT_MS)
        while (!isWorkerSettledFor(input, true)) {
          const remaining = deadline - Date.now()
          if (input.signal?.aborted || remaining <= 0) break
          const inflightPromise = groupsRuntime.hasInflightWakeup(input.groupId, input.memberName)
            ? groupsRuntime.awaitInflightWakeup(input.groupId, input.memberName) : undefined
          await new Promise<void>((resolve) => {
            let done = false
            const finish = (): void => {
              if (done) return
              done = true
              clearTimeout(timer)
              input.signal?.removeEventListener('abort', finish)
              const set = settleWaiters.get(input.memberKey)
              if (set !== undefined) {
                set.delete(finish)
                if (set.size === 0) settleWaiters.delete(input.memberKey)
              }
              resolve()
            }
            const timer = setTimeout(finish, remaining)
            timer.unref?.()
            input.signal?.addEventListener('abort', finish, { once: true })
            let set = settleWaiters.get(input.memberKey)
            if (!set) settleWaiters.set(input.memberKey, (set = new Set()))
            set.add(finish)
            if (inflightPromise) void inflightPromise.then(finish, finish)
          })
        }
        return isWorkerSettledFor(input, false)
      }

      const coordinator: SwarmCoordinator = {
        isActive: () => active, isShutdown: () => shutdown, getConfig, getDocs: () => docs,
        readIndex, writeIndex, readConversationOrUndefined, readMemberRuntime, reportError,
        enqueueDispatch: dispatchQueue.enqueue, track, noteTurnSettled, waitForWorkerSettled,
        groups: groupsRuntime, settlingWorkers,
      }
      coordinatorRef = coordinator

      registerSwarmActions(ctx, coordinator)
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
      ctx.provide<DispatchToolsCapability>(DISPATCH_TOOLS_CAPABILITY_ID, { toolNames: ['swarm_dispatch_worker'] })
      ctx.provide<PlanningOrchestrationToolsCapability>(PLANNING_ORCHESTRATION_TOOLS_CAPABILITY_ID, { toolNames: [...SWARM_TOOL_NAMES] })
      ctx.provide<ConversationDepthCapability>(CONVERSATION_DEPTH_CAPABILITY_ID, {
        depthOf(conversationId) {
          if (!active) return undefined
          const found = groupsRuntime.findWorkerMember(conversationId)
          return found ? { depth: 1, ...(found.member.forked === true ? { leaf: true } : {}) } : undefined
        },
      })
      ctx.provide<ConversationSpawnGuardCapability>(CONVERSATION_SPAWN_GUARD_CAPABILITY_ID, {
        assertCanSpawn(conversationId) {
          if (!active) return
          const activeCoordGroup = groupsRuntime.findActiveGroupByCoordinator(conversationId)
          if (activeCoordGroup) throw coordinatorActiveSpawnError(conversationId, activeCoordGroup.id)
        },
      })
      ctx.provide<ExternalMcpExtraActionsCapability>(EXTERNAL_MCP_EXTRA_ACTIONS_CAPABILITY_ID, {
        resolveExtraActions({ conversationId }) {
          if (!active) return []
          const participant = groupsRuntime.findGroupByParticipant(conversationId)
          return participant?.role === 'worker' ? SWARM_WORKER_EXTRA_MCP_ACTIONS : []
        },
      })
      ctx.provide<ExternalAgentContextCapability>(HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID, {
        buildContext(input) {
          if (!active) return []
          const activeCoordGroup = groupsRuntime.findActiveGroupByCoordinator(input.conversation.id)
          if (activeCoordGroup !== undefined) {
            return [
              {
                id: ACTIVE_SWARM_GROUP_SECTION_ID,
                scope: 'turn_constraint',
                priority: 80,
                text: activeSwarmGroupExternalCoordinatorSection(activeCoordGroup.id, {
                  maxWorkers: getConfig().maxWorkersPerGroup,
                  ...(input.mcp.connected
                    ? {
                        skillsReadTool: input.mcp.resolveActionTool('core:skills.read'),
                        dispatchTool: input.mcp.resolveActionTool(`${SWARM_PLUGIN_ID}.dispatch_worker`),
                        archiveTool: input.mcp.resolveActionTool(`${SWARM_PLUGIN_ID}.archive_worker`),
                        closeTool: input.mcp.resolveActionTool(`${SWARM_PLUGIN_ID}.close_group`),
                        boardReadTool: input.mcp.resolveActionTool(`${SWARM_PLUGIN_ID}.board_read`),
                        boardStatusTool: input.mcp.resolveActionTool(`${SWARM_PLUGIN_ID}.board_status`),
                        inspectTool: input.mcp.resolveActionTool(`${SWARM_PLUGIN_ID}.inspect_worker`),
                      }
                    : {}),
                }),
              },
            ]
          }
          const participant = groupsRuntime.findGroupByParticipant(input.conversation.id)
          if (participant?.role === 'worker') {
            return [
              {
                id: ACTIVE_SWARM_GROUP_SECTION_ID,
                scope: 'session_open',
                priority: 80,
                text: activeSwarmGroupExternalWorkerSection(
                  participant.group.id,
                  participant.member.name,
                  participant.member.access,
                  participant.member.isolation,
                  {
                    forked: participant.member.forked === true,
                    ...(input.mcp.connected
                      ? { boardPostTool: input.mcp.resolveActionTool(`${SWARM_PLUGIN_ID}.board_post`) }
                      : {}),
                  },
                ),
              },
            ]
          }
          return []
        },
      })
      registerSwarmHooks(ctx, coordinator)
      registerSwarmUi(ctx)

      ctx.configSchema({
        maxWorkersPerGroup: {
          type: 'number',
          label: { en: 'Max workers per group', 'zh-CN': '单组最大成员数' },
          description: { en: 'Maximum active peer members allowed in a single collaboration group (integer 2..32)', 'zh-CN': '单个协作组同时处于活跃生命周期的对等成员上限（整数 2..32）' },
          default: 12,
        },
        boardPreviewLimit: {
          type: 'number',
          label: { en: 'Board preview limit', 'zh-CN': '看板预览消息上限' },
          description: { en: 'Maximum recent board posts retained in the board-view session document (integer 20..200)', 'zh-CN': '看板实时会话文档保留的最近流转消息条数上限（整数 20..200）' },
          default: 80,
        },
        maxPeerHopsWithoutCoordinator: {
          type: 'number',
          label: { en: 'Max peer hops without coordinator', 'zh-CN': '主控未介入最大互唤跳数' },
          description: { en: 'Maximum consecutive peer-to-peer wakeups allowed before tripping a blocker circuit breaker to the coordinator (integer 2..100)', 'zh-CN': '自上次主控介入起允许的连续对等成员互唤上限，超限自动熔断并向主控上报受阻（整数 2..100）' },
          default: 16,
        },
      })

      ctx.service({
        id: 'swarm-core',
        reconcileAfter: [WORKFLOW_PLUGIN_ID, WORKTREE_PLUGIN_ID],
        liveTasks() {
          const labels = [...liveTasks.keys(), ...groupsRuntime.liveTaskLabels()]
          if (!active) return labels
          const seenKeys = new Set<string>()
          for (const g of groupsRuntime.listGroups()) {
            if (g.status !== 'active') continue
            for (const m of g.members) {
              if (m.lifecycle !== 'active') continue
              const key = memberRuntimeKeyOf(m)
              if (seenKeys.has(key)) continue
              seenKeys.add(key)
              const s = readMemberRuntime(m)
              if (s?.status === 'working' || s?.status === 'blocked') labels.push(`worker-run:${key}`)
            }
          }
          for (const [key, count] of settlingWorkers) if (count > 0) labels.push(`worker-settle:${key}`)
          return labels
        },
        inUse: () => (active ? groupsRuntime.inUseItems() : []),
        async prepare() {
          shutdown = false
          getConfig()
          readIndex()
          await groupsRuntime.hydrateFromDisk()
        },
        recoveryNodeIds: () => groupsRuntime.collectRecoveryNodeIds(),
        async start() {
          shutdown = false
          getConfig()
          readIndex()
          await ctx.host.skills.ensureSkill(loadManagedSkillAsset({
            pluginId: SWARM_PLUGIN_ID, skillId: SWARM_SKILL_ID, relativeDir: `swarm/assets/${SWARM_SKILL_ID}`, missingErrorCode: 'swarm_asset_missing',
          }))
          upsertUnsub = ctx.host.onEvent('conversation.upsert', (p) => {
            if (!active || shutdown) return
            const ev = asConversationUpsertEvent(p)
            if (ev) { groupsRuntime.onConversationUpsert(ev.id); notifySettleWaiters(nativeRuntimeKey(ev.id)) }
          })
          deletedUnsub = ctx.host.onEvent('conversation.deleted', async (p) => {
            if (!active || shutdown) return
            const id = asDeletedConversationId(p)
            if (id !== undefined) {
              const key = nativeRuntimeKey(id)
              settledCompletionSeq.delete(key)
              notifySettleWaiters(key)
              await groupsRuntime.onConversationDeleted(id)
            }
          })
          active = true
          await groupsRuntime.loadAllFromDisk()
          await groupsRuntime.reconcileOrphansOnBoot()
        },
        async reconcile() {
          if (!active || shutdown) return
          const task = track('reconcile-recovered-groups', () => groupsRuntime.reconcileRecoveredGroups()).catch((err) => {
            if (!shutdown) reportError('Swarm 启动恢复对账失败', err)
          })
          reconcilePromise = task
          try { await task } finally { if (reconcilePromise === task) reconcilePromise = undefined }
        },
        async stop() {
          shutdown = true
          active = false
          upsertUnsub?.(); upsertUnsub = undefined
          deletedUnsub?.(); deletedUnsub = undefined
          await groupsRuntime.stopAndClear()
          if (reconcilePromise) { await Promise.allSettled([reconcilePromise]); reconcilePromise = undefined }
          settlingWorkers.clear()
          settledCompletionSeq.clear()
          notifySettleWaiters()
        },
      })
    },
  }
}

export {
  SWARM_PLUGIN_ID, SWARM_SKILL_ID, SWARM_TOOL_NAMES, COORDINATOR_TAG, WORKER_TAG, ARCHIVED_COORDINATOR_TAG, ARCHIVED_WORKER_TAG,
  COORDINATOR_SCOPE, PARTICIPANT_SCOPE, BOARD_REPORT_RENDERER, BOARD_WAKEUP_RENDERER,
  INDEX_DOC_NAME, BOARD_BADGES_DOC_NAME, BOARD_VIEW_DOC_NAME,
  resolveSwarmConfig, assertIndexDoc, assertCollabGroupRecord, assertBoardPost, assertMemberName, assertGroupId,
  isMemberStandby, isStandbyBriefPost,
  type SwarmConfig, type WorkerAccess, type WorkerIsolation, type CollabGroupStatus, type BoardPostKind,
  type SwarmWorkerPointer, type SwarmIndexDoc, type CollabGroupSummary, type GroupMemberState,
  type RetainedWorktreeInfo, type CollabGroupRecord, type WorktreeHandoffSnapshot, type BoardPost, type BoardReceiptPost,
  type BoardBadgeEntry, type BoardBadgesDoc, type BoardViewHeadline, type MemberLiveState, type BoardViewMember, type BoardViewDoc,
} from './swarm/contracts.js'

export {
  MAX_RECEIPT_POSTS, buildReceiptPostSnapshots, resolveDefaultWake, resolveBoardTargets,
  shouldFlushCoordinatorReport, findIdleCatchupAnchorPost, synthesizeHeadline, synthesizeBoardView,
} from './swarm/board-router.js'
export { evaluateSilentExit, diagnoseStallRootCause, computeStallWatermark, evaluateGroupQuiescence } from './swarm/board-stall.js'
export {
  activeSwarmGroupCoordinatorSection,
  activeSwarmGroupExternalCoordinatorSection,
  activeSwarmGroupExternalWorkerSection,
  activeSwarmGroupWorkerSection,
} from './swarm/hooks.js'
export { registerSwarmUi } from './swarm/ui.js'
