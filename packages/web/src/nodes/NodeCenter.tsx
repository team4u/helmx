import type * as React from 'react'
import { useMemo } from 'react'
import { Button, usePersistedState } from '@helmx/ui'
import type { WebMessageKey } from '../i18n/catalog.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useNodes, useStoreActions } from '../lib/store-context.js'
import { parseSearchQuery } from '../lib/persisted-view-state.js'
import { ResourceCenter } from '../ui/ResourceCenter.js'
import { buildCategoryPills, createCategoryTabParser } from '../ui/resource-center-model.js'
import { useCenterDrawerNavigation } from '../ui/use-center-drawer-navigation.js'
import { NodeCard } from './NodeCard.js'
import { NodeDetailDrawer } from './NodeDetailDrawer.js'
import {
  buildNodeCategoryCounts,
  filterNodes,
  type NodeCategoryTab,
  type NodeInfo,
} from './node-center-model.js'

export interface NodeCenterProps {
  isSplit?: boolean
  /** Render the detail drawer inline (uniform assertions for tests and SSR). */
  inlineDrawer?: boolean
}

const CATEGORY_TABS: ReadonlyArray<NodeCategoryTab> = ['all', 'local', 'remote', 'online', 'offline']
const CATEGORY_LABEL_KEYS: Readonly<Record<NodeCategoryTab, WebMessageKey>> = {
  all: 'common.all',
  local: 'nodes.local',
  remote: 'nodes.remote',
  online: 'common.online',
  offline: 'common.offline',
}
const parseNodeCategoryTab = createCategoryTabParser(CATEGORY_TABS)

/**
 * Full-screen Compute Nodes Center primary view container.
 */
export function NodeCenter({
  isSplit = false,
  inlineDrawer = false,
}: NodeCenterProps): React.JSX.Element {
  const nodes = (useNodes() as NodeInfo[]) ?? []
  const { refreshNodes } = useStoreActions()
  const nav = useCenterDrawerNavigation({
    kind: 'nodes',
    isSplit,
    items: nodes,
    createId: 'new',
    readSelectedId: (target) => target.nodeId,
    buildTarget: (nodeId) => (nodeId !== undefined ? { kind: 'nodes', nodeId } : { kind: 'nodes' }),
  })
  const { t } = useWebLocale()
  const scopeKey = isSplit ? 'split' : 'primary'
  const [query, setQuery] = usePersistedState<string>('nodes-query', '', {
    tier: 'session',
    scopeKey,
    parse: parseSearchQuery,
  })
  const [activeTab, setActiveTab] = usePersistedState<NodeCategoryTab>('nodes-category-tab', 'all', {
    tier: 'local',
    scopeKey,
    parse: parseNodeCategoryTab,
  })

  const categoryCounts = useMemo(() => buildNodeCategoryCounts(nodes), [nodes])
  const pills = useMemo(
    () => buildCategoryPills(CATEGORY_TABS, (key) => t(CATEGORY_LABEL_KEYS[key]), categoryCounts),
    [categoryCounts, t],
  )
  const filteredNodes = useMemo(
    () => filterNodes(nodes, { query, categoryTab: activeTab }),
    [nodes, query, activeTab],
  )

  return (
    <ResourceCenter
      dataView="node-center"
      className={isSplit ? 'node-center is-split' : 'node-center'}
      icon="cpu"
      title={t('nodes.title')}
      toolbarLabel={t('nodes.filterAria')}
      searchValue={query}
      onSearchChange={setQuery}
      searchPlaceholder={t('nodes.searchPlaceholder')}
      searchAriaLabel={t('nodes.searchAria')}
      clearSearchLabel={t('nodes.searchClear')}
      activeCategory={activeTab}
      onCategoryChange={setActiveTab}
      categories={pills}
      actions={
        <Button
          variant="primary"
          size="sm"
          icon="plus"
          onClick={nav.openCreate}
          title={t('nodes.connectTitle')}
        >
          <span className="pane-action-label">{t('nodes.connect')}</span>
        </Button>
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
        <NodeCard
          node={node}
          selected={nav.selectedId === node.id}
          onSelect={() => nav.select(node.id)}
        />
      )}
      emptyTitle={t('nodes.emptyTitle')}
      emptyHint={t('nodes.emptyHint')}
      canResetFilters={Boolean(query) || activeTab !== 'all'}
      resetFiltersLabel={t('nodes.resetFilters')}
      onResetFilters={() => {
        setQuery('')
        setActiveTab('all')
      }}
    />
  )
}
