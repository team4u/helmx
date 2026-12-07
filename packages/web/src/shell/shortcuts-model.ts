/**
 * Pure functions for global single-key shortcuts, split-focus routing, desktop
 * sidebar-collapse persistence, new-topic resolution, shortcuts catalog, and
 * command-palette ordering. Zero React / DOM mount side effects; shared by
 * HelmxStoreProvider / CommandPaletteModal / ShortcutsModal / Sidebar.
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
import { createWebTranslator, type WebMessageTranslator } from '../i18n/catalog.js'
import { isConversationArchived } from '../conversation/archive-model.js'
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

const DIALOG_SELECTOR = '[role="dialog"], [role="alertdialog"]'
// 窄屏统一右舞台覆盖弹窗在全屏下仅作为会话/工作台宿主容器，
// 不计入「其他对话框打开」的阻断判定。
const NON_WORKBENCH_DIALOG_SELECTOR =
  '[role="alertdialog"], [role="dialog"]:not(.right-stage-overlay-dialog)'
const NON_MODEL_PICKER_DIALOG_SELECTOR = '[role="alertdialog"], [role="dialog"]:not(.composer-model-popover)'
const NON_PROFILE_PICKER_DIALOG_SELECTOR = '[role="alertdialog"], [role="dialog"]:not(.agent-standby-profile-popover)'
const NON_PLUS_MENU_OVERLAY_SELECTOR = '[role="menu"]:not(.composer-plus-menu), [role="listbox"]'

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
  if (conversation === undefined) return false
  return (
    conversation.status === 'working' ||
    conversation.status === 'blocked' ||
    conversation.contextUsage?.compacting === true
  )
}

export function hasBlockingAlertDialog(): boolean {
  if (typeof document === 'undefined') return false
  return hasVisibleOverlayElement(document, '[role="alertdialog"]')
}

export function hasDialogOpen(): boolean {
  if (typeof document === 'undefined') return false
  return hasVisibleOverlayElement(document, DIALOG_SELECTOR)
}

export function hasNonWorkbenchDialogOpen(): boolean {
  if (typeof document === 'undefined') return false
  return hasVisibleOverlayElement(document, NON_WORKBENCH_DIALOG_SELECTOR)
}

/** Detect blocking dialogs other than the ModelPicker popover (so a second Ctrl+L can toggle the open picker closed). */
export function hasNonModelPickerDialogOpen(): boolean {
  if (typeof document === 'undefined') return false
  return hasVisibleOverlayElement(document, NON_MODEL_PICKER_DIALOG_SELECTOR)
}

/** Detect blocking dialogs other than the StandbyProfilePicker popover (so a second Mod+Shift+O can toggle the open picker closed). */
export function hasNonProfilePickerDialogOpen(): boolean {
  if (typeof document === 'undefined') return false
  return hasVisibleOverlayElement(document, NON_PROFILE_PICKER_DIALOG_SELECTOR)
}

/** Detect non-plus-menu menu/listbox overlays (keeps `.composer-plus-menu` toggleable by Ctrl+;). */
export function hasNonPlusMenuOverlayOpen(): boolean {
  if (typeof document === 'undefined') return false
  return hasVisibleOverlayElement(document, NON_PLUS_MENU_OVERLAY_SELECTOR)
}

/** Whether at least two human-selectable profiles are available for switching on the standby page. */
export function hasMultipleNewTopicProfiles(
  profiles: ReadonlyArray<Profile>,
  plugins: ReadonlyArray<PluginSummary> = [],
): boolean {
  const enabledPluginIds = collectEnabledPluginIds(plugins)
  let count = 0
  for (const profile of profiles) {
    if (isHumanSelectableProfile(profile, enabledPluginIds)) {
      count += 1
      if (count >= 2) return true
    }
  }
  return false
}

export function hasAnyOpenOverlay(activeModal: ActiveModal, drawerOpen: boolean): boolean {
  if (activeModal !== null || drawerOpen) return true
  if (typeof document === 'undefined') return false
  return hasVisibleOverlayElement(document, OVERLAY_SELECTOR)
}

export function isInlineInputEscapeTarget(target: EventTarget | null): boolean {
  if (typeof HTMLElement === 'undefined' || !(target instanceof HTMLElement)) return false
  return target.closest('.pane-topbar input') !== null
}

