import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Button, EmptyState, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuPortal, DropdownMenuTrigger,
  HelmxIcon, IconButton, PointDropdownMenu, SearchBox, SegmentedControl, StatusLight, TabCount,
  WorkingSetActionBar, WorkingSetControlRow, WorkingSetList, WorkingSetSection, isImeComposingEvent, useContextMenuTrigger, usePersistedState,
} from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useHelmxExternalStore, useStoreActions } from '../lib/store-context.js'
import { conversationGroupTarget, conversationScopeKey, type ConversationDirectory } from '../overview/conversation-groups.js'
import { ConversationScopeStatus } from '../overview/ConversationScopeStatus.js'
import { sidebarAttention, sidebarDirectoryRows, type SidebarScope } from '../overview/sidebar-conversation-groups.js'
import { composeAttentionSummary, type GlobalAttentionIndicator } from './attention-model.js'
import { startNewTopic } from './contextual-new-topic.js'
import { SidebarConversationList, type SidebarConversationListProps } from './SidebarConversationList.js'
import { useAttentionTrees } from './use-attention-indicator.js'
import { useCollapsibleGroups } from './use-collapsible-groups.js'
import { useSidebarPosition, type SidebarNavigation } from './use-sidebar-navigation.js'

interface NavigationProps extends SidebarConversationListProps { navigation: SidebarNavigation }

function Attention({ indicator }: { indicator?: GlobalAttentionIndicator }) {
  const { t } = useWebLocale()
  if (!indicator?.tone) return null
  const summary = composeAttentionSummary(indicator, t)
  return <span className="sidebar-scope-attention" title={summary}>
    {indicator.needsAttentionCount > 0 && <TabCount className="sidebar-directory-pending">{indicator.needsAttentionCount}</TabCount>}
    <StatusLight size="sm" tone={indicator.tone} aria-label={summary} />
  </span>
}

export function SidebarScopeTabs({ navigation, background, viewedConversationIds }: Omit<NavigationProps, 'store'>) {
  const { t } = useWebLocale()
  const trees = useAttentionTrees()
  const { directories, grouped, name, select, lastGroup } = navigation
  const attention = useMemo(() => sidebarAttention(directories, trees, background, viewedConversationIds), [directories, trees, background, viewedConversationIds])
  return <SegmentedControl size="sm" rootClassName="sidebar-scope-tabs" aria-label={t('shell.sidebar.navigationScope')}
    value={grouped ? 'grouped' : 'independent'} onValueChange={value => select(value === 'grouped' ? lastGroup : 'independent')}
    items={[
      { value: 'independent', label: t('shell.mobileNav.conversations'), badge: <Attention indicator={attention?.independent} /> },
      { value: 'grouped', label: <span className="truncate">{directories.length === 1 ? directories[0]!.tabLabel : name}</span>, badge: <Attention indicator={attention?.grouped} /> },
    ]} />
}

interface GroupRowProps extends SidebarScope {
  navigation: SidebarNavigation
  onNavigate?: () => void
  pinned: boolean
  togglePin: (key: string) => void
  attention?: GlobalAttentionIndicator
  heading?: boolean
}

