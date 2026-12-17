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
  useArrowItemNavigation,
} from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { matchesScreenEntryTarget } from '../lib/space-navigation.js'
import {
  useActiveModal,
  useConversations,
  useGroupedUi,
  useLocationTargets,
  usePlugins,
  useHelmxExternalStore,
  useProfilesSlice,
  useStoreActions,
  useWorkspaceTabs,
} from '../lib/store-context.js'
import { CENTER_TARGETS } from '../lib/types.js'
import { AppearanceMenuButton } from '../ui/AppearanceMenuButton.js'
import { resolveTabsButtonStatusLight } from './activity-model.js'
import { activeMobileBottomNavTab, buildMobileCreateEntries, formatMobileNavTabCount, resolveMobileConversationsJumpTarget } from './mobile-bottom-nav-model.js'
import { buildCanonicalScreenSidebarEntries } from './rail-views-preference.js'
import { openNewTopic } from './new-topic-navigation.js'
import { resolveNewTopicTarget } from './shortcuts-model.js'
import { buildAgentStandings, resolveSidebarBadgeStatusTone, type SidebarViewItem } from './sidebar-model.js'
import { useAllScreenEntriesAttention, useGlobalAttention } from './use-attention-indicator.js'
import { useGlobalActivity } from './use-global-activity.js'
import { useSidebarBadges } from './use-sidebar-badges.js'
import { resolveBackgroundTabsStatusLight } from './workspace-tabs-model.js'

