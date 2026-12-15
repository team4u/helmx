import type { OmniboxDomainBuildContext } from '../omnibox/domain-module.js'
import { defineOmniboxContributor, omniboxCenterCommands, omniboxCreateCommand, omniboxPageItem, omniboxSurfaceSpec } from '../omnibox/center-items.js'
import { dedupeStrings } from '../omnibox/item-helpers.js'
import type { OmniboxItem } from '../omnibox/types.js'

function buildNodesPageItems({ nodes, t }: OmniboxDomainBuildContext): OmniboxItem[] {
  const crumb = t('shell.center.nodes')
  return [
    omniboxPageItem({
      id: 'builtin:open-nodes', surface: 'nodes', title: t('modals.palette.cmd.openNodes'), icon: 'network', emptyStateVisible: true,
      search: { primary: [t('modals.palette.cmd.openNodes'), 'Compute Nodes Center', '计算节点中心'], aliases: ['node', 'nodes', 'byom', 'helmx-node', '节点', '计算节点'], exactTokens: ['nodes'] },
      target: { kind: 'nodes' },
    }),
    ...nodes.map((node) => {
      const subtitle = dedupeStrings([node.hostname, node.platform, node.kind]).join(' · ')
      return omniboxPageItem({
        id: `node:${node.id}`, surface: 'nodes', title: node.id, breadcrumb: [crumb],
        ...(subtitle ? { subtitle } : {}), icon: node.kind === 'local' ? 'laptop' : 'server',
        statusBadge: { label: t(node.online ? 'modals.omnibox.status.online' : 'modals.omnibox.status.offline'), tone: node.online ? 'ok' : 'neutral' },
        affinity: { entityId: node.id },
        search: {
          primary: [node.id, node.hostname], breadcrumb: [crumb, 'Nodes', 'Compute Nodes', '节点', '计算节点'],
          aliases: [node.platform, node.kind, node.online ? 'online 在线' : 'offline 离线', 'node', '节点'],
          exactTokens: [node.id],
        },
        target: { kind: 'nodes', nodeId: node.id },
      })
    }),
  ]
}

export const nodesOmniboxModule = defineOmniboxContributor({
  id: 'nodes',
  buildPageItems: buildNodesPageItems,
  ...omniboxCenterCommands('nodes', (ctx, asContext) => [
    omniboxCreateCommand({
      id: 'builtin:create-node', surface: 'nodes', title: ctx.t('modals.omnibox.cmd.createNode'), crumb: ctx.t('shell.center.nodes'),
      primary: ['Enroll compute node', '接入计算节点'], breadcrumb: ['Nodes', '节点'],
      aliases: ['create', 'new', 'add', 'enroll', 'node', 'byom', 'nodes/new', '新建', '接入', '节点'],
      target: { kind: 'nodes', nodeId: 'new' },
    }, asContext),
  ]),
  describeActiveSurface: (ctx) =>
    omniboxSurfaceSpec(ctx, 'nodes', {
      label: ctx.t('shell.center.nodes'), icon: 'network',
      emptyStateItems: buildNodesPageItems(ctx)
        .filter((i) => i.id.startsWith('node:'))
        .sort((a, b) => (a.statusBadge?.tone === 'ok' ? 0 : 1) - (b.statusBadge?.tone === 'ok' ? 0 : 1))
        .slice(0, 6),
    }),
})
