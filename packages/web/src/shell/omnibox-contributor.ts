import { resolveBrowserLocale } from '../lib/theme-preferences.js'
import type { LocalePreference } from '../lib/types.js'
import { defineOmniboxContributor, omniboxCommandItem } from '../omnibox/center-items.js'
import type { OmniboxDomainBuildContext } from '../omnibox/domain-module.js'
import type { OmniboxItem } from '../omnibox/types.js'
import { isPaneGroupTab, paneLabel, workspacePaneTarget } from './pane-actions.js'
import { buildGlobalActivityOmniboxItems } from './activity-model.js'
import {
  formatAltShiftShortcut, formatModShiftShortcut, formatModShortcut,
  resolveNewTopicTarget, type HelmxShortcutDetail,
} from './shortcuts-model.js'
import {
  buildWorkspaceClosedTabItems, buildWorkspaceOmniboxTabGroups, buildWorkspaceOpenTabItems,
} from './workspace-tabs-omnibox.js'

function buildShellContextCommands(ctx: OmniboxDomainBuildContext): OmniboxItem[] {
  const { lastCreatedProfileId, conversations, profiles, plugins, groupedUi, locale, rightOpen, rightLocked, rightCollapsedTabCount, workspaceTabs, closeRightStage, expandRightStage, toggleRightLocked, moveWorkspaceTabToRightStage, t } = ctx
  const newTopic = resolveNewTopicTarget({ conversations, profiles, plugins, sidebarItems: groupedUi.sidebarItems, locale }, lastCreatedProfileId)
  const list: OmniboxItem[] = [
    omniboxCommandItem({
      id: 'builtin:new-conversation', group: 'context', title: t('modals.palette.cmd.newConversation'),
      subtitle: newTopic.kind === 'agent' ? newTopic.profileId : t('modals.palette.cmd.selectProfileFirst'),
      shortcut: formatModShiftShortcut('O'), icon: 'plus', emptyStateVisible: true,
      affinity: { surfaces: ['conversation', 'agent', 'overview'] },
      search: { primary: [t('modals.palette.cmd.newConversation'), 'New conversation', 'New topic', '新建会话', '新建话题'], aliases: ['new', 'conversation', 'topic', 'chat', '新建', '会话', '话题'] },
      intent: { type: 'navigate', target: newTopic },
    }),
  ]

  const activeKey = workspaceTabs?.strip.activeKey ?? ''
  const groupActive = isPaneGroupTab(activeKey)
  if (ctx.paneActions) {
    const paneActions = ctx.paneActions
    const activeGroup = paneActions.groups.find((group) => `group:${group.id}` === activeKey)
    const currentTarget = workspaceTabs && workspacePaneTarget(workspaceTabs, activeKey)
    const pushPaneCommand = (id: string, title: string, icon: string, run: () => void, aliases: string[]) => {
      list.push(omniboxCommandItem({
        id, title, icon, group: 'context', search: { primary: [title], aliases },
        intent: { type: 'run', run, skipCloseAutoFocus: true },
      }))
    }
    pushPaneCommand('builtin:tile-panes', paneLabel(locale, 'choose'), 'layout-grid', () => paneActions.pick(currentTarget ? [currentTarget] : []), ['tile', 'pane', 'split', 'tabs', '平铺', '分屏', '标签'])
    if (currentTarget && paneActions.canFloat) {
      pushPaneCommand('builtin:float-pane', paneLabel(locale, 'float'), 'external-link', () => paneActions.float(currentTarget), ['float', 'window', '浮窗'])
      if (paneActions.canMini(currentTarget)) {
        pushPaneCommand('builtin:mini-pane', paneLabel(locale, 'mini'), 'minimize-2', () => paneActions.float(currentTarget, true), ['mini', 'window', '小窗'])
      }
    }
    if (activeGroup) {
      pushPaneCommand('builtin:add-group-panes', paneLabel(locale, 'add'), 'plus', () => paneActions.pick([], activeGroup.id), ['add', 'group', '添加', '分屏组'])
    }
    const targets = ctx.convertPaneTargets
    if (targets && targets.length >= 2) {
      pushPaneCommand('builtin:convert-split-group', paneLabel(locale, 'convert'), 'columns', () => paneActions.create(targets), ['split', 'group', '双屏', '分屏组'])
    }
  }

  if (rightOpen && !groupActive) {
    if (toggleRightLocked) {
      const locked = rightLocked === true
      const title = t(locked ? 'modals.palette.cmd.unlockSplit' : 'modals.palette.cmd.lockSplit')
      list.push(omniboxCommandItem({
        id: 'builtin:toggle-right-lock', group: 'context', title, icon: locked ? 'pin-off' : 'pin',
        search: { primary: [title, 'Lock right panel', 'Unlock right panel', 'Pin split panel', '锁定右侧分屏', '取消锁定右侧分屏'], aliases: ['split', 'right', 'lock', 'pin', 'sticky', '分屏', '右侧', '锁定', '固定'] },
        intent: { type: 'run', run: () => toggleRightLocked() },
      }))
    }
    list.push(omniboxCommandItem({
      id: 'builtin:close-split', group: 'context', title: t('modals.palette.cmd.closeSplit'), icon: 'panel-right', emptyStateVisible: true,
      search: { primary: [t('modals.palette.cmd.closeSplit'), 'Close right split view', 'Close right panel', '关闭右侧分屏', '关闭右侧面板'], aliases: ['split', 'right', 'close', '分屏', '右侧', '关闭'] },
      intent: { type: 'run', run: () => closeRightStage() },
    }))
  } else if (!groupActive && (rightCollapsedTabCount ?? 0) > 0 && expandRightStage) {
    list.push(omniboxCommandItem({
      id: 'builtin:expand-split', group: 'context', title: t('modals.palette.cmd.expandSplit'), shortcut: formatModShortcut('J'), icon: 'panel-right-open', emptyStateVisible: true,
      search: { primary: [t('modals.palette.cmd.expandSplit'), 'Show right panel', 'Expand right split', '展开右侧分屏', '展开右侧面板'], aliases: ['split', 'right', 'open', 'expand', 'show', '分屏', '右侧', '展开'] },
      intent: { type: 'run', run: () => expandRightStage() },
    }))
  }

  const activeTab = workspaceTabs?.strip.tabs.find((tab) => tab.key === workspaceTabs.strip.activeKey)
  if (!groupActive && moveWorkspaceTabToRightStage && workspaceTabs && workspaceTabs.strip.tabs.length > 1 && activeTab && activeTab.fixed !== true) {
    list.push(omniboxCommandItem({
      id: 'builtin:move-tab-to-right', group: 'context', title: t('modals.palette.cmd.moveTabToRight'), icon: 'panel-right',
      search: { primary: [t('modals.palette.cmd.moveTabToRight'), 'Move current tab to right panel', 'Move to split', '将当前标签移至右侧分屏', '移至右侧分屏'], aliases: ['split', 'right', 'move', 'tab', '分屏', '右侧', '移动', '标签'] },
      intent: { type: 'run', run: () => moveWorkspaceTabToRightStage() },
    }))
  }
  return list
}

