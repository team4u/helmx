/**
 * builtin:worktree: the managed Git worktree backend plugin (default-enabled, zero static dep on workflow).
 *
 * Responsibilities:
 * - WorktreeAllocator / WorktreeStore / durable leases / ManagedWorktreeHold / agentId bindings
 *   persisted per-entry via `ctx.kv` (`worktrees`, `leases`, `agent-bindings`);
 * - agent_spawn around hook (priority 200) for allocation / resume / reattach;
 * - `worktree_attach_current` / `worktree_detach_current` model tools + `worktrees attach|detach` CLI: the current
 *   conversation takes a managed worktree itself (its `(nodeId, cwd)` switches in place; no child conversation),
 *   so workspace isolation never forces delegation;
 * - cleanup_worktree model tool + worktrees CLI family + internal acquire/release actions;
 * - reconcileAfter: [WORKFLOW_PLUGIN_ID] soft ordering for post-restart native lease cleanup.
 * Read-only change inspection UI is provided by `builtin:changes`; worktree mutations stay agent/CLI only.
 */
import {
  FORK_CWD_RESOLVER_CAPABILITY_ID,
  HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID,
  type ExternalAgentContextCapability,
  type ForkCwdResolverCapability,
  type PluginDefinition,
} from '@helmx/protocol'
import { loadManagedSkillAsset } from './asset-paths.js'
import {
  IDLE_PATH_RELEASE_CAPABILITY_ID,
  WORKFLOW_PLUGIN_ID,
  WORKTREE_PLUGIN_ID,
  type IdlePathReleaseCapability,
} from './contracts.js'
import { asDeletedConversationId, getConversationOrUndefined } from './shared-helpers.js'
import { WorktreeIsolation } from './worktree/isolation.js'
import { registerWorktreeActions } from './worktree/actions.js'
import {
  resolveWorktreeContextSection,
  WORKTREE_CONTEXT_SECTION_ID,
  worktreeContextSectionText,
} from './worktree/worktree-context.js'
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

function readWorktreeSkillAsset() {
  return loadManagedSkillAsset({
    pluginId: WORKTREE_PLUGIN_ID,
    skillId: WORKTREE_SKILL_ID,
    relativeDir: 'worktree/skill',
    missingErrorCode: 'worktree_skill_missing',
  })
}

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
      const worktreeKv = {
        worktrees: ctx.kv<ManagedWorktreeRecord>(WORKTREES_KV_NAMESPACE),
        leases: ctx.kv<WorktreeLeaseRecord>(LEASES_KV_NAMESPACE),
        agentBindings: ctx.kv<WorktreeAgentBinding>(AGENT_BINDINGS_KV_NAMESPACE),
      }

      const isolation = new WorktreeIsolation({
        host: {
          resolveSpawnTarget: (input) => ctx.host.resolveSpawnTarget(input),
          execEnv: (req, opts) => ctx.host.execEnv(req, opts),
          executionEnv: (nodeId, cwd) => ctx.host.executionEnv(nodeId, cwd),
          inspectNodePathUsage: (input) => ctx.host.inspectNodePathUsage(input),
          listActiveSpawnExecutions: () => ctx.host.listActiveSpawnExecutions(),
          redact: (text) => ctx.host.redact(text),
          getConversation: (id) => {
            const conv = ctx.host.getConversation(id)
            return { cwd: conv.cwd, nodeId: conv.nodeId, status: conv.status, profileId: conv.profileId }
          },
          isNodeOnline: (nodeId) => ctx.host.nodeIpc.isOnline(nodeId),
          getProfile: (profileId) => ctx.host.profiles.get(profileId),
          updateConversation: (id, patch) => ctx.host.updateConversation(id, patch),
          releaseIdleHolders: async (input) => {
            if (typeof ctx.consume !== 'function') return
            for (const entry of ctx.consume<IdlePathReleaseCapability>(IDLE_PATH_RELEASE_CAPABILITY_ID)) {
              if (typeof entry.impl?.releaseIdleHolders !== 'function') continue
              await entry.impl.releaseIdleHolders(input)
            }
          },
          get isClosing() {
            return ctx.host.isClosing
          },
        },
        kv: worktreeKv,
      })

      ctx.hook.onAgentSpawn(async (request, next) => {
        await isolation.aroundSpawn(request, next)
      }, { priority: 200 })

      ctx.hook.onBeforeTurn((turn) => {
        // 单轨注入：所有活跃工作树（agent_spawn / acquire_worktree / worktree_attach_current / (nodeId, cwd)）统一在 before_turn 注入，清理后自动撤除。
        // cleanup_worktree / attach / detach 保持会话工具面稳定（不随全局 worktree 活跃数动态剥离，避免触发前缀缓存重建）。
        const activeRecord =
          isolation.allocator.findActive({ conversationId: turn.conversation.id }) ??
          isolation.allocator.findActiveByLocation(turn.conversation.nodeId ?? 'local', turn.conversation.cwd)
        const contextSection = resolveWorktreeContextSection(activeRecord)
        const sections = turn.sections.filter((section) => section.id !== WORKTREE_CONTEXT_SECTION_ID)
        if (contextSection !== undefined) sections.push(contextSection)
        const sectionsChanged = sections.length !== turn.sections.length || sections.some((section, i) => {
          const previous = turn.sections[i]
          return previous?.id !== section.id || previous.text !== section.text
        })
        if (!sectionsChanged) return
        return {
          action: 'transform',
          value: {
            ...turn,
            sections,
          },
        }
      })

      ctx.host.onEvent('conversation.deleted', (event) => {
        const candidate = asDeletedConversationId(event)
        if (candidate !== undefined) {
          isolation.pruneConversation(candidate)
        }
      })

      ctx.service({
        id: 'worktree',
        reconcileAfter: [WORKFLOW_PLUGIN_ID],
        async start() {
          await ctx.host.skills.ensureSkill(readWorktreeSkillAsset())
        },
        async reconcile() {
          await isolation.reconcileStoppedNativeLeases()
          await isolation.reconcileDeletedConversations((id) => getConversationOrUndefined(ctx.host, id) !== undefined)
        },
        async stop() {
          await isolation.flush()
        },
        inUse() {
          return isolation.allocator
            .list()
            .filter((r) => r.status === 'active' && r.hold !== undefined)
            .map((r) => ({
              kind: 'worktree_hold',
              id: r.id,
              label: `worktree "${ctx.host.redact(r.path)}" held by ${r.hold!.pluginId} (${ctx.host.redact(r.hold!.label)})`,
            }))
        },
      })

      ctx.provide<ForkCwdResolverCapability>(FORK_CWD_RESOLVER_CAPABILITY_ID, {
        resolveForkCwd({ nodeId, cwd }) {
          const record = isolation.allocator.findByLocation(nodeId, cwd)
          const repoRoot = record?.repoRoot?.trim()
          return repoRoot !== undefined && repoRoot !== '' ? repoRoot : undefined
        },
      })
      ctx.provide<ExternalAgentContextCapability>(HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID, {
        buildContext(input) {
          const activeRecord =
            isolation.allocator.findActive({ conversationId: input.conversation.id }) ??
            isolation.allocator.findActiveByLocation(input.nodeId, input.cwd)
          if (activeRecord?.status !== 'active') return []
          return [
            {
              id: 'worktree.context',
              scope: 'session_open',
              priority: 60,
              text: worktreeContextSectionText(activeRecord),
            },
          ]
        },
      })

      registerWorktreeActions(ctx, { isolation })
    },
  }
}
