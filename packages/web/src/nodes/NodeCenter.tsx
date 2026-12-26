import type * as React from 'react'
import { useMemo } from 'react'
import { ToolbarAction } from '../centers/CenterPrimitives.js'
import { useCenterFilters } from '../centers/center-hooks.js'
import type { WebMessageKey } from '../i18n/catalog.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useNodes, useStoreActions } from '../lib/store-context.js'
import { ResourceCenter } from '../ui/ResourceCenter.js'
import { useCenterDialogNavigation } from '../ui/use-center-dialog-navigation.js'
import { NodeCard } from './NodeCard.js'
import { NodeDetailDialog } from './NodeDetailDialog.js'
import { buildNodeCategoryCounts, filterNodes, type NodeCategoryTab, type NodeInfo } from './node-center-model.js'

export interface NodeCenterProps { isSplit?: boolean; inlineDialog?: boolean }

const CATEGORY_LABEL_KEYS: Readonly<Record<NodeCategoryTab, WebMessageKey>> = {
  all: 'common.all', local: 'common.localMachine', remote: 'nodes.remote', online: 'status.online', offline: 'status.offline',
}

export function NodeCenter({ isSplit = false, inlineDialog = false }: NodeCenterProps): React.JSX.Element {
  const nodes = (useNodes() as NodeInfo[]) ?? []
  const { refreshNodes } = useStoreActions()
  const { t } = useWebLocale()
  const nav = useCenterDialogNavigation({
    kind: 'nodes', isSplit, items: nodes, createId: 'new',
    readSelectedId: (target) => target.nodeId,
    buildTarget: (nodeId) => (nodeId !== undefined ? { kind: 'nodes', nodeId } : { kind: 'nodes' }),
  })
  const counts = useMemo(() => buildNodeCategoryCounts(nodes), [nodes])
  const filters = useCenterFilters(isSplit, 'nodes', 'category-tab', counts, (key) => t(CATEGORY_LABEL_KEYS[key]))
  const filteredNodes = useMemo(() => filterNodes(nodes, filters), [nodes, filters.query, filters.categoryTab])

  return (
    <ResourceCenter
      dataView="node-center" className={isSplit ? 'node-center is-split' : 'node-center'} icon="cpu" title={t('nodes.title')}
      toolbarLabel={t('nodes.filterAria')} searchPlaceholder={t('nodes.searchPlaceholder')} searchAriaLabel={t('nodes.searchAria')}
      clearSearchLabel={t('common.clearSearch')} resetFiltersLabel={t('common.resetFilters')}
      emptyTitle={t('nodes.emptyTitle')} emptyHint={t('nodes.emptyHint')}
      {...filters.resourceProps}
      actions={<ToolbarAction variant="primary" icon="plus" onClick={nav.openCreate} title={t('nodes.connectTitle')} label={t('nodes.connect')} />}
      overlays={<NodeDetailDialog node={nav.selectedItem} {...nav.dialog} isNew={nav.isCreating} onRefresh={refreshNodes} inline={inlineDialog} />}
      items={filteredNodes} getItemKey={(n) => n.id}
      renderItem={(n) => <NodeCard node={n} {...nav.card(n)} />}
    />
  )
}
