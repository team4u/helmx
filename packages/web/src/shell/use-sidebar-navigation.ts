import { useMemo, useRef, useState, type RefObject } from 'react'
import { useIsomorphicLayoutEffect, usePersistedState, useReadingPosition } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useHelmxSelector } from '../lib/store-context.js'
import { formatTargetValue } from '../lib/target-path-model.js'
import type { ResolvedTarget } from '../lib/types.js'
import { sidebarDestination, sidebarScope } from '../overview/sidebar-conversation-groups.js'
import { useConversationGrouping } from '../overview/use-conversation-grouping.js'
import { useRememberOverviewFilters } from './use-conversation-filters.js'
import { resolveNotificationRootId } from './quiet-notify-model.js'

export function useSidebarNavigation(target: ResolvedTarget, conversationDrawer = false) {
  const { t } = useWebLocale()
  const { all: directories, directoryIssue } = useConversationGrouping('status')
  const rootId = useHelmxSelector(state => target.kind === 'conversation' ? resolveNotificationRootId(state.summaryById, target.conversationId) : undefined)
  const destination = sidebarDestination(directories, target, rootId)
  const fixed = target.kind === 'overview' && target.params?.fixed === '1' && target.params.scope === destination && !directoryIssue && directories.length ? target.params : undefined
  useRememberOverviewFilters(fixed?.scope, fixed?.q ?? '', fixed?.profile ?? '')
  const [lastGroup, setLastGroup] = usePersistedState('sidebar-last-group', 'catalog', { tier: 'session', parse: v => typeof v === 'string' ? v : undefined })
  const [selected, setSelected] = useState('independent')
  // Browsing is local until a primary navigation or a membership change. Right-pane focus never selects a directory.
  const anchor = formatTargetValue(target)
  const previous = useRef<{ anchor: string; destination?: string }>(undefined)
  const changed = !directoryIssue && (!previous.current || previous.current.anchor !== anchor || previous.current.destination !== destination)
  const followPrimary = changed && previous.current !== undefined && target.kind === 'conversation'
  // The mobile Conversations button always opens a list, even after browsing a directory.
  const wasOpen = useRef(false)
  const opening = conversationDrawer && !wasOpen.current && !directoryIssue
  const list = destination && destination !== 'catalog' ? destination : 'independent'
  const current = opening ? list : changed && destination ? destination : selected
  const scope = useMemo(() => sidebarScope(directories, current), [directories, current])
  const grouped = directories.length > 0 && current !== 'independent'
  const select = (next: string) => {
    setSelected(next)
    if (next !== 'independent') setLastGroup(next)
  }
  useIsomorphicLayoutEffect(() => {
    if (!conversationDrawer || opening) wasOpen.current = conversationDrawer
    if (changed) previous.current = { anchor, destination }
    if (opening || (changed && destination && directories.length)) select(current)
  }, [changed, anchor, destination, directories, conversationDrawer, opening, current])
  const name = directories.length === 1 ? directories[0]!.label : t('shell.sidebar.groups')
  return { directories, directoryIssue, scope, grouped, name, select, lastGroup, destination, followPrimary }
}

export type SidebarNavigation = ReturnType<typeof useSidebarNavigation>

export function useSidebarPosition(scopeKey: string, scroller: RefObject<HTMLDivElement | null>, ready = true) {
  useReadingPosition({
    scopeKey: `sidebar:${scopeKey}`, scroller, active: true, ready,
    parse: raw => typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : undefined,
    capture: el => el.scrollTop || null,
    restore: (el, top) => { el.scrollTop = top },
  })
}
