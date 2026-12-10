/**
 * Shared single-chord plugin command shortcut parser, host-reservation guard, and
 * IME-safe key matcher (browser-safe; zero DOM globals or Node dependencies).
 */

export interface ParsedPluginShortcut {
  /** Normalized canonical chord label for UI display and persistence (e.g. `Ctrl+.`, `Mod+Shift+P`, or bare `N`). */
  readonly canonical: string
  /** Primary modifier: `'mod'` (`Cmd` on Apple, `Ctrl` elsewhere), `'ctrl'` (`Ctrl` everywhere), or `'none'` (screen-scoped bare key). */
  readonly primary: 'mod' | 'ctrl' | 'none'
  /** True when the shortcut is a screen-scoped single-letter bare key with no modifiers. */
  readonly bare: boolean
  readonly alt: boolean
  readonly shift: boolean
  /** Canonical key token (uppercase `A`-`Z`, `0`-`9`, or single punctuation character). */
  readonly key: string
  /** Lowercase key string for case-insensitive comparison against `KeyboardEvent.key`. */
  readonly keyLower: string
  /** Physical KeyboardEvent.code equivalent for IME-safe matching (e.g. `Period`, `KeyP`). */
  readonly code: string
}

export interface ParsePluginCommandShortcutOptions {
  /**
   * Allow a screen-scoped single-letter bare key (`A`-`Z`, normalized to uppercase).
   * Host-reserved bare keys (`/`, `Escape`, `Enter`, `Space`, `Tab`), digits, and punctuation
   * are always rejected as bare keys. Defaults to `false` (global commands strictly require `Mod` or `Ctrl`).
   */
  allowBareKey?: boolean
}

export interface MatchPluginCommandShortcutOptions {
  /** Override platform detection (primarily for tests); defaults to `isApplePlatform()`. */
  apple?: boolean
  /** Allow matching a screen-scoped single-letter bare key (`A`-`Z`). Defaults to `false`. */
  allowBareKey?: boolean
}

export interface PluginShortcutKeyEventLike {
  readonly key?: string
  readonly code?: string
  readonly keyCode?: number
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
 * Parse a single plugin command shortcut chord (`<Mod|Ctrl>[+Alt][+Shift]+<Key>`, max 32 chars),
 * or — when `options.allowBareKey` is `true` for screen-scoped commands — a single ASCII letter
 * bare key (`A`-`Z`, normalized to uppercase).
 * Rejects reserved bare keys (`/`, `Escape`, `Enter`, `Space`, `Tab`), non-letter bare keys,
 * missing primary modifier on global commands, duplicate/mutually-exclusive modifiers,
 * multi-chord strings, control characters, and unsupported key tokens.
 */
export function parsePluginCommandShortcut(
  raw: string,
  options?: ParsePluginCommandShortcutOptions,
): ParsedPluginShortcut | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_SHORTCUT_LENGTH) return null
  if (CONTROL_OR_WHITESPACE_RE.test(trimmed)) return null

  const parts = trimmed.split('+')
  if (parts.length === 1) {
    if (options?.allowBareKey !== true) return null
    const token = parts[0] ?? ''
    if (!/^[a-zA-Z]$/.test(token)) return null
    const upper = token.toUpperCase()
    return {
      canonical: upper,
      primary: 'none',
      bare: true,
      alt: false,
      shift: false,
      key: upper,
      keyLower: upper.toLowerCase(),
      code: `Key${upper}`,
    }
  }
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
    bare: false,
    alt,
    shift,
    key: parsedKey.key,
    keyLower: parsedKey.keyLower,
    code: parsedKey.code,
  }
}

/**
 * Canonical host-reserved chords that plugin commands cannot claim.
 *
 * Host-reserved non-Mod / single-key navigation family (outside plugin chord syntax,
 * documented here as the protocol reference):
 * - `F6` / `Shift+F6`: cycle top-level focus landmarks (sidebar / primary pane / split pane)
 * - `Alt+[` / `Alt+]`: switch previous / next workspace tab
 * - `Alt+W`: close active workspace or right-stage tab
 * - `Alt+Shift+T`: reopen recently closed tab
 * - `Alt+↑` / `Alt+↓`: switch previous / next conversation in sidebar order
 * - `/`: focus search / filter on browse surfaces (never claimable as a bare key)
 * - `Escape`, `Enter`, `Space`, `Tab`: universal UI interaction keys (never claimable as bare keys)
 */
