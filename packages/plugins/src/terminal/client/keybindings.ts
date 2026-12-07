/**
 * Multi-step macro keybinding engine, full 3-modifier (`Ctrl`/`Alt`/`Shift`) state
 * machine & VT/ANSI encoder, chord recorder, bracketed-paste sanitizer, SendBox
 * dispatcher, xterm mobile textarea hard-lock, `@` mention parser, and bilingual UI
 * copy for `builtin:terminal`.
 *
 * Pure TypeScript module (zero React components; Fast Refresh safe).
 */
import type { HelmxIconName, LocalizedText } from '@helmx/ui'
import { decodeKeySequenceInput } from './mobile-helpers.ts'

// ---------------------------------------------------------------------------
// Constants & Allowed Named Keys (mirrors backend `contracts.ts`)
// ---------------------------------------------------------------------------

export const TERMINAL_PREFERENCES_DOC = 'preferences' as const

export const DEFAULT_SHORTCUT_STEP_DELAY_MS = 40
export const DEFAULT_KEYBINDING_STEP_DELAY_MS = DEFAULT_SHORTCUT_STEP_DELAY_MS
export const DEFAULT_SENDBOX_SUBMIT_DELAY_MS = 40
export const MIN_SENDBOX_HEIGHT = 30
export const MAX_SENDBOX_HEIGHT = 120
export const MODIFIER_DOUBLE_TAP_MS = 350

/** Clamps SendBox textarea auto-grow height between single-line `30px` and max `120px`. */
export function clampSendBoxHeight(scrollHeight: number): number {
  if (!Number.isFinite(scrollHeight) || scrollHeight <= 0) {
    return MIN_SENDBOX_HEIGHT
  }
  return Math.min(Math.max(scrollHeight, MIN_SENDBOX_HEIGHT), MAX_SENDBOX_HEIGHT)
}
export const CTRL_DOUBLE_TAP_MS = MODIFIER_DOUBLE_TAP_MS
export const MAX_KEYBINDING_STEPS = 32
export const MIN_DELAY_MS = 10
export const MAX_DELAY_MS = 5000

export const SHORTCUT_ICON_OPTIONS: readonly HelmxIconName[] = [
  'zap',
  'terminal',
  'check',
  'play',
  'sparkles',
  'shield',
  'arrow-down',
  'corner-down-left',
  'corner-down-right',
  'key',
  'code',
]

function buildAllowedNamedKeys(): ReadonlySet<string> {
  const keys = new Set<string>([
    'Enter',
    'Escape',
    'Tab',
    'BTab',
    'BSpace',
    'Up',
    'Down',
    'Left',
    'Right',
    'Home',
    'End',
    'PageUp',
    'PageDown',
  ])
  for (let code = 97; code <= 122; code += 1) {
    const ch = String.fromCharCode(code)
    keys.add(`C-${ch}`)
    keys.add(`M-${ch}`)
  }
  for (let n = 1; n <= 12; n += 1) {
    keys.add(`F${n}`)
  }
  return keys
}

export const ALLOWED_NAMED_KEYS: ReadonlySet<string> = buildAllowedNamedKeys()

export function isAllowedNamedKey(key: string): boolean {
  return ALLOWED_NAMED_KEYS.has(key)
}

// ---------------------------------------------------------------------------
// Shared Preferences & Shortcut Contracts
// ---------------------------------------------------------------------------

export type TerminalKeybindingStepKind = 'key' | 'text' | 'delay' | 'raw'

export interface TerminalKeybindingStep {
  kind: TerminalKeybindingStepKind
  value: string
  delayMs?: number
}

export type TerminalShortcutStep = TerminalKeybindingStep

export type TerminalKeybindingTarget = 'terminal' | 'sendbox'

export interface TerminalKeybinding {
  id: string
  label: string
  icon?: string
  steps: TerminalKeybindingStep[]
  showInDesktop?: boolean
  presetIds?: string[]
  target?: TerminalKeybindingTarget
  builtin?: boolean
}

export type TerminalShortcutItem = TerminalKeybinding

export interface TerminalPreferencesDoc {
  keybindings: TerminalKeybinding[]
  mobileToolbarIds: string[]
  updatedAt: number
}

export type TerminalPreferences = TerminalPreferencesDoc

export type MobileBottomPanel = 'none' | 'sendbox' | 'virtual-keyboard' | 'shortcuts'
export type MobileDeckTab = 'shortcuts' | 'fn' | 'keyboard'

export type MacroEditorMode = 'command' | 'chord' | 'sequence'
export type MacroCommandDispatchMode = 'execute' | 'insert' | 'sendbox'

export interface MacroCommandDraft {
  text: string
  dispatch: MacroCommandDispatchMode
}

export interface MacroChordDraft {
  ctrl: boolean
  alt: boolean
  shift: boolean
  key: string
}

export interface InferredMacroDraft {
  mode: MacroEditorMode
  command: MacroCommandDraft
  chord: MacroChordDraft
  steps: TerminalKeybindingStep[]
}

export type MobileModifierName = 'ctrl' | 'alt' | 'shift'
export type MobileModifierMode = 'off' | 'once' | 'locked'
export type CtrlModifierMode = MobileModifierMode

export interface MobileModifierState {
  ctrl: MobileModifierMode
  alt: MobileModifierMode
  shift: MobileModifierMode
}

export const INITIAL_MOBILE_MODIFIERS: MobileModifierState = {
  ctrl: 'off',
  alt: 'off',
  shift: 'off',
}

export interface WorkspaceFileItem {
  path: string
  name: string
  dir: string
  icon: string
}

export interface XtermMobileLockTarget {
  textarea?: HTMLTextAreaElement | null
  blur?: () => void
}

export interface XtermSendBoxTarget extends XtermMobileLockTarget {
  paste?: (data: string) => void
  modes?: {
    bracketedPasteMode?: boolean
  }
}

// ---------------------------------------------------------------------------
// 3-Modifier State Machine (`Ctrl` + `Alt` + `Shift`) & VT/ANSI Encoder
// ---------------------------------------------------------------------------

