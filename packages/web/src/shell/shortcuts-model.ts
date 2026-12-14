/**
 * Pure functions for global single-key shortcuts, split-focus routing, desktop
 * sidebar-collapse persistence, new-topic resolution, shortcuts catalog, and
 * command-palette ordering. Zero React / DOM mount side effects.
 */
import {
  formatShortcutDisplay,
  isApplePlatform as isProtocolApplePlatform,
  resolveLocalizedText,
  type CommandSpec,
  type ComposerCompleterSpec,
  type ConversationSummary,
  type HelmxLocale,
  type PluginSummary,
  type Profile,
  type SidebarItemSpec,
} from '@helmx/protocol/browser'
import { isConversationArchived } from '../conversation/archive-model.js'
import { createWebTranslator, type WebMessageKey, type WebMessageTranslator } from '../i18n/catalog.js'
import { hasVisibleOverlayElement, isElementVisibleInDocument } from '../lib/dom-visibility.js'
import { isImeComposing } from '../lib/ime.js'
import { readStorageItem, writeStorageItem } from '../lib/storage.js'
import type { ActiveModal, FocusedPanel, QualifiedUiSpec, ResolvedTarget } from '../lib/types.js'
import {
  collectEnabledPluginIds,
  isHumanSelectableProfile,
  type ConversationBackgroundIndex,
} from './conversation-status-model.js'
import { buildNewTopicCandidates } from './sidebar-model.js'

export const SIDEBAR_COLLAPSED_STORAGE_KEY = 'helmx:sidebar-collapsed'
export const ESC_ABORT_WINDOW_MS = 1500

export type HelmxShortcutAction =
  | 'toggle-model-picker'
  | 'toggle-profile-picker'
  | 'toggle-process-groups'
  | 'toggle-outline'
  | 'run-plugin-command'
  | 'toggle-plus-menu'
  | 'focus-composer'
  | 'open-shortcuts'
  | 'toggle-focus-mode'
  | 'toggle-activity'

