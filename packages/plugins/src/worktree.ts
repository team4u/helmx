/**
 * builtin:worktree: managed Git worktree plugin (default-enabled, zero static dep on workflow).
 */
import {
  COMPOSER_ENV_SLOT,
  FORK_CWD_RESOLVER_CAPABILITY_ID,
  HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID,
  type ExternalAgentContextCapability,
  type ForkCwdResolverCapability,
  type PluginDefinition,
} from '@helmx/protocol'
import { resolvePluginClientAssets } from './asset-paths.js'
import { ensureCompanionSkill } from './companion-skill.js'
import {
  IDLE_PATH_RELEASE_CAPABILITY_ID, WORKFLOW_PLUGIN_ID, WORKTREE_ATTACHMENT_CAPABILITY_ID, WORKTREE_PLUGIN_ID,
  type IdlePathReleaseCapability, type WorktreeAttachmentCapability,
} from './contracts.js'
import { asDeletedConversationId, getConversationOrUndefined } from './shared-helpers.js'
import { canAccess } from './resource-access.js'
import { guardWorktree } from './worktree/access.js'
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
    ...resolvePluginClientAssets(WORKTREE_PLUGIN_ID, 'worktree', 'worktree_plugin_client_missing'),
    definePlugin(ctx) {
      const isolation = new WorktreeIsolation({
        host: {
          guardConversationAccess: (...args) => ctx.host.guardConversationAccess(...args),
          assertResourceAccess: (...args) => ctx.host.assertResourceAccess(...args),
          resolveSpawnTarget: (input) => ctx.host.resolveSpawnTarget(input),
          execEnv: (req, opts) => ctx.host.execEnv(req, opts),
          executionEnv: (nodeId, cwd) => ctx.host.executionEnv(nodeId, cwd),
          inspectNodePathUsage: (input) => ctx.host.inspectNodePathUsage(input),
          listActiveSpawnExecutions: () => ctx.host.listActiveSpawnExecutions(),
          redact: (text) => ctx.host.redact(text),
          getConversation: id => ctx.host.getConversation(id),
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

      const visibleAt = (id: number, nodeId: string, cwd: string) => {
        const record = isolation.activeAt(nodeId, cwd)
        if (record && canAccess(() => { guardWorktree(ctx.host, record, 'read', 'read', id) })) return record
      }

      ctx.hook.onAgentSpawn(async (request, next) => { await isolation.aroundSpawn(request, next) }, { priority: 200 })
      ctx.hook.onBeforeTurn((turn) => {
        const contextSection = resolveWorktreeContextSection(visibleAt(turn.conversation.id, turn.conversation.nodeId ?? 'local', turn.conversation.cwd))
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
        start: () => ensureCompanionSkill(ctx, WORKTREE_SKILL_ID),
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

      ctx.provide<WorktreeAttachmentCapability>(WORKTREE_ATTACHMENT_CAPABILITY_ID, {
        resolve: (conversationId, nodeId, cwd) => isolation.resolveAttachment(conversationId, nodeId, cwd),
      })
      ctx.provide<ForkCwdResolverCapability>(FORK_CWD_RESOLVER_CAPABILITY_ID, {
        resolveForkCwd: ({ nodeId, cwd }) => {
          const tree = isolation.store.findByLocation(nodeId, cwd)
          if (tree) guardWorktree(ctx.host, tree, 'read')
          return tree?.repoRoot?.trim() || undefined
        },
      })
      ctx.provide<ExternalAgentContextCapability>(HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID, {
        buildContext: (input) => {
          const active = visibleAt(input.conversation.id, input.nodeId, input.cwd)
          return active?.status === 'active'
            ? [{ id: 'worktree.context', scope: 'session_open', priority: 60, text: worktreeContextSectionText(active) }]
            : []
        },
      })

      registerWorktreeActions(ctx, { isolation })
      ctx.ui.slot({ id: 'worktree-badge', target: COMPOSER_ENV_SLOT, client: { module: 'index.tsx', export: 'WorktreeBadge' } })
    },
  }
}
