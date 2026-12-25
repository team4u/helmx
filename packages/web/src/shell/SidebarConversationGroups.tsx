import { useState, type ReactNode } from 'react'
import {
  Button, EmptyState, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuPortal, DropdownMenuTrigger,
  HelmxIcon, IconButton, PointDropdownMenu, StatusLight, WorkingSetControlRow, WorkingSetList, useContextMenuTrigger,
} from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useHelmxExternalStore, useStoreActions } from '../lib/store-context.js'
import { conversationGroupTarget, type ConversationDirectory } from '../overview/conversation-groups.js'
import type { SidebarConversationGroup, SidebarDirectory } from '../overview/sidebar-conversation-groups.js'
import { composeAttentionSummary } from './attention-model.js'
import { startNewTopic } from './contextual-new-topic.js'
import {
  handleSidebarNavKeys, SIDEBAR_WORKING_SET_ROVING_SELECTOR, SIDEBAR_WORKING_SET_ROW_ACTION_SELECTOR, SIDEBAR_WORKING_SET_ROW_SELECTOR,
} from './sidebar-keyboard.js'

interface DirectoryActions {
  searching: boolean
  onNavigate?: () => void
  onTogglePin: (key: string) => void
  onToggleExpanded: (key: string) => void
}

function GroupRow({ directory, row, expanded, searching, onNavigate, onTogglePin, onToggleExpanded, children }: DirectoryActions & {
  directory: ConversationDirectory
  row: SidebarConversationGroup
  expanded: boolean
  children: ReactNode
}) {
  const { t } = useWebLocale()
  const { openTarget } = useStoreActions()
  const externalStore = useHelmxExternalStore()
  const { key, group, pinned, attention, cards, total } = row
  const [menuOpen, setMenuOpen] = useState(false)
  const contextMenu = useContextMenuTrigger({ returnFocusSelector: '.sidebar-directory-name', onOpen: () => setMenuOpen(false) })
  const openGroup = () => { openTarget(conversationGroupTarget(directory, group.id)); onNavigate?.() }
  const openOverview = () => { openTarget({ kind: 'overview', params: { scope: key } }); onNavigate?.() }
  const open = () => {
    if (row.mainConversationId === undefined) return openGroup()
    openTarget({ kind: 'conversation', conversationId: row.mainConversationId })
    onNavigate?.()
  }
  const summary = attention?.tone ? composeAttentionSummary(attention, t) : ''
  const title = [group.label, group.nodeId, group.cwd, summary].filter(Boolean).join(' · ')
  const more = t('shell.sidebar.groupActions', { label: group.label })
  const items = (
    <>
      <DropdownMenuItem icon={pinned ? 'pin-off' : 'pin'} onSelect={() => onTogglePin(key)}>
        {t(pinned ? 'shell.sidebar.unpinGroup' : 'shell.sidebar.pinGroup', { name: directory.label })}
      </DropdownMenuItem>
      <DropdownMenuItem icon={directory.icon} onSelect={openGroup}>{t('shell.sidebar.openGroup', { name: directory.label })}</DropdownMenuItem>
      <DropdownMenuItem icon="activity" onSelect={openOverview}>
        {t('shell.sidebar.groupOverview')}
      </DropdownMenuItem>
    </>
  )
  return (
    <div data-sidebar-group={key}>
      <div className="sidebar-directory-row" {...contextMenu.triggerProps}>
        {!searching && (
          <IconButton
            size="sm" className="sidebar-directory-toggle" icon={expanded ? 'chevron-down' : 'chevron-right'} tabIndex={-1}
            label={t(expanded ? 'shell.sidebar.collapseGroup' : 'shell.sidebar.expandGroup', { label: group.label })}
            aria-expanded={expanded} onClick={() => onToggleExpanded(key)}
          />
        )}
        <button type="button" className="sidebar-directory-name" title={title} aria-current={row.current ? 'page' : undefined} onClick={open}>
          <HelmxIcon name={pinned ? 'pin' : directory.icon} size={13} className={pinned ? 'sidebar-pin-indicator' : undefined} />
          <span className="truncate">{group.label}</span>
        </button>
        {!!attention?.needsAttentionCount && <span className="sidebar-directory-pending" aria-hidden="true">{attention.needsAttentionCount}</span>}
        {attention?.tone && <StatusLight size="sm" tone={attention.tone} aria-label={summary} title={summary} />}
        <IconButton
          className="sidebar-directory-new-topic" icon="plus" size="sm" tabIndex={-1}
          label={t('shell.agents.newTopicUnder', { label: group.label })}
          onClick={() => void startNewTopic(externalStore, { scope: { directory, group }, panel: 'primary', onNavigate })}
        />
        <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
          <DropdownMenuTrigger asChild>
            <IconButton className="sidebar-directory-menu" icon="more" size="sm" tabIndex={-1} label={more} />
          </DropdownMenuTrigger>
          <DropdownMenuPortal>
            <DropdownMenuContent className="pane-more-popover" align="end" sideOffset={4}>{items}</DropdownMenuContent>
          </DropdownMenuPortal>
        </DropdownMenu>
        <PointDropdownMenu {...contextMenu.menuProps} className="pane-more-popover" aria-label={more}>{items}</PointDropdownMenu>
      </div>
      {expanded && (
        <div className="sidebar-directory-members">
          {children}
          {!total && <EmptyState compact className="sidebar-directory-empty" title={t('shell.sidebar.overviewEmpty')} />}
          {total > cards.length && (
            <Button size="sm" variant="ghost" className="sidebar-directory-more" onClick={openOverview}>
              {t('shell.sidebar.moreGroupConversations', { count: total })}
            </Button>
          )}
        </div>
      )}
    </div>
  )
}