const CSI_LETTER_SEQUENCE_PATTERN = /^\x1b\[([ABCDHF])$/
const SS3_FUNCTION_SEQUENCE_PATTERN = /^\x1bO([PQRS])$/
const TILDE_SEQUENCE_PATTERN = /^\x1b\[(\d+)~$/

/**
 * Advances a single modifier's 3-state machine:
 * - `off` -> `once`
 * - `once` -> `locked` (if double-tap within `350ms`) or `off`
 * - `locked` -> `off`
 */
export function advanceMobileModifierMode(
  current: MobileModifierMode,
  isDoubleTap: boolean,
): MobileModifierMode {
  if (current === 'off') return 'once'
  if (current === 'once') return isDoubleTap ? 'locked' : 'off'
  return 'off'
}

export function hasActiveMobileModifier(modifiers: MobileModifierState): boolean {
  return modifiers.ctrl !== 'off' || modifiers.alt !== 'off' || modifiers.shift !== 'off'
}

export function hasLockedMobileModifier(modifiers: MobileModifierState): boolean {
  return modifiers.ctrl === 'locked' || modifiers.alt === 'locked' || modifiers.shift === 'locked'
}

/**
 * Clears one-shot (`once`) modifiers while preserving `locked` and `off` states.
 * Returns the original object reference when nothing changes.
 */
export function consumeOneShotModifiers(modifiers: MobileModifierState): MobileModifierState {
  if (modifiers.ctrl !== 'once' && modifiers.alt !== 'once' && modifiers.shift !== 'once') {
    return modifiers
  }
  return {
    ctrl: modifiers.ctrl === 'once' ? 'off' : modifiers.ctrl,
    alt: modifiers.alt === 'once' ? 'off' : modifiers.alt,
    shift: modifiers.shift === 'once' ? 'off' : modifiers.shift,
  }
}

export function formatActiveModifiersLabel(modifiers: MobileModifierState): string {
  const parts: string[] = []
  if (modifiers.ctrl !== 'off') parts.push('CTRL')
  if (modifiers.alt !== 'off') parts.push('ALT')
  if (modifiers.shift !== 'off') parts.push('SHIFT')
  return parts.join('+')
}

function computeModifierParam(ctrl: boolean, alt: boolean, shift: boolean): number {
  let mod = 1
  if (shift) mod += 1
  if (alt) mod += 2
  if (ctrl) mod += 4
  return mod
}

/**
 * Applies active mobile modifiers (`ctrl` / `alt` / `shift`) to a raw key or escape
 * sequence using standard xterm / VT / CSI-u encoding.
 */
export function applyMobileModifiersToInput(
  raw: string,
  modifiers: MobileModifierState,
): string {
  if (raw === '' || !hasActiveMobileModifier(modifiers)) {
    return raw
  }

  const ctrl = modifiers.ctrl !== 'off'
  const alt = modifiers.alt !== 'off'
  const shift = modifiers.shift !== 'off'
  const mod = computeModifierParam(ctrl, alt, shift)

  if (raw === '\t') {
    if (ctrl) return `\x1b[9;${mod}u`
    if (shift) return alt ? '\x1b\x1b[Z' : '\x1b[Z'
    if (alt) return '\x1b\t'
    return '\t'
  }

  if (raw === '\x1b') {
    return mod > 1 ? `\x1b[27;${mod}u` : '\x1b'
  }

  if (raw === '\r' || raw === '\n') {
    if (shift || (ctrl && alt)) return `\x1b[13;${mod}u`
    if (ctrl) return '\n'
    if (alt) return '\x1b\r'
    return '\r'
  }

  if (raw === '\x7f' || raw === '\x08') {
    if (shift || (ctrl && alt)) return `\x1b[127;${mod}u`
    if (alt) return '\x1b\x7f'
    if (ctrl) return '\x08'
    return '\x7f'
  }

  if (raw === ' ') {
    if (shift) return `\x1b[32;${mod}u`
    const ch = ctrl ? '\x00' : ' '
    return alt ? `\x1b${ch}` : ch
  }

  if (raw === '\x1b[3~') {
    if (alt && !ctrl && !shift) return '\x1b\x1b[3~'
    return mod > 1 ? `\x1b[3;${mod}~` : '\x1b[3~'
  }

  const csiLetterMatch = raw.match(CSI_LETTER_SEQUENCE_PATTERN)
  if (csiLetterMatch) {
    return mod > 1 ? `\x1b[1;${mod}${csiLetterMatch[1]!}` : raw
  }

  const ss3Match = raw.match(SS3_FUNCTION_SEQUENCE_PATTERN)
  if (ss3Match) {
    return mod > 1 ? `\x1b[1;${mod}${ss3Match[1]!}` : raw
  }

  const tildeMatch = raw.match(TILDE_SEQUENCE_PATTERN)
  if (tildeMatch) {
    return mod > 1 ? `\x1b[${tildeMatch[1]!};${mod}~` : raw
  }

  if (raw.length === 1) {
    if (ctrl) {
      if (shift) {
        const lowerCode = raw.toLowerCase().charCodeAt(0)
        if (lowerCode >= 33 && lowerCode <= 126) {
          return `\x1b[${lowerCode};${mod}u`
        }
        return alt ? `\x1b${raw}` : raw
      }

      const upperCode = raw.toUpperCase().charCodeAt(0)
      if (upperCode >= 64 && upperCode <= 95) {
        const c0 = String.fromCharCode(upperCode - 64)
        return alt ? `\x1b${c0}` : c0
      }

      const code = raw.charCodeAt(0)
      if (code >= 33 && code <= 126) {
        return `\x1b[${code};${mod}u`
      }
      return alt ? `\x1b${raw}` : raw
    }

    const ch = shift ? raw.toUpperCase() : raw
    return alt ? `\x1b${ch}` : ch
  }

  return alt ? `\x1b${raw}` : raw
}

/**
 * Extracts a single-key diff between previous and next SendBox draft strings
 * as a fallback when mobile soft keyboards bypass `keydown` / `beforeinput`.
 */
export function extractSendBoxModifiedInput(prevText: string, nextText: string): string | null {
  if (nextText === prevText) return null

  if (nextText.length === prevText.length + 1) {
    let prefix = 0
    while (prefix < prevText.length && prevText[prefix] === nextText[prefix]) {
      prefix += 1
    }
    if (prevText.slice(prefix) !== nextText.slice(prefix + 1)) {
      return null
    }
    const inserted = nextText[prefix]!
    return inserted === '\n' ? '\r' : inserted
  }

  if (nextText.length === prevText.length - 1) {
    let prefix = 0
    while (prefix < nextText.length && prevText[prefix] === nextText[prefix]) {
      prefix += 1
    }
    if (prevText.slice(prefix + 1) !== nextText.slice(prefix)) {
      return null
    }
    return '\x7f'
  }

  return null
}

// ---------------------------------------------------------------------------
// Built-in Agent Macros & Mobile Toolbar Catalog
// ---------------------------------------------------------------------------

export const DEFAULT_AGENT_KEYBINDINGS: readonly TerminalKeybinding[] = [
  {
    id: 'kb-shift-tab',
    label: 'Shift+Tab',
    icon: 'zap',
    steps: [{ kind: 'key', value: 'BTab' }],
    showInDesktop: true,
    builtin: true,
  },
  {
    id: 'kb-yes-enter',
    label: 'y+↵',
    icon: 'check',
    steps: [
      { kind: 'text', value: 'y' },
      { kind: 'delay', value: '40', delayMs: 40 },
      { kind: 'key', value: 'Enter' },
    ],
    showInDesktop: true,
    builtin: true,
  },
  {
    id: 'kb-down-enter',
    label: '↓+↵',
    icon: 'arrow-down',
    steps: [
      { kind: 'key', value: 'Down' },
      { kind: 'delay', value: '40', delayMs: 40 },
      { kind: 'key', value: 'Enter' },
    ],
    showInDesktop: true,
    builtin: true,
  },
  {
    id: 'kb-esc',
    label: 'Esc',
    icon: 'shield',
    steps: [{ kind: 'key', value: 'Escape' }],
    showInDesktop: true,
    builtin: true,
  },
  {
    id: 'kb-compact',
    label: '/compact',
    icon: 'sparkles',
    steps: [
      { kind: 'text', value: '/compact' },
      { kind: 'delay', value: '40', delayMs: 40 },
      { kind: 'key', value: 'Enter' },
    ],
    showInDesktop: true,
    builtin: true,
  },
  {
    id: 'kb-enter',
    label: 'Enter',
    icon: 'corner-down-left',
    steps: [{ kind: 'key', value: 'Enter' }],
    showInDesktop: false,
    builtin: true,
  },
]

export const DEFAULT_SHORTCUTS: readonly TerminalShortcutItem[] = DEFAULT_AGENT_KEYBINDINGS

export type BuiltinMobileToolbarSpecialAction = 'sendbox' | 'keyboard' | 'shortcuts' | 'select'
export type MobileToolbarDisplayMode = 'icon' | 'text'

export interface BuiltinMobileToolbarItem {
  id: string
  label: string
  sequence: string
  category: 'tool' | 'modifier' | 'key'
  modifier?: MobileModifierName
  specialAction?: BuiltinMobileToolbarSpecialAction
  direct?: boolean
  repeatable?: boolean
  danger?: boolean
  icon?: HelmxIconName
  displayMode?: MobileToolbarDisplayMode
}

export const BUILTIN_MOBILE_TOOLBAR_ITEMS: readonly BuiltinMobileToolbarItem[] = [
  // Special tools
  {
    id: 'sendbox',
    label: 'Quick Input',
    sequence: '',
    category: 'tool',
    specialAction: 'sendbox',
    icon: 'message-square',
  },
  {
    id: 'keyboard',
    label: 'Keyboard',
    sequence: '',
    category: 'tool',
    specialAction: 'keyboard',
    icon: 'keyboard',
  },
  {
    id: 'shortcuts',
    label: 'Shortcuts',
    sequence: '',
    category: 'tool',
    specialAction: 'shortcuts',
    icon: 'zap',
  },
  {
    id: 'select',
    label: 'Select',
    sequence: '',
    category: 'tool',
    specialAction: 'select',
    icon: 'copy',
  },

  // 3-state modifiers
  { id: 'ctrl', label: 'Ctrl', sequence: '', category: 'modifier', modifier: 'ctrl' },
  { id: 'alt', label: 'Alt', sequence: '', category: 'modifier', modifier: 'alt' },
  { id: 'shift', label: 'Shift', sequence: '', category: 'modifier', modifier: 'shift' },

  // Core terminal keys
  { id: 'esc', label: 'Esc', sequence: '\x1b', category: 'key' },
  { id: 'tab', label: 'Tab', sequence: '\t', category: 'key' },
  { id: 'shift-tab', label: 'S-Tab', sequence: '\x1b[Z', category: 'key', direct: true },
  { id: 'ctrl-c', label: '^C', sequence: '\x03', category: 'key', direct: true },
  { id: 'ctrl-d', label: '^D', sequence: '\x04', category: 'key', direct: true },
  { id: 'ctrl-l', label: '^L', sequence: '\x0c', category: 'key', direct: true },
  {
    id: 'arrow-left',
    label: '←',
    sequence: '\x1b[D',
    category: 'key',
    repeatable: true,
    icon: 'arrow-left',
    displayMode: 'icon',
  },
  {
    id: 'arrow-down',
    label: '↓',
    sequence: '\x1b[B',
    category: 'key',
    repeatable: true,
    icon: 'arrow-down',
    displayMode: 'icon',
  },
  {
    id: 'arrow-up',
    label: '↑',
    sequence: '\x1b[A',
    category: 'key',
    repeatable: true,
    icon: 'arrow-up',
    displayMode: 'icon',
  },
  {
    id: 'arrow-right',
    label: '→',
    sequence: '\x1b[C',
    category: 'key',
    repeatable: true,
    icon: 'arrow-right',
    displayMode: 'icon',
  },
  {
    id: 'enter',
    label: '↵',
    sequence: '\r',
    category: 'key',
    icon: 'corner-down-left',
    displayMode: 'icon',
  },
  {
    id: 'backspace',
    label: 'BS',
    sequence: '\x7f',
    category: 'key',
    repeatable: true,
    icon: 'delete',
    displayMode: 'icon',
  },
  { id: 'space', label: 'Spc', sequence: ' ', category: 'key' },
  { id: 'slash', label: '/', sequence: '/', category: 'key' },
  { id: 'pipe', label: '|', sequence: '|', category: 'key' },
  { id: 'tilde', label: '~', sequence: '~', category: 'key' },
  { id: 'minus', label: '-', sequence: '-', category: 'key' },
]

export const DEFAULT_MOBILE_TOOLBAR_IDS: readonly string[] = Object.freeze([
  'shortcuts',
  'sendbox',
  'esc',
  'tab',
  'ctrl',
  'alt',
  'shift',
  'arrow-left',
  'arrow-down',
  'arrow-up',
  'arrow-right',
  'enter',
  'shift-tab',
  'ctrl-c',
])

export interface MobileDeckKeySpec {
  id: string
  label: string
  sequence: string
  direct?: boolean
}

export const MOBILE_DECK_CONTROL_KEYS: readonly MobileDeckKeySpec[] = Object.freeze([
  { id: 'ctrl-c', label: '^C', sequence: '\x03', direct: true },
  { id: 'ctrl-d', label: '^D', sequence: '\x04', direct: true },
  { id: 'ctrl-z', label: '^Z', sequence: '\x1a', direct: true },
  { id: 'ctrl-r', label: '^R', sequence: '\x12', direct: true },
  { id: 'ctrl-l', label: '^L', sequence: '\x0c', direct: true },
  { id: 'shift-tab', label: 'S-Tab', sequence: '\x1b[Z', direct: true },
])

export const MOBILE_DECK_NAV_KEYS: readonly MobileDeckKeySpec[] = Object.freeze([
  { id: 'home', label: 'Home', sequence: '\x1b[H' },
  { id: 'end', label: 'End', sequence: '\x1b[F' },
  { id: 'pgup', label: 'PgUp', sequence: '\x1b[5~' },
  { id: 'pgdn', label: 'PgDn', sequence: '\x1b[6~' },
  { id: 'ins', label: 'Ins', sequence: '\x1b[2~' },
  { id: 'del', label: 'Del', sequence: '\x1b[3~' },
])

export const MOBILE_DECK_FN_KEYS: readonly MobileDeckKeySpec[] = Object.freeze([
  { id: 'f1', label: 'F1', sequence: '\x1bOP' },
  { id: 'f2', label: 'F2', sequence: '\x1bOQ' },
  { id: 'f3', label: 'F3', sequence: '\x1bOR' },
  { id: 'f4', label: 'F4', sequence: '\x1bOS' },
  { id: 'f5', label: 'F5', sequence: '\x1b[15~' },
  { id: 'f6', label: 'F6', sequence: '\x1b[17~' },
  { id: 'f7', label: 'F7', sequence: '\x1b[18~' },
  { id: 'f8', label: 'F8', sequence: '\x1b[19~' },
  { id: 'f9', label: 'F9', sequence: '\x1b[20~' },
  { id: 'f10', label: 'F10', sequence: '\x1b[21~' },
  { id: 'f11', label: 'F11', sequence: '\x1b[23~' },
  { id: 'f12', label: 'F12', sequence: '\x1b[24~' },
])

export const MOBILE_DECK_SYMBOL_KEYS: readonly MobileDeckKeySpec[] = Object.freeze([
  { id: 'sym-pipe', label: '|', sequence: '|' },
  { id: 'sym-tilde', label: '~', sequence: '~' },
  { id: 'sym-slash', label: '/', sequence: '/' },
  { id: 'sym-minus', label: '-', sequence: '-' },
  { id: 'sym-under', label: '_', sequence: '_' },
  { id: 'sym-bslash', label: '\\', sequence: '\\' },
  { id: 'sym-tick', label: '`', sequence: '`' },
  { id: 'sym-dollar', label: '$', sequence: '$' },
  { id: 'sym-star', label: '*', sequence: '*' },
  { id: 'sym-amp', label: '&', sequence: '&' },
  { id: 'sym-lbrack', label: '[', sequence: '[' },
  { id: 'sym-rbrack', label: ']', sequence: ']' },
])

export const CHORD_BASE_KEY_OPTIONS: readonly { key: string; label: string; sequence: string }[] =
  Object.freeze([
    { key: 'Tab', label: 'Tab', sequence: '\t' },
    { key: 'Escape', label: 'Esc', sequence: '\x1b' },
    { key: 'Enter', label: 'Enter', sequence: '\r' },
    { key: 'BSpace', label: 'BS', sequence: '\x7f' },
    { key: 'Space', label: 'Space', sequence: ' ' },
    { key: 'Up', label: '↑', sequence: '\x1b[A' },
    { key: 'Down', label: '↓', sequence: '\x1b[B' },
    { key: 'Left', label: '←', sequence: '\x1b[D' },
    { key: 'Right', label: '→', sequence: '\x1b[C' },
    { key: 'Home', label: 'Home', sequence: '\x1b[H' },
    { key: 'End', label: 'End', sequence: '\x1b[F' },
    { key: 'PageUp', label: 'PgUp', sequence: '\x1b[5~' },
    { key: 'PageDown', label: 'PgDn', sequence: '\x1b[6~' },
    { key: 'F1', label: 'F1', sequence: '\x1bOP' },
    { key: 'F2', label: 'F2', sequence: '\x1bOQ' },
    { key: 'F3', label: 'F3', sequence: '\x1bOR' },
    { key: 'F4', label: 'F4', sequence: '\x1bOS' },
    { key: 'F5', label: 'F5', sequence: '\x1b[15~' },
    { key: 'F6', label: 'F6', sequence: '\x1b[17~' },
    { key: 'F7', label: 'F7', sequence: '\x1b[18~' },
    { key: 'F8', label: 'F8', sequence: '\x1b[19~' },
    { key: 'F9', label: 'F9', sequence: '\x1b[20~' },
    { key: 'F10', label: 'F10', sequence: '\x1b[21~' },
    { key: 'F11', label: 'F11', sequence: '\x1b[23~' },
    { key: 'F12', label: 'F12', sequence: '\x1b[24~' },
  ])

const CHORD_BASE_BY_KEY = new Map(CHORD_BASE_KEY_OPTIONS.map((opt) => [opt.key, opt]))

const TOOLBAR_ITEM_HUMAN_LABELS: Readonly<Record<string, LocalizedText>> = {
  sendbox: { en: 'Quick Input', 'zh-CN': '快捷输入' },
  keyboard: { en: 'Raw Keyboard', 'zh-CN': '裸键键盘' },
  shortcuts: { en: 'Deck (Macros & Fn)', 'zh-CN': '快捷宏与扩展键' },
  select: { en: 'Select Text', 'zh-CN': '自由选区' },
  ctrl: { en: 'Ctrl', 'zh-CN': 'Ctrl' },
  alt: { en: 'Alt', 'zh-CN': 'Alt' },
  shift: { en: 'Shift', 'zh-CN': 'Shift' },
  esc: { en: 'Esc', 'zh-CN': 'Esc' },
  tab: { en: 'Tab', 'zh-CN': 'Tab' },
  'shift-tab': { en: 'Shift+Tab', 'zh-CN': 'Shift+Tab' },
  'ctrl-c': { en: 'Ctrl+C', 'zh-CN': 'Ctrl+C' },
  'ctrl-d': { en: 'Ctrl+D', 'zh-CN': 'Ctrl+D' },
  'ctrl-l': { en: 'Ctrl+L', 'zh-CN': 'Ctrl+L' },
  'arrow-left': { en: 'Left Arrow', 'zh-CN': '左方向键' },
  'arrow-down': { en: 'Down Arrow', 'zh-CN': '下方向键' },
  'arrow-up': { en: 'Up Arrow', 'zh-CN': '上方向键' },
  'arrow-right': { en: 'Right Arrow', 'zh-CN': '右方向键' },
  enter: { en: 'Enter', 'zh-CN': '回车' },
  backspace: { en: 'Backspace', 'zh-CN': '退格' },
  space: { en: 'Space', 'zh-CN': '空格' },
  slash: { en: 'Slash (/)', 'zh-CN': '斜杠 (/)' },
  pipe: { en: 'Pipe (|)', 'zh-CN': '管道符 (|)' },
  tilde: { en: 'Tilde (~)', 'zh-CN': '波浪号 (~)' },
  minus: { en: 'Dash (-)', 'zh-CN': '连字符 (-)' },
}

/** Returns a localized end-user label for a built-in toolbar ID (never leaks raw IDs like `arrow-up`). */
export function getToolbarItemLocalizedLabel(
  id: string,
  resolved: ResolvedMobileToolbarItem | null,
  translate: (text: LocalizedText) => string,
): string {
  if (resolved?.kind === 'keybinding') {
    return resolved.label
  }
  const normalizedId = resolved?.id ?? id
  const copy = TOOLBAR_ITEM_HUMAN_LABELS[normalizedId]
  if (copy) return translate(copy)
  return resolved?.label ?? id
}

export interface ResolvedMobileToolbarItem {
  id: string
  kind: 'builtin' | 'keybinding'
  label: string
  sequence?: string
  modifier?: MobileModifierName
  specialAction?: BuiltinMobileToolbarSpecialAction
  icon?: HelmxIconName
  displayMode?: MobileToolbarDisplayMode
  direct?: boolean
  repeatable?: boolean
  danger?: boolean
  keybinding?: TerminalKeybinding
}

const BUILTIN_TOOLBAR_BY_ID = new Map<string, BuiltinMobileToolbarItem>(
  BUILTIN_MOBILE_TOOLBAR_ITEMS.map((item) => [item.id, item]),
)

const TOOLBAR_ID_ALIASES: Readonly<Record<string, string>> = {
  up: 'arrow-up',
  down: 'arrow-down',
  left: 'arrow-left',
  right: 'arrow-right',
  'virtual-keyboard': 'keyboard',
  keybindings: 'shortcuts',
}

export function resolveMobileToolbarItem(
  id: string,
  keybindings: readonly TerminalKeybinding[],
): ResolvedMobileToolbarItem | null {
  if (id.startsWith('kb:')) {
    const kbId = id.slice(3)
    const kb = keybindings.find((entry) => entry.id === kbId)
    if (!kb) return null
    return {
      id,
      kind: 'keybinding',
      label: kb.label,
      ...(kb.icon ? { icon: kb.icon as HelmxIconName } : {}),
      keybinding: kb,
    }
  }
  const stripped = id.startsWith('builtin:') ? id.slice('builtin:'.length) : id
  const normalizedId = TOOLBAR_ID_ALIASES[stripped] ?? stripped
  const builtin = BUILTIN_TOOLBAR_BY_ID.get(normalizedId)
  if (!builtin) return null
  return {
    id: builtin.id,
    kind: 'builtin',
    label: builtin.label,
    sequence: builtin.sequence,
    ...(builtin.modifier !== undefined ? { modifier: builtin.modifier } : {}),
    ...(builtin.specialAction !== undefined ? { specialAction: builtin.specialAction } : {}),
    ...(builtin.icon !== undefined ? { icon: builtin.icon } : {}),
    ...(builtin.displayMode !== undefined ? { displayMode: builtin.displayMode } : {}),
    ...(builtin.direct === true ? { direct: true } : {}),
    ...(builtin.repeatable === true ? { repeatable: true } : {}),
    ...(builtin.danger === true ? { danger: true } : {}),
  }
}

// ---------------------------------------------------------------------------
// Defensive Preferences & Persisted State Parsers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function clampDelayMs(raw: unknown): number {
  const num = typeof raw === 'number' ? raw : Number(raw)
  if (!Number.isFinite(num)) return 100
  return Math.max(MIN_DELAY_MS, Math.min(MAX_DELAY_MS, Math.round(num)))
}

export function getStepDelayMs(step: TerminalKeybindingStep): number {
  if (step.delayMs !== undefined && Number.isFinite(step.delayMs)) {
    return clampDelayMs(step.delayMs)
  }
  return clampDelayMs(step.value)
}

function parseKeybindingStep(raw: unknown): TerminalKeybindingStep | null {
  if (!isRecord(raw)) return null
  const kind = raw['kind']
  if (kind !== 'key' && kind !== 'text' && kind !== 'delay' && kind !== 'raw') {
    return null
  }
  const rawValue = typeof raw['value'] === 'string' ? raw['value'] : ''
  if (kind === 'delay') {
    const ms = clampDelayMs(raw['delayMs'] !== undefined ? raw['delayMs'] : rawValue)
    return { kind: 'delay', value: String(ms), delayMs: ms }
  }
  if (kind === 'key') {
    const trimmed = rawValue.trim()
    if (!isAllowedNamedKey(trimmed)) return null
    return { kind: 'key', value: trimmed }
  }
  if (rawValue === '') return null
  return { kind, value: rawValue.slice(0, 512) }
}

function cloneDefaultKeybindings(): TerminalKeybinding[] {
  return DEFAULT_AGENT_KEYBINDINGS.map((kb) => ({
    ...kb,
    steps: kb.steps.map((s) => ({ ...s })),
  }))
}

export function parsePreferencesDoc(raw: unknown): TerminalPreferencesDoc {
  if (!isRecord(raw)) {
    return {
      keybindings: cloneDefaultKeybindings(),
      mobileToolbarIds: [...DEFAULT_MOBILE_TOOLBAR_IDS],
      updatedAt: 0,
    }
  }

  let keybindings: TerminalKeybinding[]
  if (Array.isArray(raw['keybindings'])) {
    const parsed: TerminalKeybinding[] = []
    const seenIds = new Set<string>()
    for (const item of raw['keybindings']) {
      if (!isRecord(item)) continue
      const id = typeof item['id'] === 'string' ? item['id'].trim() : ''
      const label = typeof item['label'] === 'string' ? item['label'].trim() : ''
      if (id === '' || label === '' || seenIds.has(id)) continue
      if (!Array.isArray(item['steps'])) continue
      const steps: TerminalKeybindingStep[] = []
      for (const s of item['steps']) {
        if (steps.length >= MAX_KEYBINDING_STEPS) break
        const parsedStep = parseKeybindingStep(s)
        if (parsedStep) steps.push(parsedStep)
      }
      if (steps.length === 0) continue
      const icon =
        typeof item['icon'] === 'string' && /^[a-z0-9][a-z0-9-]{0,31}$/.test(item['icon'].trim())
          ? item['icon'].trim()
          : undefined
      let presetIds: string[] | undefined
      if (Array.isArray(item['presetIds'])) {
        const cleanedPresets: string[] = []
        for (const pid of item['presetIds']) {
          if (typeof pid === 'string' && pid.trim() !== '' && !cleanedPresets.includes(pid.trim())) {
            cleanedPresets.push(pid.trim())
            if (cleanedPresets.length >= 16) break
          }
        }
        if (cleanedPresets.length > 0) presetIds = cleanedPresets
      }
      const target: TerminalKeybindingTarget | undefined =
        item['target'] === 'sendbox' || item['target'] === 'terminal' ? item['target'] : undefined
      seenIds.add(id)
      parsed.push({
        id,
        label: label.slice(0, 48),
        ...(icon !== undefined ? { icon } : {}),
        steps,
        showInDesktop: item['showInDesktop'] !== false,
        ...(presetIds !== undefined ? { presetIds } : {}),
        ...(target !== undefined ? { target } : {}),
        ...(item['builtin'] === true ? { builtin: true } : {}),
      })
    }
    keybindings = parsed
  } else {
    keybindings = cloneDefaultKeybindings()
  }

  let mobileToolbarIds: string[]
  if (Array.isArray(raw['mobileToolbarIds'])) {
    const seen = new Set<string>()
    const out: string[] = []
    for (const entry of raw['mobileToolbarIds']) {
      if (typeof entry !== 'string') continue
      const trimmed = entry.trim()
      if (trimmed === '' || seen.has(trimmed)) continue
      seen.add(trimmed)
      out.push(trimmed)
    }
    mobileToolbarIds = out
  } else {
    mobileToolbarIds = [...DEFAULT_MOBILE_TOOLBAR_IDS]
  }

  const updatedAt =
    typeof raw['updatedAt'] === 'number' && Number.isFinite(raw['updatedAt'])
      ? raw['updatedAt']
      : 0

  return {
    keybindings,
    mobileToolbarIds,
    updatedAt,
  }
}

export function parseMobileBottomPanel(raw: unknown): MobileBottomPanel | undefined {
  if (raw === 'none' || raw === 'sendbox' || raw === 'virtual-keyboard' || raw === 'shortcuts') {
    return raw
  }
  return undefined
}

export function parseMobileDeckTab(raw: unknown): MobileDeckTab | undefined {
  if (raw === 'shortcuts' || raw === 'fn' || raw === 'keyboard') {
    return raw
  }
  return undefined
}

/** Encodes a raw byte sequence into a safe printable escape literal accepted by `kind: 'raw'`. */
export function encodeRawEscapeLiteral(sequence: string): string {
  let out = ''
  for (let i = 0; i < sequence.length; i += 1) {
    const code = sequence.charCodeAt(i)
    if (code === 0x1b) {
      out += '\\e'
    } else if (code === 0x0d) {
      out += '\\r'
    } else if (code === 0x0a) {
      out += '\\n'
    } else if (code === 0x09) {
      out += '\\t'
    } else if (code < 0x20 || code === 0x7f) {
      out += `\\x${code.toString(16).padStart(2, '0')}`
    } else if (sequence[i] === '\\') {
      out += '\\\\'
    } else {
      out += sequence[i]!
    }
  }
  return out
}

/** Builds backend-valid steps + target from the Command/Text mode draft. */
export function buildMacroStepsFromCommand(draft: MacroCommandDraft): {
  steps: TerminalKeybindingStep[]
  target: TerminalKeybindingTarget
} {
  if (draft.text === '') {
    return { steps: [], target: draft.dispatch === 'sendbox' ? 'sendbox' : 'terminal' }
  }
  if (draft.dispatch === 'sendbox') {
    return {
      steps: [{ kind: 'text', value: draft.text }],
      target: 'sendbox',
    }
  }
  if (draft.dispatch === 'insert') {
    return {
      steps: [{ kind: 'text', value: draft.text }],
      target: 'terminal',
    }
  }
  return {
    steps: [
      { kind: 'text', value: draft.text },
      { kind: 'delay', value: String(DEFAULT_SHORTCUT_STEP_DELAY_MS), delayMs: DEFAULT_SHORTCUT_STEP_DELAY_MS },
      { kind: 'key', value: 'Enter' },
    ],
    target: 'terminal',
  }
}

/**
 * Builds a single backend-valid step from a Chord draft.
 * Uses canonical named keys (`ALLOWED_NAMED_KEYS`) whenever representable, and falls back
 * cleanly to CSI-u / VT `raw` escape sequences for multi-modifier chords (e.g. `Ctrl+Alt+A`,
 * `Shift+Enter`, `Ctrl+Up`) so `preferences_save` always passes validation.
 */
export function buildMacroStepsFromChord(draft: MacroChordDraft): TerminalKeybindingStep[] {
  const baseKey = draft.key.trim()
  if (baseKey === '') return []
  const { ctrl, alt, shift } = draft

  if (baseKey === 'Tab' && shift && !ctrl && !alt) {
    return [{ kind: 'key', value: 'BTab' }]
  }

  if (baseKey.length === 1 && /^[a-zA-Z]$/.test(baseKey)) {
    const lower = baseKey.toLowerCase()
    if (ctrl && !alt && !shift) {
      return [{ kind: 'key', value: `C-${lower}` }]
    }
    if (alt && !ctrl && !shift) {
      return [{ kind: 'key', value: `M-${lower}` }]
    }
    if (!ctrl && !alt) {
      return [{ kind: 'text', value: shift ? lower.toUpperCase() : lower }]
    }
    const seq = applyMobileModifiersToInput(lower, {
      ctrl: ctrl ? 'once' : 'off',
      alt: alt ? 'once' : 'off',
      shift: shift ? 'once' : 'off',
    })
    return [{ kind: 'raw', value: encodeRawEscapeLiteral(seq) }]
  }

  if (!ctrl && !alt && !shift && isAllowedNamedKey(baseKey)) {
    return [{ kind: 'key', value: baseKey }]
  }

  const baseOpt = CHORD_BASE_BY_KEY.get(baseKey)
  const rawBase = baseOpt ? baseOpt.sequence : baseKey.length === 1 ? baseKey : ''
  if (rawBase === '') return []

  const encoded = applyMobileModifiersToInput(rawBase, {
    ctrl: ctrl ? 'once' : 'off',
    alt: alt ? 'once' : 'off',
    shift: shift ? 'once' : 'off',
  })
  if (encoded === rawBase && !ctrl && !alt && !shift) {
    return [{ kind: 'text', value: rawBase }]
  }
  return [{ kind: 'raw', value: encodeRawEscapeLiteral(encoded) }]
}

/** Formats a human-readable label for a chord draft (e.g. `Ctrl+Alt+C`, `Shift+Tab`, `Esc`). */
export function formatMacroChordLabel(draft: MacroChordDraft): string {
  const baseKey = draft.key.trim()
  if (baseKey === '') return ''
  const parts: string[] = []
  if (draft.ctrl) parts.push('Ctrl')
  if (draft.alt) parts.push('Alt')
  if (draft.shift) parts.push('Shift')
  const baseOpt = CHORD_BASE_BY_KEY.get(baseKey)
  const keyText = baseOpt
    ? baseOpt.label
    : baseKey.length === 1
      ? baseKey.toUpperCase()
      : baseKey
  parts.push(keyText)
  return parts.join('+')
}

/** Suggests a clean default macro label from the current editor mode draft. */
export function suggestMacroLabel(
  mode: MacroEditorMode,
  command: MacroCommandDraft,
  chord: MacroChordDraft,
  steps: readonly TerminalKeybindingStep[],
): string {
  if (mode === 'command') {
    const firstLine = command.text.split('\n')[0]?.trim() ?? ''
    if (firstLine === '') return ''
    return firstLine.slice(0, 28)
  }
  if (mode === 'chord') {
    return formatMacroChordLabel(chord)
  }
  return formatKeybindingStepsSummary(steps).slice(0, 28)
}

/** Classifies an existing macro losslessly into the most natural Intent-First editor mode. */
export function inferMacroEditorDraft(
  binding: Pick<TerminalKeybinding, 'steps' | 'target'>,
): InferredMacroDraft {
  const clonedSteps = binding.steps.map((s) => ({ ...s }))
  const emptyCommand: MacroCommandDraft = { text: '', dispatch: 'execute' }
  const emptyChord: MacroChordDraft = { ctrl: false, alt: false, shift: false, key: '' }

  if (binding.target === 'sendbox') {
    return {
      mode: 'command',
      command: { text: extractKeybindingSendBoxText(binding as TerminalKeybinding), dispatch: 'sendbox' },
      chord: emptyChord,
      steps: clonedSteps,
    }
  }

  if (clonedSteps.length === 1) {
    const only = clonedSteps[0]!
    if (only.kind === 'text') {
      return {
        mode: 'command',
        command: { text: only.value, dispatch: 'insert' },
        chord: emptyChord,
        steps: clonedSteps,
      }
    }
    if (only.kind === 'key') {
      if (only.value === 'BTab') {
        return {
          mode: 'chord',
          command: emptyCommand,
          chord: { ctrl: false, alt: false, shift: true, key: 'Tab' },
          steps: clonedSteps,
        }
      }
      if (only.value.startsWith('C-') && only.value.length === 3) {
        return {
          mode: 'chord',
          command: emptyCommand,
          chord: { ctrl: true, alt: false, shift: false, key: only.value.charAt(2) },
          steps: clonedSteps,
        }
      }
      if (only.value.startsWith('M-') && only.value.length === 3) {
        return {
          mode: 'chord',
          command: emptyCommand,
          chord: { ctrl: false, alt: true, shift: false, key: only.value.charAt(2) },
          steps: clonedSteps,
        }
      }
      return {
        mode: 'chord',
        command: emptyCommand,
        chord: { ctrl: false, alt: false, shift: false, key: only.value },
        steps: clonedSteps,
      }
    }
  }

  if (
    clonedSteps.length === 2 &&
    clonedSteps[0]!.kind === 'text' &&
    clonedSteps[1]!.kind === 'key' &&
    clonedSteps[1]!.value === 'Enter'
  ) {
    return {
      mode: 'command',
      command: { text: clonedSteps[0]!.value, dispatch: 'execute' },
      chord: emptyChord,
      steps: clonedSteps,
    }
  }

  if (
    clonedSteps.length === 3 &&
    clonedSteps[0]!.kind === 'text' &&
    clonedSteps[1]!.kind === 'delay' &&
    clonedSteps[2]!.kind === 'key' &&
    clonedSteps[2]!.value === 'Enter'
  ) {
    return {
      mode: 'command',
      command: { text: clonedSteps[0]!.value, dispatch: 'execute' },
      chord: emptyChord,
      steps: clonedSteps,
    }
  }

  return {
    mode: 'sequence',
    command: emptyCommand,
    chord: emptyChord,
    steps: clonedSteps,
  }
}

export function parseDesktopShortcutPinned(raw: unknown): boolean | undefined {
  return typeof raw === 'boolean' ? raw : undefined
}

const MAX_SENDBOX_HISTORY = 30

export function parsePersistedSendBoxHistory(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: string[] = []
  for (const item of raw) {
    if (typeof item === 'string' && item.trim() !== '') {
      out.push(item)
      if (out.length >= MAX_SENDBOX_HISTORY) break
    }
  }
  return out
}

export function pushSendBoxHistory(prev: readonly string[], entry: string): string[] {
  const cleaned = entry.trim()
  if (cleaned === '') return [...prev]
  const deduped = prev.filter((item) => item !== entry)
  return [...deduped, entry].slice(-MAX_SENDBOX_HISTORY)
}

/** Extracts editable text payload from a macro targeting SendBox. */
export function extractKeybindingSendBoxText(binding: TerminalKeybinding): string {
  const parts: string[] = []
  for (const step of binding.steps) {
    if (step.kind === 'text' || step.kind === 'raw') {
      if (step.value !== '') parts.push(step.value)
    }
  }
  return parts.join('')
}

/** Partitions keybindings into active-preset recommended vs other presets while preserving order. */
export function partitionKeybindingsByPreset(
  bindings: readonly TerminalKeybinding[],
  activePresetId?: string,
): {
  recommended: TerminalKeybinding[]
  others: TerminalKeybinding[]
  hasScoped: boolean
} {
  if (!activePresetId) {
    return { recommended: [...bindings], others: [], hasScoped: false }
  }
  const recommended: TerminalKeybinding[] = []
  const others: TerminalKeybinding[] = []
  let hasScoped = false
  for (const kb of bindings) {
    if (kb.presetIds && kb.presetIds.length > 0) {
      hasScoped = true
      if (kb.presetIds.includes(activePresetId)) {
        recommended.push(kb)
      } else {
        others.push(kb)
      }
    } else {
      recommended.push(kb)
    }
  }
  return { recommended, others, hasScoped }
}

export function parseWorkspaceFileList(raw: unknown): WorkspaceFileItem[] {
  if (!isRecord(raw) || !Array.isArray(raw['items'])) return []
  const out: WorkspaceFileItem[] = []
  for (const item of raw['items']) {
    if (!isRecord(item)) continue
    const path = typeof item['path'] === 'string' ? item['path'].trim() : ''
    if (path === '') continue
    const name =
      typeof item['name'] === 'string' && item['name'].trim() !== ''
        ? item['name'].trim()
        : path.split('/').at(-1) ?? path
    const dir = typeof item['dir'] === 'string' ? item['dir'] : ''
    const icon =
      typeof item['icon'] === 'string' && item['icon'].trim() !== ''
        ? item['icon'].trim()
        : 'file'
    out.push({ path, name, dir, icon })
  }
  return out
}

// ---------------------------------------------------------------------------
// Named Key -> ANSI Escape Sequence Encoder & Chord Recorder
// ---------------------------------------------------------------------------

const NAMED_KEY_ANSI_MAP: Readonly<Record<string, string>> = {
  Enter: '\r',
  Escape: '\x1b',
  Tab: '\t',
  BTab: '\x1b[Z',
  BSpace: '\x7f',
  Up: '\x1b[A',
  Down: '\x1b[B',
  Right: '\x1b[C',
  Left: '\x1b[D',
  Home: '\x1b[H',
  End: '\x1b[F',
  PageUp: '\x1b[5~',
  PageDown: '\x1b[6~',
  F1: '\x1bOP',
  F2: '\x1bOQ',
  F3: '\x1bOR',
  F4: '\x1bOS',
  F5: '\x1b[15~',
  F6: '\x1b[17~',
  F7: '\x1b[18~',
  F8: '\x1b[19~',
  F9: '\x1b[20~',
  F10: '\x1b[21~',
  F11: '\x1b[23~',
  F12: '\x1b[24~',
}

/**
 * Encodes a validated `ALLOWED_NAMED_KEYS` token to its ANSI/VT100 byte sequence.
 * Returns `null` for unrecognized key names.
 */
export function encodeNamedKeyToAnsi(key: string): string | null {
  if (!isAllowedNamedKey(key)) return null
  if (Object.hasOwn(NAMED_KEY_ANSI_MAP, key)) {
    return NAMED_KEY_ANSI_MAP[key]!
  }
  if (key.startsWith('C-') && key.length === 3) {
    const code = key.charCodeAt(2)
    if (code >= 97 && code <= 122) {
      return String.fromCharCode(code - 96)
    }
  }
  if (key.startsWith('M-') && key.length === 3) {
    const ch = key.charAt(2)
    if (ch >= 'a' && ch <= 'z') {
      return `\x1b${ch}`
    }
  }
  return null
}

/** Encodes a single macro step to the wire sequence sent to the terminal. */
export function encodeKeybindingStep(step: TerminalKeybindingStep): string {
  switch (step.kind) {
    case 'key':
      return encodeNamedKeyToAnsi(step.value) ?? ''
    case 'text':
      return step.value
    case 'raw':
      return decodeKeySequenceInput(step.value)
    case 'delay':
      return ''
  }
}

export interface ChordKeyboardEventLike {
  key: string
  code?: string
  ctrlKey?: boolean
  altKey?: boolean
  shiftKey?: boolean
  metaKey?: boolean
  isComposing?: boolean
  keyCode?: number
}

const IGNORED_MODIFIER_KEYS = new Set([
  'Control',
  'Shift',
  'Alt',
  'Meta',
  'CapsLock',
  'NumLock',
  'ScrollLock',
  'Dead',
  'Process',
  'Unidentified',
  'OS',
  'AltGraph',
  'Fn',
  'FnLock',
])

const BROWSER_SPECIAL_KEY_MAP: Readonly<Record<string, string>> = {
  Enter: 'Enter',
  Escape: 'Escape',
  Esc: 'Escape',
  Tab: 'Tab',
  Backspace: 'BSpace',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  F1: 'F1',
  F2: 'F2',
  F3: 'F3',
  F4: 'F4',
  F5: 'F5',
  F6: 'F6',
  F7: 'F7',
  F8: 'F8',
  F9: 'F9',
  F10: 'F10',
  F11: 'F11',
  F12: 'F12',
}

function extractLetterFromEvent(event: ChordKeyboardEventLike): string | null {
  if (event.key.length === 1 && /^[a-zA-Z]$/.test(event.key)) {
    return event.key.toLowerCase()
  }
  if (event.code && /^Key[A-Z]$/.test(event.code)) {
    return event.code.slice(3).toLowerCase()
  }
  return null
}

/**
 * Converts a browser `KeyboardEvent` into a normalized `TerminalKeybindingStep`
 * for the interactive chord recorder. Returns `null` for pure modifiers or IME composition.
 */
export function keyboardEventToKeyStep(event: ChordKeyboardEventLike): TerminalKeybindingStep | null {
  if (event.isComposing || event.keyCode === 229) return null
  if (IGNORED_MODIFIER_KEYS.has(event.key)) return null

  const ctrl = Boolean(event.ctrlKey)
  const alt = Boolean(event.altKey)
  const shift = Boolean(event.shiftKey)

  if (event.key === 'Tab' && shift && !ctrl && !alt) {
    return { kind: 'key', value: 'BTab' }
  }

  if (ctrl && !alt) {
    const letter = extractLetterFromEvent(event)
    if (letter) {
      return { kind: 'key', value: `C-${letter}` }
    }
  }

  if (alt && !ctrl) {
    const letter = extractLetterFromEvent(event)
    if (letter) {
      return { kind: 'key', value: `M-${letter}` }
    }
  }

  const mappedSpecial = BROWSER_SPECIAL_KEY_MAP[event.key]
  if (mappedSpecial && isAllowedNamedKey(mappedSpecial)) {
    return { kind: 'key', value: mappedSpecial }
  }

  if (!ctrl && !alt && !event.metaKey && event.key.length === 1) {
    return { kind: 'text', value: event.key }
  }

  return null
}

// ---------------------------------------------------------------------------
// Step Formatting Helpers
// ---------------------------------------------------------------------------

const NAMED_KEY_DISPLAY: Readonly<Record<string, string>> = {
  Enter: '↵',
  Escape: 'Esc',
  Tab: 'Tab',
  BTab: 'Shift+Tab',
  BSpace: 'BS',
  Up: '↑',
  Down: '↓',
  Left: '←',
  Right: '→',
  Home: 'Home',
  End: 'End',
  PageUp: 'PgUp',
  PageDown: 'PgDn',
}

export function formatKeybindingStep(step: TerminalKeybindingStep): string {
  if (step.kind === 'delay') {
    return `${getStepDelayMs(step)}ms`
  }
  if (step.kind === 'raw') {
    return `raw:${step.value.slice(0, 16)}`
  }
  if (step.kind === 'text') {
    if (step.value.trim() === '') return 'Space'
    return step.value.length > 20 ? `${step.value.slice(0, 19)}...` : step.value
  }
  if (Object.hasOwn(NAMED_KEY_DISPLAY, step.value)) {
    return NAMED_KEY_DISPLAY[step.value]!
  }
  if (step.value.startsWith('C-') && step.value.length === 3) {
    return `Ctrl+${step.value.charAt(2).toUpperCase()}`
  }
  if (step.value.startsWith('M-') && step.value.length === 3) {
    return `Alt+${step.value.charAt(2).toUpperCase()}`
  }
  return step.value
}

export function formatKeybindingStepsSummary(steps: readonly TerminalKeybindingStep[]): string {
  if (steps.length === 0) return ''
  const segments: string[] = []
  let pendingText = ''
  const flushText = (): void => {
    if (pendingText === '') return
    segments.push(pendingText.trim() === '' ? 'Space' : pendingText)
    pendingText = ''
  }
  for (const step of steps) {
    if (step.kind === 'text') {
      pendingText += step.value
      continue
    }
    flushText()
    segments.push(formatKeybindingStep(step))
  }
  flushText()
  return segments.join(' → ')
}

export function isShortcutSummaryRedundant(label: string, summary: string): boolean {
  const trimmedSummary = summary.trim()
  if (trimmedSummary === '') return true
  return label.trim().toLowerCase() === trimmedSummary.toLowerCase()
}

export function isCompactShortcutKbd(
  steps: readonly TerminalKeybindingStep[],
  summary: string,
): boolean {
  if (steps.length !== 1 || summary.length === 0) return false
  const first = steps[0]!
  if (first.kind !== 'text') {
    return summary.length <= 10
  }
  return summary.length <= 6
}

export function formatShortcutSteps(steps: readonly TerminalShortcutStep[]): string {
  return formatKeybindingStepsSummary(steps)
}

// ---------------------------------------------------------------------------
// Abortable Multi-Step Macro Runner (`40ms` default step delay)
// ---------------------------------------------------------------------------

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted || ms <= 0) {
    return Promise.resolve()
  }
  return new Promise<void>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export interface KeybindingRunnerOptions {
  defaultStepDelayMs?: number
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  onStateChange?: (activeBindingId: string | null) => void
}

