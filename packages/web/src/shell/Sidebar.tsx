/**
 * 主导航侧栏（Activity Rail + Context Sidebar）：
 * - Activity Rail（48px）：三空间（对话 / 视图 / 设置）切换 + 插件 quickEntry + 语言/主题/变更日志；
 *   对话空间按钮在跨空间浏览或桌面侧栏折叠时展示无数字态势染色圆点（.rail-space-dot），Tooltip 与
 *   aria-label 携带同源态势明细摘要；
 * - Context Sidebar：顶栏仅保留后台通知开关、全局命令面板与侧栏收起/关闭按钮（不设顶栏会话总览按钮）；
 *   对话空间主体承载活跃+近期工作集及底部「查看全部 / 已归档会话 / 搜索查看匹配」总览按需下钻入口。
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
  type RefObject,
} from 'react'
import type { SidebarBadgeTone } from '@helmx/protocol/browser'
import {
  Badge,
  Dialog,
  DialogContent,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
  HelmxIcon,
  IconButton,
  StatusLight,
  Tooltip,
  useArrowItemNavigation,
  useIsomorphicLayoutEffect,
  type StatusLightTone,
} from '@helmx/ui'
import {
  useAuthConnection,
  useConversations,
  useGroupedUi,
  useHelmxExternalStore,
  useLocationTargets,
  usePlugins,
  useProfilesSlice,
  useSidebarCollapsed,
  useStoreActions,
  useThemePreferencesState,
} from '../lib/store-context.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { LocaleMenuButton } from '../ui/LocaleMenuButton.js'
import { PluginUiView } from '../ui/PluginUiView.js'
import { matchesScreenEntryTarget } from '../lib/space-navigation.js'
import {
  isSameResolvedTarget,
  resolveTargetString,
  CENTER_TARGETS,
  spaceForTarget,
  type ResolvedTarget,
  type SidebarSpace,
} from '../lib/types.js'
import {
  isMultiDocBaseTabKey,
  targetToWorkspaceTabKey,
} from './workspace-tabs-model.js'
import { readBrowserNotificationPermission } from '../lib/browser-notification.js'
import { formatModShortcut } from './shortcuts-model.js'
import {
  composeSidebarBadgeLabel,
  extractRailQuickEntries,
  extractSidebarViews,
  isPinnedOpenClickEvent,
  presenceNavClassSuffix,
  resolveSidebarTabTarget,
  resolveSidebarTargetPresence,
  shouldSkipNavRowClick,
  sidebarBadgeCountLabel,
  type SidebarStoreView,
  type SidebarViewItem,
} from './sidebar-model.js'
import { SidebarConversationList } from './SidebarConversationList.js'
import { SIDEBAR_NAV_GROUP_ROVING_SELECTOR, handleSidebarNavKeys } from './sidebar-keyboard.js'
import { composeAttentionSummary, type GlobalAttentionIndicator } from './attention-model.js'
import { useGlobalAttention } from './use-attention-indicator.js'
import { useSidebarBadges } from './use-sidebar-badges.js'
import { useScreenSidebarSlot } from './screen-sidebar-slot-context.js'
import {
  HoverIconButton,
  SidebarPaneTag,
  StatusDot,
} from './SidebarPrimitives.js'

/**
 * Persistent DOM portal target for `<Screen sidebar={...}>` inside `.sidebar-scroll`.
 * Keeps the slot attached across desktop/mobile drawer swaps and closes the mobile
 * drawer only when an element carrying `[data-sidebar-nav-close="true"]` is clicked
 * (tree expand/collapse chevrons stay open).
 *
 * Why capture-on-slot + bubble-on-parent:
 * `useEffect` registers native listeners on `el` before React 19 mounts the `<Screen>`
 * portal and attaches its delegated `click` listener on the same `el`. A native bubble
 * listener on `el` would run BEFORE React's `onClick` and flush `setSidebarOpen(false)`
 * in the inter-listener microtask checkpoint, unmounting the portal target before
 * React ever dispatches the plugin button's `onClick`. Recording `[data-sidebar-nav-close]`
 * in capture on `el` (before React mutates/unmounts the target) and closing on `el`'s
 * parent (`.sidebar-scroll`) guarantees React's portal `onClick` always runs first.
 */