export interface HelmxShortcutDetail {
  action: HelmxShortcutAction
  panel: FocusedPanel
  pluginId?: string
  commandId?: string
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

export interface ResolveNewTopicTargetInput {
  activeTarget: ResolvedTarget
  conversations: ReadonlyArray<ConversationSummary>
  profiles: ReadonlyArray<Profile>
  plugins?: ReadonlyArray<PluginSummary>
  sidebarItems?: ReadonlyArray<QualifiedUiSpec<SidebarItemSpec>>
  locale: HelmxLocale
}

export type ShortcutCatalogSectionKey = 'current-view' | 'navigation' | 'conversation' | 'composer' | 'lists'

export interface ShortcutCatalogItem {
  id: string
  keys: string
  label: string
  description?: string
}

export interface ShortcutCatalogSection {
  key: ShortcutCatalogSectionKey
  title: string
  items: ShortcutCatalogItem[]
}

export interface BuildShortcutCatalogInput {
  pluginCommands: ReadonlyArray<QualifiedUiSpec<CommandSpec>>
  composerCompleters?: ReadonlyArray<QualifiedUiSpec<ComposerCompleterSpec>>
  activeTarget?: ResolvedTarget
  locale: HelmxLocale
  t?: WebMessageTranslator
}

export interface SymbolShortcutMatchOptions {
  blockProcessKeyCode?: boolean
}

const OVERLAY_SELECTOR = [
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[role="listbox"]',
  '.helmx-popover-content',
  '.helmx-dropdown-content',
  '.helmx-select-popover',
  '.pane-more-popover',
  '.conversation-outline-popover',
  '.composer-popover',
  'details.composer-extras[open]',
].join(', ')

const hasVisibleOverlay = (selector: string): boolean =>
  typeof document !== 'undefined' && hasVisibleOverlayElement(document, selector)

export function getStoredSidebarCollapsed(): boolean {
  const saved = readStorageItem(SIDEBAR_COLLAPSED_STORAGE_KEY)
  return saved === '1' || saved === 'true'
}

export function persistSidebarCollapsed(collapsed: boolean): void {
  writeStorageItem(SIDEBAR_COLLAPSED_STORAGE_KEY, collapsed ? '1' : '0')
}

export function isConversationAbortable(
  conversation: Pick<ConversationSummary, 'status' | 'contextUsage'> | undefined,
): boolean {
  return (
    conversation !== undefined &&
    (conversation.status === 'working' ||
      conversation.status === 'blocked' ||
      conversation.contextUsage?.compacting === true)
  )
}

export const hasBlockingAlertDialog = (): boolean => hasVisibleOverlay('[role="alertdialog"]')
export const hasDialogOpen = (): boolean => hasVisibleOverlay('[role="dialog"], [role="alertdialog"]')
export const hasNonWorkbenchDialogOpen = (): boolean =>
  hasVisibleOverlay('[role="alertdialog"], [role="dialog"]:not(.right-stage-overlay-dialog)')
export const hasNonModelPickerDialogOpen = (): boolean =>
  hasVisibleOverlay('[role="alertdialog"], [role="dialog"]:not(.composer-model-popover)')
export const hasNonProfilePickerDialogOpen = (): boolean =>
  hasVisibleOverlay('[role="alertdialog"], [role="dialog"]:not(.agent-standby-profile-popover)')
export const hasNonOutlinePopoverDialogOpen = (): boolean =>
  hasVisibleOverlay(
    '[role="alertdialog"], [role="dialog"]:not(.conversation-outline-popover):not([data-helmx-outline-popover="true"]):not(.right-stage-overlay-dialog)',
  )
export const hasNonActivityOverlayDialogOpen = (): boolean =>
  hasVisibleOverlay(
    '[role="alertdialog"], [role="dialog"]:not(.helmx-tab-switcher):not(.right-stage-overlay-dialog)',
  )
export const hasNonPlusMenuOverlayOpen = (): boolean =>
  hasVisibleOverlay('[role="menu"]:not(.composer-plus-menu), [role="listbox"]')

export function hasMultipleNewTopicProfiles(
  profiles: ReadonlyArray<Profile>,
  plugins: ReadonlyArray<PluginSummary> = [],
): boolean {
  const enabledPluginIds = collectEnabledPluginIds(plugins)
  let count = 0
  for (const profile of profiles) {
    if (isHumanSelectableProfile(profile, enabledPluginIds) && ++count >= 2) return true
  }
  return false
}

export function hasAnyOpenOverlay(activeModal: ActiveModal, drawerOpen: boolean): boolean {
  return activeModal !== null || drawerOpen || hasVisibleOverlay(OVERLAY_SELECTOR)
}

export function isInlineInputEscapeTarget(target: EventTarget | null): boolean {
  return (
    typeof HTMLElement !== 'undefined' &&
    target instanceof HTMLElement &&
    target.closest('.pane-topbar input') !== null
  )
}

/**
 * Whether an Escape event originated inside a non-modal docked preview window
 * (`role="complementary"` / `.helmx-modal-docked`), so host Escape handlers never
 * leak into arming primary `Esc × 2` abort or closing a right preview tab.
 */
export function isDockedWindowEscapeTarget(target: EventTarget | null): boolean {
  return (
    typeof HTMLElement !== 'undefined' &&
    target instanceof HTMLElement &&
    target.closest('.helmx-modal-docked, [role="complementary"][data-window-mode="docked"]') !== null
  )
}

/**
 * Whether an Escape event target is an editable control inside the right split
 * stage, where Escape must never un-maximize or close the right-stage tab.
 */
export function isRightStageEditableTarget(target: EventTarget | null): boolean {
  if (!isEditableShortcutTarget(target)) return false
  return (
    typeof HTMLElement !== 'undefined' &&
    target instanceof HTMLElement &&
    target.closest('[data-helmx-panel="split"], .helmx-right-pane') !== null
  )
}

function isEnabledContentEditable(el: Element | null): boolean {
  const attr = el?.getAttribute('contenteditable')
  return attr !== null && attr !== undefined && attr.trim().toLowerCase() !== 'false'
}

/**
 * Whether a keyboard event target is a visible, active editable control where
 * plain single-key shortcuts must not hijack typing.
 */
export function isEditableShortcutTarget(target: EventTarget | null): boolean {
  if (typeof HTMLElement === 'undefined' || !(target instanceof HTMLElement)) return false
  if (!isElementVisibleInDocument(target)) return false
  if (target.closest('[inert], [aria-hidden="true"]') !== null) return false
  if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT') {
    return true
  }
  return (
    target.isContentEditable === true ||
    isEnabledContentEditable(target) ||
    isEnabledContentEditable(target.closest('[contenteditable]'))
  )
}

