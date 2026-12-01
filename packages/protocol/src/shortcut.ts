/**
 * Shared single-chord plugin command shortcut parser, host-reservation guard, and
 * IME-safe key matcher (browser-safe; zero DOM globals or Node dependencies).
 */

export interface ParsedPluginShortcut {
  /** Normalized canonical chord label for UI display and persistence (e.g. `Ctrl+.` or `Mod+Shift+P`). */
  readonly canonical: string
  /** Primary modifier: `'mod'` (`Cmd` on Apple, `Ctrl` elsewhere) or `'ctrl'` (`Ctrl` everywhere). */
  readonly primary: 'mod' | 'ctrl'
  readonly alt: boolean
  readonly shift: boolean
  /** Canonical key token (uppercase `A`-`Z`, `0`-`9`, or single punctuation character). */
  readonly key: string
  /** Lowercase key string for case-insensitive comparison against `KeyboardEvent.key`. */
  readonly keyLower: string
  /** Physical KeyboardEvent.code equivalent for IME-safe matching (e.g. `Period`, `KeyP`). */
  readonly code: string
}

export interface PluginShortcutKeyEventLike {
  readonly key?: string
  readonly code?: string
  readonly ctrlKey?: boolean
  readonly metaKey?: boolean
  readonly altKey?: boolean
  readonly shiftKey?: boolean
  readonly isComposing?: boolean
}

const MAX_SHORTCUT_LENGTH = 32
const CONTROL_OR_WHITESPACE_RE = /[\s\x00-\x1f\x7f]/

const PUNCTUATION_KEY_CODES: Readonly<Record<string, string>> = {
  '.': 'Period',
  ',': 'Comma',
  '/': 'Slash',
  ';': 'Semicolon',
  '[': 'BracketLeft',
  ']': 'BracketRight',
  "'": 'Quote',
  '`': 'Backquote',
  '-': 'Minus',
  '=': 'Equal',
  '\\': 'Backslash',
}

function parseShortcutKeyToken(token: string): { key: string; keyLower: string; code: string } | null {
  if (/^[a-zA-Z]$/.test(token)) {
    const upper = token.toUpperCase()
    return { key: upper, keyLower: upper.toLowerCase(), code: `Key${upper}` }
  }
  if (/^[0-9]$/.test(token)) {
    return { key: token, keyLower: token, code: `Digit${token}` }
  }
  const punctuationCode = Object.hasOwn(PUNCTUATION_KEY_CODES, token) ? PUNCTUATION_KEY_CODES[token] : undefined
  if (punctuationCode !== undefined) {
    return { key: token, keyLower: token, code: punctuationCode }
  }
  return null
}

/**
 * Parse a single plugin command shortcut chord (`<Mod|Ctrl>[+Alt][+Shift]+<Key>`, max 32 chars).
 * Rejects bare keys, missing primary modifier, duplicate/mutually-exclusive modifiers,
 * multi-chord strings, control characters, and unsupported key tokens.
 */
export function parsePluginCommandShortcut(raw: string): ParsedPluginShortcut | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_SHORTCUT_LENGTH) return null
  if (CONTROL_OR_WHITESPACE_RE.test(trimmed)) return null

  const parts = trimmed.split('+')
  if (parts.length < 2 || parts.length > 4) return null

  const keyToken = parts[parts.length - 1]
  if (keyToken === undefined || keyToken.length === 0) return null
  const parsedKey = parseShortcutKeyToken(keyToken)
  if (parsedKey === null) return null

  let primary: 'mod' | 'ctrl' | undefined
  let alt = false
  let shift = false

  for (let i = 0; i < parts.length - 1; i += 1) {
    const mod = parts[i]?.toLowerCase()
    if (mod === 'mod') {
      if (primary !== undefined) return null
      primary = 'mod'
    } else if (mod === 'ctrl') {
      if (primary !== undefined) return null
      primary = 'ctrl'
    } else if (mod === 'alt') {
      if (alt) return null
      alt = true
    } else if (mod === 'shift') {
      if (shift) return null
      shift = true
    } else {
      return null
    }
  }

  if (primary === undefined) return null

  const canonicalParts: string[] = [primary === 'mod' ? 'Mod' : 'Ctrl']
  if (alt) canonicalParts.push('Alt')
  if (shift) canonicalParts.push('Shift')
  canonicalParts.push(parsedKey.key)

  return {
    canonical: canonicalParts.join('+'),
    primary,
    alt,
    shift,
    key: parsedKey.key,
    keyLower: parsedKey.keyLower,
    code: parsedKey.code,
  }
}

/** Canonical host-reserved chords that plugin commands cannot claim. */
export const RESERVED_PLUGIN_COMMAND_SHORTCUTS = Object.freeze([
  'Mod+K',
  'Mod+/',
  'Mod+J',
  'Mod+I',
  'Mod+B',
  'Mod+Shift+O',
  'Ctrl+;',
  'Ctrl+L',
  'Ctrl+O',
] as const)

/**
 * Conflict-bucket key treating `Mod` and `Ctrl` equivalently because `Mod`
 * resolves to `Ctrl` on Linux and Windows.
 */
export function pluginShortcutConflictKey(shortcut: string | ParsedPluginShortcut): string | null {
  const parsed = typeof shortcut === 'string' ? parsePluginCommandShortcut(shortcut) : shortcut
  if (parsed === null) return null
  return `primary|${parsed.alt ? 'alt' : ''}|${parsed.shift ? 'shift' : ''}|${parsed.code}`
}

const RESERVED_SHORTCUT_CONFLICT_KEYS: ReadonlySet<string> = new Set(
  RESERVED_PLUGIN_COMMAND_SHORTCUTS
    .map((chord) => pluginShortcutConflictKey(chord))
    .filter((key): key is string => key !== null),
)

/** Returns true when a valid shortcut chord collides with a host-reserved binding. */
export function isReservedPluginCommandShortcut(shortcut: string | ParsedPluginShortcut): boolean {
  const key = pluginShortcutConflictKey(shortcut)
  return key !== null && RESERVED_SHORTCUT_CONFLICT_KEYS.has(key)
}

/**
 * Match a keyboard event against a declared plugin command shortcut chord.
 * Returns `false` when composing (`event.isComposing`), invalid, or reserved;
 * supports IME layouts via physical `event.code` fallback.
 */
export function matchesPluginCommandShortcut(
  event: PluginShortcutKeyEventLike,
  shortcut: string,
): boolean {
  if (event.isComposing === true) return false
  const parsed = parsePluginCommandShortcut(shortcut)
  if (parsed === null || isReservedPluginCommandShortcut(parsed)) return false

  if (Boolean(event.altKey) !== parsed.alt) return false
  if (Boolean(event.shiftKey) !== parsed.shift) return false

  const ctrl = Boolean(event.ctrlKey)
  const meta = Boolean(event.metaKey)
  if (parsed.primary === 'mod') {
    if (!ctrl && !meta) return false
  } else {
    if (!ctrl || meta) return false
  }

  const keyLower = (event.key ?? '').toLowerCase()
  return keyLower === parsed.keyLower || event.code === parsed.code
}