/**
 * Whether a keyboard event target is a visible, active editable control
 * (input, textarea, select, or contenteditable region) where plain single-key
 * shortcuts (such as AskDock choice keys) must not hijack typing. Hidden
 * `<Activity mode="hidden">` or `inert`/`aria-hidden` inputs are ignored.
 */
export function isEditableShortcutTarget(target: EventTarget | null): boolean {
  if (typeof HTMLElement === 'undefined' || !(target instanceof HTMLElement)) return false
  if (!isElementVisibleInDocument(target)) return false
  if (target.closest('[inert], [aria-hidden="true"]') !== null) return false
  const tag = target.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (target.isContentEditable === true) return true
  const attr = target.getAttribute('contenteditable')
  if (attr !== null && attr.trim().toLowerCase() !== 'false') return true
  const editableHost = target.closest('[contenteditable]')
  if (editableHost !== null) {
    const hostAttr = editableHost.getAttribute('contenteditable')
    if (hostAttr !== null && hostAttr.trim().toLowerCase() !== 'false') return true
  }
  return false
}

export function isApplePlatform(): boolean {
  return isProtocolApplePlatform()
}

/** The single Mod-shortcut display label (strictly one key; no multi-key aliases). */
export function formatModShortcut(key: string): string {
  return formatShortcutDisplay(`Mod+${key}`)
}

/** The single Mod+Shift-shortcut display label (strictly one key; no multi-key aliases). */
export function formatModShiftShortcut(key: string): string {
  return formatShortcutDisplay(`Mod+Shift+${key}`)
}

/** The single Alt-shortcut display label (macOS `⌥<key>`, non-macOS `Alt+<key>`). */
export function formatAltShortcut(key: string): string {
  return formatShortcutDisplay(`Alt+${key}`)
}

export interface SymbolShortcutMatchOptions {
  blockProcessKeyCode?: boolean
}

/**
 * Resolve lowercase letter for letter-based global shortcuts, falling back to
 * physical `Key[A-Z]` when an active IME reports `key === 'Process'` or a
 * non-ASCII character while modifiers are held.
 */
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

/** IME-safe matcher for '/' (supports Chinese IME producing '、' or 'Process' with physical code 'Slash'). */
export function isSlashShortcutKey(
  event: ShortcutKeyEventShape,
  options?: SymbolShortcutMatchOptions,
): boolean {
  if (isImeComposing(event, options?.blockProcessKeyCode ?? false)) return false
  return event.key === '/' || event.code === 'Slash'
}

/** IME-safe matcher for ';' (supports Chinese IME producing '；' or 'Process' with physical code 'Semicolon'). */
export function isSemicolonShortcutKey(
  event: ShortcutKeyEventShape,
  options?: SymbolShortcutMatchOptions,
): boolean {
  if (isImeComposing(event, options?.blockProcessKeyCode ?? false)) return false
  return event.key === ';' || event.key === '；' || event.code === 'Semicolon'
}

/**
 * Resolve the standby target for "New topic" (shared by Mod+Shift+O and CommandPalette):
 * - Human-owned conversation with a human-selectable profile -> inherits (nodeId, cwd);
 * - Standby page of a human-selectable profile -> stays on activeTarget (preserving draft env);
 * - Overview / Settings / Screen / automated or non-selectable conversation -> first candidate
 *   from buildNewTopicCandidates, falling back to Profile Center when no selectable profile exists.
 */
export function resolveNewTopicTarget(input: ResolveNewTopicTargetInput): ResolvedTarget {
  const {
    activeTarget,
    conversations,
    profiles,
    plugins = [],
    sidebarItems = [],
    locale,
  } = input
  const enabledPluginIds = collectEnabledPluginIds(plugins)

  if (activeTarget.kind === 'conversation') {
    const conv = conversations.find((c) => c.id === activeTarget.conversationId)
    if (conv !== undefined && (conv.ownedBy ?? 'human') === 'human') {
      const profile = profiles.find((p) => p.id === conv.profileId)
      if (profile !== undefined && isHumanSelectableProfile(profile, enabledPluginIds)) {
        const nodeId = conv.nodeId || 'local'
        return {
          kind: 'agent',
          profileId: conv.profileId,
          ...(nodeId !== 'local' ? { nodeId } : {}),
          ...(conv.cwd !== '' ? { cwd: conv.cwd } : {}),
        }
      }
    }
  } else if (activeTarget.kind === 'agent') {
    const profile = profiles.find((p) => p.id === activeTarget.profileId)
    if (profile !== undefined && isHumanSelectableProfile(profile, enabledPluginIds)) {
      return activeTarget
    }
  }

  const candidates = buildNewTopicCandidates({
    profiles: [...profiles],
    conversations: [...conversations],
    plugins,
    sidebarItems: [...sidebarItems],
    locale,
  })
  const first = candidates[0]
  return first !== undefined ? { kind: 'agent', profileId: first.profileId } : { kind: 'profiles' }
}