export const isApplePlatform = (): boolean => isProtocolApplePlatform()
export const formatModShortcut = (key: string): string => formatShortcutDisplay(`Mod+${key}`)
export const formatModShiftShortcut = (key: string): string => formatShortcutDisplay(`Mod+Shift+${key}`)
export const formatAltShortcut = (key: string): string => formatShortcutDisplay(`Alt+${key}`)
export const formatAltShiftShortcut = (key: string): string => formatShortcutDisplay(`Alt+Shift+${key}`)
export const formatShiftShortcut = (key: string): string => formatShortcutDisplay(`Shift+${key}`)

/**
 * Strict platform `Mod` matcher: `Cmd` (`metaKey && !ctrlKey`) on Apple platforms,
 * `Ctrl` (`ctrlKey && !metaKey`) elsewhere — never hijacks macOS `Ctrl+<key>` chords.
 */
export function isModModifier(
  event: ShortcutKeyEventShape,
  apple: boolean = isApplePlatform(),
): boolean {
  return apple
    ? Boolean(event.metaKey) && !event.ctrlKey
    : Boolean(event.ctrlKey) && !event.metaKey
}

export function resolveShortcutKeyLower(event: ShortcutKeyEventShape): string {
  const code = event.code ?? ''
  if (
    /^Key[A-Z]$/.test(code) &&
    (event.key === 'Process' || event.key.length !== 1 || event.key.charCodeAt(0) > 127)
  ) {
    return code.slice(3).toLowerCase()
  }
  return event.key.toLowerCase()
}

export function isSlashShortcutKey(
  event: ShortcutKeyEventShape,
  options?: SymbolShortcutMatchOptions,
): boolean {
  return !isImeComposing(event, options?.blockProcessKeyCode ?? false) && (event.key === '/' || event.code === 'Slash')
}

export function isSemicolonShortcutKey(
  event: ShortcutKeyEventShape,
  options?: SymbolShortcutMatchOptions,
): boolean {
  return (
    !isImeComposing(event, options?.blockProcessKeyCode ?? false) &&
    (event.key === ';' || event.key === '；' || event.code === 'Semicolon')
  )
}

export function resolveNewTopicTarget(input: ResolveNewTopicTargetInput): ResolvedTarget {
  const { activeTarget, conversations, profiles, plugins = [], sidebarItems = [], locale } = input
  const enabledPluginIds = collectEnabledPluginIds(plugins)
  const isSelectable = (profileId: string) => {
    const profile = profiles.find((p) => p.id === profileId)
    return profile !== undefined && isHumanSelectableProfile(profile, enabledPluginIds)
  }

  if (activeTarget.kind === 'conversation') {
    const conv = conversations.find((c) => c.id === activeTarget.conversationId)
    if (conv !== undefined && (conv.ownedBy ?? 'human') === 'human' && isSelectable(conv.profileId)) {
      const nodeId = conv.nodeId || 'local'
      return {
        kind: 'agent',
        profileId: conv.profileId,
        ...(nodeId !== 'local' ? { nodeId } : {}),
        ...(conv.cwd !== '' ? { cwd: conv.cwd } : {}),
      }
    }
  } else if (activeTarget.kind === 'agent' && isSelectable(activeTarget.profileId)) {
    return activeTarget
  }

  const first = buildNewTopicCandidates({
    profiles: [...profiles],
    conversations: [...conversations],
    plugins,
    sidebarItems: [...sidebarItems],
    locale,
  })[0]
  return first !== undefined ? { kind: 'agent', profileId: first.profileId } : { kind: 'profiles' }
}