export interface KeybindingRunner {
  run: (
    bindingOrSteps: TerminalKeybinding | readonly TerminalKeybindingStep[],
    runOptions?: { signal?: AbortSignal },
  ) => Promise<boolean>
  cancel: () => void
  isRunning: () => boolean
  activeId: () => string | null
}

/**
 * Creates an abortable sequential macro executor (`40ms` implicit step delay).
 * - Single non-delay steps dispatch synchronously with zero timer overhead.
 * - Multi-step macros run `key` / `text` / `delay` / `raw` steps sequentially and
 *   abort cleanly on `cancel()`, `Ctrl+C`, unmount, or external `AbortSignal`.
 */
export function createKeybindingRunner(
  sendSequence: (sequence: string) => void,
  options: KeybindingRunnerOptions = {},
): KeybindingRunner {
  const defaultStepDelayMs = options.defaultStepDelayMs ?? DEFAULT_SHORTCUT_STEP_DELAY_MS
  const sleep = options.sleep ?? abortableSleep

  let activeController: AbortController | null = null
  let activeBindingId: string | null = null

  const clearActive = (controller: AbortController | null): void => {
    if (controller === null || activeController === controller) {
      activeController = null
      activeBindingId = null
      options.onStateChange?.(null)
    }
  }

  const cancel = (): void => {
    if (activeController !== null) {
      const prev = activeController
      activeController = null
      activeBindingId = null
      prev.abort()
      options.onStateChange?.(null)
    }
  }

  const run: KeybindingRunner['run'] = async (bindingOrSteps, runOptions) => {
    const isBinding = !Array.isArray(bindingOrSteps)
    const steps = isBinding
      ? (bindingOrSteps as TerminalKeybinding).steps
      : (bindingOrSteps as readonly TerminalKeybindingStep[])
    const id = isBinding ? (bindingOrSteps as TerminalKeybinding).id : 'anonymous'

    if (steps.length === 0) return false
    if (runOptions?.signal?.aborted) return false

    cancel()

    if (steps.length === 1 && steps[0]!.kind !== 'delay') {
      const payload = encodeKeybindingStep(steps[0]!)
      if (payload === '') return false
      sendSequence(payload)
      return true
    }

    const controller = new AbortController()
    activeController = controller
    activeBindingId = id
    options.onStateChange?.(id)

    const externalSignal = runOptions?.signal
    const onExternalAbort = (): void => {
      controller.abort()
    }
    if (externalSignal) {
      if (externalSignal.aborted) {
        clearActive(controller)
        return false
      }
      externalSignal.addEventListener('abort', onExternalAbort, { once: true })
    }

    let sentAny = false
    let needsImplicitDelay = false

    try {
      for (const step of steps) {
        if (controller.signal.aborted) return false

        if (step.kind === 'delay') {
          needsImplicitDelay = false
          await sleep(getStepDelayMs(step), controller.signal)
          if (controller.signal.aborted) return false
          continue
        }

        const payload = encodeKeybindingStep(step)
        if (payload === '') continue

        if (needsImplicitDelay && defaultStepDelayMs > 0) {
          await sleep(defaultStepDelayMs, controller.signal)
          if (controller.signal.aborted) return false
        }

        sendSequence(payload)
        sentAny = true
        needsImplicitDelay = true
      }

      return sentAny && !controller.signal.aborted
    } finally {
      externalSignal?.removeEventListener('abort', onExternalAbort)
      clearActive(controller)
    }
  }

  return {
    run,
    cancel,
    isRunning: () => activeController !== null,
    activeId: () => activeBindingId,
  }
}