/** Whether the event is the bare Alt+ArrowUp / Alt+ArrowDown prev-next conversation chord (IME-safe, no other modifiers). */
export function isAltArrowConversationKey(event: ShortcutKeyEventShape): 'ArrowUp' | 'ArrowDown' | null {
  if (isImeComposing(event, false)) return null
  if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return null
  return event.key === 'ArrowDown' || event.key === 'ArrowUp' ? event.key : null
}

/** Whether the event is the bare Alt+W close-active-tab chord (IME-safe, macOS Option+W `KeyW` safe). */
export function isAltCloseTabKey(event: ShortcutKeyEventShape): boolean {
  if (isImeComposing(event, false)) return false
  if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false
  return event.code === 'KeyW' || event.key.toLowerCase() === 'w'
}

/**
 * Resolve the neighbour of `activeConversationId` inside the sidebar working-set
 * display order. When the active conversation is not part of the visible set
 * (settings screen, filtered-out or child conversation), ArrowDown enters at the
 * first item and ArrowUp at the last. No wrap-around at the boundaries.
 */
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

/**
 * Single-source grouped shortcut catalog for ShortcutsModal.
 * Plugin-declared shortcuts are pulled generically from enabled `groupedUi.commands`
 * without conversation-scope filtering or plugin-ID hardcoding.
 */
