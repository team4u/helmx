import {
  CONVERSATION_ACTIVITY_BUCKETS, conversationActivityBucket, hasUnreadConversationResult,
  formatShortcutDisplay,
  isApplePlatform as isProtocolApplePlatform,
  isOmniboxSurfaceKind,
  matchesPluginCommandShortcut,
  parsePluginCommandShortcut,
  resolveLocalizedText,
  type CommandSpec,
  type ComposerCompleterSpec,
  type ConversationSummary,
  type HelmxLocale,
  type PluginSummary,
  type Profile,
} from '@helmx/protocol/browser'
import type { HelmxShortcutEventDetail } from '@helmx/plugin-client'
import { isConversationArchived } from '../conversation/archive-model.js'
import { createWebTranslator, type WebMessageKey, type WebMessageTranslator } from '../i18n/catalog.js'
import { hasVisibleOverlayElement, isElementVisibleInDocument } from '@helmx/ui'
import { isImeComposing } from '../lib/ime.js'
import { readStorageItem, writeStorageItem } from '../lib/storage.js'
import type { ActiveModal, FocusedPanel, QualifiedUiSpec, ResolvedTarget, RightStageFrame } from '../lib/types.js'
import { collectEnabledPluginIds, isHumanSelectableProfile, type ConversationBackgroundIndex } from './conversation-status-model.js'
import { buildNewTopicCandidates, type AgentStandingsInput } from './sidebar-model.js'

export const SIDEBAR_COLLAPSED_STORAGE_KEY = 'helmx:sidebar-collapsed'
export const PROFILE_PICKER_SHORTCUT = 'Ctrl+Shift+;'
export const ESC_ABORT_WINDOW_MS = 1500

export type HelmxShortcutAction =
  | 'toggle-model-picker'
  | 'toggle-next-turn-picker'
  | 'toggle-scope-picker'
  | 'toggle-profile-picker'
  | 'toggle-process-groups'
  | 'toggle-outline'
  | 'run-plugin-command'
  | 'toggle-plus-menu'
  | 'focus-composer'
  | 'open-shortcuts'
  | 'toggle-activity'

export interface HelmxShortcutDetail extends HelmxShortcutEventDetail {
  action: HelmxShortcutAction
  source?: 'shortcut' | 'palette'
}

export interface ShortcutKeyEventShape {
  key: string
  code?: string
  isComposing?: boolean
  keyCode?: number
  altKey?: boolean
  ctrlKey?: boolean
  metaKey?: boolean
  shiftKey?: boolean
}

export type ShortcutCatalogSectionKey = 'current-view' | 'navigation' | 'conversation' | 'composer' | 'lists'
export interface ShortcutCatalogItem { id: string; keys: string; label: string; description?: string }
export interface ShortcutCatalogSection { key: ShortcutCatalogSectionKey; title: string; items: ShortcutCatalogItem[] }
export interface BuildShortcutCatalogInput {
  pluginCommands: ReadonlyArray<QualifiedUiSpec<CommandSpec>>
  composerCompleters?: ReadonlyArray<QualifiedUiSpec<ComposerCompleterSpec>>
  activeTarget?: RightStageFrame | ResolvedTarget
  locale: HelmxLocale
  t?: WebMessageTranslator
}
export interface SymbolShortcutMatchOptions { blockProcessKeyCode?: boolean }
export type FocusRegionKind = 'sidebar' | 'primary' | 'split' | 'suspended-previews'
export interface FocusRegionEntry { readonly kind: FocusRegionKind; readonly element: HTMLElement; readonly panel?: FocusedPanel }
export type PanelSearchFocusTarget =
  | { readonly kind: 'input'; readonly element: HTMLInputElement }
  | { readonly kind: 'toggle-button'; readonly element: HTMLButtonElement }

const OVERLAY_SELECTOR =
  '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], .helmx-popover-content, .helmx-dropdown-content, .helmx-select-popover, .pane-more-popover, .conversation-outline-popover, .composer-popover, details.composer-extras[open]'
