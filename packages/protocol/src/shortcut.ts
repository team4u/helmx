/** Browser-safe single-chord plugin command shortcut parser, host-reservation guard, and IME-safe matcher. */
export interface ParsedPluginShortcut {
  readonly canonical: string
  readonly primary: 'mod' | 'ctrl' | 'none'
  readonly bare: boolean
  readonly alt: boolean
  readonly shift: boolean
  readonly key: string
  readonly keyLower: string
  readonly code: string
}

export interface ParsePluginCommandShortcutOptions {
  allowBareKey?: boolean
}

export interface MatchPluginCommandShortcutOptions {
  apple?: boolean
  allowBareKey?: boolean
}

export interface FormatShortcutDisplayOptions {
  apple?: boolean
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
  '.': 'Period', ',': 'Comma', '/': 'Slash', ';': 'Semicolon',
  '[': 'BracketLeft', ']': 'BracketRight', "'": 'Quote', '`': 'Backquote',
  '-': 'Minus', '=': 'Equal', '\\': 'Backslash',
}

function parseShortcutKeyToken(token: string): { key: string; keyLower: string; code: string } | null {
  if (/^[a-zA-Z]$/.test(token)) {
    const upper = token.toUpperCase()
    return { key: upper, keyLower: upper.toLowerCase(), code: `Key${upper}` }
  }
  if (/^[0-9]$/.test(token)) return { key: token, keyLower: token, code: `Digit${token}` }
  const p = Object.hasOwn(PUNCTUATION_KEY_CODES, token) ? PUNCTUATION_KEY_CODES[token] : undefined
  return p !== undefined ? { key: token, keyLower: token, code: p } : null
}

