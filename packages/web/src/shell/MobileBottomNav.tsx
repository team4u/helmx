/**
 * One-handed mobile bottom navigation bar (`<= 860px`):
 *
 * Five destinations (`Chats` | `Tasks` | `New` | `Apps` | `Settings`) inside
 * `main.helmx-main-stage` flex flow so `visualViewport` shrink / soft-keyboard
 * open state hides it smoothly without covering the composer or breaking drawer
 * gestures (`data-swipe-ignore="true"`).
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react'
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
  resolveMobileBottomNavBadges,
  resolveMobileConversationsJumpTarget,
} from './mobile-bottom-nav-model.js'
import { buildCanonicalScreenSidebarEntries } from './rail-views-preference.js'
import { resolveNewTopicTarget } from './shortcuts-model.js'
import { buildAgentStandings, type SidebarViewItem } from './sidebar-model.js'
import { useAllScreenEntriesAttention, useGlobalAttention } from './use-attention-indicator.js'
import { useSidebarBadges } from './use-sidebar-badges.js'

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
  onOpenConversationsDrawer?: () => void
  onMenuOpenChange?: (open: boolean) => void
  portalContainer?: HTMLElement | null
}

export function MobileBottomNav({
  onOpenConversationsDrawer,
  onMenuOpenChange,
  portalContainer,
}: MobileBottomNavProps): ReactNode {
  const { locale, t } = useWebLocale()
  const { primaryTarget } = useLocationTargets()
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

  const [appsMenuOpen, setAppsMenuOpen] = useState(false)
  const [settingsMenuOpen, setSettingsMenuOpen] = useState(false)

  useEffect(() => {
    onMenuOpenChange?.(appsMenuOpen || settingsMenuOpen)
  }, [appsMenuOpen, settingsMenuOpen, onMenuOpenChange])

  useEffect(() => () => onMenuOpenChange?.(false), [onMenuOpenChange])

  const activeTab = activeMobileBottomNavTab(primaryTarget)
  const badges = useMemo(
    () =>
      resolveMobileBottomNavBadges({
        activeTab,
        attention,
        screenAttention,
        profiles,
        plugins,
      }),
    [activeTab, attention, screenAttention, profiles, plugins],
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
    openTarget({ kind: 'overview' })
  }

  const handleNewClick = () => {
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
        className={`mobile-bottom-nav-btn mobile-bottom-nav-create${activeTab === 'new' ? ' active' : ''}`}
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

      <DropdownMenu open={appsMenuOpen} onOpenChange={setAppsMenuOpen}>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            className={`mobile-bottom-nav-btn${activeTab === 'apps' ? ' active' : ''}`}
            aria-label={t('shell.mobileNav.appsAria')}
            data-testid="mobile-nav-apps"
          >
            <span className="mobile-bottom-nav-icon">
              <HelmxIcon name="layout-grid" size={18} />
              {badges.appsTone !== null && (
                <StatusLight
                  tone={badges.appsTone}
                  size="sm"
                  decorative
                  className="mobile-bottom-nav-dot"
                />
              )}
            </span>
            <span className="mobile-bottom-nav-label">{t('shell.mobileNav.apps')}</span>
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuPortal container={portalContainer ?? undefined}>
          <DropdownMenuContent className="pane-more-popover mobile-bottom-nav-menu" side="top" align="end" sideOffset={8}>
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
          </DropdownMenuContent>
        </DropdownMenuPortal>
      </DropdownMenu>

      <DropdownMenu open={settingsMenuOpen} onOpenChange={setSettingsMenuOpen}>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            className={`mobile-bottom-nav-btn${activeTab === 'settings' ? ' active' : ''}`}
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
          <DropdownMenuContent className="pane-more-popover mobile-bottom-nav-menu" side="top" align="end" sideOffset={8}>
            <DropdownMenuLabel>{t('shell.mobileNav.settingsAria')}</DropdownMenuLabel>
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
            <DropdownMenuItem icon="maximize-2" onSelect={toggleFocusMode}>
              {t('shell.focusMode.enter')}
            </DropdownMenuItem>
            <DropdownMenuItem icon="search" onSelect={() => setActiveModal({ kind: 'command-palette' })}>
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
