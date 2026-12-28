import { ConversationList } from './ConversationList.js'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useConversationPreview } from '@helmx/plugin-client'
import {
  Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuPortal, DropdownMenuSeparator, DropdownMenuTrigger,
  EmptyState, HelmxIcon, IconButton, LoadingState, Popover, PopoverContent, PopoverHeader, PopoverPortal, PopoverTrigger, Screen, ScreenToolbar,
  isImeComposingEvent, useIsomorphicLayoutEffect,
  SearchBox, SegmentedControl, Select, TabCount, Tooltip, ToggleChip,
  TriageCardGrid,
} from '@helmx/ui'
import { conversationGroupTarget, conversationScopeKey, isConversationGroupKey } from './conversation-groups.js'
import { ConversationScopeStatus } from './ConversationScopeStatus.js'
import { useConversationTracking } from './use-conversation-tracking.js'
import { useOverviewBatch } from './use-overview-batch.js'
import { useArchivedOverview } from './use-archived-overview.js'
import { useConversationGrouping, type ScopeIssue } from './use-conversation-grouping.js'
import { GroupComposerHost } from '../conversation/GroupComposerHost.js'
import { useLastCreatedProfileId } from '../profiles/last-created-profile.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { serverNow } from '../lib/server-clock.js'
import {
  useAuthConnection, useConversations, useGroupedUi, useLocationTargets,
  useHelmxSelector, usePluginCatalogReady, usePlugins, useProfilesSlice, useStoreActions,
} from '../lib/store-context.js'
import { ConversationBatchBar } from '../shell/ConversationBatchBar.js'
import { NewTopicButton } from '../shell/NewTopicButton.js'
import { buildNewTopicCandidates } from '../shell/sidebar-model.js'
import { useActivityBackground, useReadingTargets, useViewedConversations } from '../shell/use-attention-indicator.js'
import { useCollapsibleGroups } from '../shell/use-collapsible-groups.js'
import { ConversationRowMenuHost } from '../ui/ConversationRowMenuPlugins.js'
import {
  batchModeToggleLabel, buildOverviewActiveFilters, buildOverviewCards,
  conversationSections, conversationGroupOptions, filterOverviewCards, getOverviewSearchDebounceMs, countMatchingBuckets, overviewFilterOptions, overviewFilterParamsRepair,
  limitOverviewSearch, overviewProjectLabel, overviewRowId,
  overviewShouldShowSectionHeaders, parseOverviewFilterParams, unreadResultTargets,
  type ConversationOpenRequest, type OverviewBucketFilter, type OverviewFilterParamKey, type OverviewFilterState, type OverviewGroupBy,
} from './overview-model.js'

export interface ConversationOverviewProps { isSplit?: boolean }

function useGroupingDay(active: boolean) {
  const [day, setDay] = useState(() => new Date(serverNow()).setHours(0, 0, 0, 0))
  useEffect(() => {
    if (!active) return
    let timer: ReturnType<typeof setTimeout>
    const refresh = () => {
      const now = serverNow()
      setDay(new Date(now).setHours(0, 0, 0, 0))
      timer = setTimeout(refresh, new Date(now).setHours(24, 0, 0, 0) - now)
    }
    refresh()
    return () => clearTimeout(timer)
  }, [active])
  return active ? day : undefined
}

