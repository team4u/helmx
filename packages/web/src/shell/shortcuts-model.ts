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
  | 'run-plugin-command'
  | 'toggle-plus-menu'
  | 'focus-composer'
  | 'open-shortcuts'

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

export type ShortcutCatalogSectionKey = 'navigation' | 'conversation' | 'composer' | 'lists'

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
  const { pluginCommands, locale } = input
  const t = input.t ?? createWebTranslator(locale)

  const navigationItems = buildCatalogItems(
    [
      ['nav:command-palette', formatModShortcut('K'), 'modals.shortcuts.item.commandPalette'],
      [
        'nav:adjacent-conversation',
        `${formatAltShortcut('↑')} / ${formatAltShortcut('↓')}`,
        'modals.shortcuts.item.adjacentConversation',
        'modals.shortcuts.item.adjacentConversationDesc',
      ],
      ['nav:new-topic', formatModShiftShortcut('O'), 'modals.shortcuts.item.newTopic', 'modals.shortcuts.item.newTopicDesc'],
      ['nav:close-tab', formatAltShortcut('W'), 'modals.shortcuts.item.closeTab', 'modals.shortcuts.item.closeTabDesc'],
      ['nav:exit-right-panel', 'Esc', 'modals.shortcuts.item.exitRightPanel', 'modals.shortcuts.item.exitRightPanelDesc'],
      ['nav:toggle-sidebar', formatModShortcut('B'), 'modals.shortcuts.item.toggleSidebar'],
      ['nav:open-shortcuts', formatModShortcut('/'), 'modals.shortcuts.item.openShortcuts'],
    ],
    t,
  )

  const conversationItems = buildCatalogItems(
    [
      ['conv:focus-composer', formatModShortcut('I'), 'modals.shortcuts.item.focusComposer'],
      ['conv:toggle-workbench', formatModShortcut('J'), 'modals.shortcuts.item.toggleWorkbench'],
      ['conv:switch-model', 'Ctrl+L', 'modals.shortcuts.item.switchModel'],
      ['conv:toggle-plus-menu', 'Ctrl+;', 'modals.shortcuts.item.togglePlusMenu'],
      ['conv:toggle-process-steps', 'Ctrl+O', 'modals.shortcuts.item.toggleProcessSteps'],
      ['conv:abort-turn', 'Esc × 2', 'modals.shortcuts.item.abortTurn'],
    ],
    t,
  )

  for (const cmd of pluginCommands) {
    const shortcut = typeof cmd.spec.shortcut === 'string' ? cmd.spec.shortcut.trim() : ''
    const label = shortcut !== '' ? resolveLocalizedText(cmd.spec.title, locale).trim() : ''
    if (shortcut === '' || label === '') continue
    const description =
      cmd.spec.description !== undefined
        ? resolveLocalizedText(cmd.spec.description, locale).trim() || undefined
        : undefined
    conversationItems.push({
      id: `plugin:${cmd.pluginId}/${cmd.spec.id}`,
      keys: formatShortcutDisplay(shortcut),
      label,
      ...(description !== undefined ? { description } : {}),
    })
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
