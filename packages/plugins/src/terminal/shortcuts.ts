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

/** Strict allowlist of named keys permitted in `terminal.send` (`keys`) and WS `{ type: 'keys' }`. */
export const ALLOWED_NAMED_KEYS: ReadonlySet<string> = (() => {
  const keys = new Set<string>([
    'Enter', 'Escape', 'Tab', 'BTab', 'BSpace', 'Up', 'Down', 'Left', 'Right', 'Home', 'End', 'PageUp', 'PageDown',
  ])
  for (let c = 97; c <= 122; c += 1) {
    const ch = String.fromCharCode(c)
    keys.add(`C-${ch}`)
    keys.add(`M-${ch}`)
  }
  for (let n = 1; n <= 12; n += 1) keys.add(`F${n}`)
  return keys
})()

export const isAllowedNamedKey = (key: string): boolean => ALLOWED_NAMED_KEYS.has(key)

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