export interface RunTerminalShortcutOptions {
  signal?: AbortSignal
  stepDelayMs?: number
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
}

/**
 * Convenience one-shot abortable sequence runner with `40ms` default step delay.
 */
export function runTerminalShortcut(
  shortcutOrSteps: TerminalShortcutItem | readonly TerminalShortcutStep[],
  sendSequence: (sequence: string) => void,
  options: RunTerminalShortcutOptions = {},
): Promise<boolean> {
  const runner = createKeybindingRunner(sendSequence, {
    defaultStepDelayMs: options.stepDelayMs ?? DEFAULT_SHORTCUT_STEP_DELAY_MS,
    ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
  })
  return runner.run(shortcutOrSteps, {
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  })
}

// ---------------------------------------------------------------------------
// Bracketed Paste Sanitizer & SendBox Dispatcher
// ---------------------------------------------------------------------------

/**
 * Strips ESC (`\x1b`), 8-bit CSI (`\x9b`), DEL (`\x7f`), and all C0 control bytes
 * except `\t` and `\n` (normalizing `\r\n` / `\r` to `\n`) so pasted text can NEVER
 * break out of a `\x1b[200~...\x1b[201~` bracketed paste envelope.
 */
export function sanitizeBracketedPasteText(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\x9b]/g, '')
}

