/**
 * One-handed mobile bottom navigation bar (`<= 860px`):
 *
 * Five destinations (`Chats` | `Tabs` | `New` | `Apps` | `Settings`) inside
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
  STATUS_LIGHT_PRIORITY,
  StatusLight,
} from '@helmx/ui'
import { AppearanceMenuButton } from '../ui/AppearanceMenuButton.js'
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
  useWorkspaceTabs,
} from '../lib/store-context.js'
import { CENTER_TARGETS, type ResolvedTarget } from '../lib/types.js'
import { resolveTabsButtonStatusLight } from './activity-model.js'
import {
  activeMobileBottomNavTab,
  formatMobileNavTabCount,
  resolveMobileConversationsJumpTarget,
} from './mobile-bottom-nav-model.js'
import { buildCanonicalScreenSidebarEntries } from './rail-views-preference.js'
import { resolveNewTopicTarget } from './shortcuts-model.js'
import {
  buildAgentStandings,
  resolveSidebarBadgeStatusTone,
  type SidebarViewItem,
} from './sidebar-model.js'
import { useAllScreenEntriesAttention, useGlobalAttention } from './use-attention-indicator.js'
import { useGlobalActivity } from './use-global-activity.js'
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
  const conversations = useConversations()
  const workspaceTabs = useWorkspaceTabs()
  const groupedUi = useGroupedUi()
  const plugins = usePlugins()
  const { profiles } = useProfilesSlice()
  const {
    openTarget,
    openSpace,
    setActiveModal,
    toggleFocusMode,
  } = useStoreActions()
  const { indicator: attention } = useGlobalAttention()
  const screenAttention = useAllScreenEntriesAttention()
  const { summary: activitySummary } = useGlobalActivity()

  const [menu, setMenu] = useState<'apps' | 'settings' | 'preferences' | null>(null)
  const settingsRef = useRef<HTMLButtonElement>(null)
  const pendingAction = useRef<'preferences' | 'command-palette' | 'hub-changelog' | 'focus' | null>(null)

  useEffect(() => {
    onMenuOpenChange?.(menu !== null)
  }, [menu, onMenuOpenChange])

  useEffect(() => () => onMenuOpenChange?.(false), [onMenuOpenChange])

  useEffect(() => {
    if (tabSwitcherOpen || activeModal !== null) setMenu(null)
  }, [tabSwitcherOpen, activeModal])

  const activeTab = activeMobileBottomNavTab(primaryTarget)
  const tabCount = workspaceTabs.strip.tabs.length
  const tabCountMeta = formatMobileNavTabCount(tabCount)
  const tabBackgroundStatus = useMemo(
    () =>
      resolveTabsButtonStatusLight(
        tabCount > 0
          ? resolveBackgroundTabsStatusLight(workspaceTabs.strip.tabs, workspaceTabs.strip.activeKey)
          : null,
        activitySummary,
      ),
    [tabCount, workspaceTabs.strip.tabs, workspaceTabs.strip.activeKey, activitySummary],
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
    setMenu(null)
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

  const handleTabsClick = () => {
    setMenu(null)
    onOpenTabSwitcher?.()
  }

  const handleNewClick = () => {
    setMenu(null)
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
          {attention.tone !== null && (
            <StatusLight
              tone={attention.tone}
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
        <span className="mobile-bottom-nav-icon" aria-hidden="true">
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
              className="mobile-bottom-nav-dot"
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
        <span className="mobile-bottom-nav-create-pill">
          <HelmxIcon name="plus" size={18} />
        </span>
        <span className="mobile-bottom-nav-label">{t('shell.mobileNav.new')}</span>
      </button>

      <DropdownMenu open={menu === 'apps'} onOpenChange={(open) => setMenu(open ? 'apps' : null)}>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            className={`mobile-bottom-nav-btn${activeTab === 'apps' || menu === 'apps' ? ' active' : ''}`}
            aria-label={t('shell.mobileNav.appsAria')}
            data-testid="mobile-nav-apps"
          >
            <span className="mobile-bottom-nav-icon">
              <HelmxIcon name="layout-grid" size={18} />
              {activeTab !== 'apps' && screenAttention.tone !== null && (
                <StatusLight tone={screenAttention.tone} size="sm" decorative className="mobile-bottom-nav-dot" />
              )}
            </span>
            <span className="mobile-bottom-nav-label">{t('shell.mobileNav.apps')}</span>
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
          >
            <DropdownMenuLabel>{t('shell.mobileNav.appsAria')}</DropdownMenuLabel>
            {appEntries.length === 0 ? (
              <DropdownMenuItem disabled>{t('shell.mobileNav.noApps')}</DropdownMenuItem>
            ) : (
              appEntries.map((entry) => {
                const isActive = matchesScreenEntryTarget(primaryTarget, entry.target)
                const badge = appBadges.get(entry.key) ?? null
                const badgeStatusTone = badge !== null ? resolveSidebarBadgeStatusTone(badge) : null
                const showStatusDot =
                  badgeStatusTone !== null && (STATUS_LIGHT_PRIORITY[badgeStatusTone] ?? 0) > 0
                return (
                  <DropdownMenuItem
                    key={entry.key}
                    icon={entry.icon}
                    checked={isActive}
                    trailing={
                      badge !== null && (badge.count > 0 || showStatusDot) ? (
                        <>
                          {badge.count > 0 && (
                            <span className="mobile-bottom-nav-menu-count tabular-nums">{badge.count}</span>
                          )}
                          {showStatusDot && badgeStatusTone !== null && (
                            <StatusLight tone={badgeStatusTone} size="sm" decorative />
                          )}
                        </>
                      ) : undefined
                    }
                    onSelect={() => openTarget(entry.target)}
                  >
                    {entry.label}
                  </DropdownMenuItem>
                )
              })
            )}
          </DropdownMenuContent>
        </DropdownMenuPortal>
      </DropdownMenu>

      <DropdownMenu
        open={menu === 'settings'}
        onOpenChange={(open) => {
          if (open) pendingAction.current = null
          setMenu(open ? 'settings' : null)
        }}
      >
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            ref={settingsRef}
            className={`mobile-bottom-nav-btn${activeTab === 'settings' || menu === 'settings' || menu === 'preferences' ? ' active' : ''}`}
            aria-label={t('shell.mobileNav.settingsAria')}
            data-testid="mobile-nav-settings"
          >
            <span className="mobile-bottom-nav-icon">
              <HelmxIcon name="settings" size={18} />
            </span>
            <span className="mobile-bottom-nav-label">{t('shell.mobileNav.settings')}</span>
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
            onCloseAutoFocus={(event) => {
              // Transfer focus only after Radix releases the dropdown's focus trap.
              const action = pendingAction.current
              if (action === null) return
              pendingAction.current = null
              event.preventDefault()
              if (action === 'preferences') setMenu('preferences')
              else if (action === 'focus') toggleFocusMode()
              else setActiveModal({ kind: action })
            }}
          >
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
            <DropdownMenuItem icon="sliders" onSelect={() => { pendingAction.current = 'preferences' }}>
              {t('shell.mobileNav.preferences')}
            </DropdownMenuItem>
            <DropdownMenuItem icon="maximize-2" onSelect={() => { pendingAction.current = 'focus' }}>
              {t('shell.focusMode.enter')}
            </DropdownMenuItem>
            <DropdownMenuItem icon="search" onSelect={() => { pendingAction.current = 'command-palette' }}>
              {t('shell.globalSearch')}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem icon="file-text" onSelect={() => { pendingAction.current = 'hub-changelog' }}>
              {t('shell.hubChangelog.entry')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenuPortal>
      </DropdownMenu>
      <AppearanceMenuButton
        open={menu === 'preferences'}
        onOpenChange={(open) => {
          if (!open) setMenu(null)
        }}
        anchorRef={settingsRef}
        returnFocusRef={settingsRef}
        hideTrigger
        menuSide="top"
        menuAlign="end"
        sideOffset={8}
        portalContainer={portalContainer}
      />
    </nav>
  )
}
