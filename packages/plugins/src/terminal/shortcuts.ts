import type { TerminalKeybinding, TerminalKeybindingStep, TerminalPreferencesDoc } from './contracts.js'

export const TERMINAL_SHORTCUTS = {
  'new-terminal': 'Mod+Alt+T',
  'next-attention-terminal': 'Mod+Shift+A',
  'search-terminal': 'Mod+Shift+F',
  'toggle-sendbox': 'Mod+Shift+E',
  'open-macros': 'Mod+Shift+M',
  'clear-terminal': 'Mod+Shift+L',
} as const

export const TERMINAL_PREFERENCES_DOC = 'preferences' as const
export const MAX_KEYBINDING_STEPS = 32
export const MAX_STEP_TEXT_LENGTH = 4000

// Single source of truth for named keys: [key, chordLabel, displayLabel, ansi, browserKey?]
export const BASE_KEY_SPECS: ReadonlyArray<readonly [string, string | null, string, string, string?]> = [
  ['Tab', 'Tab', 'Tab', '\t', 'Tab'], ['Escape', 'Esc', 'Esc', '\x1b', 'Escape'],
  ['Enter', 'Enter', '↵', '\r', 'Enter'], ['BTab', null, 'Shift+Tab', '\x1b[Z'],
  ['BSpace', 'BS', 'BS', '\x7f', 'Backspace'], ['Up', '↑', '↑', '\x1b[A', 'ArrowUp'],
  ['Down', '↓', '↓', '\x1b[B', 'ArrowDown'], ['Left', '←', '←', '\x1b[D', 'ArrowLeft'],
  ['Right', '→', '→', '\x1b[C', 'ArrowRight'], ['Home', 'Home', 'Home', '\x1b[H', 'Home'],
  ['End', 'End', 'End', '\x1b[F', 'End'], ['PageUp', 'PgUp', 'PgUp', '\x1b[5~', 'PageUp'],
  ['PageDown', 'PgDn', 'PgDn', '\x1b[6~', 'PageDown'],
]
export const FN_SEQS = [
  '\x1bOP', '\x1bOQ', '\x1bOR', '\x1bOS', '\x1b[15~', '\x1b[17~',
  '\x1b[18~', '\x1b[19~', '\x1b[20~', '\x1b[21~', '\x1b[23~', '\x1b[24~',
] as const

/** Strict allowlist of named keys permitted in `terminal.send` (`keys`) and WS `{ type: 'keys' }`. */
export const ALLOWED_NAMED_KEYS: ReadonlySet<string> = new Set([
  ...BASE_KEY_SPECS.map(([key]) => key),
  ...FN_SEQS.map((_, index) => `F${index + 1}`),
  ...Array.from({ length: 26 }, (_, index) => String.fromCharCode(97 + index)).flatMap((key) => [`C-${key}`, `M-${key}`]),
])

export const isAllowedNamedKey = (key: string): boolean => ALLOWED_NAMED_KEYS.has(key)

const NAMED_KEY_ANSI_MAP: Readonly<Record<string, string>> = Object.fromEntries([
  ...BASE_KEY_SPECS.map(([k, , , ansi]) => [k, ansi]), ...FN_SEQS.map((seq, i) => [`F${i + 1}`, seq]),
])
export function encodeNamedKeyToAnsi(key: string): string | null {
  if (!isAllowedNamedKey(key)) return null
  if (Object.hasOwn(NAMED_KEY_ANSI_MAP, key)) return NAMED_KEY_ANSI_MAP[key]!
  if (key.length === 3) {
    const code = key.charCodeAt(2)
    if (code >= 97 && code <= 122) return key.startsWith('C-') ? String.fromCharCode(code - 96) : key.startsWith('M-') ? `\x1b${key[2]!}` : null
  }
  return null
}
const delay40: TerminalKeybindingStep = { kind: 'delay', value: '40', delayMs: 40 }
export const DEFAULT_TERMINAL_KEYBINDINGS: readonly TerminalKeybinding[] = Object.freeze([
  Object.freeze({ id: 'kb-shift-tab', label: 'Shift+Tab', icon: 'zap', steps: [{ kind: 'key' as const, value: 'BTab' }], showInDesktop: true, builtin: true }),
  Object.freeze({ id: 'kb-yes-enter', label: 'y+↵', icon: 'check', steps: [{ kind: 'text' as const, value: 'y' }, delay40, { kind: 'key' as const, value: 'Enter' }], showInDesktop: true, builtin: true }),
  Object.freeze({ id: 'kb-down-enter', label: '↓+↵', icon: 'arrow-down', steps: [{ kind: 'key' as const, value: 'Down' }, delay40, { kind: 'key' as const, value: 'Enter' }], showInDesktop: true, builtin: true }),
  Object.freeze({ id: 'kb-esc', label: 'Esc', icon: 'shield', steps: [{ kind: 'key' as const, value: 'Escape' }], showInDesktop: true, builtin: true }),
  Object.freeze({ id: 'kb-compact', label: '/compact', icon: 'sparkles', steps: [{ kind: 'text' as const, value: '/compact' }, delay40, { kind: 'key' as const, value: 'Enter' }], showInDesktop: true, builtin: true }),
  Object.freeze({ id: 'kb-enter', label: 'Enter', icon: 'corner-down-right', steps: [{ kind: 'key' as const, value: 'Enter' }], showInDesktop: false, builtin: true }),
])

export const DEFAULT_MOBILE_TOOLBAR_IDS: readonly string[] = Object.freeze([
  'shortcuts', 'sendbox', 'esc', 'tab', 'ctrl', 'alt', 'shift',
  'arrow-left', 'arrow-down', 'arrow-up', 'arrow-right', 'enter', 'shift-tab', 'ctrl-c',
])

export const cloneDefaultKeybindings = (): TerminalKeybinding[] =>
  DEFAULT_TERMINAL_KEYBINDINGS.map((kb) => ({ ...kb, steps: kb.steps.map((step) => ({ ...step })) }))

export const DEFAULT_TERMINAL_PREFERENCES_DOC: TerminalPreferencesDoc = {
  keybindings: cloneDefaultKeybindings(),
  mobileToolbarIds: [...DEFAULT_MOBILE_TOOLBAR_IDS],
  updatedAt: 0,
}