const REGION_TABBABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), textarea:not([disabled]), select:not([disabled]), summary, [contenteditable="true"], [contenteditable=""], [tabindex]:not([tabindex="-1"])'

const hasVisibleOverlay = (sel: string): boolean => typeof document !== 'undefined' && hasVisibleOverlayElement(document, sel)
const isHtmlEl = (t: EventTarget | null): t is HTMLElement => typeof HTMLElement !== 'undefined' && t instanceof HTMLElement

export const getStoredSidebarCollapsed = (): boolean => { const s = readStorageItem(SIDEBAR_COLLAPSED_STORAGE_KEY); return s === '1' || s === 'true' }
export const persistSidebarCollapsed = (collapsed: boolean): void => { writeStorageItem(SIDEBAR_COLLAPSED_STORAGE_KEY, collapsed ? '1' : '0') }
export const isConversationAbortable = (c: Pick<ConversationSummary, 'status' | 'contextUsage'> | undefined): boolean =>
  c !== undefined && (c.status === 'working' || c.status === 'blocked' || c.contextUsage?.compacting === true)

export const hasBlockingAlertDialog = (): boolean => hasVisibleOverlay('[role="alertdialog"]')
export const hasDialogOpen = (): boolean => hasVisibleOverlay('[role="dialog"], [role="alertdialog"]')
export const hasNonWorkbenchDialogOpen = (): boolean => hasVisibleOverlay('[role="alertdialog"], [role="dialog"]:not(.right-stage-overlay-dialog)')
export const hasNonModelPickerDialogOpen = (allowRightStage = false): boolean =>
  hasVisibleOverlay(`[role="alertdialog"], [role="dialog"]:not(.composer-model-popover)${allowRightStage ? ':not(.right-stage-overlay-dialog)' : ''}`)
export const hasNonScopePickerDialogOpen = (allowRightStage = false): boolean =>
  hasVisibleOverlay(`[role="alertdialog"], [role="dialog"]:not(.composer-scope-popover)${allowRightStage ? ':not(.right-stage-overlay-dialog)' : ''}`)
export const hasNonProfilePickerDialogOpen = (allowRightStage = false): boolean =>
  hasVisibleOverlay(`[role="alertdialog"], [role="dialog"]:not(.agent-standby-profile-popover)${allowRightStage ? ':not(.right-stage-overlay-dialog)' : ''}`)
export const hasNonOutlinePopoverDialogOpen = (): boolean => hasVisibleOverlay('[role="alertdialog"], [role="dialog"]:not(.conversation-outline-popover):not([data-helmx-outline-popover="true"]):not(.right-stage-overlay-dialog)')
export const hasNonPlusMenuOverlayOpen = (): boolean => hasVisibleOverlay('[role="menu"]:not(.composer-plus-menu), [role="listbox"]')

export function resolveStandbyShortcut(
  profileId: string, profiles: ReadonlyArray<Profile>, plugins: ReadonlyArray<PluginSummary>,
): 'toggle-profile-picker' | 'focus-composer' | null {
  const enabled = collectEnabledPluginIds(plugins)
  const current = profiles.find(profile => profile.id === profileId)
  if (!current || !isHumanSelectableProfile(current, enabled)) return null
  return profiles.some(profile => profile !== current && isHumanSelectableProfile(profile, enabled))
    ? 'toggle-profile-picker' : 'focus-composer'
}

export const hasAnyOpenOverlay = (activeModal: ActiveModal, drawerOpen: boolean): boolean =>
  activeModal !== null || drawerOpen || hasVisibleOverlay(OVERLAY_SELECTOR)

export const isInlineInputEscapeTarget = (t: EventTarget | null): boolean => isHtmlEl(t) && t.closest('.pane-topbar input') !== null
export const isRightStageTarget = (t: EventTarget | null): boolean => isHtmlEl(t) && t.closest('[data-helmx-panel="split"], .helmx-right-pane') !== null

