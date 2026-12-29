import { ConversationList } from './ConversationList.js'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useConversationPreview } from '@helmx/plugin-client'
import { parseNavigationTarget } from '@helmx/protocol/browser'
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
import { usePagedOverview } from './use-paged-overview.js'
import { useConversationGrouping, useDirectoryMembers, type ScopeIssue } from './use-conversation-grouping.js'
import { GroupComposerHost } from '../conversation/GroupComposerHost.js'
import { useLastCreatedProfileId } from '../profiles/last-created-profile.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { serverNow } from '../lib/server-clock.js'
import type { ResolvedTarget } from '../lib/types.js'
import {
  useAuthConnection, useGroupedUi, useLocationTargets,
  useHelmxSelector, usePluginCatalogReady, usePlugins, useProfilesSlice, useStoreActions,
} from '../lib/store-context.js'
import { DeleteImpactSummary } from '../shell/DeleteImpactSummary.js'
import { BatchActionBar } from '../ui/BatchActionBar.js'
import { NewTopicButton } from '../shell/NewTopicButton.js'
import { buildNewTopicCandidates } from '../shell/sidebar-model.js'
import { useActivityBackground, useReadingTargets, useViewedConversations } from '../shell/use-attention-indicator.js'
import { useCollapsibleGroups } from '../shell/use-collapsible-groups.js'
import { ConversationRowMenuHost } from '../ui/ConversationRowMenuPlugins.js'
import {
  batchModeToggleLabel, buildOverviewActiveFilters, conversationGroupOptions, getOverviewSearchDebounceMs,
  overviewFilterParamsRepair, limitOverviewSearch, overviewProjectLabel, overviewRowId, parseOverviewFilterParams,
  type ConversationOpenRequest, type OverviewBucketFilter, type OverviewFilterParamKey, type OverviewFilterState, type OverviewGroupBy,
} from './overview-model.js'

export interface ConversationOverviewProps {
  isSplit?: boolean
  active?: boolean
  target?: Extract<ResolvedTarget, { kind: 'overview' }>
}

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

export function ConversationOverview({ isSplit = false, active = true, target: frame }: ConversationOverviewProps): ReactNode {
  const { t } = useWebLocale()
  const { primaryTarget, rightTarget } = useLocationTargets()
  const { openTarget, setScreenParams } = useStoreActions()
  const target = frame ?? (isSplit ? rightTarget : primaryTarget)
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
  const removedGroup = catalogReady && isConversationGroupKey(filters.groupBy) && !grouping.groupingDirectoryRegistered
  useEffect(() => {
    if (!active) return
    const repair = overviewFilterParamsRepair(params)
    if (!fixed && issue?.status === 'invalid') setScreenParams({ ...repair, scope: undefined }, { split: isSplit })
    else if (redundantGroup || removedGroup) setScreenParams({ ...repair, group: undefined }, { split: isSplit })
    else if (repair) setScreenParams(repair, { split: isSplit })
  }, [active, params, fixed, issue?.status, redundantGroup, removedGroup, setScreenParams, isSplit])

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
    <OverviewContent key={fixedScope} active={active} isSplit={isSplit} title={title} fixedScope={fixedScope} params={params}
      filters={filters} grouping={grouping} />
  )
}