function buildShellUtilityCommands(ctx: OmniboxDomainBuildContext): OmniboxItem[] {
  const { sidebarCollapsed, themePreference, localePref, quietNotifyEnabled, openShortcuts, toggleSidebarCollapsed, toggleTheme, setLocalePreference, setLocale, setQuietNotify, reopenableWorkspaceTab, reopenLastClosedWorkspaceTab, t } = ctx
  const activityTotal = ctx.globalActivity?.counts.total ?? 0
  const activityTone = ctx.globalActivity?.highestTone ?? null
  const themeTitle = t(themePreference === 'system' ? 'modals.palette.cmd.themeToLight' : themePreference === 'light' ? 'modals.palette.cmd.themeToDark' : 'modals.palette.cmd.themeToSystem')
  const localeTitle = t(localePref === 'auto' ? 'modals.palette.cmd.localeToEnglish' : localePref === 'en' ? 'modals.palette.cmd.localeToZhCn' : 'modals.palette.cmd.localeToAuto')
  const sidebarTitle = t(sidebarCollapsed ? 'modals.palette.cmd.expandSidebar' : 'modals.palette.cmd.collapseSidebar')
  const quietTitle = t(quietNotifyEnabled ? 'modals.palette.cmd.quietNotifyDisable' : 'modals.palette.cmd.quietNotifyEnable')

  return [
    omniboxCommandItem({
      id: 'builtin:open-activity', title: t('modals.palette.cmd.openActivity'), shortcut: formatAltShiftShortcut('A'), icon: 'activity', emptyStateVisible: true, recentEligible: true,
      ...(activityTotal > 0 ? { statusBadge: { label: activityTotal > 99 ? '99+' : String(activityTotal), tone: activityTone === 'failed' || activityTone === 'blocked' ? 'warn' : activityTone === 'done' ? 'ok' : 'accent' } } : {}),
      search: { primary: [t('modals.palette.cmd.openActivity'), 'Show global activity', 'Global activity', '查看全局活动', '全局活动'], aliases: ['activity', 'running', 'pending', 'attention', 'status', 'tasks', '活动', '运行中', '待处理', '总览'] },
      intent: {
        type: 'run', skipCloseAutoFocus: true,
        run: () => {
          if (typeof window !== 'undefined') {
            const event = new CustomEvent<HelmxShortcutDetail>('helmx:shortcut', { detail: { action: 'toggle-activity', panel: ctx.activePanel, ...(ctx.activePaneId ? { paneId: ctx.activePaneId } : {}), source: 'palette' }, cancelable: true })
            window.dispatchEvent(event)
            if (event.defaultPrevented) return
          }
          ctx.openActivity?.()
        },
      },
    }),
    omniboxCommandItem({
      id: 'builtin:open-shortcuts', title: t('modals.palette.cmd.openShortcuts'), shortcut: formatModShortcut('/'), icon: 'terminal', emptyStateVisible: true, recentEligible: true,
      search: { primary: [t('modals.palette.cmd.openShortcuts'), 'Keyboard shortcuts', '查看全部快捷键'], aliases: ['shortcuts', 'keyboard', 'help', 'hotkey', 'hotkeys', '快捷键', '键盘', '帮助'] },
      intent: { type: 'run', skipCloseAutoFocus: true, run: () => openShortcuts() },
    }),
    omniboxCommandItem({
      id: 'builtin:toggle-sidebar', title: sidebarTitle, shortcut: formatModShortcut('B'), icon: 'columns', emptyStateVisible: true, recentEligible: true,
      statusBadge: { label: t(sidebarCollapsed ? 'modals.omnibox.status.collapsed' : 'modals.omnibox.status.expanded'), tone: 'neutral' },
      search: { primary: [sidebarTitle, 'Toggle sidebar', 'Expand desktop sidebar', 'Collapse desktop sidebar', '展开桌面侧栏', '收起桌面侧栏'], aliases: ['sidebar', 'collapse', 'expand', 'navigation', '侧栏', '导航', '收起', '展开'] },
      intent: { type: 'run', run: () => toggleSidebarCollapsed?.() },
    }),
    omniboxCommandItem({
      id: 'builtin:toggle-focus-mode', title: t('shell.focusMode.toggle'), shortcut: formatAltShiftShortcut('F'), icon: 'maximize-2', emptyStateVisible: true,
      search: { primary: [t('shell.focusMode.toggle'), t('shell.focusMode.enter'), t('shell.focusMode.exit'), 'Focus mode', 'Zen mode', '专注模式'], aliases: ['focus', 'zen', 'distraction', 'fullscreen', '专注', '沉浸', '免打扰'] },
      intent: {
        type: 'run',
        run: () => { if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent<HelmxShortcutDetail>('helmx:shortcut', { detail: { action: 'toggle-focus-mode', panel: ctx.activePanel, source: 'palette' } })) },
      },
    }),
    omniboxCommandItem({
      id: 'builtin:toggle-theme', title: themeTitle, icon: themePreference === 'system' ? 'monitor' : themePreference === 'light' ? 'sun' : 'moon', emptyStateVisible: true, recentEligible: true,
      statusBadge: { label: t(themePreference === 'system' ? 'shell.theme.system' : themePreference === 'light' ? 'shell.theme.currentLight' : 'shell.theme.currentDark'), tone: 'neutral' },
      search: { primary: [themeTitle, 'Switch theme', 'Dark mode', 'Light mode', '切换主题'], aliases: ['theme', 'light', 'dark', 'system', 'appearance', '主题', '浅色', '暗色', '深色', '系统'] },
      intent: { type: 'run', run: () => toggleTheme() },
    }),
    omniboxCommandItem({
      id: 'builtin:cycle-locale', title: localeTitle, icon: 'globe', emptyStateVisible: true, recentEligible: true,
      statusBadge: { label: localePref === 'auto' ? t('shell.locale.auto') : localePref === 'en' ? 'English' : '简体中文', tone: 'neutral' },
      search: { primary: [localeTitle, 'Switch language', '切换语言'], aliases: ['language', 'locale', 'i18n', 'auto', 'english', 'chinese', '语言', '中文', '英文', '自动'] },
      intent: {
        type: 'run',
        run: () => {
          const next: LocalePreference = localePref === 'auto' ? 'en' : localePref === 'en' ? 'zh-CN' : 'auto'
          if (setLocalePreference) setLocalePreference(next)
          else setLocale(next === 'auto' ? resolveBrowserLocale() : next)
        },
      },
    }),
    omniboxCommandItem({
      id: 'builtin:toggle-quiet-notify', title: quietTitle, icon: quietNotifyEnabled ? 'bell' : 'bell-off', emptyStateVisible: true, recentEligible: true,
      statusBadge: { label: t(quietNotifyEnabled ? 'modals.omnibox.status.on' : 'modals.omnibox.status.off'), tone: quietNotifyEnabled ? 'ok' : 'neutral' },
      search: { primary: [quietTitle, 'Background browser notifications', '后台浏览器通知'], aliases: ['notify', 'notification', 'notifications', 'background', 'quiet', 'alerts', 'approvals', '通知', '后台', '提醒', '审批'] },
      intent: { type: 'run', run: () => { void setQuietNotify(!quietNotifyEnabled) } },
    }),
    ...(reopenableWorkspaceTab != null && reopenLastClosedWorkspaceTab
      ? [omniboxCommandItem({
          id: 'builtin:reopen-closed-tab', title: t('shell.tabs.reopenClosed'), subtitle: reopenableWorkspaceTab.label, icon: 'rotate-ccw',
          search: { primary: [t('shell.tabs.reopenClosed'), 'Reopen closed tab', '重新打开关闭的标签页'], aliases: ['reopen', 'undo', 'closed', 'tab', 'restore', '标签页', '恢复', '关闭', '撤销'] },
          intent: { type: 'run', run: () => reopenLastClosedWorkspaceTab() },
        })]
      : []),
  ]
}

export const shellOmniboxModule = defineOmniboxContributor({
  id: 'shell',
  buildOpenTabItems: buildWorkspaceOpenTabItems,
  buildClosedTabItems: buildWorkspaceClosedTabItems,
  buildTabGroups: buildWorkspaceOmniboxTabGroups,
  buildPageItems: (ctx) => buildGlobalActivityOmniboxItems(ctx.globalActivity),
  buildContextCommands: buildShellContextCommands,
  buildCommandItems: buildShellUtilityCommands,
})
