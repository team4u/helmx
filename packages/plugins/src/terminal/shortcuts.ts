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
export const PROCESS_SCOPE_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/
export const KEYBINDING_ICON_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/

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

// Both terminal.send and the browser use the exact same set of encodable named keys.
const namedKeySequences = new Map(BASE_KEY_SPECS.map(([key, , , ansi]) => [key, ansi]))
FN_SEQS.forEach((sequence, i) => namedKeySequences.set(`F${i + 1}`, sequence))
for (const letter of 'abcdefghijklmnopqrstuvwxyz') {
  namedKeySequences.set(`C-${letter}`, String.fromCharCode(letter.charCodeAt(0) - 96))
  namedKeySequences.set(`M-${letter}`, `\x1b${letter}`)
}
export const ALLOWED_NAMED_KEYS: ReadonlySet<string> = new Set(namedKeySequences.keys())
export const isAllowedNamedKey = (key: string): boolean => namedKeySequences.has(key)
export const encodeNamedKeyToAnsi = (key: string): string | null => namedKeySequences.get(key) ?? null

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