/** Parse `<Mod|Ctrl>[+Alt][+Shift]+<Key>` (or single ASCII letter bare key when `options.allowBareKey` is true). */
export function parsePluginCommandShortcut(raw: string, options?: ParsePluginCommandShortcutOptions): ParsedPluginShortcut | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_SHORTCUT_LENGTH || CONTROL_OR_WHITESPACE_RE.test(trimmed)) return null

  const parts = trimmed.split('+')
  if (parts.length === 1) {
    if (options?.allowBareKey !== true || !/^[a-zA-Z]$/.test(parts[0] ?? '')) return null
    const upper = parts[0]!.toUpperCase()
    return { canonical: upper, primary: 'none', bare: true, alt: false, shift: false, key: upper, keyLower: upper.toLowerCase(), code: `Key${upper}` }
  }
  if (parts.length < 2 || parts.length > 4) return null

  const keyToken = parts[parts.length - 1]
  const parsedKey = keyToken ? parseShortcutKeyToken(keyToken) : null
  if (!parsedKey) return null

  let primary: 'mod' | 'ctrl' | undefined
  let alt = false
  let shift = false
  for (let i = 0; i < parts.length - 1; i += 1) {
    const mod = parts[i]?.toLowerCase()
    if (mod === 'mod' || mod === 'ctrl') {
      if (primary !== undefined) return null
      primary = mod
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
  if (!primary) return null
  const canonical = [primary === 'mod' ? 'Mod' : 'Ctrl', ...(alt ? ['Alt'] : []), ...(shift ? ['Shift'] : []), parsedKey.key].join('+')
  return { canonical, primary, bare: false, alt, shift, ...parsedKey }
}

/** Canonical host-reserved chords that plugin commands cannot claim. */
export const RESERVED_PLUGIN_COMMAND_SHORTCUTS = Object.freeze([
  'Mod+K', 'Mod+/', 'Mod+J', 'Mod+I', 'Mod+B', 'Mod+G', 'Mod+Shift+O', 'Ctrl+;', 'Ctrl+Shift+;', 'Ctrl+L', 'Ctrl+O',
] as const)

export function pluginShortcutConflictKey(shortcut: string | ParsedPluginShortcut, options?: ParsePluginCommandShortcutOptions): string | null {
  const parsed = typeof shortcut === 'string' ? parsePluginCommandShortcut(shortcut, options) : shortcut
  if (!parsed) return null
  return parsed.bare || parsed.primary === 'none'
    ? `bare|||${parsed.code}`
    : `primary|${parsed.alt ? 'alt' : ''}|${parsed.shift ? 'shift' : ''}|${parsed.code}`
}

const RESERVED_SHORTCUT_CONFLICT_KEYS: ReadonlySet<string> = new Set(
  RESERVED_PLUGIN_COMMAND_SHORTCUTS.map((c) => pluginShortcutConflictKey(c)).filter((k): k is string => k !== null),
)

export function isReservedPluginCommandShortcut(shortcut: string | ParsedPluginShortcut, options?: ParsePluginCommandShortcutOptions): boolean {
  const key = pluginShortcutConflictKey(shortcut, options)
  return key !== null && RESERVED_SHORTCUT_CONFLICT_KEYS.has(key)
}

/** Match a keyboard event against a plugin command shortcut chord or screen-scoped bare key. */
export function matchesPluginCommandShortcut(
  event: PluginShortcutKeyEventLike,
  shortcut: string | ParsedPluginShortcut,
  options?: MatchPluginCommandShortcutOptions,
): boolean {
  if (event.isComposing === true) return false
  const parsed = typeof shortcut === 'string' ? parsePluginCommandShortcut(shortcut, { allowBareKey: options?.allowBareKey }) : shortcut
  if (!parsed || isReservedPluginCommandShortcut(parsed)) return false
  if (parsed.bare && typeof shortcut === 'string' && options?.allowBareKey !== true) return false
  if (Boolean(event.altKey) !== parsed.alt || Boolean(event.shiftKey) !== parsed.shift) return false

  const ctrl = Boolean(event.ctrlKey)
  const meta = Boolean(event.metaKey)
  if (parsed.bare || parsed.primary === 'none') {
    if (event.keyCode === 229 || ctrl || meta || Boolean(event.altKey) || Boolean(event.shiftKey)) return false
  } else if (parsed.primary === 'mod') {
    const apple = options?.apple ?? isApplePlatform()
    if (apple ? (!meta || ctrl) : (!ctrl || meta)) return false
  } else if (!ctrl || meta) {
    return false
  }
  return (event.key ?? '').toLowerCase() === parsed.keyLower || event.code === parsed.code
}

export function isApplePlatform(): boolean {
  const nav = (globalThis as { navigator?: { platform?: string; userAgent?: string; userAgentData?: { platform?: string } } }).navigator
  if (!nav) return false
  return /mac|iphone|ipad|ipod/i.test(nav.userAgentData?.platform ?? nav.platform ?? nav.userAgent ?? '')
}

function splitShortcutChordTokens(chord: string): string[] {
  const parts: string[] = []
  let start = 0
  for (let i = 0; i < chord.length; i += 1) {
    if (chord[i] !== '+') continue
    if (i === chord.length - 1 && parts.length > 0 && start === i) { parts.push('+'); return parts }
    if (i > start) parts.push(chord.slice(start, i))
    start = i + 1
  }
  if (start < chord.length) parts.push(chord.slice(start))
  return parts
}

/** Format a canonical shortcut chord into a platform-appropriate display label (`⌘K` on Apple, `Ctrl+K` elsewhere). */
export function formatShortcutDisplay(chord: string, options?: FormatShortcutDisplayOptions): string {
  const trimmed = chord.trim()
  if (trimmed === '') return ''
  const parts = splitShortcutChordTokens(trimmed)
  if (parts.length < 2) return /^[a-zA-Z]$/.test(trimmed) ? trimmed.toUpperCase() : trimmed

  const keyRaw = parts[parts.length - 1] ?? ''
  const key = keyRaw.length === 1 ? keyRaw.toUpperCase() : keyRaw
  let hasMod = false, hasCtrl = false, hasAlt = false, hasShift = false
  for (let i = 0; i < parts.length - 1; i += 1) {
    const token = parts[i]?.toLowerCase()
    if (token === 'mod') hasMod = true
    else if (token === 'ctrl') hasCtrl = true
    else if (token === 'alt' || token === 'opt' || token === 'option') hasAlt = true
    else if (token === 'shift') hasShift = true
    else return trimmed
  }
  if (!hasMod && !hasCtrl && !hasAlt && !hasShift) return trimmed

  if ((options?.apple ?? isApplePlatform()) && !hasCtrl) {
    return `${hasMod ? '⌘' : ''}${hasAlt ? '⌥' : ''}${hasShift ? '⇧' : ''}${key}`
  }
  return [...(hasCtrl || hasMod ? ['Ctrl'] : []), ...(hasAlt ? ['Alt'] : []), ...(hasShift ? ['Shift'] : []), key].join('+')
}