export function ConversationOverview({ isSplit = false }: ConversationOverviewProps): ReactNode {
  const { t } = useWebLocale()
  const { primaryTarget, rightTarget } = useLocationTargets()
  const { openTarget, setScreenParams } = useStoreActions()
  const target = isSplit ? rightTarget : primaryTarget
  const params = target?.kind === 'overview' ? target.params : undefined
  const fixed = params?.fixed === '1'
  const fixedScope = fixed ? params.scope : undefined
  const filters = useMemo(() => parseOverviewFilterParams(params), [params])
  const grouping = useConversationGrouping(filters.groupBy, params?.scope)
  const { scope, independent, all } = grouping
  const catalogReady = usePluginCatalogReady()
  // Without a directory the independent filter would silently accept every root.
  let issue: ScopeIssue | undefined = grouping.scopeIssue
  if (fixed && !fixedScope) issue = { status: 'invalid' }
  if (!issue && fixedScope && independent && !all.length) issue = { status: catalogReady ? 'invalid' : 'loading' }
  const redundantGroup = !!fixedScope && !!grouping.groupingDirectory && (independent || filters.groupBy === scope?.directory.key)
  const removedArchiveGroup = filters.bucket === 'archived' && catalogReady && isConversationGroupKey(filters.groupBy) && !grouping.groupingDirectoryRegistered
  useEffect(() => {
    const repair = overviewFilterParamsRepair(params)
    if (!fixed && issue?.status === 'invalid') setScreenParams({ ...repair, scope: undefined }, { split: isSplit })
    else if (redundantGroup || removedArchiveGroup) setScreenParams({ ...repair, group: undefined }, { split: isSplit })
    else if (repair) setScreenParams(repair, { split: isSplit })
  }, [params, fixed, issue?.status, redundantGroup, removedArchiveGroup, setScreenParams, isSplit])

  const scopeLabel = independent ? t('shell.overview.independent')
    : scope && `${scope.directory.label} ${scope.group?.label ?? t('shell.scope.unlinked')}`
  const title = fixedScope && scopeLabel ? `${scopeLabel} · ${t('shell.overview.title')}` : t('shell.overview.title')
  return issue ? (
    <Screen topbar className={`conversation-overview${isSplit ? ' is-split' : ''}`} dataView="conversation-overview" icon="layout-grid" title={title}>
      <ConversationScopeStatus issue={issue} onClear={() => fixed
        ? openTarget({ kind: 'overview' }, { split: isSplit })
        : setScreenParams({ scope: undefined }, { split: isSplit })} />
    </Screen>
  ) : (
    <OverviewContent key={fixedScope} isSplit={isSplit} title={title} fixedScope={fixedScope} params={params}
      filters={filters} grouping={grouping} />
  )
}