function SidebarPluginSlotMount({
  hidden,
  onNavigateClose,
}: {
  hidden: boolean
  onNavigateClose?: () => void
}): ReactNode {
  const ctx = useScreenSidebarSlot()
  const localRef = useRef<HTMLDivElement | null>(null)
  const attach = ctx?.attachSlotElement
  const detach = ctx?.detachSlotElement
  const fallbackClose = ctx?.closeMobileSidebar
  const effectiveClose = onNavigateClose ?? fallbackClose

  useIsomorphicLayoutEffect(() => {
    const el = localRef.current
    if (el === null || attach === undefined || detach === undefined) return
    attach(el)
    return () => {
      detach(el)
    }
  }, [attach, detach])

  useEffect(() => {
    const el = localRef.current
    const bubbleHost = el?.parentElement ?? null
    if (el === null || bubbleHost === null || effectiveClose === undefined) return
    const pendingCloseEvents = new WeakSet<Event>()
    const handleCaptureClick = (event: MouseEvent): void => {
      const target = event.target instanceof Element ? event.target : null
      if (target === null) return
      const marker = target.closest('[data-sidebar-nav-close]')
      if (marker !== null && el.contains(marker) && marker.getAttribute('data-sidebar-nav-close') === 'true') {
        pendingCloseEvents.add(event)
      }
    }
    const handleBubbleClick = (event: MouseEvent): void => {
      if (!pendingCloseEvents.has(event)) return
      pendingCloseEvents.delete(event)
      effectiveClose()
    }
    el.addEventListener('click', handleCaptureClick, true)
    bubbleHost.addEventListener('click', handleBubbleClick)
    return () => {
      el.removeEventListener('click', handleCaptureClick, true)
      bubbleHost.removeEventListener('click', handleBubbleClick)
    }
  }, [effectiveClose])

  return <div ref={localRef} className="sidebar-plugin-slot" hidden={hidden} />
}

/** 将 sidebar.item 徽标语义 tone 映射为共享 StatusLightTone（零手写圆点样式）。 */
const SIDEBAR_BADGE_STATUS_TONE: Record<SidebarBadgeTone, StatusLightTone> = {
  error: 'failed',
  warn: 'blocked',
  accent: 'working',
  ok: 'done',
  neutral: 'idle',
}

/** 独立「视图」分组：screen: 导航项 + 无导航 target 的自定义客户端侧栏组件。 */
function ViewNavGroup({
  store,
  openSidebarTarget,
  onSelectView,
}: {
  store: SidebarStoreView
  openSidebarTarget: (target: ResolvedTarget, opts?: { tabMode?: 'preview' | 'pinned' }) => void
  onSelectView?: () => void
}) {
  const { locale, t } = useWebLocale()
  // Roving Tab stop + ArrowUp / ArrowDown across view rows; ArrowRight reaches the split toggle.
  const navKeys = useArrowItemNavigation({ itemSelector: SIDEBAR_NAV_GROUP_ROVING_SELECTOR, orientation: 'vertical', roving: true })
  const viewItems = useMemo(
    () => extractSidebarViews(store.groupedUi.sidebarItems, store.conversations, locale, store.groupedUi.screens),
    [store.groupedUi.sidebarItems, store.groupedUi.screens, store.conversations, locale],
  )
  const viewBadges = useSidebarBadges(viewItems)
  const clientItems = store.groupedUi.sidebarItems.filter(
    (item) => item.spec.client !== undefined && resolveTargetString(item.spec.target ?? '', store.conversations) === null,
  )
  if (viewItems.length === 0 && clientItems.length === 0) return null

  return (
    <div
      ref={navKeys.containerRef}
      className="sidebar-group"
      onFocusCapture={navKeys.onFocusCapture}
      onKeyDown={(event) => {
        handleSidebarNavKeys(event)
        navKeys.onKeyDown(event)
      }}
    >
      <div className="sidebar-group-header">{t('shell.sidebar.viewsHeader')}</div>
      {clientItems.map((item) => (
        <div key={`client:${item.pluginId}/${item.spec.id}`} className="sidebar-client-item">
          <PluginUiView pluginId={item.pluginId} spec={item.spec} label={t('shell.sidebar.itemLabel', { id: item.spec.id })} />
        </div>
      ))}
      {viewItems.map((view) => {
        const presence = resolveSidebarTargetPresence(store, (t) => matchesScreenEntryTarget(t, view.target))
        const badge = viewBadges.get(view.key) ?? null
        const viewLabel = composeSidebarBadgeLabel(view.label, badge)
        return (
          <div
            key={view.key}
            className={`nav-item${presenceNavClassSuffix(presence)}`}
            onClick={(e) => {
              if (shouldSkipNavRowClick(e.target, e.currentTarget)) return
              const pinned = isPinnedOpenClickEvent(e)
              if (pinned) e.preventDefault()
              onSelectView?.()
              if (pinned) openSidebarTarget(view.target, { tabMode: 'pinned' })
              else openSidebarTarget(view.target)
            }}
            onDoubleClick={(e) => {
              if (shouldSkipNavRowClick(e.target, e.currentTarget)) return
              onSelectView?.()
              openSidebarTarget(view.target, { tabMode: 'pinned' })
            }}
            onMouseDown={(e) => {
              if (e.button === 1 && !shouldSkipNavRowClick(e.target, e.currentTarget)) {
                e.preventDefault()
              }
            }}
            onAuxClick={(e) => {
              if (e.button === 1 && !shouldSkipNavRowClick(e.target, e.currentTarget)) {
                e.preventDefault()
                onSelectView?.()
                openSidebarTarget(view.target, { tabMode: 'pinned' })
              }
            }}
          >
            <button
              type="button"
              className="nav-item-main nav-open"
              title={viewLabel}
              aria-label={viewLabel}
              onClick={(e) => {
                const pinned = isPinnedOpenClickEvent(e)
                if (pinned) e.preventDefault()
                onSelectView?.()
                if (pinned) openSidebarTarget(view.target, { tabMode: 'pinned' })
                else openSidebarTarget(view.target)
              }}
              onDoubleClick={() => {
                onSelectView?.()
                openSidebarTarget(view.target, { tabMode: 'pinned' })
              }}
              onMouseDown={(e) => {
                if (e.button === 1) e.preventDefault()
              }}
              onAuxClick={(e) => {
                if (e.button === 1) {
                  e.preventDefault()
                  onSelectView?.()
                  openSidebarTarget(view.target, { tabMode: 'pinned' })
                }
              }}
              aria-current={presence.active ? 'page' : undefined}
            >
              <HelmxIcon name={view.icon} size={14} />
              <span className="nav-item-label">{view.label}</span>
            </button>
            <span className="nav-item-meta">
              <SidebarPaneTag paneTag={presence.paneTag} />
              {badge !== null && !badge.dot && badge.count > 0 && (
                <Badge
                  tone={badge.tone === 'error' ? 'err' : badge.tone}
                  className="tabular-nums sidebar-view-badge"
                >
                  {sidebarBadgeCountLabel(badge.count)}
                </Badge>
              )}
              {badge !== null && badge.dot && (
                <StatusLight
                  tone={SIDEBAR_BADGE_STATUS_TONE[badge.tone]}
                  size="sm"
                  decorative
                  className="sidebar-view-badge-dot"
                />
              )}
              <span className="sidebar-split-action">
                <HoverIconButton
                  className="split-toggle-btn sidebar-split-btn"
                  tabIndex={-1}
                  title={t('shell.sidebar.openInRightSplit')}
                  icon="columns"
                  onClick={(e) => {
                    e.stopPropagation()
                    store.openTarget(view.target, { split: true })
                  }}
                />
              </span>
            </span>
          </div>
        )
      })}
    </div>
  )
}