const isBareAltChord = (event: ShortcutKeyEventShape): boolean =>
  !isImeComposing(event, false) && Boolean(event.altKey) && !event.ctrlKey && !event.metaKey && !event.shiftKey

export function isAltArrowConversationKey(event: ShortcutKeyEventShape): 'ArrowUp' | 'ArrowDown' | null {
  if (!isBareAltChord(event)) return null
  return event.key === 'ArrowDown' || event.key === 'ArrowUp' ? event.key : null
}

export function isAltCloseTabKey(event: ShortcutKeyEventShape): boolean {
  return isBareAltChord(event) && (event.code === 'KeyW' || event.key.toLowerCase() === 'w')
}

export function isAltTabStepKey(event: ShortcutKeyEventShape): -1 | 1 | null {
  if (!isBareAltChord(event)) return null
  if (event.code === 'BracketLeft' || event.key === '[') return -1
  if (event.code === 'BracketRight' || event.key === ']') return 1
  return null
}

export function isAltShiftReopenTabKey(event: ShortcutKeyEventShape): boolean {
  return (
    !isImeComposing(event, false) &&
    Boolean(event.altKey) &&
    Boolean(event.shiftKey) &&
    !event.ctrlKey &&
    !event.metaKey &&
    (event.code === 'KeyT' || event.key.toLowerCase() === 't')
  )
}

export function isAltShiftFocusModeKey(event: ShortcutKeyEventShape): boolean {
  return (
    !isImeComposing(event, false) &&
    Boolean(event.altKey) &&
    Boolean(event.shiftKey) &&
    !event.ctrlKey &&
    !event.metaKey &&
    (event.code === 'KeyF' || event.key.toLowerCase() === 'f')
  )
}

export function isAltShiftActivityKey(event: ShortcutKeyEventShape): boolean {
  return (
    !isImeComposing(event, false) &&
    Boolean(event.altKey) &&
    Boolean(event.shiftKey) &&
    !event.ctrlKey &&
    !event.metaKey &&
    (event.code === 'KeyA' || event.key.toLowerCase() === 'a')
  )
}

export function isFocusRegionCycleKey(event: ShortcutKeyEventShape): -1 | 1 | null {
  if (isImeComposing(event, false)) return null
  if (event.altKey || event.ctrlKey || event.metaKey) return null
  if (event.key !== 'F6' && event.code !== 'F6') return null
  return event.shiftKey ? -1 : 1
}

export function isBareSlashSearchKey(event: ShortcutKeyEventShape): boolean {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false
  return isSlashShortcutKey(event, { blockProcessKeyCode: true })
}

export type FocusRegionKind = 'sidebar' | 'primary' | 'split' | 'docked' | 'minimized-bar'

export interface FocusRegionEntry {
  readonly kind: FocusRegionKind
  readonly element: HTMLElement
  readonly panel?: FocusedPanel
}

const REGION_TABBABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'textarea:not([disabled])',
  'select:not([disabled])',
  'summary',
  '[contenteditable="true"]',
  '[contenteditable=""]',
  '[tabindex]:not([tabindex="-1"])',
].join(', ')

function isRegionVisible(element: HTMLElement): boolean {
  if (!element.isConnected) return false
  if (element.hasAttribute('hidden') || element.hasAttribute('inert') || element.getAttribute('aria-hidden') === 'true') {
    return false
  }
  return isElementVisibleInDocument(element, { checkInert: true, checkVisibilityStyle: true })
}

