/**
 * One-handed mobile bottom navigation bar (`<= 860px`):
 *
 * Five destinations (`Chats` | `Tasks` | `Tabs` | `New` | `More`) inside
 * `main.helmx-main-stage` flex flow so `visualViewport` shrink / soft-keyboard
 * open state hides it smoothly without covering the composer or breaking drawer
 * gestures (`data-swipe-ignore="true"`).
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuPortal,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  HelmxIcon,
  StatusLight,
} from '@helmx/ui'
import { openStandbyWithFocus } from '../conversation/standby-focus.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { matchesScreenEntryTarget } from '../lib/space-navigation.js'
import {
  useActiveModal,
  useConversations,
  useGroupedUi,
  useLocationTargets,
  usePlugins,
  useProfilesSlice,
  useStoreActions,
  useThemePreferencesState,
  useWorkspaceTabs,
} from '../lib/store-context.js'
import { CENTER_TARGETS, type ResolvedTarget } from '../lib/types.js'
import {
  activeMobileBottomNavTab,
  formatMobileNavTabCount,
  resolveMobileBottomNavBadges,
  resolveMobileConversationsJumpTarget,
} from './mobile-bottom-nav-model.js'
import { buildCanonicalScreenSidebarEntries } from './rail-views-preference.js'
import { resolveNewTopicTarget } from './shortcuts-model.js'
import { buildAgentStandings, type SidebarViewItem } from './sidebar-model.js'
import { useAllScreenEntriesAttention, useGlobalAttention } from './use-attention-indicator.js'
import { useSidebarBadges } from './use-sidebar-badges.js'
import { resolveBackgroundTabsStatusLight } from './workspace-tabs-model.js'

const CENTER_META: Record<
  (typeof CENTER_TARGETS)[number],
  {
    icon: string
    labelKey:
      | 'shell.center.profiles'
      | 'shell.center.models'
      | 'shell.center.skills'
      | 'shell.center.nodes'
      | 'shell.center.plugins'
  }
> = {
  profiles: { icon: 'bot', labelKey: 'shell.center.profiles' },
  models: { icon: 'key', labelKey: 'shell.center.models' },
  skills: { icon: 'sparkles', labelKey: 'shell.center.skills' },
  nodes: { icon: 'network', labelKey: 'shell.center.nodes' },
  plugins: { icon: 'puzzle', labelKey: 'shell.center.plugins' },
}

export interface MobileBottomNavProps {
  tabSwitcherOpen?: boolean
  onOpenTabSwitcher?: () => void
  onOpenConversationsDrawer?: () => void
  onMenuOpenChange?: (open: boolean) => void
  portalContainer?: HTMLElement | null
}

export function MobileBottomNav({
  tabSwitcherOpen = false,
  onOpenTabSwitcher,
  onOpenConversationsDrawer,
  onMenuOpenChange,
  portalContainer,
}: MobileBottomNavProps): ReactNode {
  const { locale, t } = useWebLocale()
  const { primaryTarget } = useLocationTargets()
  const activeModal = useActiveModal()
  const { themePreference } = useThemePreferencesState()
  const conversations = useConversations()
  const workspaceTabs = useWorkspaceTabs()
  const groupedUi = useGroupedUi()
  const plugins = usePlugins()
  const { profiles } = useProfilesSlice()
  const {
    openTarget,
    openSpace,
    setActiveModal,
    toggleTheme,
    toggleFocusMode,
  } = useStoreActions()
  const { indicator: attention } = useGlobalAttention()
  const screenAttention = useAllScreenEntriesAttention()

  const [moreMenuOpen, setMoreMenuOpen] = useState(false)
  const moreTriggerRef = useRef<HTMLButtonElement | null>(null)
  const moreInteractedOutsideRef = useRef(false)
  const suppressCloseFocusRef = useRef(false)

  useEffect(() => {
    onMenuOpenChange?.(moreMenuOpen)
  }, [moreMenuOpen, onMenuOpenChange])

  useEffect(() => () => onMenuOpenChange?.(false), [onMenuOpenChange])

  useEffect(() => {
    if ((tabSwitcherOpen || activeModal !== null) && moreMenuOpen) {
      suppressCloseFocusRef.current = true
      setMoreMenuOpen(false)
    }
  }, [tabSwitcherOpen, activeModal, moreMenuOpen])

  const activeTab = activeMobileBottomNavTab(primaryTarget)
  const badges = useMemo(
    () =>
      resolveMobileBottomNavBadges({
        activeTab,
        primaryTarget,
        attention,
        screenAttention,
        profiles,
        plugins,
      }),
    [activeTab, primaryTarget, attention, screenAttention, profiles, plugins],
  )

  const tabCount = workspaceTabs.strip.tabs.length
  const tabCountMeta = formatMobileNavTabCount(tabCount)
  const tabBackgroundStatus = useMemo(
    () =>
      tabCount > 0
        ? resolveBackgroundTabsStatusLight(workspaceTabs.strip.tabs, workspaceTabs.strip.activeKey)
        : null,
    [tabCount, workspaceTabs.strip.tabs, workspaceTabs.strip.activeKey],
  )

  const appEntries = useMemo<SidebarViewItem[]>(
    () =>
      buildCanonicalScreenSidebarEntries({
        sidebarItems: groupedUi.sidebarItems,
        screens: groupedUi.screens,
        conversations,
        locale,
        plugins,
      }).map((entry) => ({
        key: entry.key,
        pluginId: entry.pluginId,
        label: entry.label,
        icon: entry.icon,
        order: entry.order,
        target: entry.target,
        ...(entry.badge !== undefined ? { badge: entry.badge } : {}),
      })),
    [groupedUi.sidebarItems, groupedUi.screens, conversations, locale, plugins],
  )
  const appBadges = useSidebarBadges(appEntries)

  const standings = useMemo(
    () =>
      buildAgentStandings({
        profiles,
        plugins,
        conversations,
        sidebarItems: groupedUi.sidebarItems,
        locale,
      }),
    [profiles, plugins, conversations, groupedUi.sidebarItems, locale],
  )

  const handleChatsClick = () => {
    setMoreMenuOpen(false)
    if (activeTab === 'conversations') {
      openSpace('conversations')
      onOpenConversationsDrawer?.()
      return
    }
    const jumpTarget = resolveMobileConversationsJumpTarget({ workspaceTabs, conversations })
    if (jumpTarget !== null) {
      openTarget(jumpTarget)
      return
    }
    openSpace('conversations')
    onOpenConversationsDrawer?.()
  }

  const handleTasksClick = () => {
    setMoreMenuOpen(false)
    openTarget({ kind: 'overview' })
  }

  const handleTabsClick = () => {
    setMoreMenuOpen(false)
    onOpenTabSwitcher?.()
  }

  const handleNewClick = () => {
    setMoreMenuOpen(false)
    const standbyTarget = resolveNewTopicTarget({
      activeTarget: primaryTarget,
      conversations,
      profiles,
      plugins,
      locale,
    })
    const fallbackProfileId = standings.find((s) => s.canCreateConversation)?.profileId ?? null
    if (standbyTarget !== null && standbyTarget.kind === 'agent') {
      openStandbyWithFocus({ panel: 'primary', profileId: standbyTarget.profileId }, () =>
        openTarget(standbyTarget),
      )
      return
    }
    if (fallbackProfileId !== null) {
      const target: ResolvedTarget = { kind: 'agent', profileId: fallbackProfileId }
      openStandbyWithFocus({ panel: 'primary', profileId: fallbackProfileId }, () => openTarget(target))
      return
    }
    openSpace('conversations')
    onOpenConversationsDrawer?.()
  }

  const themeIcon = themePreference === 'system' ? 'monitor' : themePreference === 'light' ? 'sun' : 'moon'
  const tabsAriaLabel = t('shell.tabs.mobileSwitcherAria', { count: tabCount })

  return (
    <nav
      className="mobile-bottom-nav"
      aria-label={t('shell.mobileNav.ariaLabel')}
      data-swipe-ignore="true"
      data-testid="mobile-bottom-nav"
    >
      <button
        type="button"
        className={`mobile-bottom-nav-btn${activeTab === 'conversations' ? ' active' : ''}`}
        aria-label={t('shell.mobileNav.conversationsAria')}
        aria-current={activeTab === 'conversations' ? 'page' : undefined}
        data-testid="mobile-nav-chats"
        onClick={handleChatsClick}
      >
        <span className="mobile-bottom-nav-icon">
          <HelmxIcon name="message-square" size={18} />
          {badges.conversationsTone !== null && (
            <StatusLight
              tone={badges.conversationsTone}
              size="sm"
              decorative
              className="mobile-bottom-nav-dot"
            />
          )}
        </span>
        <span className="mobile-bottom-nav-label">{t('shell.mobileNav.conversations')}</span>
      </button>

      <button
        type="button"
        className={`mobile-bottom-nav-btn${activeTab === 'tasks' ? ' active' : ''}`}
        aria-label={t('shell.mobileNav.tasksAria')}
        aria-current={activeTab === 'tasks' ? 'page' : undefined}
        data-testid="mobile-nav-tasks"
        onClick={handleTasksClick}
      >
        <span className="mobile-bottom-nav-icon">
          <HelmxIcon name="activity" size={18} />
          {badges.tasksTone !== null && (
            <StatusLight
              tone={badges.tasksTone}
              size="sm"
              decorative
              className="mobile-bottom-nav-dot"
            />
          )}
        </span>
        <span className="mobile-bottom-nav-label">{t('shell.mobileNav.tasks')}</span>
      </button>

      <button
        type="button"
        className={`mobile-bottom-nav-btn mobile-bottom-nav-tabs${tabSwitcherOpen ? ' active' : ''}${tabCountMeta.empty ? ' is-empty' : ''}`}
        aria-label={tabBackgroundStatus?.statusLabel ? `${tabsAriaLabel} · ${tabBackgroundStatus.statusLabel}` : tabsAriaLabel}
        aria-pressed={tabSwitcherOpen}
        aria-haspopup="dialog"
        title={tabsAriaLabel}
        data-testid="mobile-nav-tabs"
        data-tab-count={tabCountMeta.text}
        data-empty={tabCountMeta.empty ? 'true' : undefined}
        data-status-tone={tabBackgroundStatus?.statusTone}
        onClick={handleTabsClick}
      >
        <span className="mobile-bottom-nav-tabs-pill" aria-hidden="true">
          <span
            className={`mobile-bottom-nav-tabs-frame${tabCountMeta.overflow ? ' is-overflow' : ''}`}
          >
            {tabCountMeta.text}
          </span>
          {tabBackgroundStatus !== null && tabBackgroundStatus.statusTone !== undefined && (
            <StatusLight
              tone={tabBackgroundStatus.statusTone}
              size="sm"
              decorative
              title={tabBackgroundStatus.statusLabel}
              className="mobile-bottom-nav-tabs-dot"
            />
          )}
        </span>
        <span className="mobile-bottom-nav-label">{t('shell.mobileNav.tabs')}</span>
      </button>

      <button
        type="button"
        className={`mobile-bottom-nav-btn${activeTab === 'new' ? ' active' : ''}`}
        aria-label={t('shell.mobileNav.newAria')}
        aria-current={activeTab === 'new' ? 'page' : undefined}
        data-testid="mobile-nav-new"
        onClick={handleNewClick}
      >
        <span className="mobile-bottom-nav-icon">
          <HelmxIcon name="plus" size={18} />
        </span>
        <span className="mobile-bottom-nav-label">{t('shell.mobileNav.new')}</span>
      </button>

      <DropdownMenu
        open={moreMenuOpen}
        onOpenChange={(next) => {
          if (next) {
            moreInteractedOutsideRef.current = false
            suppressCloseFocusRef.current = false
          }
          setMoreMenuOpen(next)
        }}
      >
        <DropdownMenuTrigger asChild>
          <button
            ref={moreTriggerRef}
            type="button"
            className={`mobile-bottom-nav-btn${activeTab === 'more' || moreMenuOpen ? ' active' : ''}`}
            aria-label={t('shell.mobileNav.moreAria')}
            data-testid="mobile-nav-more"
          >
            <span className="mobile-bottom-nav-icon">
              <HelmxIcon name="more-horizontal" size={18} />
              {badges.moreTone !== null && (
                <StatusLight
                  tone={badges.moreTone}
                  size="sm"
                  decorative
                  className="mobile-bottom-nav-dot"
                />
              )}
            </span>
            <span className="mobile-bottom-nav-label">{t('shell.mobileNav.more')}</span>
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuPortal container={portalContainer ?? undefined}>
          <DropdownMenuContent
            className="pane-more-popover mobile-bottom-nav-menu"
            side="top"
            align="end"
            sideOffset={8}
            collisionPadding={8}
            data-swipe-ignore="true"
            onInteractOutside={() => {
              moreInteractedOutsideRef.current = true
            }}
            onCloseAutoFocus={(event) => {
              if (suppressCloseFocusRef.current) {
                suppressCloseFocusRef.current = false
                event.preventDefault()
                return
              }
              if (moreInteractedOutsideRef.current) {
                moreInteractedOutsideRef.current = false
                return
              }
              event.preventDefault()
              if (moreTriggerRef.current?.isConnected) {
                moreTriggerRef.current.focus({ preventScroll: true })
              }
            }}
          >
            <DropdownMenuLabel>{t('shell.mobileNav.appsAria')}</DropdownMenuLabel>
            {appEntries.length === 0 ? (
              <DropdownMenuItem disabled>{t('shell.mobileNav.noApps')}</DropdownMenuItem>
            ) : (
              appEntries.map((entry) => {
                const isActive = matchesScreenEntryTarget(primaryTarget, entry.target)
                const badge = appBadges.get(entry.key) ?? null
                return (
                  <DropdownMenuItem
                    key={entry.key}
                    icon={entry.icon}
                    checked={isActive}
                    trailing={
                      badge !== null && badge.count > 0 ? (
                        <span className="mobile-bottom-nav-menu-count tabular-nums">{badge.count}</span>
                      ) : badge !== null && badge.dot ? (
                        <StatusLight
                          tone={badge.tone === 'error' ? 'failed' : badge.tone === 'warn' ? 'blocked' : badge.tone === 'ok' ? 'done' : 'working'}
                          size="sm"
                          decorative
                        />
                      ) : undefined
                    }
                    onSelect={() => openTarget(entry.target)}
                  >
                    {entry.label}
                  </DropdownMenuItem>
                )
              })
            )}
            <DropdownMenuSeparator />
            <DropdownMenuLabel>{t('shell.mobileNav.settingsSection')}</DropdownMenuLabel>
            {CENTER_TARGETS.map((key) => {
              const meta = CENTER_META[key]
              const selected = primaryTarget.kind === key
              return (
                <DropdownMenuItem
                  key={key}
                  icon={meta.icon}
                  checked={selected}
                  onSelect={() => openTarget({ kind: key })}
                >
                  {t(meta.labelKey)}
                </DropdownMenuItem>
              )
            })}
            <DropdownMenuSeparator />
            <DropdownMenuLabel>{t('shell.mobileNav.toolsSection')}</DropdownMenuLabel>
            <DropdownMenuItem
              icon="maximize-2"
              onSelect={() => {
                suppressCloseFocusRef.current = true
                toggleFocusMode()
              }}
            >
              {t('shell.focusMode.enter')}
            </DropdownMenuItem>
            <DropdownMenuItem
              icon="search"
              onSelect={() => {
                suppressCloseFocusRef.current = true
                setActiveModal({ kind: 'command-palette' })
              }}
            >
              {t('shell.mobileNav.commandPalette')}
            </DropdownMenuItem>
            <DropdownMenuItem icon={themeIcon} onSelect={toggleTheme}>
              {t('shell.mobileNav.toggleTheme')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenuPortal>
      </DropdownMenu>
    </nav>
  )
}