const isEnabledCE = (el: Element | null): boolean => { const a = el?.getAttribute('contenteditable'); return a != null && a.trim().toLowerCase() !== 'false' }

export function isEditableShortcutTarget(target: EventTarget | null): boolean {
  if (!isHtmlEl(target) || !isElementVisibleInDocument(target) || target.closest('[inert], [aria-hidden="true"]')) return false
  if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT') return true
  return target.isContentEditable || isEnabledCE(target) || isEnabledCE(target.closest('[contenteditable]'))
}

export const isApplePlatform = (): boolean => isProtocolApplePlatform()
export const formatModShortcut = (key: string): string => formatShortcutDisplay(`Mod+${key}`)
export const formatModShiftShortcut = (key: string): string => formatShortcutDisplay(`Mod+Shift+${key}`)
export const formatAltShortcut = (key: string): string => formatShortcutDisplay(`Alt+${key}`)
export const formatAltShiftShortcut = (key: string): string => formatShortcutDisplay(`Alt+Shift+${key}`)
export const formatShiftShortcut = (key: string): string => formatShortcutDisplay(`Shift+${key}`)

export const isModModifier = (e: ShortcutKeyEventShape, apple = isApplePlatform()): boolean =>
  apple ? Boolean(e.metaKey) && !e.ctrlKey : Boolean(e.ctrlKey) && !e.metaKey

export function resolveShortcutKeyLower(e: ShortcutKeyEventShape): string {
  const code = e.code ?? ''
  if (/^Key[A-Z]$/.test(code) && (e.key === 'Process' || e.key.length !== 1 || e.key.charCodeAt(0) > 127)) return code.slice(3).toLowerCase()
  return e.key.toLowerCase()
}

export const isSlashShortcutKey = (e: ShortcutKeyEventShape, o?: SymbolShortcutMatchOptions): boolean =>
  !isImeComposing(e, o?.blockProcessKeyCode ?? false) && (e.key === '/' || e.code === 'Slash')

export const isSemicolonShortcutKey = (e: ShortcutKeyEventShape, o?: SymbolShortcutMatchOptions): boolean =>
  !isImeComposing(e, o?.blockProcessKeyCode ?? false) && (e.key === ';' || e.key === '；' || e.code === 'Semicolon')

export function resolveNewTopicTarget(input: AgentStandingsInput, lastCreatedProfileId?: string): ResolvedTarget {
  const first = buildNewTopicCandidates(input, lastCreatedProfileId)[0]
  return first ? { kind: 'agent', profileId: first.profileId } : { kind: 'profiles' }
}

const isBareAlt = (e: ShortcutKeyEventShape): boolean => !isImeComposing(e, false) && Boolean(e.altKey) && !e.ctrlKey && !e.metaKey && !e.shiftKey
const isAltShiftKey = (e: ShortcutKeyEventShape, code: string, key: string): boolean =>
  !isImeComposing(e, false) && Boolean(e.altKey) && Boolean(e.shiftKey) && !e.ctrlKey && !e.metaKey && (e.code === code || e.key.toLowerCase() === key)

export const isAltArrowConversationKey = (e: ShortcutKeyEventShape): 'ArrowUp' | 'ArrowDown' | null =>
  isBareAlt(e) && (e.key === 'ArrowDown' || e.key === 'ArrowUp') ? e.key : null
export const isAltCloseTabKey = (e: ShortcutKeyEventShape): boolean => isBareAlt(e) && (e.code === 'KeyW' || e.key.toLowerCase() === 'w')
export const isAltTabStepKey = (e: ShortcutKeyEventShape): -1 | 1 | null =>
  !isBareAlt(e) ? null : e.code === 'BracketLeft' || e.key === '[' ? -1 : e.code === 'BracketRight' || e.key === ']' ? 1 : null
