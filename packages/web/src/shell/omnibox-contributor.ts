/**
 * Host Shell domain contributor for Omnibox (pure, zero React/DOM deps).
 *
 * Owns:
 * - Global context actions (`builtin:new-conversation`, `builtin:close-split`)
 * - Host utility toggle commands with live status badges
 *   (shortcuts, sidebar, theme, locale, quiet-notify)
 */
import { resolveBrowserLocale } from '../lib/theme-preferences.js'
import type { LocalePreference } from '../lib/types.js'
import type { OmniboxDomainBuildContext, OmniboxDomainModule } from '../omnibox/domain-module.js'
import { dedupeStrings } from '../omnibox/item-helpers.js'
import type { OmniboxItem } from '../omnibox/types.js'
import { buildGlobalActivityOmniboxItems } from './activity-model.js'
import {
  formatAltShiftShortcut,
  formatModShiftShortcut,
  formatModShortcut,
  resolveNewTopicTarget,
  type HelmxShortcutDetail,
} from './shortcuts-model.js'
import {
  buildWorkspaceClosedTabItems,
  buildWorkspaceOmniboxTabGroups,
  buildWorkspaceOpenTabItems,
} from './workspace-tabs-omnibox.js'

function buildShellContextCommands(ctx: OmniboxDomainBuildContext): OmniboxItem[] {
  const {
    activeTarget,
    conversations,
    profiles,
    plugins,
    groupedUi,
    locale,
    rightOpen,
    rightLocked,
    rightCollapsedTabCount,
    workspaceTabs,
    closeRightStage,
    expandRightStage,
    toggleRightLocked,
    moveWorkspaceTabToRightStage,
    t,
  } = ctx

  const list: OmniboxItem[] = []
  const newTopicTarget = resolveNewTopicTarget({
    activeTarget,
    conversations,
    profiles,
    plugins,
    sidebarItems: groupedUi.sidebarItems,
    locale,
  })
  list.push({
    id: 'builtin:new-conversation',
    kind: 'command',
    scope: 'commands',
    group: 'context',
    title: t('modals.palette.cmd.newConversation'),
    subtitle:
      newTopicTarget.kind === 'agent'
        ? newTopicTarget.profileId
        : t('modals.palette.cmd.selectProfileFirst'),
    shortcut: formatModShiftShortcut('O'),
    icon: 'plus',
    emptyStateVisible: true,
    affinity: { surfaces: ['conversation', 'agent', 'overview'] },
    searchTerms: {
      primary: dedupeStrings([t('modals.palette.cmd.newConversation'), 'New conversation', 'New topic', '新建会话', '新建话题']),
      aliases: ['new', 'conversation', 'topic', 'chat', '新建', '会话', '话题'],
    },
    intent: { type: 'navigate', target: newTopicTarget },
  })

  if (rightOpen) {
    if (toggleRightLocked !== undefined) {
      const locked = rightLocked === true
      const title = locked ? t('modals.palette.cmd.unlockSplit') : t('modals.palette.cmd.lockSplit')
      list.push({
        id: 'builtin:toggle-right-lock',
        kind: 'command',
        scope: 'commands',
        group: 'context',
        title,
        icon: locked ? 'pin-off' : 'pin',
        emptyStateVisible: false,
        searchTerms: {
          primary: dedupeStrings([title, 'Lock right panel', 'Unlock right panel', 'Pin split panel', '锁定右侧分屏', '取消锁定右侧分屏']),
          aliases: ['split', 'right', 'lock', 'pin', 'sticky', '分屏', '右侧', '锁定', '固定'],
        },
        intent: { type: 'run', run: () => toggleRightLocked() },
      })
    }
    list.push({
      id: 'builtin:close-split',
      kind: 'command',
      scope: 'commands',
      group: 'context',
      title: t('modals.palette.cmd.closeSplit'),
      icon: 'panel-right',
      emptyStateVisible: true,
      searchTerms: {
        primary: dedupeStrings([t('modals.palette.cmd.closeSplit'), 'Close right split view', 'Close right panel', '关闭右侧分屏', '关闭右侧面板']),
        aliases: ['split', 'right', 'close', '分屏', '右侧', '关闭'],
      },
      intent: { type: 'run', run: () => closeRightStage() },
    })
  } else if ((rightCollapsedTabCount ?? 0) > 0 && expandRightStage !== undefined) {
    list.push({
      id: 'builtin:expand-split',
      kind: 'command',
      scope: 'commands',
      group: 'context',
      title: t('modals.palette.cmd.expandSplit'),
      shortcut: formatModShortcut('J'),
      icon: 'panel-right-open',
      emptyStateVisible: true,
      searchTerms: {
        primary: dedupeStrings([t('modals.palette.cmd.expandSplit'), 'Show right panel', 'Expand right split', '展开右侧分屏', '展开右侧面板']),
        aliases: ['split', 'right', 'open', 'expand', 'show', '分屏', '右侧', '展开'],
      },
      intent: { type: 'run', run: () => expandRightStage() },
    })
  }

  const activeTab = workspaceTabs?.strip.tabs.find((tab) => tab.key === workspaceTabs.strip.activeKey)
  if (
    moveWorkspaceTabToRightStage !== undefined &&
    workspaceTabs !== undefined &&
    workspaceTabs.strip.tabs.length > 1 &&
    activeTab !== undefined &&
    activeTab.fixed !== true
  ) {
    list.push({
      id: 'builtin:move-tab-to-right',
      kind: 'command',
      scope: 'commands',
      group: 'context',
      title: t('modals.palette.cmd.moveTabToRight'),
      icon: 'panel-right',
      emptyStateVisible: false,
      searchTerms: {
        primary: dedupeStrings([t('modals.palette.cmd.moveTabToRight'), 'Move current tab to right panel', 'Move to split', '将当前标签移至右侧分屏', '移至右侧分屏']),
        aliases: ['split', 'right', 'move', 'tab', '分屏', '右侧', '移动', '标签'],
      },
      intent: { type: 'run', run: () => moveWorkspaceTabToRightStage() },
    })
  }

  return list
}