function isControlTabbableInRegion(element: HTMLElement, boundary: HTMLElement): boolean {
  if (!element.isConnected) return false
  if (element.hasAttribute('disabled') || element.getAttribute('aria-disabled') === 'true') return false
  if (element.getAttribute('tabindex') === '-1') return false
  if (element.closest('[hidden], [inert], [aria-hidden="true"]') !== null) return false
  return isElementVisibleInDocument(element, {
    stopAt: boundary,
    checkInert: true,
    checkVisibilityStyle: true,
  })
}

function findFirstVisibleMatching(
  container: HTMLElement,
  selector: string,
  requireTabbable = true,
): HTMLElement | null {
  for (const el of Array.from(container.querySelectorAll<HTMLElement>(selector))) {
    if (requireTabbable) {
      if (isControlTabbableInRegion(el, container)) return el
    } else if (
      el.isConnected &&
      !el.hasAttribute('disabled') &&
      el.getAttribute('aria-disabled') !== 'true' &&
      el.closest('[hidden], [inert], [aria-hidden="true"]') === null &&
      isElementVisibleInDocument(el, { stopAt: container, checkInert: true, checkVisibilityStyle: true })
    ) {
      return el
    }
  }
  return null
}

/** Collect visible top-level shell focus regions in deterministic `F6` cycling order. */
export function collectVisibleFocusRegions(doc: Document = document): FocusRegionEntry[] {
  const regions: FocusRegionEntry[] = []
  const seen = new Set<HTMLElement>()
  const pushIfVisible = (entry: FocusRegionEntry | null): void => {
    if (entry === null || seen.has(entry.element) || !isRegionVisible(entry.element)) return
    seen.add(entry.element)
    regions.push(entry)
  }

  const sidebar = doc.querySelector<HTMLElement>('aside.helmx-sidebar')
  if (sidebar !== null) pushIfVisible({ kind: 'sidebar', element: sidebar })

  const primary = doc.querySelector<HTMLElement>('[data-helmx-panel="primary"]')
  if (primary !== null) pushIfVisible({ kind: 'primary', panel: 'primary', element: primary })

  const split = doc.querySelector<HTMLElement>('[data-helmx-panel="split"]')
  if (split !== null) pushIfVisible({ kind: 'split', panel: 'split', element: split })

  for (const docked of Array.from(
    doc.querySelectorAll<HTMLElement>('.helmx-modal-docked[data-window-mode="docked"], [role="complementary"].helmx-modal-docked'),
  )) {
    pushIfVisible({ kind: 'docked', element: docked })
  }

  const minimizedBar = doc.querySelector<HTMLElement>('.helmx-modal-minimized-bar')
  if (minimizedBar !== null) pushIfVisible({ kind: 'minimized-bar', element: minimizedBar })

  return regions
}

/** Move DOM focus cleanly to the primary focus target inside a top-level region or pane container. */
export function focusVisibleElementInContainer(
  container: HTMLElement,
  options?: { preferSelector?: string },
): HTMLElement | null {
  if (!isRegionVisible(container)) return null
  if (options?.preferSelector !== undefined) {
    const preferred = findFirstVisibleMatching(container, options.preferSelector, true)
    if (preferred !== null) {
      preferred.focus({ preventScroll: true })
      return preferred
    }
  }
  const first = findFirstVisibleMatching(container, REGION_TABBABLE_SELECTOR, true)
  if (first !== null) {
    first.focus({ preventScroll: true })
    return first
  }
  if (!container.hasAttribute('tabindex')) {
    container.tabIndex = -1
  }
  container.focus({ preventScroll: true })
  return container
}

