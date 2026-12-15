/**
 * builtin:worktree: managed Git worktree backend plugin (default-enabled, zero static dep on workflow).
 */
import {
  FORK_CWD_RESOLVER_CAPABILITY_ID,
  HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID,
  type ExternalAgentContextCapability,
  type ForkCwdResolverCapability,
  type PluginDefinition,
} from '@helmx/protocol'
import { loadManagedSkillAsset } from './asset-paths.js'
import { IDLE_PATH_RELEASE_CAPABILITY_ID, WORKFLOW_PLUGIN_ID, WORKTREE_PLUGIN_ID, type IdlePathReleaseCapability } from './contracts.js'
import { asDeletedConversationId, getConversationOrUndefined } from './shared-helpers.js'
import { WorktreeIsolation } from './worktree/isolation.js'
import { registerWorktreeActions } from './worktree/actions.js'
import { resolveWorktreeContextSection, WORKTREE_CONTEXT_SECTION_ID, worktreeContextSectionText } from './worktree/worktree-context.js'
import {
  AGENT_BINDINGS_KV_NAMESPACE,
  LEASES_KV_NAMESPACE,
  WORKTREES_KV_NAMESPACE,
  type ManagedWorktreeRecord,
  type WorktreeAgentBinding,
  type WorktreeLeaseRecord,
} from './worktree/worktree-store.js'

export const WORKTREE_SKILL_ID = 'worktree' as const
export { WORKTREE_PLUGIN_ID }

export function createWorktreePlugin(): PluginDefinition {
  return {
    id: WORKTREE_PLUGIN_ID,
    name: { en: 'Managed Worktrees', 'zh-CN': '受管工作树' },
    description: {
      en: 'Managed Git worktrees for isolated agent workspaces: allocation, durable leases and holds, read-only inspection, current-conversation attach/detach (worktree_attach_current / worktree_detach_current), the cleanup_worktree tool and the worktrees CLI.',
      'zh-CN': '受管 Git 工作树：隔离工作区分配、持久租约与持有锁、只读检视、当前会话原地取得 / 释放（worktree_attach_current / worktree_detach_current）、cleanup_worktree 工具与 worktrees CLI。',
    },
    icon: 'git-branch',
    version: '0.1.0',
    definePlugin(ctx) {
      const isolation = new WorktreeIsolation({
        host: {
          resolveSpawnTarget: (input) => ctx.host.resolveSpawnTarget(input),
          execEnv: (req, opts) => ctx.host.execEnv(req, opts),
          executionEnv: (nodeId, cwd) => ctx.host.executionEnv(nodeId, cwd),
          inspectNodePathUsage: (input) => ctx.host.inspectNodePathUsage(input),
          listActiveSpawnExecutions: () => ctx.host.listActiveSpawnExecutions(),
          redact: (text) => ctx.host.redact(text),
          getConversation: (id) => {
            const { cwd, nodeId, status, profileId } = ctx.host.getConversation(id)
            return { cwd, nodeId, status, profileId }
          },
          isNodeOnline: (nodeId) => ctx.host.nodeIpc.isOnline(nodeId),
          getProfile: (profileId) => ctx.host.profiles.get(profileId),
          updateConversation: (id, patch) => ctx.host.updateConversation(id, patch),
          releaseIdleHolders: async (input) => {
            if (typeof ctx.consume !== 'function') return
            for (const entry of ctx.consume<IdlePathReleaseCapability>(IDLE_PATH_RELEASE_CAPABILITY_ID)) {
              if (typeof entry.impl?.releaseIdleHolders === 'function') await entry.impl.releaseIdleHolders(input)
            }
          },
          get isClosing() { return ctx.host.isClosing },
        },
        kv: {
          worktrees: ctx.kv<ManagedWorktreeRecord>(WORKTREES_KV_NAMESPACE),
          leases: ctx.kv<WorktreeLeaseRecord>(LEASES_KV_NAMESPACE),
          agentBindings: ctx.kv<WorktreeAgentBinding>(AGENT_BINDINGS_KV_NAMESPACE),
        },
      })

      const activeFor = (conversationId: number, nodeId: string, cwd: string) =>
        isolation.allocator.findActive({ conversationId }) ?? isolation.allocator.findActiveByLocation(nodeId, cwd)

      ctx.hook.onAgentSpawn((request, next) => isolation.aroundSpawn(request, next) as Promise<void>, { priority: 200 })
      ctx.hook.onBeforeTurn((turn) => {
        const contextSection = resolveWorktreeContextSection(activeFor(turn.conversation.id, turn.conversation.nodeId ?? 'local', turn.conversation.cwd))
        const sections = turn.sections.filter((s) => s.id !== WORKTREE_CONTEXT_SECTION_ID)
        if (contextSection !== undefined) sections.push(contextSection)
        const changed = sections.length !== turn.sections.length || sections.some((s, i) => turn.sections[i]?.id !== s.id || turn.sections[i]?.text !== s.text)
        return changed ? { action: 'transform', value: { ...turn, sections } } : undefined
      })
      ctx.host.onEvent('conversation.deleted', (event) => {
        const id = asDeletedConversationId(event)
        if (id !== undefined) isolation.pruneConversation(id)
      })

      ctx.service({
        id: 'worktree',
        reconcileAfter: [WORKFLOW_PLUGIN_ID],
        async start() {
          await ctx.host.skills.ensureSkill(loadManagedSkillAsset({ pluginId: WORKTREE_PLUGIN_ID, skillId: WORKTREE_SKILL_ID, relativeDir: 'worktree/skill', missingErrorCode: 'worktree_skill_missing' }))
        },
        async reconcile() {
          await isolation.reconcileStoppedNativeLeases()
          await isolation.reconcileDeletedConversations((id) => getConversationOrUndefined(ctx.host, id) !== undefined)
        },
        stop: () => isolation.flush(),
        inUse: () =>
          isolation.allocator
            .list()
            .filter((r) => r.status === 'active' && r.hold !== undefined)
            .map((r) => ({ kind: 'worktree_hold', id: r.id, label: `worktree "${ctx.host.redact(r.path)}" held by ${r.hold!.pluginId} (${ctx.host.redact(r.hold!.label)})` })),
      })

      ctx.provide<ForkCwdResolverCapability>(FORK_CWD_RESOLVER_CAPABILITY_ID, {
        resolveForkCwd: ({ nodeId, cwd }) => isolation.allocator.findByLocation(nodeId, cwd)?.repoRoot?.trim() || undefined,
      })
      ctx.provide<ExternalAgentContextCapability>(HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID, {
        buildContext: (input) => {
          const active = activeFor(input.conversation.id, input.nodeId, input.cwd)
          return active?.status === 'active'
            ? [{ id: 'worktree.context', scope: 'session_open', priority: 60, text: worktreeContextSectionText(active) }]
            : []
        },
      })

      registerWorktreeActions(ctx, { isolation })
    },
  }
}