function GroupRow({ directory, group, pinned, togglePin, navigation, onNavigate, attention, heading }: GroupRowProps) {
  const { t } = useWebLocale()
  const { openTarget } = useStoreActions()
  const store = useHelmxExternalStore()
  const [menuOpen, setMenuOpen] = useState(false)
  const contextMenu = useContextMenuTrigger({ returnFocusSelector: '.sidebar-directory-name', onOpen: () => setMenuOpen(false) })
  const key = conversationScopeKey(directory, group.id)
  const open = (params = directory.homeParams) => { openTarget(conversationGroupTarget(directory, group.id, params)); onNavigate?.() }
  const home = t('shell.sidebar.groupHome', { name: directory.label })
  const title = [group.label, heading && home, group.nodeId, group.cwd, attention?.tone && composeAttentionSummary(attention, t)].filter(Boolean).join(' · ')
  const more = t('shell.sidebar.groupActions', { label: group.label })
  const items = <>
    <DropdownMenuItem icon={directory.icon} onSelect={() => open()}>{home}</DropdownMenuItem>
    {!group.archived && <>
      <DropdownMenuItem icon={pinned ? 'pin-off' : 'pin'} onSelect={() => togglePin(key)}>
        {t(pinned ? 'shell.sidebar.unpinGroup' : 'shell.sidebar.pinGroup', { name: directory.label })}
      </DropdownMenuItem>
      {directory.links?.map((link, i) => <DropdownMenuItem key={i} icon={link.icon} onSelect={() => open(link.params)}>{link.label}</DropdownMenuItem>)}
      <DropdownMenuItem icon="activity" onSelect={() => { openTarget({ kind: 'overview', params: { scope: key } }); onNavigate?.() }}>
        {t('shell.sidebar.groupOverview')}
      </DropdownMenuItem>
    </>}
  </>
  return <div data-sidebar-group={key} className={`sidebar-directory-row${heading ? ' sidebar-directory-heading' : ''}`} {...contextMenu.triggerProps}>
    <button type="button" className="sidebar-directory-name" title={title} aria-current={!heading && navigation.destination === key ? 'page' : undefined}
      onClick={() => heading ? open() : navigation.select(key)}>
      <HelmxIcon name={group.archived ? 'archive' : directory.icon} size={14} />
      <span className="truncate">{group.label}</span>
    </button>
    <Attention indicator={attention} />
    {!heading && <IconButton className="sidebar-directory-new-topic" icon="plus" size="sm" tabIndex={-1} label={t('shell.agents.newTopicUnder', { label: group.label })}
      onClick={() => void startNewTopic(store, { scope: { directory, group }, panel: 'primary', onNavigate })} />}
    <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
      <DropdownMenuTrigger asChild><IconButton className="sidebar-directory-menu" icon="more" size="sm" tabIndex={heading ? 0 : -1} label={more} /></DropdownMenuTrigger>
      <DropdownMenuPortal><DropdownMenuContent className="pane-more-popover" align="end" sideOffset={4}>{items}</DropdownMenuContent></DropdownMenuPortal>
    </DropdownMenu>
    <PointDropdownMenu {...contextMenu.menuProps} className="pane-more-popover" aria-label={more}>{items}</PointDropdownMenu>
  </div>
}

interface GroupPins { pinned: string[]; togglePin: (key: string) => void }