export const RESERVED_PLUGIN_COMMAND_SHORTCUTS = Object.freeze([
  'Mod+K',
  'Mod+/',
  'Mod+J',
  'Mod+I',
  'Mod+B',
  'Mod+G',
  'Mod+Shift+O',
  'Ctrl+;',
  'Ctrl+L',
  'Ctrl+O',
] as const)

/**
 * Conflict-bucket key treating `Mod` and `Ctrl` equivalently because `Mod`
 * resolves to `Ctrl` on Linux and Windows; screen-scoped bare keys occupy a
 * separate `bare|...|<code>` bucket so they never collide with `Mod`/`Ctrl` chords.
 */
export function pluginShortcutConflictKey(
  shortcut: string | ParsedPluginShortcut,
  options?: ParsePluginCommandShortcutOptions,
): string | null {
  const parsed = typeof shortcut === 'string' ? parsePluginCommandShortcut(shortcut, options) : shortcut
  if (parsed === null) return null
  if (parsed.bare || parsed.primary === 'none') {
    return `bare|||${parsed.code}`
  }
  return `primary|${parsed.alt ? 'alt' : ''}|${parsed.shift ? 'shift' : ''}|${parsed.code}`
}

const RESERVED_SHORTCUT_CONFLICT_KEYS: ReadonlySet<string> = new Set(
  RESERVED_PLUGIN_COMMAND_SHORTCUTS
    .map((chord) => pluginShortcutConflictKey(chord))
    .filter((key): key is string => key !== null),
)

/** Returns true when a valid shortcut chord collides with a host-reserved binding. */
export function isReservedPluginCommandShortcut(
  shortcut: string | ParsedPluginShortcut,
  options?: ParsePluginCommandShortcutOptions,
): boolean {
  const key = pluginShortcutConflictKey(shortcut, options)
  return key !== null && RESERVED_SHORTCUT_CONFLICT_KEYS.has(key)
}

/**
 * Match a keyboard event against a declared plugin command shortcut chord or screen-scoped bare key.
 * Returns `false` when composing (`event.isComposing`), invalid, or reserved; enforces strict
 * platform `Mod` semantics (`metaKey && !ctrlKey` on Apple, `ctrlKey && !metaKey` elsewhere),
 * rejects any held modifiers and IME `keyCode === 229` for bare keys, and supports idle IME
 * modifier chords (`key: 'Process', keyCode: 229, isComposing: false`) via physical `event.code`.
 */
export function matchesPluginCommandShortcut(
  event: PluginShortcutKeyEventLike,
  shortcut: string | ParsedPluginShortcut,
  options?: MatchPluginCommandShortcutOptions,
): boolean {
  if (event.isComposing === true) return false
  const parsed =
    typeof shortcut === 'string'
      ? parsePluginCommandShortcut(shortcut, { allowBareKey: options?.allowBareKey })
      : shortcut
  if (parsed === null || isReservedPluginCommandShortcut(parsed)) return false
  if (parsed.bare && typeof shortcut === 'string' && options?.allowBareKey !== true) return false

  if (Boolean(event.altKey) !== parsed.alt) return false
  if (Boolean(event.shiftKey) !== parsed.shift) return false

  const ctrl = Boolean(event.ctrlKey)
  const meta = Boolean(event.metaKey)
  if (parsed.bare || parsed.primary === 'none') {
    if (event.keyCode === 229 || ctrl || meta || Boolean(event.altKey) || Boolean(event.shiftKey)) return false
  } else if (parsed.primary === 'mod') {
    const apple = options?.apple ?? isApplePlatform()
    if (apple) {
      if (!meta || ctrl) return false
    } else {
      if (!ctrl || meta) return false
    }
  } else {
    if (!ctrl || meta) return false
  }

  const keyLower = (event.key ?? '').toLowerCase()
  return keyLower === parsed.keyLower || event.code === parsed.code
}

