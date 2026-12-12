import type * as React from 'react'
import { useCallback, useMemo } from 'react'
import { ToolbarAction } from '../centers/CenterPrimitives.js'
import { useCenterFilters } from '../centers/center-hooks.js'
import type { WebMessageKey } from '../i18n/catalog.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useNodes, useStoreActions } from '../lib/store-context.js'
import { ResourceCenter } from '../ui/ResourceCenter.js'
import { createCategoryTabParser } from '../ui/resource-center-model.js'
import { useCenterDrawerNavigation } from '../ui/use-center-drawer-navigation.js'
import { NodeCard } from './NodeCard.js'
import { NodeDetailDrawer } from './NodeDetailDrawer.js'
import { buildNodeCategoryCounts, filterNodes, type NodeCategoryTab, type NodeInfo } from './node-center-model.js'

export interface NodeCenterProps { isSplit?: boolean; inlineDrawer?: boolean }

const CATEGORY_TABS: ReadonlyArray<NodeCategoryTab> = ['all', 'local', 'remote', 'online', 'offline']
const CATEGORY_LABEL_KEYS: Readonly<Record<NodeCategoryTab, WebMessageKey>> = {
  all: 'common.all', local: 'nodes.local', remote: 'nodes.remote', online: 'common.online', offline: 'common.offline',
}
const parseNodeCategoryTab = createCategoryTabParser(CATEGORY_TABS)

export function NodeCenter({ isSplit = false, inlineDrawer = false }: NodeCenterProps): React.JSX.Element {
  const nodes = (useNodes() as NodeInfo[]) ?? []
  const { refreshNodes } = useStoreActions()
  const { t } = useWebLocale()
  const nav = useCenterDrawerNavigation({
    kind: 'nodes', isSplit, items: nodes, createId: 'new',
    readSelectedId: (target) => target.nodeId,
    buildTarget: (nodeId) => (nodeId !== undefined ? { kind: 'nodes', nodeId } : { kind: 'nodes' }),
  })
  const counts = useMemo(() => buildNodeCategoryCounts(nodes), [nodes])
  const getLabel = useCallback((key: NodeCategoryTab) => t(CATEGORY_LABEL_KEYS[key]), [t])
  const filters = useCenterFilters({
    isSplit, queryKey: 'nodes-query', tabKey: 'nodes-category-tab', defaultTab: 'all',
    tabs: CATEGORY_TABS, parseTab: parseNodeCategoryTab, counts, getLabel,
  })
  const filteredNodes = useMemo(
    () => filterNodes(nodes, { query: filters.query, categoryTab: filters.activeTab }),
    [nodes, filters.query, filters.activeTab],
  )

  return (
    <ResourceCenter
      dataView="node-center"
      className={isSplit ? 'node-center is-split' : 'node-center'}
      icon="cpu"
      title={t('nodes.title')}
      toolbarLabel={t('nodes.filterAria')}
      searchPlaceholder={t('nodes.searchPlaceholder')}
      searchAriaLabel={t('nodes.searchAria')}
      clearSearchLabel={t('nodes.searchClear')}
      resetFiltersLabel={t('nodes.resetFilters')}
      emptyTitle={t('nodes.emptyTitle')}
      emptyHint={t('nodes.emptyHint')}
      {...filters.resourceProps}
      actions={
        <ToolbarAction
          variant="primary"
          icon="plus"
          onClick={nav.openCreate}
          title={t('nodes.connectTitle')}
          label={t('nodes.connect')}
        />
      }
      overlays={
        <NodeDetailDrawer
          node={nav.isCreating ? null : nav.selectedItem}
          open={nav.isDrawerOpen}
          isNew={nav.isCreating}
          onClose={nav.close}
          onRefresh={refreshNodes}
          inline={inlineDrawer}
        />
      }
      items={filteredNodes}
      getItemKey={(node) => node.id}
      renderItem={(node) => (
        <NodeCard node={node} selected={nav.selectedId === node.id} onSelect={() => nav.select(node.id)} />
      )}
    />
  )
}
