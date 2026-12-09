/**
 * Compute Nodes domain contributor for Omnibox (pure, zero React/DOM deps).
 *
 * Owns:
 * - Compute Nodes center + node entries (with online/offline badges)
 * - Enroll compute node command (context command when on `nodes`)
 * - Nodes active-surface spec
 */
import type { OmniboxDomainBuildContext, OmniboxDomainModule } from '../omnibox/domain-module.js'
import { omniboxCenterCommands, omniboxCreateCommand, omniboxPageItem, omniboxSurfaceSpec } from '../omnibox/center-items.js'
import { dedupeStrings } from '../omnibox/item-helpers.js'
import type { OmniboxItem } from '../omnibox/types.js'

const NODES_EMPTY_STATE_LIMIT = 6

function buildCreateNodeCommand(ctx: OmniboxDomainBuildContext, asContext: boolean): OmniboxItem {
  return omniboxCreateCommand(
    {
      id: 'builtin:create-node',
      surface: 'nodes',
      title: ctx.t('modals.omnibox.cmd.createNode'),
      crumb: ctx.t('shell.center.nodes'),
      primary: ['Enroll compute node', '接入计算节点'],
      breadcrumb: ['Nodes', '节点'],
      aliases: ['create', 'new', 'add', 'enroll', 'node', 'byom', 'nodes/new', '新建', '接入', '节点'],
      target: { kind: 'nodes', nodeId: 'new' },
    },
    asContext,
  )
}

function buildNodesPageItems(ctx: OmniboxDomainBuildContext): OmniboxItem[] {
  const { nodes, t } = ctx
  const nodesCrumb = t('shell.center.nodes')
  const items: OmniboxItem[] = [
    omniboxPageItem({
      id: 'builtin:open-nodes',
      surface: 'nodes',
      title: t('modals.palette.cmd.openNodes'),
      icon: 'network',
      emptyStateVisible: true,
      search: {
        primary: [t('modals.palette.cmd.openNodes'), 'Compute Nodes Center', '计算节点中心'],
        aliases: ['node', 'nodes', 'byom', 'helmx-node', '节点', '计算节点'],
        exactTokens: ['nodes'],
      },
      target: { kind: 'nodes' },
    }),
  ]

  for (const node of nodes) {
    const nodeSubtitle = dedupeStrings([node.hostname, node.platform, node.kind]).join(' · ')
    items.push(
      omniboxPageItem({
        id: `node:${node.id}`,
        surface: 'nodes',
        title: node.id,
        breadcrumb: [nodesCrumb],
        ...(nodeSubtitle !== '' ? { subtitle: nodeSubtitle } : {}),
        icon: node.kind === 'local' ? 'laptop' : 'server',
        statusBadge: {
          label: node.online ? t('modals.omnibox.status.online') : t('modals.omnibox.status.offline'),
          tone: node.online ? 'ok' : 'neutral',
        },
        affinity: { entityId: node.id },
        search: {
          primary: [node.id, node.hostname],
          breadcrumb: [nodesCrumb, 'Nodes', 'Compute Nodes', '节点', '计算节点'],
          aliases: [node.platform, node.kind, node.online ? 'online 在线' : 'offline 离线', 'node', '节点'],
          exactTokens: [node.id],
        },
        target: { kind: 'nodes', nodeId: node.id },
      }),
    )
  }

  return items
}

function describeNodesSurface(ctx: OmniboxDomainBuildContext) {
  if (ctx.activeSurface.kind !== 'nodes') return null
  const nodeItems = buildNodesPageItems(ctx)
    .filter((item) => item.id.startsWith('node:'))
    .sort((a, b) => (a.statusBadge?.tone === 'ok' ? 0 : 1) - (b.statusBadge?.tone === 'ok' ? 0 : 1))
  return omniboxSurfaceSpec(ctx, 'nodes', {
    label: ctx.t('shell.center.nodes'),
    icon: 'network',
    emptyStateItems: nodeItems.slice(0, NODES_EMPTY_STATE_LIMIT),
  })
}

export const nodesOmniboxModule: OmniboxDomainModule = {
  id: 'nodes',
  buildPageItems: buildNodesPageItems,
  ...omniboxCenterCommands('nodes', (ctx, asContext) => [buildCreateNodeCommand(ctx, asContext)]),
  describeActiveSurface: describeNodesSurface,
}