function OverviewContent({ isSplit, title, fixedScope, params: overviewParams, filters: routeFilters, grouping }: {
  isSplit: boolean
  title: string
  fixedScope?: string
  params?: Record<string, string>
  filters: OverviewFilterState
  grouping: ReturnType<typeof useConversationGrouping<OverviewGroupBy>>
}): ReactNode {
  const { locale, t } = useWebLocale()
  const { openTarget, openRightConversation, setScreenParams } = useStoreActions()
  const previewConversation = useConversationPreview()
  const { background } = useActivityBackground()
  const viewedConversationIds = useViewedConversations(useReadingTargets(true))
  const conversations = useConversations()
  const plugins = usePlugins()
  const groupedUi = useGroupedUi()
  const { profiles, assetsLoaded } = useProfilesSlice()
  const { sseConnected } = useAuthConnection()
  const { bucket: bucketFilter, profileId: profileFilter, nodeId: nodeFilter, project: projectFilter, source: sourceFilter, query: routeQueryFilter } = routeFilters
  const { directories, groupingDirectory, groupBy, scope, independent, includeRoot } = grouping
  const fixedGroup = fixedScope ? scope?.group : undefined
  const directory = fixedGroup ? scope?.directory : undefined
  const groupDirectories = fixedScope ? directories.filter(d => !independent && d !== scope?.directory) : directories
  const [firstTopicPending, setFirstTopicPending] = useState(false)
  const [searchDraft, setSearchDraft] = useState(routeQueryFilter)
  const searchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const prevRouteQueryRef = useRef(routeQueryFilter)

  const clearSearchTimer = useCallback(() => {
    if (searchTimerRef.current !== null) { clearTimeout(searchTimerRef.current); searchTimerRef.current = null }
  }, [])
  useEffect(() => {
    if (prevRouteQueryRef.current === routeQueryFilter) return
    prevRouteQueryRef.current = routeQueryFilter
    clearSearchTimer()
    setSearchDraft((prev) => (prev === routeQueryFilter ? prev : routeQueryFilter))
  }, [routeQueryFilter, clearSearchTimer])
  useEffect(() => clearSearchTimer, [clearSearchTimer])

  // 窄容器（<= 680px）下搜索按需展开：仅在用户点开或深链/外部导航带入检索词时展开，空检索词 Esc 收起。
  const [searchOpen, setSearchOpen] = useState(() => routeQueryFilter.trim() !== '')
  const [filtersOpen, setFiltersOpen] = useState(false)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const searchToggleRef = useRef<HTMLButtonElement | null>(null)
  const filterTriggerRef = useRef<HTMLButtonElement | null>(null)
  const viewMenuRef = useRef<HTMLButtonElement | null>(null)
  const pendingSearchFocusRef = useRef(false)
  // 搜索收起或条件标签被移除后，焦点落到仍可见的工具栏入口（display:none 的入口 focus 无效，顺延到下一个），不停在 body
  const pendingToolbarFocusRef = useRef<'search' | 'filters' | null>(null)
  const focusToolbarEntry = useCallback((kind: 'search' | 'filters') => {
    const order = kind === 'search' ? [searchToggleRef, filterTriggerRef, viewMenuRef] : [filterTriggerRef, viewMenuRef, searchToggleRef]
    for (const ref of order) {
      const target = ref.current
      if (!target) continue
      target.focus({ preventScroll: true })
      if (document.activeElement === target) return
    }
  }, [])
  useEffect(() => { if (routeQueryFilter.trim() !== '') setSearchOpen(true) }, [routeQueryFilter])
  useEffect(() => {
    if (!searchOpen || !pendingSearchFocusRef.current) return
    pendingSearchFocusRef.current = false
    searchInputRef.current?.focus({ preventScroll: true })
  }, [searchOpen])
  const openSearch = useCallback(() => { pendingSearchFocusRef.current = true; setSearchOpen(true) }, [])
  const closeSearchFromKeyboard = useCallback(() => {
    if (!searchOpen) { focusToolbarEntry('search'); return }
    pendingToolbarFocusRef.current = 'search'
    setSearchOpen(false)
  }, [searchOpen, focusToolbarEntry])

  const applyFilterParam = useCallback((patch: Partial<Record<OverviewFilterParamKey, string | undefined>>) => setScreenParams(patch, { split: isSplit }), [setScreenParams, isSplit])
  const handleSearchChange = useCallback((value: string) => {
    const next = limitOverviewSearch(value)
    setSearchDraft(next)
    clearSearchTimer()
    if (fixedScope || !next) { applyFilterParam({ q: next || undefined }); return }
    searchTimerRef.current = setTimeout(() => { searchTimerRef.current = null; applyFilterParam({ q: next.trim() ? next : undefined }) }, getOverviewSearchDebounceMs())
  }, [applyFilterParam, clearSearchTimer, fixedScope])

  const clearAllFilters = useCallback(() => {
    clearSearchTimer()
    setSearchDraft('')
    applyFilterParam({ bucket: undefined, profile: undefined, node: undefined, project: undefined, source: undefined, q: undefined, scope: fixedScope })
  }, [applyFilterParam, clearSearchTimer, fixedScope])

  const { tracking, attention, failures, workLabels } = useConversationTracking(directories, scope)
  const pendingAsksByConv = useHelmxSelector(s => s.pendingAsksByConv)
  const cards = useMemo(() => buildOverviewCards({ conversations, background, profiles, plugins, viewedConversationIds, t, includeRoot, attention, failures, asks: pendingAsksByConv }),
    [conversations, background, profiles, plugins, viewedConversationIds, t, includeRoot, attention, failures, pendingAsksByConv])

  const isArchivedView = bucketFilter === 'archived'
  const filters = useMemo(() => ({
    profileId: profileFilter, nodeId: nodeFilter, project: projectFilter, source: sourceFilter, query: searchDraft, directories,
  }), [profileFilter, nodeFilter, projectFilter, sourceFilter, searchDraft, directories])
  const searchPending = searchDraft.trim() !== routeQueryFilter.trim()
  const showSectionHeaders = groupBy !== scope?.directory.key && overviewShouldShowSectionHeaders({ bucket: bucketFilter, profileId: profileFilter, nodeId: nodeFilter, project: projectFilter, groupBy })
  const groupingDay = useGroupingDay(groupBy === 'date')
  const { activeCollapsedKeys, toggleGroupCollapsed } = useCollapsibleGroups(searchDraft, { persistKey: isSplit ? 'overview-split-collapsed-groups' : 'overview-collapsed-groups', scopeKey: fixedScope, tier: 'local' })
  const archivePage = useArchivedOverview({
    conversations, background, profiles, plugins, filters, includeRoot, enabled: isArchivedView && !searchPending,
    scope: overviewParams?.scope, groupBy: routeFilters.groupBy, groupingDirectory, day: groupingDay, flat: !showSectionHeaders,
    collapsed: activeCollapsedKeys, locale, t,
  })
  const matching = useMemo(() => filterOverviewCards(cards, { ...filters, bucket: 'all' }), [cards, filters])
  const bucketCounts = useMemo(() => countMatchingBuckets(matching, archivePage.count), [matching, archivePage.count])
  const visibleCards = useMemo(() => bucketFilter === 'archived' ? archivePage.cards
    : bucketFilter === 'all' ? matching : matching.filter(card => card.bucket === bucketFilter), [matching, archivePage.cards, bucketFilter])
  const splitAuto = !isArchivedView && sourceFilter === 'all'
  const partitionAutomatedCards = useMemo(() => (splitAuto ? visibleCards.filter((c) => c.automated) : []), [visibleCards, splitAuto])
  const humanVisibleCards = useMemo(() => (splitAuto ? visibleCards.filter((c) => !c.automated) : visibleCards), [visibleCards, splitAuto])

  const sections = useMemo(() => isArchivedView ? archivePage.sections : conversationSections(humanVisibleCards, t, {
    flat: !showSectionHeaders, automated: partitionAutomatedCards,
    groupBy, directory: groupingDirectory, nowMs: groupingDay, tracking, collapsed: activeCollapsedKeys,
  }), [showSectionHeaders, isArchivedView, humanVisibleCards, archivePage.sections, groupBy, t, groupingDirectory, groupingDay, tracking, partitionAutomatedCards, activeCollapsedKeys])

  const { hasMore: archiveHasMore, loading: archiveLoading, error: archiveError, load: loadArchive, nextKey, openGroup: openArchiveGroup } = archivePage
  const toggleGroup = (key: string) => {
    toggleGroupCollapsed(key)
    if (isArchivedView && activeCollapsedKeys.has(key)) openArchiveGroup(key)
  }
  const dataReady = isArchivedView ? !searchPending && (archivePage.ready || !!archiveError) : conversations.length > 0 || (assetsLoaded && sseConnected)
  const archiveMoreRef = useRef<HTMLDivElement>(null)
  const showArchiveMore = isArchivedView && archiveHasMore && dataReady
  const [archiveMoreFocused, setArchiveMoreFocused] = useState(false)
  useIsomorphicLayoutEffect(() => {
    if (showArchiveMore || !archiveMoreFocused) return
    const footer = archiveMoreRef.current
    if (footer?.contains(footer.ownerDocument.activeElement)) {
      const rows = footer.closest('.screen-host-body')?.querySelectorAll<HTMLButtonElement>('.overview-card-open:not([disabled])')
      const target = rows?.[rows.length - 1] ?? viewMenuRef.current
      target?.focus()
    }
    setArchiveMoreFocused(false)
  }, [showArchiveMore, archiveMoreFocused])
  useEffect(() => {
    const target = archiveMoreRef.current
    if (!target || !dataReady || !nextKey || archiveLoading || archiveError || typeof IntersectionObserver !== 'function') return
    let observing = true
    const stop = () => {
      observing = false
      observer.disconnect()
    }
    const observer = new IntersectionObserver(entries => {
      if (!observing || !entries.some(entry => entry.isIntersecting)) return
      stop()
      loadArchive()
    }, { root: target.closest('.screen-host-body'), rootMargin: '0px 0px 160px' })
    observer.observe(target)
    return stop
  }, [dataReady, nextKey, archiveLoading, archiveError, loadArchive])
  const hasGroupConversations = useMemo(() => !!directory && !!fixedGroup && Array.from(directory.byConversation.values()).includes(fixedGroup), [directory, fixedGroup])
  const groupLinks = directory?.links?.filter(link => !fixedGroup?.archived || !link.activeOnly)
  const automatedCount = useMemo(() => cards.filter((c) => c.automated).length, [cards])
  const automatedNeedsAttentionCount = useMemo(() => cards.filter((c) => c.automated && c.bucket === 'needs_attention').length, [cards])
  const { profileOptions, nodeOptions, projectLabelByKey, available } = useMemo(
    () => overviewFilterOptions([...cards, ...archivePage.roots], automatedCount, sourceFilter),
    [cards, archivePage.roots, automatedCount, sourceFilter],
  )
  const sourcePoolTotal = isArchivedView ? archivePage.roots.length : sourceFilter === 'human' ? cards.length - automatedCount : sourceFilter === 'automated' ? automatedCount : cards.length
  const activeFilters = useMemo(
    () => buildOverviewActiveFilters({ ...(!fixedScope && { scope, independent }), project: projectFilter, profileId: profileFilter, nodeId: nodeFilter, source: sourceFilter, archivedView: isArchivedView, profileOptions, t }),
    [fixedScope, scope, independent, projectFilter, profileFilter, nodeFilter, sourceFilter, isArchivedView, profileOptions, t],
  )
  const anySubFilterActive = activeFilters.length > 0 || searchDraft.trim() !== ''
  const anyFilterActive = bucketFilter !== 'all' || anySubFilterActive
  const showFirstTopic = dataReady && fixedGroup && !fixedGroup.archived && !directory?.homeParams
    && (!hasGroupConversations || firstTopicPending) && !anyFilterActive
  useEffect(() => {
    const pending = pendingToolbarFocusRef.current
    if (pending === null) return
    pendingToolbarFocusRef.current = null
    focusToolbarEntry(pending)
  }, [searchOpen, activeFilters, focusToolbarEntry])
  const removeFilterFromChip = useCallback((param: OverviewFilterParamKey) => {
    pendingToolbarFocusRef.current = 'filters'
    applyFilterParam({ [param]: undefined })
  }, [applyFilterParam])
  const clearAllFiltersFromChip = useCallback(() => {
    pendingToolbarFocusRef.current = 'filters'
    clearAllFilters()
  }, [clearAllFilters])
  const readTargets = useMemo(() => unreadResultTargets(visibleCards), [visibleCards])
  const renderedRoots = useMemo(() => sections.flatMap(section => section.collapsed ? [] : section.items.filter(card => !card.childMatch).map(card => card.root)), [sections])
  const batch = useOverviewBatch(renderedRoots, readTargets, isArchivedView ? archivePage.selection : undefined, overviewParams?.scope)

  const openTargetRequest = useCallback(
    (req: ConversationOpenRequest, origin?: HTMLElement) => previewConversation(req.conversationId, req.highlightEntryId, origin, { askId: req.askId }),
    [previewConversation],
  )
  const handleSelectProject = useCallback((key: string) => {
    focusToolbarEntry('filters')
    applyFilterParam({ scope: key })
  }, [applyFilterParam, focusToolbarEntry])
  const showProjectLabels = !fixedScope && !independent && !scope?.group && !groupingDirectory
  const lastCreatedProfileId = useLastCreatedProfileId()
  const newTopicCandidates = useMemo(() => buildNewTopicCandidates({ profiles, conversations, plugins, sidebarItems: groupedUi.sidebarItems, locale }, lastCreatedProfileId), [profiles, conversations, plugins, groupedUi.sidebarItems, locale, lastCreatedProfileId])

  const statsSubtitle = searchDraft.trim() ? t('shell.overview.searchResults', { count: isArchivedView ? bucketCounts.archived : visibleCards.length })
    : isArchivedView
      ? anySubFilterActive ? t('shell.overview.statsArchivedFiltered', { count: bucketCounts.archived, total: sourcePoolTotal }) : t('shell.overview.statsArchived', { count: bucketCounts.archived })
      : anyFilterActive ? t('shell.overview.statsFiltered', { count: visibleCards.length, total: sourcePoolTotal }) : t('shell.overview.stats', { count: visibleCards.length })

  const projectSelectOptions = useMemo(() => {
    const base = Array.from(projectLabelByKey, ([value, label]) => ({ value, label }))
    if (projectFilter && !projectLabelByKey.has(projectFilter)) base.unshift({ value: projectFilter, label: overviewProjectLabel(projectFilter) || projectFilter })
    return [{ value: '', label: t('shell.overview.projectFilter') }, ...base]
  }, [projectLabelByKey, projectFilter, t])

  // 高级筛选只在能真正改变结果时出现；深链已带入的维度即使当前无效果也保留控件供调整与清除。
  const showSourceFilter = !isArchivedView && available.source
  const selectFilter = (key: 'project' | 'profile' | 'node' | 'source', value: string, options: { value: string; label: string }[]) => (
    <Select
      size="sm"
      className="overview-filter-select"
      aria-label={t(`shell.overview.${key}FilterLabel`)}
      value={value}
      options={options}
      onChange={event => applyFilterParam({ [key]: event.target.value === (key === 'source' ? 'human' : '') ? undefined : event.target.value })}
    />
  )
  const showProjectFilter = available.project || projectFilter !== ''
  const showProfileFilter = available.profile || profileFilter !== ''
  const showNodeFilter = available.node || nodeFilter !== ''
  const showFilterEntry = (!fixedScope && directories.length > 0) || showProjectFilter || showProfileFilter || showNodeFilter || showSourceFilter

  return (
    <ConversationRowMenuHost roots={renderedRoots} isSplit={isSplit}>
    <Screen
      topbar
      layout="contained"
      className={`conversation-overview${isSplit ? ' is-split' : ''}`}
      dataView="conversation-overview"
      icon={directory?.icon ?? 'layout-grid'}
      title={title}
      subtitle={<span className="tabular-nums">{statsSubtitle}</span>}
      actions={<>
        {!!groupLinks?.length && directory && fixedGroup && <DropdownMenu>
          <DropdownMenuTrigger asChild><IconButton size="sm" icon="more" label={t('shell.sidebar.groupActions', { label: fixedGroup.label })} /></DropdownMenuTrigger>
          <DropdownMenuPortal><DropdownMenuContent align="end">
            {groupLinks.map(link => <DropdownMenuItem key={link.label} icon={link.icon}
              onSelect={() => openTarget(conversationGroupTarget(directory, fixedGroup.id, link.params), { split: isSplit })}>{link.label}</DropdownMenuItem>)}
          </DropdownMenuContent></DropdownMenuPortal>
        </DropdownMenu>}
        {!showFirstTopic && !scope?.group?.archived && <NewTopicButton variant="toolbar" profileId={profileFilter || undefined} scope={independent ? null : scope} className={scope?.group ? 'overview-scoped-newtopic-btn' : 'overview-newtopic-btn'} candidates={newTopicCandidates} profiles={profiles} panel={isSplit ? 'split' : 'primary'} />}
      </>}
      toolbar={
        <ScreenToolbar
          className="overview-toolbar"
          label={title}
          actions={
            <div className="overview-toolbar-entries" data-search-open={searchOpen ? 'true' : undefined}>
              {showFilterEntry && (
                <Popover open={filtersOpen} onOpenChange={setFiltersOpen}>
                  <PopoverTrigger asChild>
                    <Button
                      ref={filterTriggerRef}
                      size="sm"
                      variant="secondary"
                      icon="list-filter"
                      className="overview-filter-trigger"
                      data-active={activeFilters.length > 0 ? 'true' : undefined}
                      aria-label={activeFilters.length > 0 ? `${t('shell.overview.advancedFilters')} (${activeFilters.length})` : t('shell.overview.advancedFilters')}
                    >
                      <span className="pane-action-label">{t('shell.overview.advancedFilters')}{activeFilters.length > 0 ? ` (${activeFilters.length})` : ''}</span>
                    </Button>
                  </PopoverTrigger>
                  <PopoverPortal>
                    <PopoverContent className="overview-filter-popover" align="end" sideOffset={4} aria-label={t('shell.overview.advancedFilters')}>
                      <PopoverHeader title={t('shell.overview.advancedFilters')} divider />
                      <div className="overview-filter-fields">
                        {!fixedScope && directories.map((directory) => (
                          <Select
                            key={directory.key} size="sm" searchable className="overview-filter-select" aria-label={directory.label}
                            value={scope?.directory === directory ? conversationScopeKey(directory, scope.group?.id) : ''}
                            options={[
                              { value: '', label: `${directory.label} · ${t('shell.scope.all')}` },
                              { value: conversationScopeKey(directory), label: t('shell.scope.unlinked') },
                              ...Array.from(directory.groups.values()).filter((g) => !g.archived || g === scope?.group).map((g) => ({ value: conversationScopeKey(directory, g.id), label: g.label })),
                            ]}
                            onChange={(e) => applyFilterParam({ scope: e.target.value || undefined })}
                          />
                        ))}
                        {showProjectFilter && selectFilter('project', projectFilter, projectSelectOptions)}
                        {showProfileFilter && selectFilter('profile', profileFilter, [
                          { value: '', label: t('shell.overview.profileFilter') },
                          ...profileOptions.map(({ id, label }) => ({ value: id, label })),
                        ])}
                        {showNodeFilter && selectFilter('node', nodeFilter, [
                          { value: '', label: t('shell.overview.nodeFilter') },
                          ...nodeOptions.map(id => ({ value: id, label: id === 'local' ? t('common.localMachine') : id })),
                        ])}
                        {showSourceFilter && selectFilter('source', sourceFilter, [
                          { value: 'human', label: t('shell.overview.sourceHuman') },
                          { value: 'automated', label: automatedCount > 0 ? t('shell.overview.sourceAutomatedWithCount', { count: automatedCount }) : t('shell.overview.sourceAutomated') },
                          { value: 'all', label: t('shell.overview.sourceFilter') },
                        ])}
                      </div>
                    </PopoverContent>
                  </PopoverPortal>
                </Popover>
              )}
              <DropdownMenu>
                <Tooltip content={t('shell.overview.viewMenu')} side="top">
                  <DropdownMenuTrigger asChild>
                    <IconButton ref={viewMenuRef} variant="ghost" size="sm" className="overview-view-menu-btn" active={batch.batchMode} icon={<HelmxIcon name="more" size={14} />} aria-label={t('shell.overview.viewMenu')} />
                  </DropdownMenuTrigger>
                </Tooltip>
                <DropdownMenuPortal>
                  <DropdownMenuContent className="pane-more-popover" align="end" sideOffset={4}>
                    <DropdownMenuLabel>{t('shell.overview.groupByLabel')}</DropdownMenuLabel>
                    {conversationGroupOptions(groupDirectories, t).map((opt) => (
                      <DropdownMenuItem
                        key={opt.value}
                        icon={opt.icon}
                        checked={groupBy === opt.value}
                        aria-checked={groupBy === opt.value}
                        data-group-by-option={opt.value}
                        onSelect={() => applyFilterParam({ group: opt.value === 'status' ? undefined : opt.value })}
                      >
                        {opt.label}
                      </DropdownMenuItem>
                    ))}
                    <DropdownMenuSeparator />
                    <DropdownMenuItem icon="check-square" checked={batch.batchMode} aria-checked={batch.batchMode} data-overview-action="batch" disabled={batch.busy} onSelect={() => batch.toggleBatchMode()}>
                      {batchModeToggleLabel(batch.batchMode, t)}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenuPortal>
              </DropdownMenu>
              <IconButton ref={searchToggleRef} variant="ghost" size="sm" className="overview-search-toggle" icon={<HelmxIcon name="search" size={13} />} aria-label={t('shell.overview.openSearch')} data-search-toggle="true" onClick={openSearch} />
              <SearchBox
                variant="toolbar"
                size="sm"
                className="overview-search-box"
                inputRef={searchInputRef}
                value={searchDraft}
                onChange={handleSearchChange}
                onCleared={() => { clearSearchTimer(); setSearchDraft(''); applyFilterParam({ q: undefined }) }}
                placeholder={t('shell.overview.searchPlaceholder')}
                ariaLabel={t('shell.overview.searchLabel')}
                clearLabel={t('common.clearSearch')}
                onKeyDown={(e) => {
                  if (e.defaultPrevented || isImeComposingEvent(e) || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
                  if (e.key === 'Escape' && !searchDraft) closeSearchFromKeyboard()
                  if (e.key !== 'Enter' || batch.batchMode || !anyFilterActive || visibleCards.length !== 1) return
                  if (isArchivedView && (searchPending || archivePage.loading || archivePage.error || archivePage.count !== 1)) return
                  e.preventDefault()
                  previewConversation(overviewRowId(visibleCards[0]!), undefined, e.currentTarget)
                }}
              />
            </div>
          }
        >
          <SegmentedControl<OverviewBucketFilter>
            size="sm"
            value={bucketFilter}
            aria-label={t('shell.overview.title')}
            onValueChange={(value) => applyFilterParam({ bucket: value === 'all' ? undefined : value })}
            items={[
              { value: 'all', label: t('common.all'), badge: <TabCount>{bucketCounts.all}</TabCount> },
              { value: 'needs_attention', label: t('status.needsAttention'), badge: <TabCount>{bucketCounts.needs_attention}</TabCount> },
              { value: 'unread_done', label: t('shell.overview.filterUnread'), badge: <TabCount>{bucketCounts.unread_done}</TabCount> },
              { value: 'running', label: t('shell.overview.filterRunning'), badge: <TabCount>{bucketCounts.running}</TabCount> },
              ...(archivePage.roots.length > 0 || isArchivedView ? [{ value: 'archived' as const, label: t('shell.overview.filterArchived'), badge: <TabCount>{bucketCounts.archived}</TabCount> }] : []),
            ]}
          />
          {activeFilters.length > 0 && (
            <div className="overview-active-filters" role="group" aria-label={t('shell.overview.activeFilters')}>
              {activeFilters.map((filter) => (
                <ToggleChip
                  key={filter.kind}
                  size="sm"
                  selected
                  icon={filter.icon}
                  className="overview-filter-chip"
                  title={filter.clearLabel}
                  aria-label={filter.clearLabel}
                  onClick={() => removeFilterFromChip(filter.param)}
                >
                  {filter.label}
                </ToggleChip>
              ))}
              <Button variant="inline" size="xs" className="overview-clear-filters-inline" onClick={clearAllFiltersFromChip}>{t('shell.overview.clearFilters')}</Button>
            </div>
          )}
        </ScreenToolbar>
      }
      banner={
        !isArchivedView && sourceFilter === 'human' && automatedNeedsAttentionCount > 0 ? (
          <div className="callout callout-warn overview-automated-banner" role="status">
            <HelmxIcon name="alert-triangle" size={13} />
            <span className="callout-text">{t('shell.overview.automatedNeedsAttention', { count: automatedNeedsAttentionCount })}</span>
            <Button size="xs" className="overview-automated-banner-btn" onClick={() => applyFilterParam({ source: 'automated', bucket: 'needs_attention' })}>
              {t('shell.overview.viewAutomatedAttention')}
            </Button>
          </div>
        ) : undefined
      }
    >
      {batch.batchMode && (
        <div className="overview-batch-bar-wrap">
          <ConversationBatchBar className="overview-batch-bar" batch={batch} restore={isArchivedView} busy={batch.resolving || !!batch.patching}
            canSelectMore={batch.haveMissingGroups} extraActions={
            <>
              {batch.pinTargets.length > 0 && (
                <Button size="sm" icon={batch.pin ? 'pin' : 'pin-off'} disabled={batch.busy} pending={batch.patching === 'pin'} onClick={() => void batch.patch('pin')}>
                  {t(batch.pin ? 'shell.overview.batchPin' : 'shell.overview.batchUnpin', { count: batch.pinTargets.length })}
                </Button>
              )}
              {batch.unread.length > 0 && (
                <Button size="sm" icon="check" className="overview-batch-mark-read-btn" disabled={batch.busy} pending={batch.patching === 'read'} onClick={() => void batch.patch('read')}>
                  {t('shell.overview.markSelectedRead', { count: batch.unread.length })}
                </Button>
              )}
            </>
          } />
          {batch.resolving && <LoadingState label={t('shell.overview.archiveSelectionLoading')} iconSize={13} />}
        </div>
      )}

      {!dataReady ? (
        <TriageCardGrid className="overview-grid" keyboardNav={false}>
          <div className="overview-empty overview-loading"><LoadingState label={t('shell.overview.loading')} iconSize={13} /></div>
        </TriageCardGrid>
      ) : showFirstTopic && directory ? (
        <GroupComposerHost draftScope={{ pluginId: directory.pluginId, id: fixedGroup.id }} isSplit={isSplit}
          onPendingDraftChange={setFirstTopicPending} />
      ) : isArchivedView && !sections.length && archiveError ? null : sections.length === 0 ? (
        <TriageCardGrid className="overview-grid" keyboardNav={false}>
          {!isArchivedView && !anyFilterActive && sourcePoolTotal === 0 ? (
            <EmptyState compact className="overview-empty" title={t(fixedScope ? 'shell.overview.emptyScope' : 'shell.overview.emptySystem')} />
          ) : (
            <div className="overview-empty">
              <span>{t(isArchivedView && archivePage.roots.length === 0 ? 'shell.overview.emptyArchived' : 'shell.overview.emptyFiltered')}</span>
              <Button variant="secondary" size="sm" icon="rotate-ccw" className="overview-clear-filters" onClick={clearAllFilters}>{t('shell.overview.clearFilters')}</Button>
            </div>
          )}
        </TriageCardGrid>
      ) : (
        <ConversationList sections={sections} toggleGroup={toggleGroup} anchorKey={JSON.stringify([overviewParams, searchDraft])}
          viewed={viewedConversationIds} isSplit={isSplit} onTarget={openTargetRequest} onSplit={openRightConversation}
          scopeKey={overviewParams?.scope} page={{ batch, groupingDirectory, projectDirectories: showProjectLabels ? directories : [], onSelectProject: handleSelectProject,
            showAutomated: () => applyFilterParam({ source: 'automated' }),
            searching: !!searchDraft.trim(), workLabels: isArchivedView ? undefined : workLabels, pendingAsksByConv }} />
      )}
      {(showArchiveMore || archiveMoreFocused) && (
        <div ref={archiveMoreRef} className="overview-empty">
          {archiveError && <span role="alert">{archiveError}</span>}
          <Button size="sm" aria-disabled={archiveLoading || undefined} aria-busy={archiveLoading || undefined}
            onFocus={() => setArchiveMoreFocused(true)}
            onBlur={() => setArchiveMoreFocused(false)}
            onClick={() => { if (!archiveLoading) loadArchive(undefined, true) }}>
            {archiveError ? t('common.retry') : t('shell.overview.loadMoreArchived', { count: visibleCards.length, total: bucketCounts.archived })}
          </Button>
        </div>
      )}
    </Screen>
    </ConversationRowMenuHost>
  )
}