export function focusElementInRegion(region: FocusRegionEntry): HTMLElement | null {
  if (region.kind === 'sidebar') {
    const context = region.element.querySelector<HTMLElement>('.sidebar-context')
    if (context !== null && isRegionVisible(context)) {
      const target =
        findFirstVisibleMatching(context, '.sidebar-scroll [tabindex="0"], .sidebar-scroll [aria-current="page"]', true) ??
        findFirstVisibleMatching(context, REGION_TABBABLE_SELECTOR, true)
      if (target !== null) {
        target.focus({ preventScroll: true })
        return target
      }
    }
    return focusVisibleElementInContainer(region.element, {
      preferSelector: '.activity-rail [tabindex="0"], .activity-rail [aria-current="page"], .activity-rail [aria-pressed="true"]',
    })
  }
  if (region.kind === 'docked') {
    return focusVisibleElementInContainer(region.element, {
      preferSelector: '.preview-modal-body[tabindex="0"], .skill-reader-scroll[tabindex="0"]',
    })
  }
  if (region.kind === 'minimized-bar') {
    return focusVisibleElementInContainer(region.element, {
      preferSelector: '.helmx-modal-minimized-restore',
    })
  }
  return focusVisibleElementInContainer(region.element)
}

export type PanelSearchFocusTarget =
  | { readonly kind: 'input'; readonly element: HTMLInputElement }
  | { readonly kind: 'toggle-button'; readonly element: HTMLButtonElement }

/**
 * Find the active focused panel's toolbar `<SearchBox>` input for bare `/`,
 * falling back to the visible sidebar filter input (or its toggle button).
 */
export function findActivePanelSearchTarget(
  panel: FocusedPanel,
  doc: Document = document,
): PanelSearchFocusTarget | null {
  const pane = doc.querySelector<HTMLElement>(`[data-helmx-panel="${panel}"]`)
  if (pane !== null && isRegionVisible(pane)) {
    const toolbarSearch = findFirstVisibleMatching(
      pane,
      '.screen-toolbar .search-box input:not([disabled]), .search-box-toolbar input:not([disabled])',
      true,
    )
    if (toolbarSearch instanceof HTMLInputElement) {
      return { kind: 'input', element: toolbarSearch }
    }
    const anySearch = findFirstVisibleMatching(pane, '.search-box input:not([disabled])', true)
    if (anySearch instanceof HTMLInputElement) {
      return { kind: 'input', element: anySearch }
    }
  }

  const sidebar = doc.querySelector<HTMLElement>('aside.helmx-sidebar')
  if (sidebar !== null && isRegionVisible(sidebar)) {
    const sidebarInput = findFirstVisibleMatching(
      sidebar,
      '.sidebar-search-input:not([disabled]), .sidebar-search input:not([disabled]), .search-box input:not([disabled])',
      true,
    )
    if (sidebarInput instanceof HTMLInputElement) {
      return { kind: 'input', element: sidebarInput }
    }
    const filterToggle = findFirstVisibleMatching(
      sidebar,
      'button.sidebar-filter-toggle:not([disabled])',
      true,
    )
    if (filterToggle instanceof HTMLButtonElement) {
      return { kind: 'toggle-button', element: filterToggle }
    }
  }

  return null
}

export function resolveAdjacentConversationId(
  sequence: ReadonlyArray<number>,
  activeConversationId: number | undefined,
  direction: 1 | -1,
): number | null {
  if (sequence.length === 0) return null
  const index = activeConversationId === undefined ? -1 : sequence.indexOf(activeConversationId)
  if (index === -1) return direction === 1 ? (sequence[0] ?? null) : (sequence[sequence.length - 1] ?? null)
  return sequence[index + direction] ?? null
}

type CatalogEntrySpec = readonly [id: string, keys: string, labelKey: WebMessageKey, descKey?: WebMessageKey]

function buildCatalogItems(
  specs: ReadonlyArray<CatalogEntrySpec>,
  t: WebMessageTranslator,
): ShortcutCatalogItem[] {
  return specs.map(([id, keys, labelKey, descKey]) => ({
    id,
    keys,
    label: t(labelKey),
    ...(descKey !== undefined ? { description: t(descKey) } : {}),
  }))
}