/** 系统中心目标键已迁至 lib/types（CENTER_TARGETS，与侧栏空间推导共用）。 */
type CenterKey = (typeof CENTER_TARGETS)[number]

const CENTER_ICONS: Record<CenterKey, string> = {
  profiles: 'bot',
  models: 'key',
  skills: 'sparkles',
  nodes: 'network',
  plugins: 'puzzle',
}

const CENTER_LABEL_KEYS: Record<
  CenterKey,
  'shell.center.profiles' | 'shell.center.models' | 'shell.center.skills' | 'shell.center.nodes' | 'shell.center.plugins'
> = {
  profiles: 'shell.center.profiles',
  models: 'shell.center.models',
  skills: 'shell.center.skills',
  nodes: 'shell.center.nodes',
  plugins: 'shell.center.plugins',
}

const SPACE_ICONS: Record<SidebarSpace, string> = {
  conversations: 'message-square',
  views: 'layout-grid',
  settings: 'settings',
}

const SPACE_LABEL_KEYS: Record<
  SidebarSpace,
  'shell.space.conversations' | 'shell.space.views' | 'shell.space.settings'
> = {
  conversations: 'shell.space.conversations',
  views: 'shell.space.views',
  settings: 'shell.space.settings',
}

/** 主题钮下方的常驻 changelog 入口（Activity Rail 底部，桌面与移动抽屉共用）。 */
function RailChangelogButton(): ReactNode {
  const { t } = useWebLocale()
  const { setActiveModal } = useStoreActions()
  const label = t('shell.hubChangelog.entry')
  return (
    <Tooltip content={label} side="right">
      <IconButton
        variant="ghost"
        size="sm"
        className="sidebar-changelog-toggle"
        icon={<HelmxIcon name="file-text" size={16} />}
        aria-label={label}
        onClick={() => setActiveModal({ kind: 'hub-changelog' })}
      />
    </Tooltip>
  )
}

/**
 * Activity Rail（48px）：空间切换（对话/视图/设置）+ 插件独立快捷入口 + 主题与 changelog 入口。
 * 桌面与移动抽屉共用；基础三空间与 quickEntry 快捷入口按主屏归属严格互斥单高亮。
 */
