/**
 * Compute Nodes domain contributor for Omnibox (pure, zero React/DOM deps).
 *
 * Owns:
 * - Compute Nodes center + node entries (with online/offline badges)
 * - Enroll compute node command (context command when on `nodes`)
 * - Nodes active-surface spec
 */
import type { OmniboxActiveSurfaceSpec, OmniboxDomainBuildContext, OmniboxDomainModule } from '../omnibox/domain-module.js'
import { dedupeStrings } from '../omnibox/item-helpers.js'
import type { OmniboxItem } from '../omnibox/types.js'

const NODES_EMPTY_STATE_LIMIT = 6

function buildCreateNodeCommand(
  ctx: OmniboxDomainBuildContext,
  asContext: boolean,
): OmniboxItem {
  const { t } = ctx
  return {
    id: 'builtin:create-node',
    kind: 'command',
    scope: 'commands',
    group: asContext ? 'context' : 'commands',
    title: t('modals.omnibox.cmd.createNode'),
    breadcrumb: [t('shell.center.nodes')],
    icon: 'plus',
    emptyStateVisible: asContext,
    affinity: { surfaces: ['nodes'] },
    searchTerms: {
      primary: dedupeStrings([t('modals.omnibox.cmd.createNode'), 'Enroll compute node', '接入计算节点']),
      breadcrumb: [t('shell.center.nodes'), 'Nodes', '节点'],
      aliases: ['create', 'new', 'add', 'enroll', 'node', 'byom', 'nodes/new', '新建', '接入', '节点'],
    },
    intent: { type: 'navigate', target: { kind: 'nodes', nodeId: 'new' } },
  }
}

function buildNodesPageItems(ctx: OmniboxDomainBuildContext): OmniboxItem[] {
  const { nodes, t } = ctx
  const nodesCrumb = t('shell.center.nodes')
  const items: OmniboxItem[] = [
    {
      id: 'builtin:open-nodes',
      kind: 'setting',
      scope: 'pages',
      group: 'pages',
      title: t('modals.palette.cmd.openNodes'),
      icon: 'network',
      emptyStateVisible: true,
      recentEligible: true,
      affinity: { surfaces: ['nodes'] },
      searchTerms: {
        primary: dedupeStrings([t('modals.palette.cmd.openNodes'), 'Compute Nodes Center', '计算节点中心']),
        aliases: ['node', 'nodes', 'byom', 'helmx-node', '节点', '计算节点'],
        exactTokens: ['nodes'],
      },
      intent: { type: 'navigate', target: { kind: 'nodes' } },
    },
  ]

  for (const node of nodes) {
    const nodeSubtitle = dedupeStrings([node.hostname, node.platform, node.kind]).join(' · ')
    items.push({
      id: `node:${node.id}`,
      kind: 'setting',
      scope: 'pages',
      group: 'pages',
      title: node.id,
      breadcrumb: [nodesCrumb],
      ...(nodeSubtitle !== '' ? { subtitle: nodeSubtitle } : {}),
      icon: node.kind === 'local' ? 'laptop' : 'server',
      statusBadge: {
        label: node.online ? t('modals.omnibox.status.online') : t('modals.omnibox.status.offline'),
        tone: node.online ? 'ok' : 'neutral',
      },
      emptyStateVisible: false,
      recentEligible: true,
      affinity: {
        surfaces: ['nodes'],
        entityId: node.id,
      },
      searchTerms: {
        primary: dedupeStrings([node.id, node.hostname]),
        breadcrumb: dedupeStrings([nodesCrumb, 'Nodes', 'Compute Nodes', '节点', '计算节点']),
        aliases: dedupeStrings([
          node.platform,
          node.kind,
          node.online ? 'online 在线' : 'offline 离线',
          'node',
          '节点',
        ]),
        exactTokens: dedupeStrings([node.id]),
      },
      intent: { type: 'navigate', target: { kind: 'nodes', nodeId: node.id } },
    })
  }

  return items
}

function describeNodesSurface(ctx: OmniboxDomainBuildContext): OmniboxActiveSurfaceSpec | null {
  if (ctx.activeSurface.kind !== 'nodes') return null
  const nodeItems = buildNodesPageItems(ctx)
    .filter((item) => item.id.startsWith('node:'))
    .sort((a, b) => {
      const aOnline = a.statusBadge?.tone === 'ok' ? 0 : 1
      const bOnline = b.statusBadge?.tone === 'ok' ? 0 : 1
      return aOnline - bOnline
    })
  return {
    surface: ctx.activeSurface,
    label: ctx.t('shell.center.nodes'),
    icon: 'network',
    sectionOrder: ['pages', 'commands', 'resources', 'conversations', 'messages'],
    emptyStateItems: nodeItems.slice(0, NODES_EMPTY_STATE_LIMIT),
  }
}

export const nodesOmniboxModule: OmniboxDomainModule = {
  id: 'nodes',
  buildPageItems: buildNodesPageItems,
  buildContextCommands: (ctx) =>
    ctx.activeSurface.kind === 'nodes' ? [buildCreateNodeCommand(ctx, true)] : [],
  buildCommandItems: (ctx) => [buildCreateNodeCommand(ctx, false)],
  describeActiveSurface: describeNodesSurface,
}