export interface DispatchSendBoxTextOptions {
  term?: XtermSendBoxTarget | null
  text: string
  submit: boolean
  sendSequence: (sequence: string) => void
  delayMs?: number
  confirmMultiLine?: boolean
  sleep?: (ms: number) => Promise<void>
}

export interface DispatchSendBoxTextResult {
  dispatched: boolean
  multiLineNoBracketedWarning: boolean
}

/**
 * Dispatches SendBox text safely to a terminal:
 * - Uses bracketed paste (`\x1b[200~...\x1b[201~`) unless `term.modes.bracketedPasteMode === false`;
 * - Warns before sending raw multi-line text when bracketed paste mode is disabled;
 * - When `submit === true`, waits `delayMs` (default `40ms`) before sending `\r` so Ink/TUI
 *   agents (`agy`, `claude`, `codex`) never swallow `\r` as a pasted newline;
 * - When `submit === false`, inserts text without trailing `\r`.
 */
export async function dispatchSendBoxText(
  options: DispatchSendBoxTextOptions,
): Promise<DispatchSendBoxTextResult> {
  const {
    term = null,
    text,
    submit,
    sendSequence,
    delayMs = DEFAULT_SENDBOX_SUBMIT_DELAY_MS,
    confirmMultiLine = false,
    sleep = (ms: number) => abortableSleep(ms),
  } = options

  const sanitized = sanitizeBracketedPasteText(text)
  if (sanitized === '') {
    return { dispatched: false, multiLineNoBracketedWarning: false }
  }

  const bracketed = term?.modes?.bracketedPasteMode !== false
  const isMultiLine = sanitized.includes('\n')

  if (isMultiLine && !bracketed && !confirmMultiLine) {
    return { dispatched: false, multiLineNoBracketedWarning: true }
  }

  if (bracketed) {
    sendSequence(`\x1b[200~${sanitized}\x1b[201~`)
  } else {
    sendSequence(sanitized)
  }

  if (submit) {
    if (delayMs > 0) {
      await sleep(delayMs)
    }
    sendSequence('\r')
  }

  return { dispatched: true, multiLineNoBracketedWarning: false }
}