/**
 * Returns true on Apple platforms (macOS / iPadOS / iOS) where `Mod` maps to `⌘`
 * and `Alt` maps to `⌥`. Safe under SSR / Node (returns `false` when `navigator`
 * is absent).
 */
export function isApplePlatform(): boolean {
  const nav = (globalThis as { navigator?: { platform?: string; userAgent?: string; userAgentData?: { platform?: string } } }).navigator
  if (nav === undefined) return false
  const platform = nav.userAgentData?.platform ?? nav.platform ?? nav.userAgent ?? ''
  return /mac|iphone|ipad|ipod/i.test(platform)
}

export interface FormatShortcutDisplayOptions {
  /** Override platform detection (primarily for tests); defaults to `isApplePlatform()`. */
  apple?: boolean
}

function splitShortcutChordTokens(chord: string): string[] {
  const parts: string[] = []
  let start = 0
  for (let i = 0; i < chord.length; i += 1) {
    if (chord[i] === '+') {
      // Preserve a literal '+' key token at the end (e.g. "Mod++" or "Ctrl+Shift++").
      if (i === chord.length - 1 && parts.length > 0 && start === i) {
        parts.push('+')
        return parts
      }
      if (i > start) {
        parts.push(chord.slice(start, i))
      }
      start = i + 1
    }
  }
  if (start < chord.length) {
    parts.push(chord.slice(start))
  }
  return parts
}

/**
 * Format a canonical shortcut chord (e.g. `Mod+K`, `Mod+Shift+O`, `Mod+Alt+T`,
 * `Alt+W`, `Ctrl+.`, `Ctrl+Shift+/`) into the platform-appropriate display label.
 *
 * Rules:
 * - On Apple platforms: `Mod` -> `⌘`, `Alt` -> `⌥`, `Shift` -> `⇧` in compact
 *   symbol form (`⌘K`, `⌘⇧O`, `⌘⌥T`, `⌥W`, `⌥↑`); explicit `Ctrl` stays
 *   `Ctrl+` with `+` separators (`Ctrl+L`, `Ctrl+.`, `Ctrl+Shift+/`) so physical
 *   Control shortcuts never collide visually with Command (`⌘`).
 * - On non-Apple platforms (and SSR): `Mod` -> `Ctrl`, joined with `+`
 *   (`Ctrl+K`, `Ctrl+Shift+O`, `Ctrl+Alt+T`, `Alt+W`, `Ctrl+.`).
 * - Strings without recognized modifiers (e.g. `Enter`, `Esc`, `Esc × 2`) are
 *   returned trimmed verbatim.
 */
export function formatShortcutDisplay(
  chord: string,
  options?: FormatShortcutDisplayOptions,
): string {
  const trimmed = chord.trim()
  if (trimmed === '') return ''
  const parts = splitShortcutChordTokens(trimmed)
  if (parts.length < 2) {
    return /^[a-zA-Z]$/.test(trimmed) ? trimmed.toUpperCase() : trimmed
  }

  const keyRaw = parts[parts.length - 1] ?? ''
  const key = keyRaw.length === 1 ? keyRaw.toUpperCase() : keyRaw
  let hasMod = false
  let hasCtrl = false
  let hasAlt = false
  let hasShift = false

  for (let i = 0; i < parts.length - 1; i += 1) {
    const token = parts[i]?.toLowerCase()
    if (token === 'mod') {
      hasMod = true
    } else if (token === 'ctrl') {
      hasCtrl = true
    } else if (token === 'alt' || token === 'opt' || token === 'option') {
      hasAlt = true
    } else if (token === 'shift') {
      hasShift = true
    } else {
      return trimmed
    }
  }

  if (!hasMod && !hasCtrl && !hasAlt && !hasShift) {
    return trimmed
  }

  const apple = options?.apple ?? isApplePlatform()
  if (apple && !hasCtrl) {
    let prefix = ''
    if (hasMod) prefix += '⌘'
    if (hasAlt) prefix += '⌥'
    if (hasShift) prefix += '⇧'
    return `${prefix}${key}`
  }

  const out: string[] = []
  if (hasCtrl || hasMod) out.push('Ctrl')
  if (hasAlt) out.push('Alt')
  if (hasShift) out.push('Shift')
  out.push(key)
  return out.join('+')
}