function OverviewContent({ isSplit, active, title, fixedScope, params: overviewParams, filters: routeFilters, grouping }: {
  active: boolean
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
  const byId = useHelmxSelector(state => state.summaryById)
  const plugins = usePlugins()
  const groupedUi = useGroupedUi()
  const { profiles, assetsLoaded } = useProfilesSlice()
  const { authenticated } = useAuthConnection()
  const { bucket: bucketFilter, profileId: profileFilter, nodeId: nodeFilter, project: projectFilter, source: sourceFilter, query: routeQueryFilter } = routeFilters
  const { all: allDirectories, directories, groupingDirectory, groupBy, scope, independent } = grouping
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

  const { workLabels } = useConversationTracking(allDirectories, scope)
  const pendingAsksByConv = useHelmxSelector(s => s.pendingAsksByConv)
  const isArchivedView = bucketFilter === 'archived'
  const searchPending = searchDraft.trim() !== routeQueryFilter.trim()
  const groupingDay = useGroupingDay(routeFilters.groupBy === 'date')
  const { activeCollapsedKeys, toggleGroupCollapsed } = useCollapsibleGroups(searchDraft, { persistKey: isSplit ? 'overview-split-collapsed-groups' : 'overview-collapsed-groups', scopeKey: fixedScope, tier: 'local' })
  const page = usePagedOverview({
    filters: routeFilters, enabled: authenticated && (assetsLoaded || byId.size > 0) && !searchPending,
    scope: overviewParams?.scope, day: groupingDay, active, background, profiles,
    viewed: viewedConversationIds, collapsed: activeCollapsedKeys, locale, t,
  })
  const { counts: bucketCounts, cards: visibleCards, sections, hasMore, loading, error, load, nextKey, openGroup, options } = page
  const pageMembership = useDirectoryMembers(directories, visibleCards.map(card => card.root.id))
  const visibleCount = bucketCounts[bucketFilter]
  const toggleGroup = (key: string) => {
    toggleGroupCollapsed(key)
    if (activeCollapsedKeys.has(key)) openGroup(key)
  }
  const dataReady = !searchPending && (page.ready || !!error)
  const { profiles: profileOptions, nodes: nodeOptions, sources } = options
  const automatedCount = sources.automated
  const automatedNeedsAttentionCount = options.automatedNeedsAttention
  const sourcePoolTotal = isArchivedView ? sources.archived : sourceFilter === 'all' ? sources.human + automatedCount : sources[sourceFilter]
  const moreRef = useRef<HTMLDivElement>(null)
  const syncError = page.stale && page.ready && error
  const showMore = hasMore && dataReady && !syncError
  const [moreFocused, setMoreFocused] = useState(false)
  useIsomorphicLayoutEffect(() => {
    if (showMore || !moreFocused) return
    const footer = moreRef.current
    if (footer?.contains(footer.ownerDocument.activeElement)) {
      const rows = footer.closest('.screen-host-body')?.querySelectorAll<HTMLButtonElement>('.overview-card-open:not([disabled])')
      const target = rows?.[rows.length - 1] ?? viewMenuRef.current
      target?.focus()
    }
    setMoreFocused(false)
  }, [showMore, moreFocused])
  useEffect(() => {
    const target = moreRef.current
    if (!target || !dataReady || !nextKey || loading || error || typeof IntersectionObserver !== 'function') return
    let observing = true
    const stop = () => {
      observing = false
      observer.disconnect()
    }
    const observer = new IntersectionObserver(entries => {
      if (!observing || !entries.some(entry => entry.isIntersecting)) return
      stop()
      load()
    }, { root: target.closest('.screen-host-body'), rootMargin: '0px 0px 160px' })
    observer.observe(target)
    return stop
  }, [dataReady, nextKey, loading, error, load])
  const groupLinks = directory?.links?.filter(link => !fixedGroup?.archived || !link.activeOnly)
  const activeFilters = useMemo(
    () => buildOverviewActiveFilters({ ...(!fixedScope && { scope, independent }), project: projectFilter, profileId: profileFilter, nodeId: nodeFilter, source: sourceFilter, archivedView: isArchivedView, profileOptions, t }),
    [fixedScope, scope, independent, projectFilter, profileFilter, nodeFilter, sourceFilter, isArchivedView, profileOptions, t],
  )
  const anySubFilterActive = activeFilters.length > 0 || searchDraft.trim() !== ''
  const anyFilterActive = bucketFilter !== 'all' || anySubFilterActive
  const showFirstTopic = page.ready && fixedGroup && !fixedGroup.archived && !directory?.homeParams
    && (sources.human + sources.automated + sources.archived === 0 || firstTopicPending) && !anyFilterActive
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
  const renderedRoots = useMemo(() => sections.flatMap(section => section.collapsed ? [] : section.rows.map(row => row.root)), [sections])
  const batch = useOverviewBatch(page.selection, isArchivedView, overviewParams?.scope)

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
  const newTopicCandidates = useMemo(() => {
    const sidebarItems = groupedUi.sidebarItems
    const conversations = sidebarItems.flatMap(({ spec }) => {
      const target = parseNavigationTarget(spec.target)
      const pinned = target?.kind === 'conversation' ? byId.get(target.conversationId) : undefined
      return pinned ? [pinned] : []
    })
    return buildNewTopicCandidates({ profiles, conversations, plugins, sidebarItems, locale }, lastCreatedProfileId)
  }, [profiles, byId, plugins, groupedUi.sidebarItems, locale, lastCreatedProfileId])

  const statsSubtitle = searchDraft.trim() ? t('shell.overview.searchResults', { count: visibleCount })
    : isArchivedView
      ? anySubFilterActive ? t('shell.overview.statsArchivedFiltered', { count: bucketCounts.archived, total: sourcePoolTotal }) : t('shell.overview.statsArchived', { count: bucketCounts.archived })
      : anyFilterActive ? t('shell.overview.statsFiltered', { count: visibleCount, total: sourcePoolTotal }) : t('shell.overview.stats', { count: visibleCount })

  const projectSelectOptions = useMemo(() => {
    const base = options.projects.map(({ id: value, label }) => ({ value, label }))
    if (projectFilter && !base.some(option => option.value === projectFilter)) base.unshift({ value: projectFilter, label: overviewProjectLabel(projectFilter) || projectFilter })
    return [{ value: '', label: t('shell.overview.projectFilter') }, ...base]
  }, [options.projects, projectFilter, t])

  // 高级筛选只在能真正改变结果时出现；深链已带入的维度即使当前无效果也保留控件供调整与清除。
  const showSourceFilter = !isArchivedView && (automatedCount > 0 || sourceFilter !== 'human')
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
  const showProjectFilter = options.projects.length + Number(options.hasUnspecifiedProject) > 1 || projectFilter !== ''
  const showProfileFilter = profileOptions.length > 1 || profileFilter !== ''
  const showNodeFilter = nodeOptions.length > 1 || nodeFilter !== ''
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
      subtitle={page.ready ? <span className="tabular-nums">{statsSubtitle}</span> : undefined}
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
                  if (searchPending || loading || error || visibleCount !== 1) return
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
              ...(sources.archived > 0 || isArchivedView ? [{ value: 'archived' as const, label: t('shell.overview.filterArchived'), badge: <TabCount>{bucketCounts.archived}</TabCount> }] : []),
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
      banner={syncError ? (
        <div className="callout callout-warn" role="alert">
          <span className="callout-text">{t('shell.overview.syncFailed')} {syncError}</span>
          <Button size="xs" onClick={() => load(undefined, true)}>{t('common.retry')}</Button>
        </div>
      ) :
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
      {page.coverage && ((!isArchivedView && page.coverage.tracking === 'unavailable') ||
        (!!routeQueryFilter.trim() && page.coverage.unavailableDirectories.length > 0)) && (
        <div className="callout callout-warn" role="status">
          {!isArchivedView && page.coverage.tracking === 'unavailable' && <div>{t('shell.overview.trackingUnavailable')}</div>}
          {!!routeQueryFilter.trim() && page.coverage.unavailableDirectories.length > 0 && (
            <div title={page.coverage.unavailableDirectories.join(', ')}>{t('shell.overview.directorySearchUnavailable')}</div>
          )}
        </div>
      )}
      {batch.batchMode && (
        <div className="overview-batch-bar-wrap">
          <BatchActionBar className="overview-batch-bar" busy={batch.busy} selectedCount={batch.selectedIds.size}
            selectableCount={batch.selectableCount}
            isAllSelected={batch.isAllSelected} deleting={batch.deleting} deleteDisabled={batch.deleteDisabled}
            onExit={batch.exitBatchMode} onToggleSelectAll={batch.toggleSelectAll}
            confirmOpen={batch.confirmOpen} onConfirmOpenChange={batch.setConfirmOpen}
            onRequestDelete={batch.requestDeleteConfirm} onConfirmDelete={() => void batch.executeBatchDelete()}
            deleteConfirmChildren={batch.confirmOpen ? <DeleteImpactSummary mode="batch" targetIds={[...batch.selectedIds]} knownDescendantCount={batch.selectedDescendants} /> : undefined}
            extraActions={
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
              <Button size="sm" pending={batch.archiving} disabled={!batch.archiveCount || batch.busy} onClick={() => void batch.executeBatchArchive()}>
                {t(isArchivedView
                  ? batch.archiving ? 'shell.archived.restoring' : 'shell.archived.restoreCount'
                  : batch.archiving ? 'shell.agents.archiving' : 'shell.agents.archiveCount', { count: batch.archiveCount })}
              </Button>
            </>
          } />
          {batch.resolving && <LoadingState label={t(isArchivedView ? 'shell.overview.archiveSelectionLoading' : 'shell.overview.selectionLoading')} iconSize={13} />}
        </div>
      )}

      {!dataReady ? (
        <TriageCardGrid className="overview-grid" keyboardNav={false}>
          <div className="overview-empty overview-loading"><LoadingState label={t('shell.overview.loading')} iconSize={13} /></div>
        </TriageCardGrid>
      ) : showFirstTopic && directory ? (
        <GroupComposerHost draftScope={{ pluginId: directory.pluginId, id: fixedGroup.id }} isSplit={isSplit}
          onPendingDraftChange={setFirstTopicPending} />
      ) : !sections.length && error ? null : sections.length === 0 ? (
        <TriageCardGrid className="overview-grid" keyboardNav={false}>
          {!isArchivedView && !anyFilterActive && sourcePoolTotal === 0 ? (
            <EmptyState compact className="overview-empty" title={t(fixedScope ? 'shell.overview.emptyScope' : 'shell.overview.emptySystem')} />
          ) : (
            <div className="overview-empty">
              <span>{t(isArchivedView && sources.archived === 0 ? 'shell.overview.emptyArchived' : 'shell.overview.emptyFiltered')}</span>
              <Button variant="secondary" size="sm" icon="rotate-ccw" className="overview-clear-filters" onClick={clearAllFilters}>{t('shell.overview.clearFilters')}</Button>
            </div>
          )}
        </TriageCardGrid>
      ) : (
        <ConversationList sections={sections} toggleGroup={toggleGroup} anchorKey={JSON.stringify([overviewParams, searchDraft])}
          viewed={viewedConversationIds} isSplit={isSplit} onTarget={openTargetRequest} onSplit={openRightConversation}
          scopeKey={overviewParams?.scope} page={{ batch, groupingDirectory, projectDirectories: showProjectLabels ? pageMembership.directories : [], onSelectProject: handleSelectProject,
            showAutomated: () => applyFilterParam({ source: 'automated' }),
            searching: !!searchDraft.trim(), workLabels: isArchivedView ? undefined : workLabels, pendingAsksByConv,
            onWindowChange: page.onWindowChange, restored: page.restored, restoring: page.initialLoading }} />
      )}
      {(showMore || moreFocused) && (
        <div ref={moreRef} className="overview-empty">
          {error && !syncError && <span role="alert">{error}</span>}
          <Button size="sm" aria-disabled={loading || undefined} aria-busy={loading || undefined}
            onFocus={() => setMoreFocused(true)}
            onBlur={() => setMoreFocused(false)}
            onClick={() => { if (!loading) load(undefined, true) }}>
            {error ? t('common.retry') : t(isArchivedView ? 'shell.overview.loadMoreArchived' : 'shell.overview.loadMore', { count: page.loadedCount, total: visibleCount })}
          </Button>
        </div>
      )}
    </Screen>
    </ConversationRowMenuHost>
  )
}