function buildShellUtilityCommands(ctx: OmniboxDomainBuildContext): OmniboxItem[] {
  const {
    sidebarCollapsed,
    themePreference,
    localePref,
    quietNotifyEnabled,
    openShortcuts,
    toggleSidebarCollapsed,
    toggleTheme,
    setLocalePreference,
    setLocale,
    setQuietNotify,
    reopenableWorkspaceTab,
    reopenLastClosedWorkspaceTab,
    t,
  } = ctx

  const themeBadgeLabel =
    themePreference === 'system'
      ? t('shell.theme.system')
      : themePreference === 'light'
        ? t('shell.theme.currentLight')
        : t('shell.theme.currentDark')
  const localeBadgeLabel =
    localePref === 'auto' ? t('shell.locale.auto') : localePref === 'en' ? 'English' : '简体中文'
  const activityTotal = ctx.globalActivity?.counts.total ?? 0
  const activityTone = ctx.globalActivity?.highestTone ?? null
  const activityBadgeTone =
    activityTone === 'failed' || activityTone === 'blocked'
      ? ('warn' as const)
      : activityTone === 'done'
        ? ('ok' as const)
        : ('accent' as const)

  return [
    {
      id: 'builtin:open-activity',
      kind: 'command',
      scope: 'commands',
      group: 'commands',
      title: t('modals.palette.cmd.openActivity'),
      shortcut: formatAltShiftShortcut('A'),
      icon: 'activity',
      ...(activityTotal > 0
        ? {
            statusBadge: {
              label: activityTotal > 99 ? '99+' : String(activityTotal),
              tone: activityBadgeTone,
            },
          }
        : {}),
      emptyStateVisible: true,
      recentEligible: true,
      searchTerms: {
        primary: dedupeStrings([
          t('modals.palette.cmd.openActivity'),
          'Show global activity',
          'Global activity',
          '查看全局活动',
          '全局活动',
        ]),
        aliases: [
          'activity',
          'running',
          'pending',
          'attention',
          'status',
          'tasks',
          '活动',
          '运行中',
          '待处理',
          '总览',
        ],
      },
      intent: {
        type: 'run',
        skipCloseAutoFocus: true,
        run: () => {
          if (typeof window !== 'undefined') {
            const detail: HelmxShortcutDetail = {
              action: 'toggle-activity',
              panel: ctx.activePanel,
              source: 'palette',
            }
            const event = new CustomEvent<HelmxShortcutDetail>('helmx:shortcut', {
              detail,
              cancelable: true,
            })
            window.dispatchEvent(event)
            if (event.defaultPrevented) return
          }
          ctx.openActivity?.()
        },
      },
    },
    {
      id: 'builtin:open-shortcuts',
      kind: 'command',
      scope: 'commands',
      group: 'commands',
      title: t('modals.palette.cmd.openShortcuts'),
      shortcut: formatModShortcut('/'),
      icon: 'terminal',
      emptyStateVisible: true,
      recentEligible: true,
      searchTerms: {
        primary: dedupeStrings([t('modals.palette.cmd.openShortcuts'), 'Keyboard shortcuts', '查看全部快捷键']),
        aliases: ['shortcuts', 'keyboard', 'help', 'hotkey', 'hotkeys', '快捷键', '键盘', '帮助'],
      },
      intent: {
        type: 'run',
        skipCloseAutoFocus: true,
        run: () => openShortcuts(),
      },
    },
    {
      id: 'builtin:toggle-sidebar',
      kind: 'command',
      scope: 'commands',
      group: 'commands',
      title: sidebarCollapsed
        ? t('modals.palette.cmd.expandSidebar')
        : t('modals.palette.cmd.collapseSidebar'),
      shortcut: formatModShortcut('B'),
      icon: 'columns',
      statusBadge: {
        label: sidebarCollapsed ? t('modals.omnibox.status.collapsed') : t('modals.omnibox.status.expanded'),
        tone: 'neutral',
      },
      emptyStateVisible: true,
      recentEligible: true,
      searchTerms: {
        primary: dedupeStrings([
          sidebarCollapsed ? t('modals.palette.cmd.expandSidebar') : t('modals.palette.cmd.collapseSidebar'),
          'Toggle sidebar',
          'Expand desktop sidebar',
          'Collapse desktop sidebar',
          '展开桌面侧栏',
          '收起桌面侧栏',
        ]),
        aliases: ['sidebar', 'collapse', 'expand', 'navigation', '侧栏', '导航', '收起', '展开'],
      },
      intent: {
        type: 'run',
        run: () => toggleSidebarCollapsed?.(),
      },
    },
    {
      id: 'builtin:toggle-focus-mode',
      kind: 'command',
      scope: 'commands',
      group: 'commands',
      title: t('shell.focusMode.toggle'),
      shortcut: formatAltShiftShortcut('F'),
      icon: 'maximize-2',
      emptyStateVisible: true,
      searchTerms: {
        primary: dedupeStrings([
          t('shell.focusMode.toggle'),
          t('shell.focusMode.enter'),
          t('shell.focusMode.exit'),
          'Focus mode',
          'Zen mode',
          '专注模式',
        ]),
        aliases: ['focus', 'zen', 'distraction', 'fullscreen', '专注', '沉浸', '免打扰'],
      },
      intent: {
        type: 'run',
        run: () => {
          if (typeof window === 'undefined') return
          const detail: HelmxShortcutDetail = {
            action: 'toggle-focus-mode',
            panel: ctx.activePanel,
            source: 'palette',
          }
          window.dispatchEvent(new CustomEvent<HelmxShortcutDetail>('helmx:shortcut', { detail }))
        },
      },
    },
    {
      id: 'builtin:toggle-theme',
      kind: 'command',
      scope: 'commands',
      group: 'commands',
      title:
        themePreference === 'system'
          ? t('modals.palette.cmd.themeToLight')
          : themePreference === 'light'
            ? t('modals.palette.cmd.themeToDark')
            : t('modals.palette.cmd.themeToSystem'),
      icon: themePreference === 'system' ? 'monitor' : themePreference === 'light' ? 'sun' : 'moon',
      statusBadge: {
        label: themeBadgeLabel,
        tone: 'neutral',
      },
      emptyStateVisible: true,
      recentEligible: true,
      searchTerms: {
        primary: dedupeStrings([
          themePreference === 'system'
            ? t('modals.palette.cmd.themeToLight')
            : themePreference === 'light'
              ? t('modals.palette.cmd.themeToDark')
              : t('modals.palette.cmd.themeToSystem'),
          'Switch theme',
          'Dark mode',
          'Light mode',
          '切换主题',
        ]),
        aliases: ['theme', 'light', 'dark', 'system', 'appearance', '主题', '浅色', '暗色', '深色', '系统'],
      },
      intent: {
        type: 'run',
        run: () => toggleTheme(),
      },
    },
    {
      id: 'builtin:cycle-locale',
      kind: 'command',
      scope: 'commands',
      group: 'commands',
      title:
        localePref === 'auto'
          ? t('modals.palette.cmd.localeToEnglish')
          : localePref === 'en'
            ? t('modals.palette.cmd.localeToZhCn')
            : t('modals.palette.cmd.localeToAuto'),
      icon: 'globe',
      statusBadge: {
        label: localeBadgeLabel,
        tone: 'neutral',
      },
      emptyStateVisible: true,
      recentEligible: true,
      searchTerms: {
        primary: dedupeStrings([
          localePref === 'auto'
            ? t('modals.palette.cmd.localeToEnglish')
            : localePref === 'en'
              ? t('modals.palette.cmd.localeToZhCn')
              : t('modals.palette.cmd.localeToAuto'),
          'Switch language',
          '切换语言',
        ]),
        aliases: ['language', 'locale', 'i18n', 'auto', 'english', 'chinese', '语言', '中文', '英文', '自动'],
      },
      intent: {
        type: 'run',
        run: () => {
          const nextPref: LocalePreference =
            localePref === 'auto' ? 'en' : localePref === 'en' ? 'zh-CN' : 'auto'
          if (setLocalePreference) setLocalePreference(nextPref)
          else setLocale(nextPref === 'auto' ? resolveBrowserLocale() : nextPref)
        },
      },
    },
    {
      id: 'builtin:toggle-quiet-notify',
      kind: 'command',
      scope: 'commands',
      group: 'commands',
      title: quietNotifyEnabled
        ? t('modals.palette.cmd.quietNotifyDisable')
        : t('modals.palette.cmd.quietNotifyEnable'),
      icon: quietNotifyEnabled ? 'bell' : 'bell-off',
      statusBadge: {
        label: quietNotifyEnabled ? t('modals.omnibox.status.on') : t('modals.omnibox.status.off'),
        tone: quietNotifyEnabled ? 'ok' : 'neutral',
      },
      emptyStateVisible: true,
      recentEligible: true,
      searchTerms: {
        primary: dedupeStrings([
          quietNotifyEnabled
            ? t('modals.palette.cmd.quietNotifyDisable')
            : t('modals.palette.cmd.quietNotifyEnable'),
          'Background browser notifications',
          '后台浏览器通知',
        ]),
        aliases: [
          'notify',
          'notification',
          'notifications',
          'background',
          'quiet',
          'alerts',
          'approvals',
          '通知',
          '后台',
          '提醒',
          '审批',
        ],
      },
      intent: {
        type: 'run',
        run: () => {
          void setQuietNotify(!quietNotifyEnabled)
        },
      },
    },
    ...(reopenableWorkspaceTab != null && reopenLastClosedWorkspaceTab !== undefined
      ? [
          {
            id: 'builtin:reopen-closed-tab',
            kind: 'command' as const,
            scope: 'commands' as const,
            group: 'commands' as const,
            title: t('modals.palette.cmd.reopenClosedTab'),
            subtitle: reopenableWorkspaceTab.label,
            icon: 'rotate-ccw',
            emptyStateVisible: false,
            searchTerms: {
              primary: dedupeStrings([
                t('modals.palette.cmd.reopenClosedTab'),
                'Reopen closed tab',
                '重新打开关闭的标签页',
              ]),
              aliases: ['reopen', 'undo', 'closed', 'tab', 'restore', '标签页', '恢复', '关闭', '撤销'],
            },
            intent: {
              type: 'run' as const,
              run: () => reopenLastClosedWorkspaceTab(),
            },
          },
        ]
      : []),
  ]
}

export const shellOmniboxModule: OmniboxDomainModule = {
  id: 'shell',
  buildOpenTabItems: buildWorkspaceOpenTabItems,
  buildClosedTabItems: buildWorkspaceClosedTabItems,
  buildTabGroups: buildWorkspaceOmniboxTabGroups,
  buildPageItems: (ctx) => buildGlobalActivityOmniboxItems(ctx.globalActivity),
  buildContextCommands: buildShellContextCommands,
  buildCommandItems: buildShellUtilityCommands,
}