function Directory({ directory, navigation, background, viewedConversationIds, pinned, togglePin, onNavigate }: NavigationProps & GroupPins & { directory: ConversationDirectory }) {
  const { t } = useWebLocale()
  const { openTarget } = useStoreActions()
  const trees = useAttentionTrees()
  const [query, setQuery] = usePersistedState('sidebar-filter', '', { scopeKey: directory.key, tier: 'session', parse: v => typeof v === 'string' ? v : undefined })
  const [filter, setFilter] = useState(false)
  const filterOpen = filter || !!query
  const root = useRef<HTMLElement>(null)
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => { if (filter) input.current?.focus() }, [filter])
  const label = t('shell.sidebar.groupFilterPlaceholder', { name: directory.label })
  const { activeCollapsedKeys, toggleGroupCollapsed } = useCollapsibleGroups(query, { persistKey: 'sidebar-collapsed-groups', scopeKey: directory.key })
  const rows = useMemo(() => sidebarDirectoryRows(directory, trees, background, viewedConversationIds, pinned, query), [directory, trees, background, viewedConversationIds, pinned, query])
  const navigate = (params?: Record<string, string>) => { openTarget(conversationGroupTarget(directory, undefined, params)); onNavigate?.() }
  const archivedCount = Array.from(directory.groups.values()).filter(g => g.archived).length
  return <section ref={root} className="sidebar-directory" aria-label={directory.label}>
    <WorkingSetActionBar><Button size="sm" icon="plus" onClick={() => navigate({ dialog: 'create' })}>{t('shell.scope.create', { name: directory.label })}</Button></WorkingSetActionBar>
    <WorkingSetControlRow start={<span className="sidebar-group-header">{directory.label}</span>} actions={<>
      <IconButton size="sm" className="sidebar-header-icon-btn sidebar-filter-toggle" icon="list-filter" label={label} active={filterOpen}
        onClick={() => { setFilter(!filterOpen); setQuery('') }} />
      <DropdownMenu>
        <DropdownMenuTrigger asChild><IconButton className="sidebar-header-icon-btn sidebar-directory-manage" size="sm" icon="more" label={t('shell.sidebar.groupActions', { label: directory.label })} /></DropdownMenuTrigger>
        <DropdownMenuPortal><DropdownMenuContent className="pane-more-popover" align="end" sideOffset={4}>
          <DropdownMenuItem icon={directory.icon} onSelect={() => navigate()}>{t('shell.sidebar.allGroups', { name: directory.label })}</DropdownMenuItem>
          {!!archivedCount && <DropdownMenuItem icon="archive" onSelect={() => navigate({ archived: '1' })}>{t('shell.sidebar.archivedGroups')} ({archivedCount})</DropdownMenuItem>}
        </DropdownMenuContent></DropdownMenuPortal>
      </DropdownMenu>
    </>} />
    {filterOpen && <SearchBox size="sm" surface="subtle" className="sidebar-search" inputRef={input} value={query} onChange={setQuery} placeholder={label}
      ariaLabel={label} clearLabel={t('shell.agents.clearFilter')} onKeyDown={e => {
        if (e.defaultPrevented || isImeComposingEvent(e)) return
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); if (query) setQuery(''); else setFilter(false) }
        if (e.key === 'ArrowDown') { e.preventDefault(); root.current?.querySelector<HTMLButtonElement>('.sidebar-directory-name')?.focus() }
      }} />}
    {!rows.length ? <EmptyState compact title={query ? t('shell.overview.emptyFiltered') : t('shell.sidebar.emptyGroups', { name: directory.label })} /> :
      <WorkingSetList className="sidebar-overview-sections" itemSelector=".sidebar-overview-section-toggle, .sidebar-directory-name"
        rowSelector=".sidebar-overview-section-head, .sidebar-directory-row" rowActionSelector=".sidebar-directory-row .btn">
        {(['pinned', 'recent'] as const).map(key => {
          const members = rows.filter(row => row.pinned === (key === 'pinned'))
          if (!members.length) return null
          return <WorkingSetSection key={key} headClassName="sidebar-overview-section-head" toggleClassName="sidebar-overview-section-toggle"
            title={t(key === 'pinned' ? 'shell.sidebar.pinnedGroup' : 'shell.sidebar.recent')} count={members.length}
            open={!activeCollapsedKeys.has(key)} onToggle={() => toggleGroupCollapsed(key)}>
            {members.map(({ key, group, pinned, attention }) => <GroupRow key={key} directory={directory} group={group} pinned={pinned} attention={attention}
              navigation={navigation} togglePin={togglePin} onNavigate={onNavigate} />)}
          </WorkingSetSection>
        })}
      </WorkingSetList>}
  </section>
}

function Catalog(props: NavigationProps & GroupPins) {
  const ref = useRef<HTMLDivElement>(null)
  useSidebarPosition('catalog', ref)
  return <div className="sidebar-working-set-scroll" ref={ref}>
    {props.navigation.directories.map(directory => <Directory key={directory.key} directory={directory} {...props} />)}
  </div>
}

export function SidebarConversationBrowser(props: NavigationProps) {
  const { navigation, onNavigate } = props
  const { directories, directoryIssue, scope, grouped, select, name } = navigation
  const { t } = useWebLocale()
  const { openTarget } = useStoreActions()
  const [pinned, setPinned] = usePersistedState<string[]>('sidebar-pinned-groups', [], {
    tier: 'local', parse: value => Array.isArray(value) && value.every(key => typeof key === 'string') ? value : undefined,
  })
  const togglePin = (key: string) => setPinned(prev => prev.includes(key) ? prev.filter(k => k !== key) : [...prev, key])
  if (directoryIssue) return <ConversationScopeStatus issue={directoryIssue} onClear={() => { openTarget({ kind: 'overview' }); onNavigate?.() }} />
  if (grouped && !scope) return <Catalog {...props} pinned={pinned} togglePin={togglePin} />
  const key = scope ? conversationScopeKey(scope.directory, scope.group.id) : directories.length ? 'independent' : 'all'
  return <>
    {scope && <div className="sidebar-group-context">
      <Button className="sidebar-directory-back" variant="ghost" size="sm" icon="arrow-left" onClick={() => select('catalog')}>{t('shell.sidebar.allGroups', { name })}</Button>
      <GroupRow {...scope} navigation={navigation} pinned={pinned.includes(key)} togglePin={togglePin} heading onNavigate={onNavigate} />
    </div>}
    <SidebarConversationList key={key} {...props} directories={directories} scope={scope} scopeKey={key} followPrimary={navigation.followPrimary} />
  </>
}