// ---------------------------------------------------------------------------
// Mobile Xterm Textarea Hard Lock (Prevents OS Keyboard Fighting)
// ---------------------------------------------------------------------------

/**
 * Hard-locks or unlocks xterm.js's hidden `.xterm-helper-textarea` so mobile OS native
 * keyboards NEVER pop up while the built-in virtual keyboard, mobile SendBox, shortcut deck,
 * text-selection overlay, or inactive viewport state is active.
 */
export function syncXtermTextareaMobileLock(
  term: XtermMobileLockTarget | null | undefined,
  locked: boolean,
): void {
  const textarea = term?.textarea ?? null
  if (locked) {
    if (textarea) {
      textarea.readOnly = true
      textarea.setAttribute('inputmode', 'none')
      textarea.inputMode = 'none'
      textarea.setAttribute('aria-disabled', 'true')
      textarea.blur()
    }
    term?.blur?.()
    return
  }

  if (textarea) {
    textarea.readOnly = false
    textarea.removeAttribute('inputmode')
    textarea.inputMode = 'text'
    textarea.removeAttribute('aria-disabled')
  }
}

// ---------------------------------------------------------------------------
// `@` Workspace File Mention Helpers (for SendBox)
// ---------------------------------------------------------------------------

export interface AtMentionContext {
  start: number
  end: number
  query: string
}