export function buildShortcutCatalog(input: BuildShortcutCatalogInput): ShortcutCatalogSection[] {
  const { pluginCommands, locale } = input
  const t = input.t ?? createWebTranslator(locale)

  const navigationItems: ShortcutCatalogItem[] = [
    {
      id: 'nav:command-palette',
      keys: formatModShortcut('K'),
      label: t('modals.shortcuts.item.commandPalette'),
    },
    {
      id: 'nav:adjacent-conversation',
      keys: `${formatAltShortcut('↑')} / ${formatAltShortcut('↓')}`,
      label: t('modals.shortcuts.item.adjacentConversation'),
      description: t('modals.shortcuts.item.adjacentConversationDesc'),
    },
    {
      id: 'nav:new-topic',
      keys: formatModShiftShortcut('O'),
      label: t('modals.shortcuts.item.newTopic'),
      description: t('modals.shortcuts.item.newTopicDesc'),
    },
    {
      id: 'nav:close-tab',
      keys: formatAltShortcut('W'),
      label: t('modals.shortcuts.item.closeTab'),
      description: t('modals.shortcuts.item.closeTabDesc'),
    },
    {
      id: 'nav:exit-right-panel',
      keys: 'Esc',
      label: t('modals.shortcuts.item.exitRightPanel'),
      description: t('modals.shortcuts.item.exitRightPanelDesc'),
    },
    {
      id: 'nav:toggle-sidebar',
      keys: formatModShortcut('B'),
      label: t('modals.shortcuts.item.toggleSidebar'),
    },
    {
      id: 'nav:open-shortcuts',
      keys: formatModShortcut('/'),
      label: t('modals.shortcuts.item.openShortcuts'),
    },
  ]

  const conversationItems: ShortcutCatalogItem[] = [
    {
      id: 'conv:focus-composer',
      keys: formatModShortcut('I'),
      label: t('modals.shortcuts.item.focusComposer'),
    },
    {
      id: 'conv:toggle-workbench',
      keys: formatModShortcut('J'),
      label: t('modals.shortcuts.item.toggleWorkbench'),
    },
    {
      id: 'conv:switch-model',
      keys: 'Ctrl+L',
      label: t('modals.shortcuts.item.switchModel'),
    },
    {
      id: 'conv:toggle-plus-menu',
      keys: 'Ctrl+;',
      label: t('modals.shortcuts.item.togglePlusMenu'),
    },
    {
      id: 'conv:toggle-process-steps',
      keys: 'Ctrl+O',
      label: t('modals.shortcuts.item.toggleProcessSteps'),
    },
    {
      id: 'conv:abort-turn',
      keys: 'Esc × 2',
      label: t('modals.shortcuts.item.abortTurn'),
    },
  ]

  for (const cmd of pluginCommands) {
    const shortcut = typeof cmd.spec.shortcut === 'string' ? cmd.spec.shortcut.trim() : ''
    if (shortcut === '') continue
    const label = resolveLocalizedText(cmd.spec.title, locale).trim()
    if (label === '') continue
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

  const composerItems: ShortcutCatalogItem[] = [
    {
      id: 'composer:send-or-steer',
      keys: 'Enter',
      label: t('modals.shortcuts.item.sendOrSteer'),
    },
    {
      id: 'composer:queue-send',
      keys: formatModShortcut('Enter'),
      label: t('modals.shortcuts.item.queueSend'),
    },
    {
      id: 'composer:newline',
      keys: 'Shift+Enter',
      label: t('modals.shortcuts.item.newline'),
    },
    {
      id: 'composer:recall-or-edit',
      keys: '↑',
      label: t('modals.shortcuts.item.recallOrEdit'),
    },
    {
      id: 'composer:slash-commands',
      keys: '/',
      label: t('modals.shortcuts.item.slashCommands'),
    },
    ...(hasMentionCompleter
      ? [
          {
            id: 'composer:mentions',
            keys: '@',
            label: t('modals.shortcuts.item.mentions'),
          },
        ]
      : []),
    {
      id: 'composer:dismiss-or-cancel',
      keys: 'Esc',
      label: t('modals.shortcuts.item.dismissOrCancel'),
    },
  ]

  return [
    {
      key: 'navigation',
      title: t('modals.shortcuts.section.navigation'),
      items: navigationItems,
    },
    {
      key: 'conversation',
      title: t('modals.shortcuts.section.conversation'),
      items: conversationItems,
    },
    {
      key: 'composer',
      title: t('modals.shortcuts.section.composer'),
      items: composerItems,
    },
    {
      key: 'lists',
      title: t('modals.shortcuts.section.lists'),
      items: [
        {
          id: 'lists:skip-to-main',
          keys: 'Tab',
          label: t('modals.shortcuts.item.skipToMain'),
        },
        {
          id: 'lists:arrow-roving',
          keys: '↑ ↓ ← →',
          label: t('modals.shortcuts.item.arrowRoving'),
        },
        {
          id: 'lists:row-actions',
          keys: '→',
          label: t('modals.shortcuts.item.rowActions'),
        },
        {
          id: 'lists:open-split',
          keys: formatModShortcut('Enter'),
          label: t('modals.shortcuts.item.openInSplit'),
        },
        {
          id: 'lists:timeline-scroll',
          keys: 'PageUp / PageDown',
          label: t('modals.shortcuts.item.timelineScroll'),
        },
      ],
    },
  ]
}

/**
 * Pick the first N non-archived conversations for an empty search term
 * (excluding the currently viewed one).
 *
 * Attention-first ordering (shares the global attention verdict, zero
 * re-implementation): conversations that need attention (error / blocked)
 * outrank unread completions (done && unread without background in flight),
 * which outrank running ones (working or background in flight, when the
 * background index is provided); the rest keep the updatedAt-descending
 * recency order. Existing callers without a background index keep working —
 * background in-flight simply cannot be detected there and falls through to
 * the base five-state verdicts.
 */
export function selectRecentConversationsForPalette(
  conversations: ReadonlyArray<ConversationSummary>,
  activeConversationId: number | undefined,
  limit = 5,
  background?: ConversationBackgroundIndex,
): ConversationSummary[] {
  const attentionTier = (conversation: ConversationSummary): number => {
    if (conversation.status === 'error' || conversation.status === 'blocked') return 0
    const bgActive = background?.get(conversation.id)?.active === true
    if (conversation.status === 'done' && conversation.unread === true && !bgActive) return 1
    if (conversation.status === 'working' || bgActive) return 2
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