export const isAltShiftReopenTabKey = (e: ShortcutKeyEventShape): boolean => isAltShiftKey(e, 'KeyT', 't')
export const isAltShiftActivityKey = (e: ShortcutKeyEventShape): boolean => isAltShiftKey(e, 'KeyA', 'a')
export const isFocusRegionCycleKey = (e: ShortcutKeyEventShape): -1 | 1 | null =>
  !isImeComposing(e, false) && !e.altKey && !e.ctrlKey && !e.metaKey && (e.key === 'F6' || e.code === 'F6') ? (e.shiftKey ? -1 : 1) : null
export const isBareSlashSearchKey = (e: ShortcutKeyEventShape): boolean =>
  !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && isSlashShortcutKey(e, { blockProcessKeyCode: true })

const isRegionVisible = (el: HTMLElement): boolean =>
  el.isConnected && el.closest('[hidden], [inert], [aria-hidden="true"]') === null && isElementVisibleInDocument(el, { checkInert: true, checkVisibilityStyle: true })

function findFirstVisibleMatching(container: HTMLElement, selector: string): HTMLElement | null {
  for (const el of Array.from(container.querySelectorAll<HTMLElement>(selector))) {
    if (
      el.isConnected &&
      (!container.matches('[data-helmx-panel]') || el.closest('[data-helmx-panel]') === container) &&
      !el.hasAttribute('disabled') &&
      el.getAttribute('aria-disabled') !== 'true' &&
      el.getAttribute('tabindex') !== '-1' &&
      !el.closest('[hidden], [inert], [aria-hidden="true"]') &&
      isElementVisibleInDocument(el, { stopAt: container, checkInert: true, checkVisibilityStyle: true })
    ) return el
  }
  return null
}

export function collectVisibleFocusRegions(doc: Document = document): FocusRegionEntry[] {
  const regions: FocusRegionEntry[] = []
  const sidebar = doc.querySelector<HTMLElement>('aside.helmx-sidebar')
  if (sidebar && isRegionVisible(sidebar)) regions.push({ kind: 'sidebar', element: sidebar })
  for (const panel of ['primary', 'split'] as const) {
    for (const element of doc.querySelectorAll<HTMLElement>(`[data-helmx-panel="${panel}"]`)) {
      if (isRegionVisible(element)) regions.push({ kind: panel, panel, element })
    }
  }
  const bar = doc.querySelector<HTMLElement>('.helmx-suspended-previews:not(:empty)')
  if (bar && isRegionVisible(bar)) regions.push({ kind: 'suspended-previews', element: bar })
  return regions
}

export function findFocusRegionIndex(regions: ReadonlyArray<FocusRegionEntry>, active: Element | null): number {
  for (let el = active; el !== null; el = el.parentElement) {
    const index = regions.findIndex((region) => region.element === el)
    if (index !== -1) return index
  }
  return -1
}

export function focusVisibleElementInContainer(container: HTMLElement, options?: { preferSelector?: string }): HTMLElement | null {
  if (!isRegionVisible(container)) return null
  const target = (options?.preferSelector ? findFirstVisibleMatching(container, options.preferSelector) : null) ?? findFirstVisibleMatching(container, REGION_TABBABLE_SELECTOR)
  if (target) { target.focus({ preventScroll: true }); return target }
  if (!container.hasAttribute('tabindex')) container.tabIndex = -1
  container.focus({ preventScroll: true })
  return container
}

export function focusElementInRegion(region: FocusRegionEntry): HTMLElement | null {
  if (region.kind === 'sidebar') {
    const ctx = region.element.querySelector<HTMLElement>('.sidebar-context')
    if (ctx && isRegionVisible(ctx)) {
      const t = findFirstVisibleMatching(ctx, '.sidebar-scroll [tabindex="0"], .sidebar-scroll [aria-current="page"]') ?? findFirstVisibleMatching(ctx, REGION_TABBABLE_SELECTOR)
      if (t) { t.focus({ preventScroll: true }); return t }
    }
    return focusVisibleElementInContainer(region.element, { preferSelector: '.activity-rail [tabindex="0"], .activity-rail [aria-current="page"], .activity-rail [aria-pressed="true"]' })
  }
  if (region.kind === 'suspended-previews') return focusVisibleElementInContainer(region.element, { preferSelector: '[data-resume-preview]' })
  return focusVisibleElementInContainer(region.element)
}