/**
 * Extracts an active `@query` mention token ending at `cursorPos`, triggered only when
 * `@` is at string start or preceded by whitespace and contains no internal whitespace.
 */
export function extractAtMentionContext(value: string, cursorPos: number): AtMentionContext | null {
  const clamped = Math.max(0, Math.min(cursorPos, value.length))
  const before = value.slice(0, clamped)
  const atIndex = before.lastIndexOf('@')
  if (atIndex < 0) return null
  if (atIndex > 0 && !/\s/.test(before.charAt(atIndex - 1))) {
    return null
  }
  const query = before.slice(atIndex + 1)
  if (/\s/.test(query)) return null
  return {
    start: atIndex,
    end: clamped,
    query,
  }
}

export function applyAtMentionSelection(
  value: string,
  mention: AtMentionContext,
  filePath: string,
): { nextValue: string; nextCursorPos: number } {
  const insertion = `@${filePath} `
  const nextValue = `${value.slice(0, mention.start)}${insertion}${value.slice(mention.end)}`
  return {
    nextValue,
    nextCursorPos: mention.start + insertion.length,
  }
}

// ---------------------------------------------------------------------------
// Quick Macro Templates (for KeybindingManagerDrawer)
// ---------------------------------------------------------------------------

export interface KeybindingQuickTemplate {
  id: string
  label: string
  icon: HelmxIconName
  steps: readonly TerminalKeybindingStep[]
}

export const KEYBINDING_QUICK_TEMPLATES: readonly KeybindingQuickTemplate[] = [
  {
    id: 'tpl-shift-tab',
    label: 'Shift+Tab',
    icon: 'zap',
    steps: [{ kind: 'key', value: 'BTab' }],
  },
  {
    id: 'tpl-yes-enter',
    label: 'y+↵',
    icon: 'check',
    steps: [
      { kind: 'text', value: 'y' },
      { kind: 'delay', value: '40', delayMs: 40 },
      { kind: 'key', value: 'Enter' },
    ],
  },
  {
    id: 'tpl-ctrl-c',
    label: 'Ctrl+C',
    icon: 'shield',
    steps: [{ kind: 'key', value: 'C-c' }],
  },
  {
    id: 'tpl-esc',
    label: 'Esc',
    icon: 'shield',
    steps: [{ kind: 'key', value: 'Escape' }],
  },
  {
    id: 'tpl-compact',
    label: '/compact',
    icon: 'sparkles',
    steps: [
      { kind: 'text', value: '/compact' },
      { kind: 'delay', value: '40', delayMs: 40 },
      { kind: 'key', value: 'Enter' },
    ],
  },
  {
    id: 'tpl-down-enter',
    label: '↓+↵',
    icon: 'arrow-down',
    steps: [
      { kind: 'key', value: 'Down' },
      { kind: 'delay', value: '40', delayMs: 40 },
      { kind: 'key', value: 'Enter' },
    ],
  },
]

// ---------------------------------------------------------------------------
// Bilingual UI Copy (ZERO Emoji)
// ---------------------------------------------------------------------------