function ActivityRail({
  sseConnected,
  theme,
  themePreference,
  onToggleTheme,
  onToggleSidebarCollapsed,
  sidebarCollapsed,
  drawerMode = false,
  hasActivePluginSidebar = false,
  onExpandSidebar,
  attentionIndicator,
  space,
  onOpenSpace,
  quickEntries,
  store,
  openSidebarTarget,
  onNavigate,
  onQuickEntrySelect,
}: {
  sseConnected: boolean
  theme: 'dark' | 'light'
  themePreference: 'system' | 'light' | 'dark'
  onToggleTheme: () => void
  onToggleSidebarCollapsed?: () => void
  sidebarCollapsed: boolean
  drawerMode?: boolean
  hasActivePluginSidebar?: boolean
  onExpandSidebar?: () => void
  attentionIndicator: GlobalAttentionIndicator
  space: SidebarSpace | null
  onOpenSpace: (space: SidebarSpace) => void
  quickEntries: SidebarViewItem[]
  store: SidebarStoreView
  openSidebarTarget: (target: ResolvedTarget, opts?: { tabMode?: 'preview' | 'pinned' }) => void
  onNavigate?: () => void
  onQuickEntrySelect?: () => void
}) {
  const { t } = useWebLocale()
  const quickEntryBadges = useSidebarBadges(quickEntries)
  const attentionSummary = composeAttentionSummary(attentionIndicator, t)
  const hasAttentionSignal = attentionIndicator.totalCount > 0 && attentionIndicator.tone !== null
  const expandWithShortcut = t('shell.sidebar.expandNavWithShortcut', { shortcut: formatModShortcut('B') })
  const themeTooltip =
    themePreference === 'system'
      ? t('shell.auth.themeSystem', {
          current: t(theme === 'dark' ? 'shell.theme.currentDark' : 'shell.theme.currentLight'),
        })
      : themePreference === 'light'
        ? t('shell.auth.themeLight')
        : t('shell.auth.themeDark')
  const themeAriaLabel =
    themePreference === 'system'
      ? t('shell.theme.system')
      : themePreference === 'light'
        ? t('shell.theme.light')
        : t('shell.theme.dark')

  return (
    <nav className="activity-rail" aria-label={t('shell.sidebar.mainNavigation')}>
      <div className="activity-rail-brand" title="Helmx">
        <HelmxIcon name="layers" size={17} />
        <StatusDot connected={sseConnected} />
      </div>
      <Tooltip content={expandWithShortcut} side="right">
        <button
          type="button"
          className="rail-btn desktop-sidebar-expand-btn"
          aria-label={t('shell.sidebar.expandNav')}
          onClick={() => onToggleSidebarCollapsed?.()}
        >
          <HelmxIcon name="chevron-right" size={16} />
        </button>
      </Tooltip>
      <div className="activity-rail-spaces">
        {(Object.keys(SPACE_LABEL_KEYS) as SidebarSpace[]).map((key) => {
          const baseSpaceLabel = t(SPACE_LABEL_KEYS[key])
          const spaceActive = space === key
          const showBadgeAlways = key === 'conversations' && hasAttentionSignal && !spaceActive
          const showBadgeCollapsedOnly = key === 'conversations' && hasAttentionSignal && spaceActive && sidebarCollapsed
          const showSpaceBadge = showBadgeAlways || showBadgeCollapsedOnly
          const spaceLabel =
            showSpaceBadge && attentionSummary !== '' ? `${baseSpaceLabel} · ${attentionSummary}` : baseSpaceLabel
          return (
            <Tooltip content={spaceLabel} side="right" key={key}>
              <button
                type="button"
                className={`rail-btn rail-space-btn${spaceActive ? ' rail-btn-active' : ''}`}
                aria-label={spaceLabel}
                aria-current={spaceActive ? 'page' : undefined}
                onClick={() => onOpenSpace(key)}
              >
                <HelmxIcon name={SPACE_ICONS[key]} size={16} />
                {showSpaceBadge && attentionIndicator.tone !== null && (
                  <StatusLight
                    tone={attentionIndicator.tone}
                    size="sm"
                    decorative
                    className={`rail-space-dot${showBadgeCollapsedOnly ? ' rail-space-dot-collapsed-only' : ''}`}
                  />
                )}
              </button>
            </Tooltip>
          )
        })}
      </div>
      {quickEntries.length > 0 && (
        <div className="activity-rail-quick">
          {quickEntries.map((entry) => {
            const entryActive = matchesScreenEntryTarget(store.primaryTarget, entry.target)
            const badge = quickEntryBadges.get(entry.key) ?? null
            const entryLabel = composeSidebarBadgeLabel(entry.label, badge)
            return (
              <Tooltip content={entryLabel} side="right" key={entry.key}>
                <button
                  type="button"
                  className={`rail-btn rail-quick-btn${entryActive ? ' rail-btn-active' : ''}`}
                  aria-label={entryLabel}
                  aria-current={entryActive ? 'page' : undefined}
                  onClick={(e) => {
                    const pinned = isPinnedOpenClickEvent(e)
                    if (pinned) e.preventDefault()
                    if (entryActive && !pinned) {
                      if (sidebarCollapsed && !drawerMode) {
                        if (hasActivePluginSidebar) {
                          onExpandSidebar?.()
                        }
                        return
                      }
                      const entryKey = targetToWorkspaceTabKey(entry.target, store.groupedUi.screens)
                      if (
                        isMultiDocBaseTabKey(entryKey, store.groupedUi.screens) &&
                        !isSameResolvedTarget(store.primaryTarget, entry.target)
                      ) {
                        onQuickEntrySelect?.()
                        store.openTarget(entry.target, { history: 'push' })
                        onNavigate?.()
                      }
                      return
                    }
                    onQuickEntrySelect?.()
                    if (pinned) {
                      openSidebarTarget(entryActive ? store.primaryTarget : entry.target, { tabMode: 'pinned' })
                    } else {
                      openSidebarTarget(entry.target)
                    }
                    onNavigate?.()
                  }}
                  onDoubleClick={() => {
                    onQuickEntrySelect?.()
                    openSidebarTarget(entryActive ? store.primaryTarget : entry.target, { tabMode: 'pinned' })
                    onNavigate?.()
                  }}
                  onMouseDown={(e) => {
                    if (e.button === 1) e.preventDefault()
                  }}
                  onAuxClick={(e) => {
                    if (e.button === 1) {
                      e.preventDefault()
                      onQuickEntrySelect?.()
                      openSidebarTarget(entryActive ? store.primaryTarget : entry.target, { tabMode: 'pinned' })
                      onNavigate?.()
                    }
                  }}
                >
                  <HelmxIcon name={entry.icon} size={16} />
                  {badge !== null && !badge.dot && badge.count > 0 && (
                    <span className="rail-quick-badge" data-tone={badge.tone}>
                      {sidebarBadgeCountLabel(badge.count)}
                    </span>
                  )}
                  {badge !== null && badge.dot && (
                    <StatusLight
                      tone={SIDEBAR_BADGE_STATUS_TONE[badge.tone]}
                      size="sm"
                      decorative
                      className="rail-quick-dot"
                    />
                  )}
                </button>
              </Tooltip>
            )
          })}
        </div>
      )}
      <div className="activity-rail-footer">
        <LocaleMenuButton tooltipSide="right" menuSide="right" menuAlign="end" />
        <Tooltip content={themeTooltip} side="right">
          <IconButton
            variant="ghost"
            size="sm"
            className="sidebar-theme-toggle"
            icon={
              <HelmxIcon
                name={
                  themePreference === 'system'
                    ? 'monitor'
                    : themePreference === 'light'
                      ? 'sun'
                      : 'moon'
                }
                size={16}
              />
            }
            aria-label={themeAriaLabel}
            onClick={onToggleTheme}
          />
        </Tooltip>
        <RailChangelogButton />
      </div>
    </nav>
  )
}