export function findActivePanelSearchTarget(panel: FocusedPanel, doc: Document = document): PanelSearchFocusTarget | null {
  const pane = Array.from(doc.querySelectorAll<HTMLElement>(`[data-helmx-panel="${panel}"]`))
    .find(isRegionVisible)
  if (pane) {
    const el = findFirstVisibleMatching(pane, '.screen-toolbar .search-box input:not([disabled]), .search-box-toolbar input:not([disabled])') ?? findFirstVisibleMatching(pane, '.search-box input:not([disabled])')
    if (el instanceof HTMLInputElement) return { kind: 'input', element: el }
    // Narrow containers fold the search box behind its toggle: pressing `/` expands and focuses it
    // from there instead of falling through to the sidebar.
    const toggle = findFirstVisibleMatching(pane, '.screen-toolbar [data-search-toggle]:not([disabled])')
    if (toggle instanceof HTMLButtonElement) return { kind: 'toggle-button', element: toggle }
  }
  const sidebar = doc.querySelector<HTMLElement>('aside.helmx-sidebar')
  if (sidebar && isRegionVisible(sidebar)) {
    const input = findFirstVisibleMatching(sidebar, '.sidebar-search-input:not([disabled]), .sidebar-search input:not([disabled]), .search-box input:not([disabled])')
    if (input instanceof HTMLInputElement) return { kind: 'input', element: input }
    const toggle = findFirstVisibleMatching(sidebar, 'button.sidebar-filter-toggle:not([disabled])')
    if (toggle instanceof HTMLButtonElement) return { kind: 'toggle-button', element: toggle }
  }
  return null
}

export function resolveAdjacentConversationId(sequence: ReadonlyArray<number>, activeId: number | undefined, dir: 1 | -1): number | null {
  if (sequence.length === 0) return null
  const idx = activeId === undefined ? -1 : sequence.indexOf(activeId)
  return idx === -1 ? (dir === 1 ? sequence[0] : sequence[sequence.length - 1]) ?? null : (sequence[idx + dir] ?? null)
}

type CatalogEntrySpec = readonly [id: string, keys: string, labelKey: WebMessageKey, descKey?: WebMessageKey]
const buildItems = (specs: ReadonlyArray<CatalogEntrySpec>, t: WebMessageTranslator): ShortcutCatalogItem[] =>
  specs.map(([id, keys, labelKey, descKey]) => ({ id, keys, label: t(labelKey), ...(descKey ? { description: t(descKey) } : {}) }))

function matchesCommandScreen(cmd: QualifiedUiSpec<CommandSpec>, target?: ResolvedTarget | RightStageFrame): boolean {
  return target?.kind === 'screen' && target.pluginId === cmd.pluginId && cmd.spec.screenIds?.includes(target.screenId) === true
}

export function findPluginShortcut(
  commands: ReadonlyArray<QualifiedUiSpec<CommandSpec>>,
  event: ShortcutKeyEventShape,
  activeTarget: ResolvedTarget,
  inEditable: boolean,
): QualifiedUiSpec<CommandSpec> | undefined {
  return commands.find(cmd => {
    const { shortcut, screenIds, surfaces } = cmd.spec
    if (!shortcut || (screenIds?.length && !matchesCommandScreen(cmd, activeTarget))) return false
    if (surfaces?.length && (!isOmniboxSurfaceKind(activeTarget.kind) || !surfaces.includes(activeTarget.kind))) return false
    const parsed = parsePluginCommandShortcut(shortcut, { allowBareKey: Boolean(screenIds?.length) })
    if (!parsed || !matchesPluginCommandShortcut(event, parsed)) return false
    return !parsed.bare || (!inEditable && !hasVisibleOverlay(OVERLAY_SELECTOR))
  })
}