export function SidebarConversationGroups({ sections, expanded, renderCards, ...actions }: DirectoryActions & {
  sections: SidebarDirectory[]
  expanded: ReadonlySet<string>
  renderCards: (row: SidebarConversationGroup) => ReactNode
}) {
  const { t } = useWebLocale()
  const { openTarget } = useStoreActions()
  const navigate = (directory: ConversationDirectory, create = false) => {
    openTarget(conversationGroupTarget(directory, undefined, create))
    actions.onNavigate?.()
  }
  return sections.map(({ directory, rows }) => {
    if (actions.searching && !rows.length) return null
    const create = t('shell.scope.create', { name: directory.label })
    return (
      <section className="sidebar-directory" data-searching={actions.searching || undefined} key={directory.key} aria-label={directory.label}>
        <WorkingSetControlRow
          start={rows.length ? (
            <div className="sidebar-directory-heading">
              <span className="truncate">{directory.label}</span>
              <IconButton size="sm" icon="plus" label={create} onClick={() => navigate(directory, true)} />
            </div>
          ) : <Button size="sm" variant="ghost" icon="plus" onClick={() => navigate(directory, true)}>{create}</Button>}
          actions={directory.groups.size > 0 && (
            <Button size="sm" variant="ghost" onClick={() => navigate(directory)}>{t('shell.sidebar.allGroups', { name: directory.label })}</Button>
          )}
        />
        {rows.length > 0 && (
          <WorkingSetList
            itemSelector={`${SIDEBAR_WORKING_SET_ROVING_SELECTOR}, .sidebar-directory-name, .sidebar-directory-more`}
            rowSelector={`${SIDEBAR_WORKING_SET_ROW_SELECTOR}, .sidebar-directory-row`}
            rowActionSelector={`${SIDEBAR_WORKING_SET_ROW_ACTION_SELECTOR}, .sidebar-directory-row button`}
            onKeyDown={handleSidebarNavKeys}
          >
            {rows.map(row => {
              const open = !actions.searching && expanded.has(row.key)
              return (
                <GroupRow key={row.key} directory={directory} row={row} expanded={open} {...actions}>
                  {open && renderCards(row)}
                </GroupRow>
              )
            })}
          </WorkingSetList>
        )}
      </section>
    )
  })
}