export function buildShortcutCatalog(input: BuildShortcutCatalogInput): ShortcutCatalogSection[] {
  const { pluginCommands, activeTarget, locale } = input
  const t = input.t ?? createWebTranslator(locale)

  const navigationItems = buildCatalogItems(
    [
      ['nav:command-palette', formatModShortcut('K'), 'modals.shortcuts.item.commandPalette'],
      [
        'nav:cycle-focus-region',
        `F6 / ${formatShiftShortcut('F6')}`,
        'modals.shortcuts.item.cycleFocusRegion',
        'modals.shortcuts.item.cycleFocusRegionDesc',
      ],
      ['nav:focus-search', '/', 'modals.shortcuts.item.focusSearch', 'modals.shortcuts.item.focusSearchDesc'],
      [
        'nav:adjacent-conversation',
        `${formatAltShortcut('↑')} / ${formatAltShortcut('↓')}`,
        'modals.shortcuts.item.adjacentConversation',
        'modals.shortcuts.item.adjacentConversationDesc',
      ],
      [
        'nav:switch-tab',
        `${formatAltShortcut('[')} / ${formatAltShortcut(']')}`,
        'modals.shortcuts.item.switchTab',
        'modals.shortcuts.item.switchTabDesc',
      ],
      ['nav:new-topic', formatModShiftShortcut('O'), 'modals.shortcuts.item.newTopic', 'modals.shortcuts.item.newTopicDesc'],
      ['nav:close-tab', formatAltShortcut('W'), 'modals.shortcuts.item.closeTab', 'modals.shortcuts.item.closeTabDesc'],
      ['nav:reopen-tab', formatAltShiftShortcut('T'), 'modals.shortcuts.item.reopenTab'],
      ['nav:exit-right-panel', 'Esc', 'modals.shortcuts.item.exitRightPanel', 'modals.shortcuts.item.exitRightPanelDesc'],
      ['nav:toggle-sidebar', formatModShortcut('B'), 'modals.shortcuts.item.toggleSidebar'],
      ['nav:toggle-activity', formatAltShiftShortcut('A'), 'modals.shortcuts.item.toggleActivity'],
      ['nav:focus-mode', formatAltShiftShortcut('F'), 'shell.focusMode.toggle', 'shell.focusMode.shortcutDesc'],
      ['nav:open-shortcuts', formatModShortcut('/'), 'modals.shortcuts.item.openShortcuts'],
    ],
    t,
  )

  const conversationItems = buildCatalogItems(
    [
      [
        'conv:focus-composer',
        formatModShortcut('I'),
        'modals.shortcuts.item.focusComposer',
        'modals.shortcuts.item.focusComposerDesc',
      ],
      ['conv:toggle-workbench', formatModShortcut('J'), 'modals.shortcuts.item.toggleWorkbench'],
      ['conv:toggle-outline', formatModShortcut('G'), 'modals.shortcuts.item.toggleOutline'],
      ['conv:switch-model', 'Ctrl+L', 'modals.shortcuts.item.switchModel'],
      ['conv:toggle-plus-menu', 'Ctrl+;', 'modals.shortcuts.item.togglePlusMenu'],
      ['conv:toggle-process-steps', 'Ctrl+O', 'modals.shortcuts.item.toggleProcessSteps'],
      ['conv:abort-turn', 'Esc × 2', 'modals.shortcuts.item.abortTurn'],
    ],
    t,
  )

  const currentViewItems: ShortcutCatalogItem[] = []
  for (const cmd of pluginCommands) {
    const shortcut = typeof cmd.spec.shortcut === 'string' ? cmd.spec.shortcut.trim() : ''
    const label = shortcut !== '' ? resolveLocalizedText(cmd.spec.title, locale).trim() : ''
    if (shortcut === '' || label === '') continue
    const description =
      cmd.spec.description !== undefined
        ? resolveLocalizedText(cmd.spec.description, locale).trim() || undefined
        : undefined
    const item: ShortcutCatalogItem = {
      id: `plugin:${cmd.pluginId}/${cmd.spec.id}`,
      keys: formatShortcutDisplay(shortcut),
      label,
      ...(description !== undefined ? { description } : {}),
    }

    const screenIds = cmd.spec.screenIds
    if (screenIds !== undefined && screenIds.length > 0) {
      if (
        activeTarget?.kind === 'screen' &&
        activeTarget.pluginId === cmd.pluginId &&
        screenIds.includes(activeTarget.screenId)
      ) {
        currentViewItems.push(item)
      }
      continue
    }

    const surfaces = cmd.spec.surfaces
    const isConversationOnlySurface =
      surfaces !== undefined &&
      surfaces.length > 0 &&
      surfaces.every((surface) => surface === 'conversation' || surface === 'agent')
    if (cmd.spec.scope !== undefined || cmd.spec.slash !== undefined || isConversationOnlySurface) {
      conversationItems.push(item)
    } else {
      navigationItems.push(item)
    }
  }

  const hasMentionCompleter = (input.composerCompleters ?? []).some((c) => c.spec.trigger === '@')
  const composerSpecs: CatalogEntrySpec[] = [
    ['composer:send-or-steer', 'Enter', 'modals.shortcuts.item.sendOrSteer'],
    ['composer:queue-send', formatModShortcut('Enter'), 'modals.shortcuts.item.queueSend'],
    ['composer:newline', 'Shift+Enter', 'modals.shortcuts.item.newline'],
    ['composer:recall-or-edit', '↑', 'modals.shortcuts.item.recallOrEdit'],
    ['composer:slash-commands', '/', 'modals.shortcuts.item.slashCommands'],
    ...(hasMentionCompleter ? ([['composer:mentions', '@', 'modals.shortcuts.item.mentions']] as const) : []),
    ['composer:dismiss-or-cancel', 'Esc', 'modals.shortcuts.item.dismissOrCancel'],
  ]

  const listItems = buildCatalogItems(
    [
      ['lists:skip-to-main', 'Tab', 'modals.shortcuts.item.skipToMain'],
      ['lists:arrow-roving', '↑ ↓ ← →', 'modals.shortcuts.item.arrowRoving'],
      ['lists:row-actions', '→', 'modals.shortcuts.item.rowActions'],
      ['lists:open-split', formatModShortcut('Enter'), 'modals.shortcuts.item.openInSplit'],
      ['lists:timeline-scroll', 'PageUp / PageDown', 'modals.shortcuts.item.timelineScroll'],
    ],
    t,
  )

  return [
    ...(currentViewItems.length > 0
      ? [{ key: 'current-view' as const, title: t('modals.shortcuts.section.currentView'), items: currentViewItems }]
      : []),
    { key: 'navigation', title: t('modals.shortcuts.section.navigation'), items: navigationItems },
    { key: 'conversation', title: t('modals.shortcuts.section.conversation'), items: conversationItems },
    { key: 'composer', title: t('modals.shortcuts.section.composer'), items: buildCatalogItems(composerSpecs, t) },
    { key: 'lists', title: t('modals.shortcuts.section.lists'), items: listItems },
  ]
}

export function selectRecentConversationsForPalette(
  conversations: ReadonlyArray<ConversationSummary>,
  activeConversationId: number | undefined,
  limit = 5,
  background?: ConversationBackgroundIndex,
): ConversationSummary[] {
  const attentionTier = (c: ConversationSummary): number => {
    if (c.status === 'error' || c.status === 'blocked') return 0
    const bgActive = background?.get(c.id)?.active === true
    if (c.status === 'done' && c.unread === true && !bgActive) return 1
    if (c.status === 'working' || bgActive) return 2
    return 3
  }
  return conversations
    .filter((c) => {
      if (isConversationArchived(c) || c.id === activeConversationId) return false
      if (c.parentConversationId === undefined && c.ownedBy === 'helmx') {
        return c.status === 'error' || c.status === 'blocked' || c.pendingAskCount > 0
      }
      return true
    })
    .slice()
    .sort((a, b) => attentionTier(a) - attentionTier(b) || b.updatedAt - a.updatedAt || b.id - a.id)
    .slice(0, limit)
}