export function buildShortcutCatalog(input: BuildShortcutCatalogInput): ShortcutCatalogSection[] {
  const { pluginCommands, activeTarget, locale } = input
  const t = input.t ?? createWebTranslator(locale)
  const navItems = buildItems([
    ['nav:command-palette', formatModShortcut('K'), 'modals.shortcuts.item.commandPalette'],
    ['nav:cycle-focus-region', `F6 / ${formatShiftShortcut('F6')}`, 'modals.shortcuts.item.cycleFocusRegion', 'modals.shortcuts.item.cycleFocusRegionDesc'],
    ['nav:focus-search', '/', 'modals.shortcuts.item.focusSearch', 'modals.shortcuts.item.focusSearchDesc'],
    ['nav:adjacent-conversation', `${formatAltShortcut('↑')} / ${formatAltShortcut('↓')}`, 'modals.shortcuts.item.adjacentConversation', 'modals.shortcuts.item.adjacentConversationDesc'],
    ['nav:switch-tab', `${formatAltShortcut('[')} / ${formatAltShortcut(']')}`, 'modals.shortcuts.item.switchTab', 'modals.shortcuts.item.switchTabDesc'],
    ['nav:new-topic', formatModShiftShortcut('O'), 'modals.shortcuts.item.newTopic', 'modals.shortcuts.item.newTopicDesc'],
    ['nav:close-tab', formatAltShortcut('W'), 'modals.shortcuts.item.closeTab', 'modals.shortcuts.item.closeTabDesc'],
    ['nav:reopen-tab', formatAltShiftShortcut('T'), 'modals.shortcuts.item.reopenTab'],
    ['nav:exit-right-panel', 'Esc', 'modals.shortcuts.item.exitRightPanel', 'modals.shortcuts.item.exitRightPanelDesc'],
    ['nav:toggle-sidebar', formatModShortcut('B'), 'modals.shortcuts.item.toggleSidebar'],
    ['nav:toggle-activity', formatAltShiftShortcut('A'), 'modals.shortcuts.item.toggleActivity'],
    ['nav:open-shortcuts', formatModShortcut('/'), 'modals.shortcuts.item.openShortcuts'],
  ], t)
  const convItems = buildItems([
    ['conv:focus-composer', formatModShortcut('I'), 'modals.shortcuts.item.focusComposer', 'modals.shortcuts.item.focusComposerDesc'],
    ['conv:toggle-workbench', formatModShortcut('J'), 'modals.shortcuts.item.toggleWorkbench'],
    ['conv:toggle-outline', formatModShortcut('G'), 'modals.shortcuts.item.toggleOutline'],
    ['conv:switch-profile', PROFILE_PICKER_SHORTCUT, 'modals.shortcuts.item.switchProfile'],
    ['conv:switch-model', 'Ctrl+L', 'modals.shortcuts.item.switchModel', 'modals.shortcuts.item.switchModelDesc'],
    ['conv:switch-next-turn-model', 'Ctrl+Shift+L', 'modals.shortcuts.item.switchNextTurnModel', 'modals.shortcuts.item.switchNextTurnModelDesc'],
    ['conv:toggle-plus-menu', 'Ctrl+;', 'modals.shortcuts.item.togglePlusMenu'],
    ['conv:toggle-process-steps', 'Ctrl+O', 'modals.shortcuts.item.toggleProcessSteps'],
    ['conv:abort-turn', 'Esc × 2', 'modals.shortcuts.item.abortTurn'],
  ], t)
  const currentViewItems: ShortcutCatalogItem[] = []
  for (const cmd of pluginCommands) {
    const shortcut = typeof cmd.spec.shortcut === 'string' ? cmd.spec.shortcut.trim() : ''
    const label = shortcut ? resolveLocalizedText(cmd.spec.title, locale).trim() : ''
    if (!shortcut || !label) continue
    const desc = cmd.spec.description !== undefined ? resolveLocalizedText(cmd.spec.description, locale).trim() || undefined : undefined
    const item: ShortcutCatalogItem = { id: `plugin:${cmd.pluginId}/${cmd.spec.id}`, keys: formatShortcutDisplay(shortcut), label, ...(desc ? { description: desc } : {}) }
    if (cmd.spec.screenIds?.length) {
      if (matchesCommandScreen(cmd, activeTarget)) currentViewItems.push(item)
      continue
    }
    const convOnly = Boolean(cmd.spec.surfaces?.length && cmd.spec.surfaces.every((s) => s === 'conversation' || s === 'agent'))
    if (cmd.spec.scope !== undefined || cmd.spec.slash !== undefined || convOnly) convItems.push(item)
    else navItems.push(item)
  }
  const hasMention = (input.composerCompleters ?? []).some((c) => c.spec.trigger === '@')
  return [
    ...(currentViewItems.length ? [{ key: 'current-view' as const, title: t('modals.shortcuts.section.currentView'), items: currentViewItems }] : []),
    { key: 'navigation', title: t('modals.shortcuts.section.navigation'), items: navItems },
    { key: 'conversation', title: t('modals.shortcuts.section.conversation'), items: convItems },
    {
      key: 'composer',
      title: t('modals.shortcuts.section.composer'),
      items: buildItems([
        ['composer:send-or-steer', 'Enter', 'modals.shortcuts.item.sendOrSteer'],
        ['composer:queue-send', formatModShortcut('Enter'), 'modals.shortcuts.item.queueSend'],
        ['composer:newline', 'Shift+Enter', 'modals.shortcuts.item.newline'],
        ['composer:recall-or-edit', '↑', 'modals.shortcuts.item.recallOrEdit'],
        ['composer:slash-commands', '/', 'modals.shortcuts.item.slashCommands'],
        ...(hasMention ? ([['composer:mentions', '@', 'modals.shortcuts.item.mentions']] as const) : []),
        ['composer:dismiss-or-cancel', 'Esc', 'modals.shortcuts.item.dismissOrCancel'],
      ], t),
    },
    {
      key: 'lists',
      title: t('modals.shortcuts.section.lists'),
      items: buildItems([
        ['lists:skip-to-main', 'Tab', 'modals.shortcuts.item.skipToMain'],
        ['lists:arrow-roving', '↑ ↓ ← →', 'modals.shortcuts.item.arrowRoving'],
        ['lists:row-actions', '→', 'modals.shortcuts.item.rowActions'],
        ['lists:open-split', formatModShortcut('Enter'), 'modals.shortcuts.item.openInSplit'],
        ['lists:timeline-scroll', 'PageUp / PageDown', 'modals.shortcuts.item.timelineScroll'],
      ], t),
    },
  ]
}

export function resolveAttentionTier(c: ConversationSummary, background?: ConversationBackgroundIndex) {
  const bucket = conversationActivityBucket({
    hasError: c.status === 'error', hasWaiting: c.status === 'blocked' || c.pendingAskCount > 0,
    hasMachineActive: c.status === 'working' || !!background?.get(c.id)?.active || !!c.contextUsage?.compacting,
  }, hasUnreadConversationResult(c))
  return CONVERSATION_ACTIVITY_BUCKETS.indexOf(bucket)
}

export function selectRecentConversationsForPalette(
  conversations: ReadonlyArray<ConversationSummary>,
  activeConversationId: number | undefined,
  limit = 5,
  background?: ConversationBackgroundIndex,
): ConversationSummary[] {
  return conversations
    .filter((c) => !isConversationArchived(c) && c.id !== activeConversationId && !(c.parentConversationId === undefined && c.ownedBy === 'helmx' && c.status !== 'error' && c.status !== 'blocked' && c.pendingAskCount <= 0))
    .slice()
    .sort((a, b) => resolveAttentionTier(a, background) - resolveAttentionTier(b, background) || b.updatedAt - a.updatedAt || b.id - a.id)
    .slice(0, limit)
}