export const TERMINAL_INPUT_COPY = {
  // SendBox
  sendBoxTitle: { en: 'Quick Input', 'zh-CN': '快捷输入栏' },
  sendBoxPlaceholder: {
    en: 'Type command or text, @ to mention files…',
    'zh-CN': '输入命令或文本，输入 @ 引用文件…',
  },
  sendBoxPlaceholderDisabled: {
    en: 'Reconnecting... draft is preserved',
    'zh-CN': '正在重连，可继续草拟输入...',
  },
  sendBoxSend: { en: 'Send', 'zh-CN': '发送' },
  sendBoxSendDesc: {
    en: 'Paste text and press Enter',
    'zh-CN': '粘贴文本并立即回车执行',
  },
  sendBoxInsert: { en: 'Insert', 'zh-CN': '仅插入' },
  sendBoxInsertDesc: {
    en: 'Insert into terminal without pressing Enter',
    'zh-CN': '仅粘贴到终端，不发送回车',
  },
  sendBoxSendOptions: { en: 'Send options', 'zh-CN': '发送选项' },
  sendBoxAttachImage: { en: 'Upload image (insert path)', 'zh-CN': '上传图片并插入路径' },
  sendBoxAddMenu: { en: 'Insert file or image', 'zh-CN': '插入文件或图片' },
  sendBoxMentionFile: { en: 'Reference workspace file (@)', 'zh-CN': '引用工作区文件 (@)' },
  sendBoxMultiLineWarn: {
    en: 'Bracketed paste is off; multi-line input may execute immediately.',
    'zh-CN': '当前终端未启用括号粘贴模式，多行文本可能立即逐行执行。',
  },
  sendBoxSendAnyway: { en: 'Send anyway', 'zh-CN': '仍然发送' },
  sendBoxModifierDirect: { en: 'Direct to terminal:', 'zh-CN': '直发终端：' },
  sendBoxModifierOnceHint: {
    en: '(next key sends directly, draft preserved)',
    'zh-CN': '（按任意键直发，保留草稿）',
  },
  sendBoxModifierLockedHint: { en: '(locked)', 'zh-CN': '（已锁定）' },
  mentionsHeader: { en: 'Workspace Files', 'zh-CN': '工作区文件' },
  mentionsLoading: { en: 'Searching files...', 'zh-CN': '正在搜索文件...' },
  mentionsEmpty: { en: 'No matching files', 'zh-CN': '无匹配文件' },
  mentionsUnavailable: {
    en: 'Workspace file list unavailable (node may be offline)',
    'zh-CN': '无法获取工作区文件列表（节点可能离线）',
  },

  // MobileControls & Shortcut Deck
  toggleSendBox: { en: 'Quick Input', 'zh-CN': '快捷输入' },
  toggleShortcutDeck: { en: 'Shortcuts', 'zh-CN': '快捷宏面板' },
  keybarLabel: { en: 'Terminal Quick Keys', 'zh-CN': '终端快捷按键栏' },
  keybarExpand: { en: 'Expand keybar', 'zh-CN': '展开多行按键栏' },
  keybarCollapse: { en: 'Collapse keybar', 'zh-CN': '收起为单行按键栏' },
  ctrlLocked: { en: 'Ctrl locked', 'zh-CN': 'Ctrl 已锁定' },
  modifierOnceSuffix: { en: 'one-shot (double-tap to lock)', 'zh-CN': '单次生效（双击锁定）' },
  modifierLockedSuffix: { en: 'locked (tap to unlock)', 'zh-CN': '已锁定（单击解锁）' },
  shortcutDeckTitle: { en: 'Shortcuts', 'zh-CN': '快捷宏' },
  shortcutDeckEmpty: {
    en: 'No shortcuts configured yet.',
    'zh-CN': '暂无快捷宏配置。',
  },
  shortcutDeckNoMatch: {
    en: 'No matching shortcuts.',
    'zh-CN': '无匹配的快捷键。',
  },
  shortcutDeckManage: { en: 'Manage Shortcuts', 'zh-CN': '管理快捷键' },
  shortcutDeckPin: { en: 'Keep open after tap', 'zh-CN': '点击后保持展开' },
  shortcutDeckUnpin: { en: 'Auto-close after tap', 'zh-CN': '点击后自动收起' },
  shortcutDeckClose: { en: 'Close deck', 'zh-CN': '收起面板' },
  deckTabShortcuts: { en: 'Macros', 'zh-CN': '快捷宏' },
  deckTabFn: { en: 'Fn & Symbols', 'zh-CN': '功能键' },
  deckTabKeyboard: { en: 'Raw ABC', 'zh-CN': '裸键' },
  deckFnControlGroup: { en: 'Control', 'zh-CN': '控制键' },
  deckFnNavGroup: { en: 'Nav & Function', 'zh-CN': '导航与功能键' },
  deckFnSymbolGroup: { en: 'Symbols', 'zh-CN': '常用符号' },
  manageToolbar: { en: 'Customize Keybar', 'zh-CN': '自定义按键栏' },
  customizeMobileToolbar: { en: 'Shortcuts & Keybar', 'zh-CN': '快捷按键与宏' },

  // Virtual Keyboard
  vkLabel: { en: 'Virtual Keyboard', 'zh-CN': '虚拟键盘' },
  vkShift: { en: 'Shift', 'zh-CN': '大小写切换' },
  vkBackspace: { en: 'Backspace', 'zh-CN': '退格' },
  vkEnter: { en: 'Enter', 'zh-CN': '回车' },
  vkSpace: { en: 'Space', 'zh-CN': '空格' },
  vkClose: { en: 'Hide virtual keyboard', 'zh-CN': '收起虚拟键盘' },

  // Desktop Shortcut Popover
  desktopShortcuts: { en: 'Shortcuts', 'zh-CN': '快捷键' },
  searchShortcutsPlaceholder: { en: 'Filter shortcuts...', 'zh-CN': '搜索快捷键...' },
  pinPanel: { en: 'Pin strip', 'zh-CN': '固定快捷条' },
  unpinPanel: { en: 'Unpin strip', 'zh-CN': '取消固定' },
  runningMacro: { en: 'Running (click to stop)', 'zh-CN': '执行中（点击中止）' },
  closePanel: { en: 'Close', 'zh-CN': '关闭' },
  kbRecommendedSection: { en: 'Recommended for this preset', 'zh-CN': '当前预设推荐' },
  kbOtherPresetsSection: { en: 'Other presets', 'zh-CN': '其他预设' },
  kbInsertIntoSendBoxBadge: { en: 'SendBox', 'zh-CN': '填入输入框' },
  kbPresetScopeField: { en: 'Preset Scope (optional)', 'zh-CN': '适用预设（可选）' },
  kbPresetScopeAll: { en: 'All presets (empty)', 'zh-CN': '留空表示全部预设通用' },
  kbTargetField: { en: 'Execution Target', 'zh-CN': '执行方式' },
  kbTargetTerminal: { en: 'Send directly to terminal', 'zh-CN': '直接发送到终端' },
  kbTargetSendBox: { en: 'Insert into Quick Input (SendBox)', 'zh-CN': '填入快捷输入框供微调' },
  kbResetConfirmTitle: { en: 'Reset all shortcuts to defaults?', 'zh-CN': '恢复默认快捷宏？' },
  kbResetConfirmDesc: {
    en: 'This replaces all custom shortcut macros with the built-in defaults and cannot be undone.',
    'zh-CN': '此操作将覆盖并清除全部自定义快捷宏，恢复为内置默认列表，且无法撤销。',
  },

  // Unified Shortcuts & Keybar Manager Drawer
  unifiedManagerTitle: { en: 'Shortcuts & Keybar', 'zh-CN': '快捷按键与宏' },
  unifiedTabMacros: { en: 'Macros', 'zh-CN': '快捷宏' },
  unifiedTabKeybar: { en: 'Mobile Keybar', 'zh-CN': '移动按键栏' },
  kbManagerTitle: { en: 'Shortcut Macros', 'zh-CN': '快捷宏管理' },
  kbNewTitle: { en: 'New Shortcut Macro', 'zh-CN': '新建快捷宏' },
  kbEditTitle: { en: 'Edit Shortcut Macro', 'zh-CN': '编辑快捷宏' },
  kbNewButton: { en: 'New Macro', 'zh-CN': '新建宏' },
  kbResetDefaults: { en: 'Reset Defaults', 'zh-CN': '恢复默认' },
  kbModeField: { en: 'Macro Type', 'zh-CN': '宏类型' },
  kbModeCommand: { en: 'Command / Text', 'zh-CN': '命令 / 文本' },
  kbModeChord: { en: 'Key Chord', 'zh-CN': '组合键' },
  kbModeSequence: { en: 'Multi-Step', 'zh-CN': '多步序列' },
  kbCommandPlaceholder: { en: 'e.g. /compact or git status', 'zh-CN': '例如 /compact 或 git status' },
  kbDispatchExecute: { en: 'Send & Enter', 'zh-CN': '发送并回车' },
  kbDispatchInsert: { en: 'Send text only', 'zh-CN': '仅发送文本' },
  kbDispatchSendBox: { en: 'Fill Quick Input', 'zh-CN': '填入快捷输入' },
  kbChordModifiersLabel: { en: 'Modifiers', 'zh-CN': '修饰键' },
  kbChordKeyLabel: { en: 'Key', 'zh-CN': '按键' },
  kbChordCharPlaceholder: { en: 'Or type a single letter (a-z)', 'zh-CN': '或输入单个字母（a-z）' },
  kbPinToMobileKeybar: { en: 'Pin to mobile keybar', 'zh-CN': '固定到移动端按键栏' },
  kbOnMobileBarBadge: { en: 'Keybar', 'zh-CN': '按键栏' },
  kbPlacementField: { en: 'Show in', 'zh-CN': '显示位置' },
  kbStepEditValue: { en: 'Edit step value', 'zh-CN': '修改步骤内容' },
  kbAdvancedRawToggle: { en: 'Advanced: Raw escape sequence', 'zh-CN': '高级：原始转义序列' },
  kbLabelField: { en: 'Label', 'zh-CN': '显示名称' },
  kbLabelPlaceholder: { en: 'Auto-filled from action if empty', 'zh-CN': '留空将按内容自动命名' },
  kbIconField: { en: 'Icon', 'zh-CN': '图标' },
  kbShowInDesktop: { en: 'Desktop shortcuts palette', 'zh-CN': '桌面端快捷面板' },
  kbQuickTemplates: { en: 'Quick Templates', 'zh-CN': '常用模板' },
  kbStepsTitle: { en: 'Action Sequence', 'zh-CN': '动作序列' },
  kbStepsEmpty: {
    en: 'Add steps via chord recorder or key picker below.',
    'zh-CN': '点击下方录制按键或虚拟键区添加步骤。',
  },
  kbClearSteps: { en: 'Clear', 'zh-CN': '清空' },
  kbRecordStart: { en: 'Record Key Chord', 'zh-CN': '录制组合键' },
  kbRecordListening: { en: 'Press any key combination...', 'zh-CN': '请按下任意按键组合...' },
  kbTabNav: { en: 'Nav & Control', 'zh-CN': '常用与导航' },
  kbTabFn: { en: 'F1-F12', 'zh-CN': 'F1-F12' },
  kbTabMod: { en: 'Ctrl / Alt', 'zh-CN': 'Ctrl / Alt' },
  kbTabAdvanced: { en: 'Text / Delay / Raw', 'zh-CN': '文本 / 停顿 / 原始' },
  kbTextInput: { en: 'Text payload', 'zh-CN': '发送文本' },
  kbTextPlaceholder: { en: 'e.g. /compact', 'zh-CN': '例如 /compact' },
  kbAddText: { en: 'Add Text', 'zh-CN': '添加文本' },
  kbAddTextEnter: { en: 'Add Text + ↵', 'zh-CN': '文本 + 回车' },
  kbDelayLabel: { en: 'Pause (ms)', 'zh-CN': '停顿延时 (ms)' },
  kbAddDelay: { en: 'Add Delay', 'zh-CN': '添加停顿' },
  kbRawLabel: { en: 'Raw escape sequence', 'zh-CN': '原始转义序列' },
  kbRawPlaceholder: { en: 'e.g. \\e[Z or \\x03', 'zh-CN': '例如 \\e[Z 或 \\x03' },
  kbAddRaw: { en: 'Add Raw', 'zh-CN': '添加原始序列' },
  kbMoveUp: { en: 'Move up', 'zh-CN': '上移' },
  kbMoveDown: { en: 'Move down', 'zh-CN': '下移' },
  kbMoveLeft: { en: 'Move earlier', 'zh-CN': '前移' },
  kbMoveRight: { en: 'Move later', 'zh-CN': '后移' },
  kbEdit: { en: 'Edit', 'zh-CN': '编辑' },
  kbDelete: { en: 'Delete', 'zh-CN': '删除' },
  kbDeleteConfirmTitle: { en: 'Delete shortcut macro?', 'zh-CN': '删除快捷宏？' },
  kbDeleteConfirmDesc: {
    en: 'This permanently removes the macro from your synced terminal preferences.',
    'zh-CN': '此操作将从同步配置中永久删除该快捷宏。',
  },
  kbBackToList: { en: 'Back to Macros', 'zh-CN': '返回快捷宏列表' },

  // MobileToolbarManagerDrawer
  toolbarManagerTitle: { en: 'Mobile Keybar', 'zh-CN': '移动按键栏' },
  toolbarActiveSection: { en: 'Active Keys Preview', 'zh-CN': '当前按键栏预览' },
  toolbarActiveHint: {
    en: 'Drag keycaps or tap one to reorder or remove.',
    'zh-CN': '拖动键帽排序，或点选键帽前后微调与移除。',
  },
  toolbarActiveEmpty: {
    en: 'Keybar is empty. Tap keys below to add.',
    'zh-CN': '当前按键栏为空，点击下方按键即可添加。',
  },
  toolbarResetConfirmTitle: { en: 'Reset mobile keybar to defaults?', 'zh-CN': '恢复默认移动按键栏？' },
  toolbarResetConfirmDesc: {
    en: 'This replaces your current mobile keybar layout with the built-in default keys.',
    'zh-CN': '此操作将把当前移动端按键栏恢复为内置默认排布。',
  },
  toolbarSelectedLabel: { en: 'Selected:', 'zh-CN': '已选：' },
  toolbarLibrarySection: { en: 'Available Keys & Macros', 'zh-CN': '可选按键与快捷宏' },
  toolbarToolModGroup: { en: 'Panels & Modifiers', 'zh-CN': '面板与修饰键' },
  toolbarBuiltinGroup: { en: 'Terminal Keys & Symbols', 'zh-CN': '终端按键与符号' },
  toolbarMacroGroup: { en: 'Custom Macros', 'zh-CN': '自定义快捷宏' },
  toolbarAdd: { en: 'Add', 'zh-CN': '添加' },
  toolbarRemove: { en: 'Remove', 'zh-CN': '移除' },
  save: { en: 'Save', 'zh-CN': '保存' },
  cancel: { en: 'Cancel', 'zh-CN': '取消' },
} as const satisfies Record<string, LocalizedText>