/** 设置空间导航：系统中心纵向列表，行结构与对话/视图空间一级导航项同构。 */
function SettingsNavGroup({
  store,
  openSidebarTarget,
  onNavigate,
}: {
  store: SidebarStoreView
  openSidebarTarget: (target: ResolvedTarget, opts?: { tabMode?: 'preview' | 'pinned' }) => void
  onNavigate?: () => void
}) {
  const { t } = useWebLocale()
  // Roving Tab stop + ArrowUp / ArrowDown across the five system centers.
  const navKeys = useArrowItemNavigation({ itemSelector: SIDEBAR_NAV_GROUP_ROVING_SELECTOR, orientation: 'vertical', roving: true })
  return (
    <div
      ref={navKeys.containerRef}
      className="sidebar-group settings-nav"
      onFocusCapture={navKeys.onFocusCapture}
      onKeyDown={navKeys.onKeyDown}
    >
      {CENTER_TARGETS.map((key) => {
        const presence = resolveSidebarTargetPresence(store, (target) => target.kind === key)
        return (
          <div
            key={key}
            className={`nav-item settings-nav-item${presenceNavClassSuffix(presence)}`}
            onClick={(e) => {
              if (shouldSkipNavRowClick(e.target, e.currentTarget)) return
              const pinned = isPinnedOpenClickEvent(e)
              if (pinned) e.preventDefault()
              if (pinned) openSidebarTarget({ kind: key }, { tabMode: 'pinned' })
              else openSidebarTarget({ kind: key })
              onNavigate?.()
            }}
            onDoubleClick={(e) => {
              if (shouldSkipNavRowClick(e.target, e.currentTarget)) return
              openSidebarTarget({ kind: key }, { tabMode: 'pinned' })
              onNavigate?.()
            }}
            onMouseDown={(e) => {
              if (e.button === 1 && !shouldSkipNavRowClick(e.target, e.currentTarget)) {
                e.preventDefault()
              }
            }}
            onAuxClick={(e) => {
              if (e.button === 1 && !shouldSkipNavRowClick(e.target, e.currentTarget)) {
                e.preventDefault()
                openSidebarTarget({ kind: key }, { tabMode: 'pinned' })
                onNavigate?.()
              }
            }}
          >
            <button
              type="button"
              className="nav-item-main nav-open"
              aria-current={presence.active ? 'page' : undefined}
              onClick={(e) => {
                const pinned = isPinnedOpenClickEvent(e)
                if (pinned) e.preventDefault()
                if (pinned) openSidebarTarget({ kind: key }, { tabMode: 'pinned' })
                else openSidebarTarget({ kind: key })
                onNavigate?.()
              }}
              onDoubleClick={() => {
                openSidebarTarget({ kind: key }, { tabMode: 'pinned' })
                onNavigate?.()
              }}
              onMouseDown={(e) => {
                if (e.button === 1) e.preventDefault()
              }}
              onAuxClick={(e) => {
                if (e.button === 1) {
                  e.preventDefault()
                  openSidebarTarget({ kind: key }, { tabMode: 'pinned' })
                  onNavigate?.()
                }
              }}
            >
              <HelmxIcon name={CENTER_ICONS[key]} size={14} />
              <span className="nav-item-label">{t(CENTER_LABEL_KEYS[key])}</span>
            </button>
            {presence.paneTag !== null && (
              <span className="nav-item-meta">
                <SidebarPaneTag paneTag={presence.paneTag} />
              </span>
            )}
          </div>
        )
      })}
    </div>
  )
}