const CENTER_META = {
  profiles: { icon: 'bot', labelKey: 'shell.center.profiles' },
  models: { icon: 'key', labelKey: 'shell.center.models' },
  skills: { icon: 'sparkles', labelKey: 'shell.center.skills' },
  nodes: { icon: 'network', labelKey: 'shell.center.nodes' },
  plugins: { icon: 'puzzle', labelKey: 'shell.center.plugins' },
} as const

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
  const externalStore = useHelmxExternalStore()
  const groupedUi = useGroupedUi()
  const plugins = usePlugins()
  const { profiles } = useProfilesSlice()
  const { openTarget, openSpace, setActiveModal, toggleFocusMode, pushNotice } = useStoreActions()
  const { indicator: attention } = useGlobalAttention()
  const screenAttention = useAllScreenEntriesAttention()
  const activitySummary = useGlobalActivity()

  const [menu, setMenu] = useState<'new' | 'apps' | 'settings' | 'preferences' | null>(null)
  const createEntries = useMemo(() => buildMobileCreateEntries(groupedUi, locale), [groupedUi, locale])
  const createActionCount = 1 + createEntries.length
  const hasCreateMenu = createActionCount > 1
  const createMenuColumns = createActionCount === 2 || createActionCount === 4 ? 2 : 3
  const createMenuNav = useArrowItemNavigation({ itemSelector: '[role="menuitem"]', orientation: 'grid' })
  const createSelected = useRef(false)
  const settingsRef = useRef<HTMLButtonElement>(null)
  const pendingAction = useRef<'preferences' | 'shortcuts' | 'command-palette' | 'hub-changelog' | 'focus' | null>(null)

  useEffect(() => { onMenuOpenChange?.(menu !== null) }, [menu, onMenuOpenChange])
  useEffect(() => () => onMenuOpenChange?.(false), [onMenuOpenChange])
  useEffect(() => { if (tabSwitcherOpen || activeModal !== null) setMenu(null) }, [tabSwitcherOpen, activeModal])
  useEffect(() => { if (!hasCreateMenu) setMenu((current) => current === 'new' ? null : current) }, [hasCreateMenu])

  const activeTab = activeMobileBottomNavTab(primaryTarget)
  const tabCount = workspaceTabs.strip.tabs.length
  const tabCountMeta = formatMobileNavTabCount(tabCount)
  const tabBgStatus = useMemo(
    () => resolveTabsButtonStatusLight(tabCount > 0 ? resolveBackgroundTabsStatusLight(workspaceTabs.strip.tabs, workspaceTabs.strip.activeKey) : null, activitySummary),
    [tabCount, workspaceTabs.strip.tabs, workspaceTabs.strip.activeKey, activitySummary],
  )
  const appEntries = useMemo<SidebarViewItem[]>(
    () => buildCanonicalScreenSidebarEntries({ sidebarItems: groupedUi.sidebarItems, screens: groupedUi.screens, conversations, locale, plugins }).map(({ key, pluginId, label, icon, order, target, badge }) => ({ key, pluginId, label, icon, order, target, ...(badge !== undefined ? { badge } : {}) })),
    [groupedUi.sidebarItems, groupedUi.screens, conversations, locale, plugins],
  )
  const appBadges = useSidebarBadges(appEntries)
  const standings = useMemo(
    () => buildAgentStandings({ profiles, plugins, conversations, sidebarItems: groupedUi.sidebarItems, locale }),
    [profiles, plugins, conversations, groupedUi.sidebarItems, locale],
  )

  const handleChatsClick = () => {
    setMenu(null)
    if (activeTab !== 'conversations') {
      const jump = resolveMobileConversationsJumpTarget({ workspaceTabs, conversations })
      if (jump) { openTarget(jump); return }
    }
    openSpace('conversations')
    onOpenConversationsDrawer?.()
  }

  // 与标签栏 [+]/Mod+Shift+Omnibox 共用同一提交点：同角色在另一节点/目录留有未发送草稿时给出可回跳提示，
  // 新话题保持本次解析出的节点/目录，不静默顶掉那份草稿的待命标签；无可建会话角色时回落到会话列表。
  const handleNewClick = () => {
    setMenu(null)
    const standby = resolveNewTopicTarget({ activeTarget: primaryTarget, conversations, profiles, plugins, locale })
    const fallbackProfileId = standby.kind === 'agent' ? standby.profileId : standings.find((s) => s.canCreateConversation)?.profileId ?? null
    if (fallbackProfileId !== null) {
      openNewTopic({ target: standby.kind === 'agent' ? standby : { kind: 'agent', profileId: fallbackProfileId }, panel: 'primary', openTarget, t, pushNotice, getWorkspaceTabs: () => externalStore?.getWorkspaceTabs(), getRightStage: () => externalStore?.getRightStage() })
      return
    }
    openSpace('conversations')
    onOpenConversationsDrawer?.()
  }

  const tabsAriaLabel = t('shell.tabs.mobileSwitcherAria', { count: tabCount })
  const newButton = (
    <button type="button" className={`mobile-bottom-nav-btn${activeTab === 'new' || menu === 'new' ? ' active' : ''}`} aria-label={t(hasCreateMenu ? 'shell.mobileNav.new' : 'shell.mobileNav.newAria')} title={t('shell.mobileNav.new')} aria-current={activeTab === 'new' ? 'page' : undefined} data-testid="mobile-nav-new" onClick={hasCreateMenu ? undefined : handleNewClick}>
      <span className="mobile-bottom-nav-create-pill"><HelmxIcon name="plus" size={20} /></span>
    </button>
  )

  return (
    <nav className="mobile-bottom-nav" aria-label={t('shell.mobileNav.ariaLabel')} data-swipe-ignore="true" data-testid="mobile-bottom-nav">
      <button type="button" className={`mobile-bottom-nav-btn${activeTab === 'conversations' ? ' active' : ''}`} aria-label={t('shell.mobileNav.conversationsAria')} title={t('shell.mobileNav.conversations')} aria-current={activeTab === 'conversations' ? 'page' : undefined} data-testid="mobile-nav-chats" onClick={handleChatsClick}>
        <span className="mobile-bottom-nav-icon">
          <HelmxIcon name="message-square" size={20} />
          {attention.tone !== null && <StatusLight tone={attention.tone} size="sm" decorative className="mobile-bottom-nav-dot" />}
        </span>
      </button>

      <button
        type="button"
        className={`mobile-bottom-nav-btn mobile-bottom-nav-tabs${tabSwitcherOpen ? ' active' : ''}${tabCountMeta.empty ? ' is-empty' : ''}`}
        aria-label={tabBgStatus?.statusLabel ? `${tabsAriaLabel} · ${tabBgStatus.statusLabel}` : tabsAriaLabel}
        aria-pressed={tabSwitcherOpen}
        aria-haspopup="dialog"
        title={tabsAriaLabel}
        data-testid="mobile-nav-tabs"
        data-tab-count={tabCountMeta.text}
        data-empty={tabCountMeta.empty ? 'true' : undefined}
        data-status-tone={tabBgStatus?.statusTone}
        onClick={() => { setMenu(null); onOpenTabSwitcher?.() }}
      >
        <span className="mobile-bottom-nav-icon" aria-hidden="true">
          <span className={`mobile-bottom-nav-tabs-frame${tabCountMeta.overflow ? ' is-overflow' : ''}`}>{tabCountMeta.text}</span>
          {tabBgStatus?.statusTone && <StatusLight tone={tabBgStatus.statusTone} size="sm" decorative title={tabBgStatus.statusLabel} className="mobile-bottom-nav-dot" />}
        </span>
      </button>

      {hasCreateMenu ? (
        <DropdownMenu open={menu === 'new'} onOpenChange={(open) => {
          if (open) createSelected.current = false
          setMenu(open ? 'new' : null)
        }}>
          <DropdownMenuTrigger asChild>{newButton}</DropdownMenuTrigger>
          <DropdownMenuPortal container={portalContainer ?? undefined}>
            <DropdownMenuContent
              className="pane-more-popover mobile-bottom-nav-menu mobile-bottom-nav-create-menu"
              data-columns={createMenuColumns}
              onKeyDown={createMenuNav.onKeyDown}
              side="top"
              align="center"
              sideOffset={8}
              collisionPadding={8}
              data-swipe-ignore="true"
              onCloseAutoFocus={(event) => {
                // The destination may already have focused its editor in the original user gesture.
                if (createSelected.current && document.activeElement !== document.body) event.preventDefault()
              }}
            >
              <DropdownMenuItem icon={<HelmxIcon name="message-square" size={24} />} onSelect={() => {
                createSelected.current = true
                handleNewClick()
              }}>{t('modals.palette.cmd.newConversation')}</DropdownMenuItem>
              {createEntries.map(({ key, label, icon, target }) => (
                <DropdownMenuItem key={key} icon={<HelmxIcon name={icon} size={24} />} onSelect={() => {
                  createSelected.current = true
                  openTarget(target)
                }}>{label}</DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenuPortal>
        </DropdownMenu>
      ) : newButton}

      <DropdownMenu open={menu === 'apps'} onOpenChange={(open) => setMenu(open ? 'apps' : null)}>
        <DropdownMenuTrigger asChild>
          <button type="button" className={`mobile-bottom-nav-btn${activeTab === 'apps' || menu === 'apps' ? ' active' : ''}`} aria-label={t('shell.mobileNav.appsAria')} title={t('shell.mobileNav.apps')} data-testid="mobile-nav-apps">
            <span className="mobile-bottom-nav-icon">
              <HelmxIcon name="layout-grid" size={20} />
              {activeTab !== 'apps' && screenAttention.tone !== null && <StatusLight tone={screenAttention.tone} size="sm" decorative className="mobile-bottom-nav-dot" />}
            </span>
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuPortal container={portalContainer ?? undefined}>
          <DropdownMenuContent className="pane-more-popover mobile-bottom-nav-menu" side="top" align="end" sideOffset={8} collisionPadding={8} data-swipe-ignore="true">
            <DropdownMenuLabel>{t('shell.mobileNav.appsAria')}</DropdownMenuLabel>
            {appEntries.length === 0 ? (
              <DropdownMenuItem disabled>{t('shell.mobileNav.noApps')}</DropdownMenuItem>
            ) : (
              appEntries.map((entry) => {
                const badge = appBadges.get(entry.key) ?? null
                const tone = badge ? resolveSidebarBadgeStatusTone(badge) : null
                const showDot = tone !== null && (STATUS_LIGHT_PRIORITY[tone] ?? 0) > 0
                return (
                  <DropdownMenuItem
                    key={entry.key}
                    icon={entry.icon}
                    checked={matchesScreenEntryTarget(primaryTarget, entry.target)}
                    trailing={badge && (badge.count > 0 || showDot) ? <>{badge.count > 0 && <span className="mobile-bottom-nav-menu-count tabular-nums">{badge.count}</span>}{showDot && tone && <StatusLight tone={tone} size="sm" decorative />}</> : undefined}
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

      <DropdownMenu open={menu === 'settings'} onOpenChange={(open) => { if (open) pendingAction.current = null; setMenu(open ? 'settings' : null) }}>
        <DropdownMenuTrigger asChild>
          <button type="button" ref={settingsRef} className={`mobile-bottom-nav-btn${activeTab === 'settings' || menu === 'settings' || menu === 'preferences' ? ' active' : ''}`} aria-label={t('shell.mobileNav.settingsAria')} title={t('shell.mobileNav.settings')} data-testid="mobile-nav-settings">
            <span className="mobile-bottom-nav-icon"><HelmxIcon name="settings" size={20} /></span>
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
            onCloseAutoFocus={(e) => {
              const action = pendingAction.current
              if (!action) return
              pendingAction.current = null
              e.preventDefault()
              // 选中的菜单项即将卸载：先把焦点交还给仍在挂载的「设置」触发器，随后的偏好弹层 / 对话框才能把它记为回焦锚点。
              settingsRef.current?.focus({ preventScroll: true })
              if (action === 'preferences') setMenu('preferences')
              else if (action === 'focus') toggleFocusMode()
              else setActiveModal({ kind: action })
            }}
          >
            <DropdownMenuLabel>{t('shell.mobileNav.settingsSection')}</DropdownMenuLabel>
            {CENTER_TARGETS.map((key) => (
              <DropdownMenuItem key={key} icon={CENTER_META[key].icon} checked={primaryTarget.kind === key} onSelect={() => openTarget({ kind: key })}>
                {t(CENTER_META[key].labelKey)}
              </DropdownMenuItem>
            ))}
            <DropdownMenuSeparator />
            <DropdownMenuLabel>{t('shell.mobileNav.toolsSection')}</DropdownMenuLabel>
            <DropdownMenuItem icon="sliders" onSelect={() => { pendingAction.current = 'preferences' }}>{t('shell.mobileNav.preferences')}</DropdownMenuItem>
            <DropdownMenuItem icon="maximize-2" onSelect={() => { pendingAction.current = 'focus' }}>{t('shell.focusMode.enter')}</DropdownMenuItem>
            <DropdownMenuItem icon="search" onSelect={() => { pendingAction.current = 'command-palette' }}>{t('shell.globalSearch')}</DropdownMenuItem>
            <DropdownMenuItem icon="keyboard" onSelect={() => { pendingAction.current = 'shortcuts' }}>{t('shell.sidebar.openShortcuts')}</DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem icon="file-text" onSelect={() => { pendingAction.current = 'hub-changelog' }}>{t('shell.hubChangelog.entry')}</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenuPortal>
      </DropdownMenu>

      <AppearanceMenuButton open={menu === 'preferences'} onOpenChange={(open) => { if (!open) setMenu(null) }} anchorRef={settingsRef} returnFocusRef={settingsRef} hideTrigger menuSide="top" menuAlign="end" sideOffset={8} portalContainer={portalContainer} />
    </nav>
  )
}