export interface SidebarProps {
  onClose?: () => void
  onNavigateClose?: () => void
  id?: string
  drawerMode?: boolean
  drawerOpen?: boolean
  sidebarRef?: RefObject<HTMLElement | null>
  portalContainer?: HTMLElement | null
  onCloseAutoFocus?: (event: Event) => void
  onContainerTabKeyDown?: (event: React.KeyboardEvent<HTMLElement>) => void
}

export function Sidebar({
  onClose,
  onNavigateClose,
  id,
  drawerMode = false,
  drawerOpen = false,
  sidebarRef,
  portalContainer,
  onCloseAutoFocus,
  onContainerTabKeyDown,
}: SidebarProps = {}) {
  const externalStore = useHelmxExternalStore()
  const { sseConnected } = useAuthConnection()
  const { theme, themePreference, locale, quietNotifyEnabled } = useThemePreferencesState()
  const { primaryTarget, rightTarget, rightOpen, focusedPanel } = useLocationTargets()
  const sidebarCollapsed = useSidebarCollapsed()
  const groupedUi = useGroupedUi()
  const plugins = usePlugins()
  const conversations = useConversations()
  const { profiles } = useProfilesSlice()
  const {
    openTarget,
    pushNotice,
    openSpace,
    setQuietNotify,
    setActiveModal,
    setSidebarCollapsed,
    toggleSidebarCollapsed,
    toggleTheme,
  } = useStoreActions()
  const { t } = useWebLocale()

  const openSidebarTarget = useCallback(
    (target: ResolvedTarget, opts?: { tabMode?: 'preview' | 'pinned' }) => {
      const resolved = resolveSidebarTabTarget(
        target,
        externalStore?.getWorkspaceTabs(),
        groupedUi.screens,
      )
      openTarget(resolved, opts)
    },
    [externalStore, groupedUi.screens, openTarget],
  )

  const sidebarStore = useMemo<SidebarStoreView>(
    () => ({
      primaryTarget,
      rightTarget,
      rightOpen,
      focusedPanel,
      conversations,
      profiles,
      plugins,
      groupedUi,
      locale,
      openTarget,
      pushNotice,
    }),
    [
      primaryTarget,
      rightTarget,
      rightOpen,
      focusedPanel,
      conversations,
      profiles,
      plugins,
      groupedUi,
      locale,
      openTarget,
      pushNotice,
    ],
  )

  const railQuickEntries = useMemo(
    () =>
      extractRailQuickEntries(
        groupedUi.sidebarItems,
        groupedUi.screens,
        conversations,
        locale,
      ),
    [groupedUi.sidebarItems, groupedUi.screens, conversations, locale],
  )
  const activeQuickEntry = useMemo(
    () => railQuickEntries.find((entry) => matchesScreenEntryTarget(primaryTarget, entry.target)) ?? null,
    [railQuickEntries, primaryTarget],
  )
  const isQuickEntrySpace = activeQuickEntry !== null
  const space: SidebarSpace | null = isQuickEntrySpace ? null : spaceForTarget(primaryTarget)
  const { indicator: attentionIndicator, background, viewedConversationIds } = useGlobalAttention()
  const sidebarSlotCtx = useScreenSidebarSlot()
  const sidebarClaim = sidebarSlotCtx?.claim ?? null
  const [showViewsCatalog, setShowViewsCatalog] = useState(false)

  // Auto-reset escape-hatch catalog whenever primaryTarget changes or plugin releases its claim.
  useEffect(() => {
    setShowViewsCatalog(false)
  }, [primaryTarget])

  useEffect(() => {
    if (sidebarClaim === null) {
      setShowViewsCatalog(false)
    }
  }, [sidebarClaim])

  const pluginSidebarActive =
    sidebarClaim !== null && (isQuickEntrySpace || (space === 'views' && !showViewsCatalog))
  const showBackToViewsBtn = space === 'views' && pluginSidebarActive
  const hideDesktopContext = !drawerMode && isQuickEntrySpace && sidebarClaim === null

  const quietNotifyTooltip = !quietNotifyEnabled
    ? t('shell.quietNotify.off')
    : readBrowserNotificationPermission() !== 'granted'
      ? t('shell.quietNotify.denied')
      : t('shell.quietNotify.on')
  const collapseWithShortcut = t('shell.sidebar.collapseNavWithShortcut', { shortcut: formatModShortcut('B') })
  const commandPaletteLabel = t('shell.sidebar.openCommandPalette', { shortcut: formatModShortcut('K') })
  const spaceHeaderLabel =
    activeQuickEntry !== null
      ? activeQuickEntry.label
      : space === 'conversations'
        ? t('shell.sidebar.spaceHeaderConversations')
        : space === 'views'
          ? t('shell.sidebar.viewsHeader')
          : t('shell.sidebar.spaceHeaderSettings')
  const headerIconName =
    activeQuickEntry !== null
      ? activeQuickEntry.icon
      : space === 'conversations'
        ? 'message-square'
        : space === 'views'
          ? 'layout-grid'
          : 'settings'

  // Only the interactive (desktop or open dialog) aside owns the shared ref. The inert closed
  // placeholder must stay out of it: it mounts in the same commit that closes the drawer while
  // Radix Presence still keeps the dialog mounted, so sharing would retarget the ref before the
  // shell's close-time focus check runs and hide that focus is still inside the closing dialog.
  const internalSidebarRef = useRef<HTMLElement | null>(null)
  const assignSidebarRef = useCallback(
    (node: HTMLElement | null) => {
      internalSidebarRef.current = node
      if (sidebarRef !== undefined) {
        ;(sidebarRef as MutableRefObject<HTMLElement | null>).current = node
      }
    },
    [sidebarRef],
  )
  const handleNavigate = onNavigateClose ?? onClose
  const registerClose = sidebarSlotCtx?.registerCloseMobileSidebar
  useEffect(() => {
    if (registerClose === undefined || handleNavigate === undefined) return
    registerClose(handleNavigate)
    return () => {
      registerClose(null)
    }
  }, [registerClose, handleNavigate])
  const allViewsLabel = t('shell.sidebar.allViews')
  const headerTitleText = pluginSidebarActive
    ? (sidebarClaim.title ?? spaceHeaderLabel)
    : spaceHeaderLabel
  const isModalDrawerOpen = drawerMode && drawerOpen

  const sidebarContent = (
    <>
      <ActivityRail
        sseConnected={sseConnected}
        theme={theme}
        themePreference={themePreference}
        onToggleTheme={toggleTheme}
        onToggleSidebarCollapsed={toggleSidebarCollapsed}
        sidebarCollapsed={sidebarCollapsed}
        drawerMode={drawerMode}
        hasActivePluginSidebar={pluginSidebarActive}
        onExpandSidebar={() => setSidebarCollapsed(false)}
        attentionIndicator={attentionIndicator}
        space={space}
        onOpenSpace={(nextSpace) => {
          if (nextSpace === space) {
            if (nextSpace === 'views' && sidebarClaim !== null) {
              if (sidebarCollapsed && !drawerMode) {
                setSidebarCollapsed(false)
                setShowViewsCatalog(true)
              } else {
                setShowViewsCatalog((prev) => !prev)
              }
              return
            }
            if (sidebarCollapsed && !drawerMode) {
              setSidebarCollapsed(false)
            }
            return
          }
          openSpace(nextSpace)
        }}
        quickEntries={railQuickEntries}
        store={sidebarStore}
        openSidebarTarget={openSidebarTarget}
        onNavigate={handleNavigate}
        onQuickEntrySelect={() => setShowViewsCatalog(false)}
      />
      <div className="sidebar-context">
        <div className="sidebar-header">
          <div className="sidebar-context-title">
            {showBackToViewsBtn ? (
              <Tooltip content={allViewsLabel} side="bottom">
                <IconButton
                  variant="ghost"
                  size="sm"
                  className="sidebar-back-to-views-btn"
                  icon="arrow-left"
                  aria-label={allViewsLabel}
                  onClick={() => setShowViewsCatalog(true)}
                />
              </Tooltip>
            ) : (
              <HelmxIcon
                name={headerIconName}
                size={14}
              />
            )}
            <span>{headerTitleText}</span>
          </div>
          <div className="sidebar-header-actions">
            <Tooltip content={quietNotifyTooltip} side="bottom">
              <IconButton
                variant="secondary"
                size="sm"
                icon={quietNotifyEnabled && readBrowserNotificationPermission() === 'granted' ? 'bell' : 'bell-off'}
                aria-label={quietNotifyTooltip}
                active={quietNotifyEnabled}
                onClick={() => {
                  void setQuietNotify(!quietNotifyEnabled)
                }}
              />
            </Tooltip>
            <Tooltip content={commandPaletteLabel} side="bottom">
              <IconButton
                variant="secondary"
                size="sm"
                icon="search"
                aria-label={commandPaletteLabel}
                onClick={() => setActiveModal({ kind: 'command-palette' })}
              />
            </Tooltip>
            <Tooltip content={collapseWithShortcut} side="bottom">
              <IconButton
                variant="secondary"
                size="sm"
                className="desktop-sidebar-collapse-btn"
                icon="chevron-left"
                aria-label={t('shell.sidebar.collapseNav')}
                onClick={() => toggleSidebarCollapsed?.()}
              />
            </Tooltip>
            {onClose && (
              <IconButton
                variant="ghost"
                size="sm"
                className="mobile-sidebar-close"
                icon={<HelmxIcon name="x" size={14} />}
                label={t('shell.nav.closeNav')}
                onClick={onClose}
              />
            )}
          </div>
        </div>

        <div className="sidebar-scroll">
          {space === 'conversations' ? (
            <SidebarConversationList
              store={sidebarStore}
              background={background}
              viewedConversationIds={viewedConversationIds}
              onNavigate={handleNavigate}
            />
          ) : space === 'views' ? (
            pluginSidebarActive ? null : (
              <ViewNavGroup
                store={sidebarStore}
                openSidebarTarget={openSidebarTarget}
                onSelectView={() => setShowViewsCatalog(false)}
              />
            )
          ) : space === 'settings' ? (
            <SettingsNavGroup
              store={sidebarStore}
              openSidebarTarget={openSidebarTarget}
              onNavigate={handleNavigate}
            />
          ) : null}
          <SidebarPluginSlotMount
            hidden={!pluginSidebarActive}
            onNavigateClose={handleNavigate}
          />
        </div>
      </div>
    </>
  )

  if (!drawerMode) {
    return (
      <aside
        id={id}
        ref={assignSidebarRef}
        className={`helmx-sidebar${hideDesktopContext ? ' helmx-sidebar-rail-only' : ''}`}
      >
        {sidebarContent}
      </aside>
    )
  }

  return (
    <>
      <Dialog
        open={isModalDrawerOpen}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) onClose?.()
        }}
      >
        <DialogPortal container={portalContainer ?? undefined}>
          <DialogOverlay className="sidebar-backdrop" />
          <DialogContent
            asChild
            className="helmx-sidebar"
            aria-modal={true}
            aria-label={t('shell.sidebar.mainNavigation')}
            aria-describedby={undefined}
            onOpenAutoFocus={(event) => {
              event.preventDefault()
              internalSidebarRef.current?.focus({ preventScroll: true })
            }}
            onCloseAutoFocus={(event) => {
              onCloseAutoFocus?.(event)
            }}
            onEscapeKeyDown={(event) => {
              if (event.defaultPrevented) return
              event.preventDefault()
              onClose?.()
            }}
            onKeyDown={(event) => {
              onContainerTabKeyDown?.(event)
            }}
          >
            <aside id={id} ref={assignSidebarRef} className="helmx-sidebar">
              <DialogTitle className="helmx-sr-only">{t('shell.sidebar.mainNavigation')}</DialogTitle>
              {sidebarContent}
            </aside>
          </DialogContent>
        </DialogPortal>
      </Dialog>
      {!isModalDrawerOpen ? (
        <aside id={id} className="helmx-sidebar" aria-hidden="true" inert>
          {sidebarContent}
        </aside>
      ) : null}
    </>
  )
}
