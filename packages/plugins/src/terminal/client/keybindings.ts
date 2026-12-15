/**
 * Multi-step macro keybinding engine, 3-modifier (`Ctrl`/`Alt`/`Shift`) state machine &
 * VT/ANSI encoder, chord recorder, bracketed-paste sanitizer, SendBox dispatcher, xterm
 * mobile textarea hard-lock, `@`/`/` helpers, and bilingual UI copy for `builtin:terminal`.
 * Pure TypeScript module (zero React components; Fast Refresh safe).
 */
import type { HelmxIconName, LocalizedText } from '@helmx/ui'
import type {
  TerminalKeybinding, TerminalKeybindingStep, TerminalKeybindingTarget,
  TerminalPreferencesDoc, TerminalWorkspaceFileItem,
} from '../contracts.js'
import { decodeKeySequenceInput } from './mobile-helpers.ts'
import { asRecord, opt, parseRecordList, readFiniteNum, readStr, readTrimmed, readUniqueStringList } from './parse-helpers.ts'

export const TERMINAL_PREFERENCES_DOC = 'preferences' as const
export const DEFAULT_SHORTCUT_STEP_DELAY_MS = 40
export const DEFAULT_SENDBOX_SUBMIT_DELAY_MS = 40
export const MIN_SENDBOX_HEIGHT = 30
export const MAX_SENDBOX_HEIGHT = 120
export const MODIFIER_DOUBLE_TAP_MS = 350
export const MAX_KEYBINDING_STEPS = 32
export const MAX_STEP_TEXT_LENGTH = 4000
export const TERMINAL_TEMPLATE_SLOT_FORMATS = ['directory', 'file'] as const
export const PROCESS_SCOPE_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/
export const CLIENT_INTERACTIVE_SHELLS: ReadonlySet<string> = new Set(
  'sh bash zsh fish dash ash ksh csh tcsh nu nushell elvish xonsh pwsh powershell cmd'.split(' '),
)
const WINDOWS_EXECUTABLE_SUFFIX_RE = /\.(?:exe|cmd|bat)$/i
export const MIN_DELAY_MS = 10
export const MAX_DELAY_MS = 5000
const MAX_SENDBOX_HISTORY = 30

export function clampSendBoxHeight(scrollHeight: number): number {
  return !Number.isFinite(scrollHeight) || scrollHeight <= 0
    ? MIN_SENDBOX_HEIGHT : Math.min(Math.max(scrollHeight, MIN_SENDBOX_HEIGHT), MAX_SENDBOX_HEIGHT)
}
export const SHORTCUT_ICON_OPTIONS: readonly HelmxIconName[] = [
  'zap', 'terminal', 'check', 'play', 'sparkles', 'shield', 'arrow-down', 'corner-down-left', 'corner-down-right', 'key', 'code',
]
export function resolveShortcutIcon(icon: string | undefined): HelmxIconName {
  return icon && (SHORTCUT_ICON_OPTIONS as readonly string[]).includes(icon) ? (icon as HelmxIconName) : 'zap'
}

// Single source of truth for named keys: [key, chordLabel, displayLabel, ansi, browserKey?]
const BASE_KEY_SPECS: ReadonlyArray<readonly [string, string | null, string, string, string?]> = [
  ['Tab', 'Tab', 'Tab', '\t', 'Tab'], ['Escape', 'Esc', 'Esc', '\x1b', 'Escape'],
  ['Enter', 'Enter', '↵', '\r', 'Enter'], ['BTab', null, 'Shift+Tab', '\x1b[Z'],
  ['BSpace', 'BS', 'BS', '\x7f', 'Backspace'], ['Up', '↑', '↑', '\x1b[A', 'ArrowUp'],
  ['Down', '↓', '↓', '\x1b[B', 'ArrowDown'], ['Left', '←', '←', '\x1b[D', 'ArrowLeft'],
  ['Right', '→', '→', '\x1b[C', 'ArrowRight'], ['Home', 'Home', 'Home', '\x1b[H', 'Home'],
  ['End', 'End', 'End', '\x1b[F', 'End'], ['PageUp', 'PgUp', 'PgUp', '\x1b[5~', 'PageUp'],
  ['PageDown', 'PgDn', 'PgDn', '\x1b[6~', 'PageDown'],
]
const FN_SEQS = [
  '\x1bOP', '\x1bOQ', '\x1bOR', '\x1bOS', '\x1b[15~', '\x1b[17~',
  '\x1b[18~', '\x1b[19~', '\x1b[20~', '\x1b[21~', '\x1b[23~', '\x1b[24~',
] as const

export const ALLOWED_NAMED_KEYS: ReadonlySet<string> = new Set([
  ...BASE_KEY_SPECS.map((s) => s[0]),
  ...Array.from({ length: 26 }, (_, i) => String.fromCharCode(97 + i)).flatMap((c) => [`C-${c}`, `M-${c}`]),
  ...FN_SEQS.map((_, i) => `F${i + 1}`),
])
export function isAllowedNamedKey(key: string): boolean { return ALLOWED_NAMED_KEYS.has(key) }

export type { TerminalKeybinding, TerminalKeybindingStep, TerminalKeybindingTarget, TerminalPreferencesDoc }
export type MobileBottomPanel = 'none' | 'sendbox' | 'virtual-keyboard' | 'shortcuts'
export type MobileDeckTab = 'shortcuts' | 'fn' | 'keyboard'
export type MacroEditorMode = 'command' | 'chord' | 'sequence'
export type MacroCommandDispatchMode = 'execute' | 'insert' | 'sendbox'
export interface MacroCommandDraft { text: string; dispatch: MacroCommandDispatchMode }
export interface MacroChordDraft { ctrl: boolean; alt: boolean; shift: boolean; key: string }
export interface InferredMacroDraft { mode: MacroEditorMode; command: MacroCommandDraft; chord: MacroChordDraft; steps: TerminalKeybindingStep[] }
export type MobileModifierName = 'ctrl' | 'alt' | 'shift'
export type MobileModifierMode = 'off' | 'once' | 'locked'
export interface MobileModifierState { ctrl: MobileModifierMode; alt: MobileModifierMode; shift: MobileModifierMode }
export const INITIAL_MOBILE_MODIFIERS: MobileModifierState = { ctrl: 'off', alt: 'off', shift: 'off' }
export type WorkspaceFileItem = TerminalWorkspaceFileItem
export interface XtermMobileLockTarget { textarea?: HTMLTextAreaElement | null; blur?: () => void }
export interface XtermSendBoxTarget extends XtermMobileLockTarget { paste?: (data: string) => void; modes?: { bracketedPasteMode?: boolean } }

// --- 3-Modifier State Machine & VT/ANSI Encoder ---
const CSI_OR_SS3_RE = /^\x1b(?:\[([ABCDHF])|O([PQRS]))$/
const TILDE_SEQ_RE = /^\x1b\[(\d+)~$/
export function advanceMobileModifierMode(current: MobileModifierMode, isDoubleTap: boolean): MobileModifierMode {
  return current === 'off' ? 'once' : current === 'once' && isDoubleTap ? 'locked' : 'off'
}
export function hasActiveMobileModifier(m: MobileModifierState): boolean { return m.ctrl !== 'off' || m.alt !== 'off' || m.shift !== 'off' }
export function hasLockedMobileModifier(m: MobileModifierState): boolean { return m.ctrl === 'locked' || m.alt === 'locked' || m.shift === 'locked' }
export function consumeOneShotModifiers(m: MobileModifierState): MobileModifierState {
  if (m.ctrl !== 'once' && m.alt !== 'once' && m.shift !== 'once') return m
  return { ctrl: m.ctrl === 'once' ? 'off' : m.ctrl, alt: m.alt === 'once' ? 'off' : m.alt, shift: m.shift === 'once' ? 'off' : m.shift }
}
export function formatActiveModifiersLabel(m: MobileModifierState): string {
  return (['ctrl', 'alt', 'shift'] as const).filter((k) => m[k] !== 'off').map((k) => k.toUpperCase()).join('+')
}
export function applyMobileModifiersToInput(raw: string, modifiers: MobileModifierState): string {
  if (raw === '' || !hasActiveMobileModifier(modifiers)) return raw
  const ctrl = modifiers.ctrl !== 'off', alt = modifiers.alt !== 'off', shift = modifiers.shift !== 'off'
  const mod = 1 + (shift ? 1 : 0) + (alt ? 2 : 0) + (ctrl ? 4 : 0)
  const esc = (s: string): string => (alt ? `\x1b${s}` : s)
  if (raw === '\t') return ctrl ? `\x1b[9;${mod}u` : shift ? esc('\x1b[Z') : esc('\t')
  if (raw === '\x1b') return mod > 1 ? `\x1b[27;${mod}u` : '\x1b'
  if (raw === '\r' || raw === '\n') return shift || (ctrl && alt) ? `\x1b[13;${mod}u` : ctrl ? '\n' : esc('\r')
  if (raw === '\x7f' || raw === '\x08') return shift || (ctrl && alt) ? `\x1b[127;${mod}u` : alt ? '\x1b\x7f' : ctrl ? '\x08' : '\x7f'
  if (raw === ' ') return shift ? `\x1b[32;${mod}u` : esc(ctrl ? '\x00' : ' ')
  if (raw === '\x1b[3~') return alt && !ctrl && !shift ? '\x1b\x1b[3~' : mod > 1 ? `\x1b[3;${mod}~` : '\x1b[3~'
  const csi = raw.match(CSI_OR_SS3_RE)
  if (csi) return mod > 1 ? `\x1b[1;${mod}${csi[1] ?? csi[2]!}` : raw
  const tilde = raw.match(TILDE_SEQ_RE)
  if (tilde) return mod > 1 ? `\x1b[${tilde[1]!};${mod}~` : raw
  if (raw.length === 1) {
    if (ctrl) {
      if (shift) { const lo = raw.toLowerCase().charCodeAt(0); return lo >= 33 && lo <= 126 ? `\x1b[${lo};${mod}u` : esc(raw) }
      const hi = raw.toUpperCase().charCodeAt(0)
      if (hi >= 64 && hi <= 95) return esc(String.fromCharCode(hi - 64))
      const code = raw.charCodeAt(0)
      return code >= 33 && code <= 126 ? `\x1b[${code};${mod}u` : esc(raw)
    }
    return esc(shift ? raw.toUpperCase() : raw)
  }
  return esc(raw)
}
export function extractSendBoxModifiedInput(prevText: string, nextText: string): string | null {
  const diff = nextText.length - prevText.length
  if (diff !== 1 && diff !== -1) return null
  const minLen = Math.min(prevText.length, nextText.length)
  let p = 0
  while (p < minLen && prevText[p] === nextText[p]) p += 1
  if (diff === 1) return prevText.slice(p) === nextText.slice(p + 1) ? (nextText[p]! === '\n' ? '\r' : nextText[p]!) : null
  return prevText.slice(p + 1) === nextText.slice(p) ? '\x7f' : null
}

// --- Built-in Agent Macros & Mobile Toolbar Catalog ---
const delayEnter = (first: TerminalKeybindingStep): TerminalKeybindingStep[] => [
  first, { kind: 'delay', value: '40', delayMs: 40 }, { kind: 'key', value: 'Enter' },
]
export const DEFAULT_AGENT_KEYBINDINGS: readonly TerminalKeybinding[] = [
  { id: 'kb-shift-tab', label: 'Shift+Tab', icon: 'zap', steps: [{ kind: 'key', value: 'BTab' }], showInDesktop: true, builtin: true },
  { id: 'kb-yes-enter', label: 'y+↵', icon: 'check', showInDesktop: true, builtin: true, steps: delayEnter({ kind: 'text', value: 'y' }) },
  { id: 'kb-down-enter', label: '↓+↵', icon: 'arrow-down', showInDesktop: true, builtin: true, steps: delayEnter({ kind: 'key', value: 'Down' }) },
  { id: 'kb-esc', label: 'Esc', icon: 'shield', steps: [{ kind: 'key', value: 'Escape' }], showInDesktop: true, builtin: true },
  { id: 'kb-compact', label: '/compact', icon: 'sparkles', showInDesktop: true, builtin: true, steps: delayEnter({ kind: 'text', value: '/compact' }) },
  { id: 'kb-enter', label: 'Enter', icon: 'corner-down-left', steps: [{ kind: 'key', value: 'Enter' }], showInDesktop: false, builtin: true },
]

export type BuiltinMobileToolbarSpecialAction = 'sendbox' | 'keyboard' | 'shortcuts' | 'select'
export type MobileToolbarDisplayMode = 'icon' | 'text'
export interface BuiltinMobileToolbarItem {
  id: string; label: string; sequence: string; category: 'tool' | 'modifier' | 'key'
  modifier?: MobileModifierName; specialAction?: BuiltinMobileToolbarSpecialAction
  direct?: boolean; repeatable?: boolean; danger?: boolean; icon?: HelmxIconName; displayMode?: MobileToolbarDisplayMode
}
export const BUILTIN_MOBILE_TOOLBAR_ITEMS: readonly BuiltinMobileToolbarItem[] = [
  ...([['sendbox', 'Quick Input', 'message-square'], ['keyboard', 'Keyboard', 'keyboard'], ['shortcuts', 'Shortcuts', 'zap'], ['select', 'Select', 'copy']] as const)
    .map(([id, label, icon]): BuiltinMobileToolbarItem => ({ id, label, sequence: '', category: 'tool', specialAction: id, icon })),
  ...(['ctrl', 'alt', 'shift'] as const).map((id): BuiltinMobileToolbarItem => ({ id, label: id[0]!.toUpperCase() + id.slice(1), sequence: '', category: 'modifier', modifier: id })),
  ...(
    [
      ['esc', 'Esc', '\x1b'], ['tab', 'Tab', '\t'],
      ['shift-tab', 'S-Tab', '\x1b[Z', { direct: true }], ['ctrl-c', '^C', '\x03', { direct: true }],
      ['ctrl-d', '^D', '\x04', { direct: true }], ['ctrl-l', '^L', '\x0c', { direct: true }],
      ['arrow-left', '←', '\x1b[D', { repeatable: true, icon: 'arrow-left', displayMode: 'icon' }],
      ['arrow-down', '↓', '\x1b[B', { repeatable: true, icon: 'arrow-down', displayMode: 'icon' }],
      ['arrow-up', '↑', '\x1b[A', { repeatable: true, icon: 'arrow-up', displayMode: 'icon' }],
      ['arrow-right', '→', '\x1b[C', { repeatable: true, icon: 'arrow-right', displayMode: 'icon' }],
      ['enter', '↵', '\r', { icon: 'corner-down-left', displayMode: 'icon' }],
      ['backspace', 'BS', '\x7f', { repeatable: true, icon: 'delete', displayMode: 'icon' }],
      ['space', 'Spc', ' '], ['slash', '/', '/'], ['pipe', '|', '|'], ['tilde', '~', '~'], ['minus', '-', '-'],
    ] as ReadonlyArray<readonly [string, string, string, Partial<BuiltinMobileToolbarItem>?]>
  ).map(([id, label, sequence, extra]): BuiltinMobileToolbarItem => ({ id, label, sequence, category: 'key', ...extra })),
]
export const DEFAULT_MOBILE_TOOLBAR_IDS: readonly string[] = Object.freeze([
  'shortcuts', 'sendbox', 'esc', 'tab', 'ctrl', 'alt', 'shift',
  'arrow-left', 'arrow-down', 'arrow-up', 'arrow-right', 'enter', 'shift-tab', 'ctrl-c',
])

export interface MobileDeckKeySpec { id: string; label: string; sequence: string; direct?: boolean }
const mapSpecs = (rows: readonly (readonly [string, string, string, boolean?])[]): readonly MobileDeckKeySpec[] =>
  Object.freeze(rows.map(([id, label, sequence, direct]) => (direct ? { id, label, sequence, direct } : { id, label, sequence })))
export const MOBILE_DECK_CONTROL_KEYS = mapSpecs([
  ['ctrl-c', '^C', '\x03', true], ['ctrl-d', '^D', '\x04', true], ['ctrl-z', '^Z', '\x1a', true],
  ['ctrl-r', '^R', '\x12', true], ['ctrl-l', '^L', '\x0c', true], ['shift-tab', 'S-Tab', '\x1b[Z', true],
])
export const MOBILE_DECK_NAV_KEYS = mapSpecs([
  ['home', 'Home', '\x1b[H'], ['end', 'End', '\x1b[F'], ['pgup', 'PgUp', '\x1b[5~'],
  ['pgdn', 'PgDn', '\x1b[6~'], ['ins', 'Ins', '\x1b[2~'], ['del', 'Del', '\x1b[3~'],
])
export const MOBILE_DECK_FN_KEYS: readonly MobileDeckKeySpec[] = Object.freeze(FN_SEQS.map((sequence, i) => ({ id: `f${i + 1}`, label: `F${i + 1}`, sequence })))
export const MOBILE_DECK_SYMBOL_KEYS: readonly MobileDeckKeySpec[] = Object.freeze(
  [
    ['sym-pipe', '|'], ['sym-tilde', '~'], ['sym-slash', '/'], ['sym-minus', '-'], ['sym-under', '_'], ['sym-bslash', '\\'],
    ['sym-tick', '`'], ['sym-dollar', '$'], ['sym-star', '*'], ['sym-amp', '&'], ['sym-lbrack', '['], ['sym-rbrack', ']'],
  ].map(([id, s]) => ({ id: id!, label: s!, sequence: s! })),
)
export const CHORD_BASE_KEY_OPTIONS: readonly { key: string; label: string; sequence: string }[] = Object.freeze([
  ...BASE_KEY_SPECS.slice(0, 5).filter((s) => s[1] !== null).map(([key, label, , sequence]) => ({ key, label: label!, sequence })),
  { key: 'Space', label: 'Space', sequence: ' ' },
  ...BASE_KEY_SPECS.slice(5).map(([key, label, , sequence]) => ({ key, label: label!, sequence })),
  ...MOBILE_DECK_FN_KEYS.map((f) => ({ key: f.label, label: f.label, sequence: f.sequence })),
])
const CHORD_BASE_BY_KEY = new Map(CHORD_BASE_KEY_OPTIONS.map((o) => [o.key, o]))

const buildCopy = <const T extends Record<string, readonly [string, string?]>>(table: T) =>
  Object.fromEntries(Object.entries(table).map(([k, [en, zh]]) => [k, { en, 'zh-CN': zh ?? en }])) as { readonly [K in keyof T]: LocalizedText }
const TOOLBAR_ITEM_HUMAN_LABELS: Readonly<Record<string, LocalizedText>> = buildCopy({
  sendbox: ['Quick Input', '快捷输入'], keyboard: ['Raw Keyboard', '裸键键盘'], shortcuts: ['Deck (Macros & Fn)', '快捷宏与扩展键'], select: ['Select Text', '自由选区'],
  ctrl: ['Ctrl'], alt: ['Alt'], shift: ['Shift'], esc: ['Esc'], tab: ['Tab'], 'shift-tab': ['Shift+Tab'], 'ctrl-c': ['Ctrl+C'], 'ctrl-d': ['Ctrl+D'], 'ctrl-l': ['Ctrl+L'],
  'arrow-left': ['Left Arrow', '左方向键'], 'arrow-down': ['Down Arrow', '下方向键'], 'arrow-up': ['Up Arrow', '上方向键'], 'arrow-right': ['Right Arrow', '右方向键'],
  enter: ['Enter', '回车'], backspace: ['Backspace', '退格'], space: ['Space', '空格'], slash: ['Slash (/)', '斜杠 (/)'], pipe: ['Pipe (|)', '管道符 (|)'], tilde: ['Tilde (~)', '波浪号 (~)'], minus: ['Dash (-)', '连字符 (-)'],
})
export function getToolbarItemLocalizedLabel(id: string, resolved: ResolvedMobileToolbarItem | null, translate: (text: LocalizedText) => string): string {
  if (resolved?.kind === 'keybinding') return resolved.label
  const copy = TOOLBAR_ITEM_HUMAN_LABELS[resolved?.id ?? id]
  return copy ? translate(copy) : resolved?.label ?? id
}

export interface ResolvedMobileToolbarItem {
  id: string; kind: 'builtin' | 'keybinding'; label: string; sequence?: string
  modifier?: MobileModifierName; specialAction?: BuiltinMobileToolbarSpecialAction
  icon?: HelmxIconName; displayMode?: MobileToolbarDisplayMode
  direct?: boolean; repeatable?: boolean; danger?: boolean; keybinding?: TerminalKeybinding
}
const BUILTIN_TOOLBAR_BY_ID = new Map(BUILTIN_MOBILE_TOOLBAR_ITEMS.map((item) => [item.id, item]))
const TOOLBAR_ID_ALIASES: Readonly<Record<string, string>> = {
  up: 'arrow-up', down: 'arrow-down', left: 'arrow-left', right: 'arrow-right', 'virtual-keyboard': 'keyboard', keybindings: 'shortcuts',
}
export function resolveMobileToolbarItem(id: string, keybindings: readonly TerminalKeybinding[]): ResolvedMobileToolbarItem | null {
  if (id.startsWith('kb:')) {
    const kb = keybindings.find((e) => e.id === id.slice(3))
    return kb ? { id, kind: 'keybinding', label: kb.label, ...opt('icon', kb.icon as HelmxIconName | undefined), keybinding: kb } : null
  }
  const stripped = id.startsWith('builtin:') ? id.slice(8) : id
  const b = BUILTIN_TOOLBAR_BY_ID.get(TOOLBAR_ID_ALIASES[stripped] ?? stripped)
  if (!b) return null
  return {
    id: b.id, kind: 'builtin', label: b.label, sequence: b.sequence,
    ...opt('modifier', b.modifier), ...opt('specialAction', b.specialAction), ...opt('icon', b.icon), ...opt('displayMode', b.displayMode),
    ...(b.direct === true ? { direct: true } : {}), ...(b.repeatable === true ? { repeatable: true } : {}), ...(b.danger === true ? { danger: true } : {}),
  }
}

// --- Defensive Preferences, Process Scopes & Draft Builders ---
export function clampDelayMs(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : Number(raw)
  return Number.isFinite(n) ? Math.max(MIN_DELAY_MS, Math.min(MAX_DELAY_MS, Math.round(n))) : 100
}
export function getStepDelayMs(step: TerminalKeybindingStep): number {
  return step.delayMs !== undefined && Number.isFinite(step.delayMs) ? clampDelayMs(step.delayMs) : clampDelayMs(step.value)
}
function parseKeybindingStep(raw: unknown): TerminalKeybindingStep | null {
  const rec = asRecord(raw), kind = rec?.['kind']
  if (!rec || (kind !== 'key' && kind !== 'text' && kind !== 'delay' && kind !== 'raw')) return null
  const val = readStr(rec, 'value') ?? ''
  if (kind === 'delay') { const ms = clampDelayMs(rec['delayMs'] !== undefined ? rec['delayMs'] : val); return { kind: 'delay', value: String(ms), delayMs: ms } }
  if (kind === 'key') { const t = val.trim(); return isAllowedNamedKey(t) ? { kind: 'key', value: t } : null }
  return val === '' ? null : { kind, value: val.slice(0, MAX_STEP_TEXT_LENGTH) }
}
const cloneDefaultKeybindings = (): TerminalKeybinding[] => DEFAULT_AGENT_KEYBINDINGS.map((kb) => ({ ...kb, steps: kb.steps.map((s) => ({ ...s })) }))

export function normalizeProcessScope(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? ''
  if (trimmed === '') return ''
  const noDash = trimmed.startsWith('-') ? trimmed.slice(1) : trimmed
  const slashIdx = Math.max(noDash.lastIndexOf('/'), noDash.lastIndexOf('\\'))
  const base = (slashIdx >= 0 ? noDash.slice(slashIdx + 1) : noDash).replace(WINDOWS_EXECUTABLE_SUFFIX_RE, '').toLowerCase()
  return PROCESS_SCOPE_PATTERN.test(base) ? base : ''
}
function collectUniqueScopes(items: Iterable<unknown>, max = Infinity): string[] {
  const seen = new Set<string>(), out: string[] = []
  for (const entry of items) {
    if (typeof entry !== 'string') continue
    const norm = normalizeProcessScope(entry)
    if (norm !== '' && !seen.has(norm)) { seen.add(norm); out.push(norm); if (out.length >= max) break }
  }
  return out
}
export function parseProcessScopesInput(raw: string): string[] { return collectUniqueScopes(raw.split(/[\s,，;；]+/)) }
export function parsePersistedProcessOverride(raw: unknown): string | null | undefined {
  return raw === null ? null : typeof raw !== 'string' ? undefined : (normalizeProcessScope(raw) || null)
}
export function parsePreferencesDoc(raw: unknown): TerminalPreferencesDoc {
  const rec = asRecord(raw)
  if (!rec) return { keybindings: cloneDefaultKeybindings(), mobileToolbarIds: [...DEFAULT_MOBILE_TOOLBAR_IDS], updatedAt: 0 }
  let keybindings: TerminalKeybinding[]
  if (Array.isArray(rec['keybindings'])) {
    const seenIds = new Set<string>()
    keybindings = []
    for (const entry of rec['keybindings']) {
      const item = asRecord(entry), id = item ? readTrimmed(item, 'id') : undefined, label = item ? readTrimmed(item, 'label') : undefined
      if (!item || !Array.isArray(item['steps']) || !id || !label || seenIds.has(id)) continue
      const steps: TerminalKeybindingStep[] = []
      for (const s of item['steps']) { if (steps.length >= MAX_KEYBINDING_STEPS) break; const p = parseKeybindingStep(s); if (p) steps.push(p) }
      if (steps.length === 0) continue
      const rawIcon = readTrimmed(item, 'icon'), icon = rawIcon && /^[a-z0-9][a-z0-9-]{0,31}$/.test(rawIcon) ? rawIcon : undefined
      const processes = Array.isArray(item['processes']) ? collectUniqueScopes(item['processes'], 16) : []
      const target: TerminalKeybindingTarget | undefined = item['target'] === 'sendbox' || item['target'] === 'terminal' ? item['target'] : undefined
      seenIds.add(id)
      keybindings.push({
        id, label: label.slice(0, 48), ...opt('icon', icon), steps, showInDesktop: item['showInDesktop'] !== false,
        ...opt('processes', processes.length > 0 ? processes : undefined), ...opt('target', target), ...(item['builtin'] === true ? { builtin: true } : {}),
      })
    }
  } else keybindings = cloneDefaultKeybindings()
  const mobileToolbarIds = Array.isArray(rec['mobileToolbarIds']) ? readUniqueStringList(rec, 'mobileToolbarIds') : [...DEFAULT_MOBILE_TOOLBAR_IDS]
  return { keybindings, mobileToolbarIds, updatedAt: readFiniteNum(rec, 'updatedAt', 0) }
}
export function parseMobileDeckTab(raw: unknown): MobileDeckTab | undefined {
  return raw === 'shortcuts' || raw === 'fn' || raw === 'keyboard' ? raw : undefined
}
const RAW_ESCAPE_CHARS: Readonly<Record<number, string>> = { 0x1b: '\\e', 0x0d: '\\r', 0x0a: '\\n', 0x09: '\\t', 0x5c: '\\\\' }
export function encodeRawEscapeLiteral(sequence: string): string {
  let out = ''
  for (let i = 0; i < sequence.length; i += 1) {
    const c = sequence.charCodeAt(i)
    out += RAW_ESCAPE_CHARS[c] ?? (c < 0x20 || c === 0x7f ? `\\x${c.toString(16).padStart(2, '0')}` : sequence[i]!)
  }
  return out
}
export function buildMacroStepsFromCommand(draft: MacroCommandDraft): { steps: TerminalKeybindingStep[]; target: TerminalKeybindingTarget } {
  const target: TerminalKeybindingTarget = draft.dispatch === 'sendbox' ? 'sendbox' : 'terminal'
  if (draft.text === '') return { steps: [], target }
  return draft.dispatch !== 'execute' ? { steps: [{ kind: 'text', value: draft.text }], target } : { steps: delayEnter({ kind: 'text', value: draft.text }), target: 'terminal' }
}
export function buildMacroStepsFromChord(draft: MacroChordDraft): TerminalKeybindingStep[] {
  const baseKey = draft.key.trim()
  if (baseKey === '') return []
  const { ctrl, alt, shift } = draft
  const modState: MobileModifierState = { ctrl: ctrl ? 'once' : 'off', alt: alt ? 'once' : 'off', shift: shift ? 'once' : 'off' }
  if (baseKey === 'Tab' && shift && !ctrl && !alt) return [{ kind: 'key', value: 'BTab' }]
  if (baseKey.length === 1 && /^[a-zA-Z]$/.test(baseKey)) {
    const lower = baseKey.toLowerCase()
    if (ctrl && !alt && !shift) return [{ kind: 'key', value: `C-${lower}` }]
    if (alt && !ctrl && !shift) return [{ kind: 'key', value: `M-${lower}` }]
    if (!ctrl && !alt) return [{ kind: 'text', value: shift ? lower.toUpperCase() : lower }]
    return [{ kind: 'raw', value: encodeRawEscapeLiteral(applyMobileModifiersToInput(lower, modState)) }]
  }
  if (!ctrl && !alt && !shift && isAllowedNamedKey(baseKey)) return [{ kind: 'key', value: baseKey }]
  const rawBase = CHORD_BASE_BY_KEY.get(baseKey)?.sequence ?? (baseKey.length === 1 ? baseKey : '')
  if (rawBase === '') return []
  const encoded = applyMobileModifiersToInput(rawBase, modState)
  return encoded === rawBase && !ctrl && !alt && !shift ? [{ kind: 'text', value: rawBase }] : [{ kind: 'raw', value: encodeRawEscapeLiteral(encoded) }]
}
export function formatMacroChordLabel(draft: MacroChordDraft): string {
  const baseKey = draft.key.trim()
  if (baseKey === '') return ''
  const parts = [draft.ctrl && 'Ctrl', draft.alt && 'Alt', draft.shift && 'Shift'].filter(Boolean) as string[]
  const baseOpt = CHORD_BASE_BY_KEY.get(baseKey)
  parts.push(baseOpt ? baseOpt.label : baseKey.length === 1 ? baseKey.toUpperCase() : baseKey)
  return parts.join('+')
}
export function suggestMacroLabel(mode: MacroEditorMode, command: MacroCommandDraft, chord: MacroChordDraft, steps: readonly TerminalKeybindingStep[]): string {
  if (mode === 'command') return (command.text.split('\n')[0]?.trim() ?? '').slice(0, 28)
  return mode === 'chord' ? formatMacroChordLabel(chord) : formatKeybindingStepsSummary(steps).slice(0, 28)
}
export function inferMacroEditorDraft(binding: Pick<TerminalKeybinding, 'steps' | 'target'>): InferredMacroDraft {
  const steps = binding.steps.map((s) => ({ ...s }))
  const command: MacroCommandDraft = { text: '', dispatch: 'execute' }
  const chord: MacroChordDraft = { ctrl: false, alt: false, shift: false, key: '' }
  if (binding.target === 'sendbox') return { mode: 'command', command: { text: extractKeybindingSendBoxText(binding as TerminalKeybinding), dispatch: 'sendbox' }, chord, steps }
  if (steps.length === 1) {
    const only = steps[0]!
    if (only.kind === 'text') return { mode: 'command', command: { text: only.value, dispatch: 'insert' }, chord, steps }
    if (only.kind === 'key') {
      const c: MacroChordDraft = only.value === 'BTab' ? { ctrl: false, alt: false, shift: true, key: 'Tab' }
        : only.value.startsWith('C-') && only.value.length === 3 ? { ctrl: true, alt: false, shift: false, key: only.value[2]! }
        : only.value.startsWith('M-') && only.value.length === 3 ? { ctrl: false, alt: true, shift: false, key: only.value[2]! }
        : { ctrl: false, alt: false, shift: false, key: only.value }
      return { mode: 'chord', command, chord: c, steps }
    }
  }
  const last = steps.at(-1)
  if (steps[0]?.kind === 'text' && last?.kind === 'key' && last.value === 'Enter' && (steps.length === 2 || (steps.length === 3 && steps[1]!.kind === 'delay'))) {
    return { mode: 'command', command: { text: steps[0]!.value, dispatch: 'execute' }, chord, steps }
  }
  return { mode: 'sequence', command, chord, steps }
}
export function parseDesktopShortcutPinned(raw: unknown): boolean | undefined { return typeof raw === 'boolean' ? raw : undefined }
export function parsePersistedSendBoxDraft(raw: unknown): string | undefined { return typeof raw === 'string' ? raw : undefined }
export function parsePersistedSendBoxHistory(raw: unknown): string[] | undefined {
  return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string' && x.trim() !== '').slice(0, MAX_SENDBOX_HISTORY) : undefined
}
export function pushSendBoxHistory(prev: readonly string[], entry: string): string[] {
  return entry.trim() === '' ? [...prev] : [...prev.filter((x) => x !== entry), entry].slice(-MAX_SENDBOX_HISTORY)
}
export function extractKeybindingSendBoxText(binding: TerminalKeybinding): string {
  return binding.steps.filter((s) => (s.kind === 'text' || s.kind === 'raw') && s.value !== '').map((s) => s.value).join('')
}

export interface TerminalProcessContextOptions { activePresetId?: string; activeProcess?: string; foregroundCommand?: string; processOverride?: string | null }
export interface ResolvedTerminalProcessContext { mode: 'auto' | 'manual'; detectedProcess?: string; effectiveProcess?: string; activeScopes: string[] }
export function resolveTerminalProcessContext(options?: TerminalProcessContextOptions): ResolvedTerminalProcessContext {
  const normPreset = normalizeProcessScope(options?.activePresetId), normActive = normalizeProcessScope(options?.activeProcess)
  const rawFg = normalizeProcessScope(options?.foregroundCommand)
  const normFg = rawFg !== '' ? (CLIENT_INTERACTIVE_SHELLS.has(rawFg) ? 'shell' : rawFg) : ''
  const detectedProcess = normActive || normFg || normPreset || undefined
  const manual = normalizeProcessScope(options?.processOverride ?? undefined)
  if (manual !== '') return { mode: 'manual', ...opt('detectedProcess', detectedProcess), effectiveProcess: manual, activeScopes: [manual] }
  const activeScopes: string[] = []
  if (detectedProcess) activeScopes.push(detectedProcess)
  if (normPreset !== '' && normPreset !== 'shell' && !activeScopes.includes(normPreset)) activeScopes.push(normPreset)
  return { mode: 'auto', ...opt('detectedProcess', detectedProcess), ...opt('effectiveProcess', detectedProcess), activeScopes }
}
export function collectConfiguredProcessScopes(bindings: readonly TerminalKeybinding[]): string[] {
  return collectUniqueScopes(bindings.flatMap((kb) => kb.processes ?? []))
}
export interface PartitionedKeybindingsByProcess {
  matched: TerminalKeybinding[]; common: TerminalKeybinding[]; recommended: TerminalKeybinding[]
  others: TerminalKeybinding[]; hasScoped: boolean; availableProcesses: string[]; context: ResolvedTerminalProcessContext
}
export function partitionKeybindingsByProcess(bindings: readonly TerminalKeybinding[], options?: TerminalProcessContextOptions): PartitionedKeybindingsByProcess {
  const context = resolveTerminalProcessContext(options), availableProcesses = collectConfiguredProcessScopes(bindings)
  const activeSet = new Set(context.activeScopes)
  const matched: TerminalKeybinding[] = [], common: TerminalKeybinding[] = [], others: TerminalKeybinding[] = []
  let hasScoped = false
  for (const kb of bindings) {
    if (kb.processes?.length) {
      hasScoped = true
      ;(activeSet.size === 0 || kb.processes.some((p) => activeSet.has(normalizeProcessScope(p))) ? matched : others).push(kb)
    } else common.push(kb)
  }
  return { matched, common, recommended: [...matched, ...common], others, hasScoped, availableProcesses, context }
}
export function parseWorkspaceFileList(raw: unknown): WorkspaceFileItem[] {
  return parseRecordList(raw, 'items', (item) => {
    const path = readTrimmed(item, 'path')
    return path ? { path, name: readTrimmed(item, 'name') ?? path.split('/').at(-1) ?? path, dir: readStr(item, 'dir') ?? '', icon: readTrimmed(item, 'icon') ?? 'file' } : undefined
  })
}

// --- Named Key Encoder, Chord Recorder, Step Formatting & Macro Runner ---
const NAMED_KEY_ANSI_MAP: Readonly<Record<string, string>> = Object.fromEntries([
  ...BASE_KEY_SPECS.map(([k, , , ansi]) => [k, ansi]), ...FN_SEQS.map((seq, i) => [`F${i + 1}`, seq]),
])
const NAMED_KEY_DISPLAY: Readonly<Record<string, string>> = Object.fromEntries(BASE_KEY_SPECS.map(([k, , disp]) => [k, disp]))
const BROWSER_SPECIAL_KEY_MAP: Readonly<Record<string, string>> = Object.fromEntries([
  ['Esc', 'Escape'], ...BASE_KEY_SPECS.filter((s) => s[4] !== undefined).map(([k, , , , browser]) => [browser!, k]),
  ...FN_SEQS.map((_, i) => [`F${i + 1}`, `F${i + 1}`]),
])
const IGNORED_MODIFIER_KEYS = new Set('Control Shift Alt Meta CapsLock NumLock ScrollLock Dead Process Unidentified OS AltGraph Fn FnLock'.split(' '))

export function encodeNamedKeyToAnsi(key: string): string | null {
  if (!isAllowedNamedKey(key)) return null
  if (Object.hasOwn(NAMED_KEY_ANSI_MAP, key)) return NAMED_KEY_ANSI_MAP[key]!
  if (key.length === 3) {
    const code = key.charCodeAt(2)
    if (code >= 97 && code <= 122) return key.startsWith('C-') ? String.fromCharCode(code - 96) : key.startsWith('M-') ? `\x1b${key[2]!}` : null
  }
  return null
}
export function encodeKeybindingStep(step: TerminalKeybindingStep): string {
  return step.kind === 'key' ? encodeNamedKeyToAnsi(step.value) ?? '' : step.kind === 'text' ? step.value : step.kind === 'raw' ? decodeKeySequenceInput(step.value) : ''
}
export interface ChordKeyboardEventLike { key: string; code?: string; ctrlKey?: boolean; altKey?: boolean; shiftKey?: boolean; metaKey?: boolean; isComposing?: boolean; keyCode?: number }
function extractLetterFromEvent(e: ChordKeyboardEventLike): string | null {
  if (e.key.length === 1 && /^[a-zA-Z]$/.test(e.key)) return e.key.toLowerCase()
  return e.code && /^Key[A-Z]$/.test(e.code) ? e.code.slice(3).toLowerCase() : null
}
export function keyboardEventToKeyStep(event: ChordKeyboardEventLike): TerminalKeybindingStep | null {
  if (event.isComposing || event.keyCode === 229 || IGNORED_MODIFIER_KEYS.has(event.key)) return null
  const ctrl = Boolean(event.ctrlKey), alt = Boolean(event.altKey)
  if (event.key === 'Tab' && Boolean(event.shiftKey) && !ctrl && !alt) return { kind: 'key', value: 'BTab' }
  if (ctrl !== alt) { const letter = extractLetterFromEvent(event); if (letter) return { kind: 'key', value: `${ctrl ? 'C' : 'M'}-${letter}` } }
  const mapped = BROWSER_SPECIAL_KEY_MAP[event.key]
  if (mapped && isAllowedNamedKey(mapped)) return { kind: 'key', value: mapped }
  return !ctrl && !alt && !event.metaKey && event.key.length === 1 ? { kind: 'text', value: event.key } : null
}
export function formatKeybindingStep(step: TerminalKeybindingStep): string {
  if (step.kind === 'delay') return `${getStepDelayMs(step)}ms`
  if (step.kind === 'raw') return `raw:${step.value.slice(0, 16)}`
  if (step.kind === 'text') return step.value.trim() === '' ? 'Space' : step.value.length > 20 ? `${step.value.slice(0, 19)}...` : step.value
  if (Object.hasOwn(NAMED_KEY_DISPLAY, step.value)) return NAMED_KEY_DISPLAY[step.value]!
  if (step.value.length === 3 && (step.value.startsWith('C-') || step.value.startsWith('M-'))) {
    return `${step.value.startsWith('C-') ? 'Ctrl' : 'Alt'}+${step.value[2]!.toUpperCase()}`
  }
  return step.value
}
export function formatKeybindingStepsSummary(steps: readonly TerminalKeybindingStep[]): string {
  if (steps.length === 0) return ''
  const segs: string[] = []
  let pending = ''
  const flush = (): void => { if (pending !== '') { segs.push(pending.trim() === '' ? 'Space' : pending); pending = '' } }
  for (const step of steps) { if (step.kind === 'text') pending += step.value; else { flush(); segs.push(formatKeybindingStep(step)) } }
  flush()
  return segs.join(' → ')
}
export function isShortcutSummaryRedundant(label: string, summary: string): boolean {
  const t = summary.trim()
  return t === '' || label.trim().toLowerCase() === t.toLowerCase()
}
export function isCompactShortcutKbd(steps: readonly TerminalKeybindingStep[], summary: string): boolean {
  return steps.length === 1 && summary.length > 0 && summary.length <= (steps[0]!.kind !== 'text' ? 10 : 6)
}
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted || ms <= 0) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const onAbort = (): void => { clearTimeout(timer); resolve() }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve() }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
export interface KeybindingRunnerOptions { defaultStepDelayMs?: number; sleep?: (ms: number, signal?: AbortSignal) => Promise<void>; onStateChange?: (activeBindingId: string | null) => void }
export interface KeybindingRunner {
  run: (bindingOrSteps: TerminalKeybinding | readonly TerminalKeybindingStep[], runOptions?: { signal?: AbortSignal }) => Promise<boolean>
  cancel: () => void; isRunning: () => boolean; activeId: () => string | null
}
export function createKeybindingRunner(sendSequence: (sequence: string) => void, options: KeybindingRunnerOptions = {}): KeybindingRunner {
  const defaultStepDelayMs = options.defaultStepDelayMs ?? DEFAULT_SHORTCUT_STEP_DELAY_MS
  const sleep = options.sleep ?? abortableSleep
  let activeController: AbortController | null = null, activeBindingId: string | null = null
  const clearActive = (c: AbortController | null): void => {
    if (c === null || activeController === c) { activeController = null; activeBindingId = null; options.onStateChange?.(null) }
  }
  const cancel = (): void => { if (activeController) { const prev = activeController; clearActive(null); prev.abort() } }
  const run: KeybindingRunner['run'] = async (bindingOrSteps, runOptions) => {
    const isBinding = !Array.isArray(bindingOrSteps)
    const steps = isBinding ? (bindingOrSteps as TerminalKeybinding).steps : (bindingOrSteps as readonly TerminalKeybindingStep[])
    const id = isBinding ? (bindingOrSteps as TerminalKeybinding).id : 'anonymous'
    if (steps.length === 0 || runOptions?.signal?.aborted) return false
    cancel()
    if (steps.length === 1 && steps[0]!.kind !== 'delay') {
      const payload = encodeKeybindingStep(steps[0]!)
      if (payload === '') return false
      sendSequence(payload); return true
    }
    const controller = new AbortController()
    activeController = controller; activeBindingId = id; options.onStateChange?.(id)
    const ext = runOptions?.signal, onExtAbort = (): void => controller.abort()
    if (ext) { if (ext.aborted) { clearActive(controller); return false }; ext.addEventListener('abort', onExtAbort, { once: true }) }
    let sentAny = false, needsDelay = false
    try {
      for (const step of steps) {
        if (controller.signal.aborted) return false
        if (step.kind === 'delay') {
          needsDelay = false; await sleep(getStepDelayMs(step), controller.signal)
          if (controller.signal.aborted) return false; continue
        }
        const payload = encodeKeybindingStep(step)
        if (payload === '') continue
        if (needsDelay && defaultStepDelayMs > 0) { await sleep(defaultStepDelayMs, controller.signal); if (controller.signal.aborted) return false }
        sendSequence(payload); sentAny = true; needsDelay = true
      }
      return sentAny && !controller.signal.aborted
    } finally { ext?.removeEventListener('abort', onExtAbort); clearActive(controller) }
  }
  return { run, cancel, isRunning: () => activeController !== null, activeId: () => activeBindingId }
}

// --- Paste Sanitizer, SendBox Dispatcher, Mobile Lock & `@`/`/` Helpers ---
export function sanitizeBracketedPasteText(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\x9b]/g, '')
}
export interface DispatchSendBoxTextOptions {
  term?: XtermSendBoxTarget | null; text: string; submit: boolean; sendSequence: (sequence: string) => void
  delayMs?: number; confirmMultiLine?: boolean; sleep?: (ms: number) => Promise<void>
}
export interface DispatchSendBoxTextResult { dispatched: boolean; multiLineNoBracketedWarning: boolean }
export async function dispatchSendBoxText({
  term = null, text, submit, sendSequence, delayMs = DEFAULT_SENDBOX_SUBMIT_DELAY_MS,
  confirmMultiLine = false, sleep = (ms: number) => abortableSleep(ms),
}: DispatchSendBoxTextOptions): Promise<DispatchSendBoxTextResult> {
  const sanitized = sanitizeBracketedPasteText(text)
  if (sanitized === '') return { dispatched: false, multiLineNoBracketedWarning: false }
  const bracketed = term?.modes?.bracketedPasteMode !== false
  if (sanitized.includes('\n') && !bracketed && !confirmMultiLine) return { dispatched: false, multiLineNoBracketedWarning: true }
  sendSequence(bracketed ? `\x1b[200~${sanitized}\x1b[201~` : sanitized)
  if (submit) { if (delayMs > 0) await sleep(delayMs); sendSequence('\r') }
  return { dispatched: true, multiLineNoBracketedWarning: false }
}
export function syncXtermTextareaMobileLock(term: XtermMobileLockTarget | null | undefined, locked: boolean): void {
  const ta = term?.textarea ?? null
  if (locked) {
    if (ta) { ta.readOnly = true; ta.setAttribute('inputmode', 'none'); ta.inputMode = 'none'; ta.setAttribute('aria-disabled', 'true'); ta.blur() }
    term?.blur?.()
  } else if (ta) {
    ta.readOnly = false; ta.removeAttribute('inputmode'); ta.inputMode = 'text'; ta.removeAttribute('aria-disabled')
  }
}
export interface AtMentionContext { start: number; end: number; query: string }
export function extractAtMentionContext(value: string, cursorPos: number): AtMentionContext | null {
  const clamped = Math.max(0, Math.min(cursorPos, value.length)), before = value.slice(0, clamped), atIndex = before.lastIndexOf('@')
  if (atIndex < 0 || (atIndex > 0 && !/\s/.test(before[atIndex - 1]!))) return null
  const query = before.slice(atIndex + 1)
  return /\s/.test(query) ? null : { start: atIndex, end: clamped, query }
}
export function applyAtMentionSelection(value: string, mention: AtMentionContext, filePath: string): { nextValue: string; nextCursorPos: number } {
  const ins = `@${filePath} `
  return { nextValue: `${value.slice(0, mention.start)}${ins}${value.slice(mention.end)}`, nextCursorPos: mention.start + ins.length }
}
export interface SlashShortcutContext { query: string }
export function extractSlashShortcutContext(value: string): SlashShortcutContext | null {
  const m = /^\/([^\s/]*)$/.exec(value)
  return m !== null ? { query: m[1] ?? '' } : null
}
function rankSlashLabel(label: string, q: string): 0 | 1 | 2 | null {
  const n = label.trim().toLowerCase().replace(/^\/+/, '')
  return n === q ? 0 : n.startsWith(q) ? 1 : n.includes(q) ? 2 : null
}
export interface FilteredSlashKeybindings { recommended: TerminalKeybinding[]; others: TerminalKeybinding[]; flat: TerminalKeybinding[]; hasScoped: boolean }
export function filterSlashKeybindings(
  bindings: readonly TerminalKeybinding[], rawQuery: string, options?: TerminalProcessContextOptions & { mode?: 'desktop' | 'mobile' },
): FilteredSlashKeybindings {
  const visible = options?.mode === 'desktop' ? bindings.filter((kb) => kb.showInDesktop !== false) : [...bindings]
  const q = rawQuery.trim().toLowerCase().replace(/^\/+/, ''), part = partitionKeybindingsByProcess(visible, options)
  if (q === '') return { recommended: part.recommended, others: [], flat: [...part.recommended], hasScoped: part.hasScoped }
  const rank = (list: readonly TerminalKeybinding[]) => list.map((kb, i) => ({ kb, r: rankSlashLabel(kb.label, q), i }))
    .filter((x): x is { kb: TerminalKeybinding; r: 0 | 1 | 2; i: number } => x.r !== null)
    .sort((a, b) => a.r - b.r || a.i - b.i).map((x) => x.kb)
  const recommended = rank(part.recommended), others = rank(part.others)
  return { recommended, others, flat: [...recommended, ...others], hasScoped: part.hasScoped }
}
export function selectSendBoxSnippetKeybindings(
  bindings: readonly TerminalKeybinding[], options?: TerminalProcessContextOptions & { mode?: 'desktop' | 'mobile' },
): TerminalKeybinding[] {
  const list = bindings.filter((kb) => kb.target === 'sendbox' && (options?.mode !== 'desktop' || kb.showInDesktop !== false))
  return list.length === 0 ? [] : partitionKeybindingsByProcess(list, options).recommended
}
export interface KeybindingQuickTemplate { id: string; label: string; icon: HelmxIconName; steps: readonly TerminalKeybindingStep[] }
export const KEYBINDING_QUICK_TEMPLATES: readonly KeybindingQuickTemplate[] = [
  { id: 'tpl-shift-tab', label: 'Shift+Tab', icon: 'zap', steps: [{ kind: 'key', value: 'BTab' }] },
  { id: 'tpl-yes-enter', label: 'y+↵', icon: 'check', steps: delayEnter({ kind: 'text', value: 'y' }) },
  { id: 'tpl-ctrl-c', label: 'Ctrl+C', icon: 'shield', steps: [{ kind: 'key', value: 'C-c' }] },
  { id: 'tpl-esc', label: 'Esc', icon: 'shield', steps: [{ kind: 'key', value: 'Escape' }] },
  { id: 'tpl-compact', label: '/compact', icon: 'sparkles', steps: delayEnter({ kind: 'text', value: '/compact' }) },
  { id: 'tpl-down-enter', label: '↓+↵', icon: 'arrow-down', steps: delayEnter({ kind: 'key', value: 'Down' }) },
]

// --- Bilingual UI Copy (ZERO Emoji) ---
export const TERMINAL_INPUT_COPY = buildCopy({
  sendBoxTitle: ['Quick Input', '快捷输入栏'], sendBoxSend: ['Send', '发送'], sendBoxInsert: ['Insert', '仅插入'],
  sendBoxPlaceholder: ['Type command or text, @ files, / shortcuts…', '输入命令或文本，@ 引用文件，/ 快捷宏…'],
  sendBoxPlaceholderDisabled: ['Reconnecting... draft is preserved', '正在重连，可继续草拟输入...'],
  sendBoxSendDesc: ['Paste text and press Enter', '粘贴文本并立即回车执行'], sendBoxInsertDesc: ['Insert into terminal without pressing Enter', '仅粘贴到终端，不发送回车'],
  sendBoxSendOptions: ['Send options', '发送选项'], sendBoxAttachFile: ['Upload attachment (insert path)', '上传附件并插入路径'],
  sendBoxAddMenu: ['Insert file, attachment, or snippet', '引用文件、附件或快捷片段'], sendBoxMentionFile: ['Reference workspace file (@)', '引用工作区文件 (@)'],
  sendBoxSnippetsHeading: ['Quick Snippets', '快捷片段'], sendBoxSaveAsSnippet: ['Save draft as quick snippet', '将当前内容存为快捷片段'],
  sendBoxManageSnippets: ['Manage shortcuts & snippets', '管理快捷宏与片段'], sendBoxSlotCountBadge: ['fields', '项待填'],
  kbSlotHelperHint: ['Supports {{var}}, {{var=default}}, {{var:a|b}}, {{path@file}}, {{dir@directory}} slots when filling Quick Input.', '填入快捷输入时支持 {{变量}}、{{变量=默认}}、{{选项:a|b}}、{{路径@file}}、{{目录@directory}} 等交互式填空变量。'],
  sendBoxDirectoryUnsupported: ['Directories cannot be uploaded directly; please archive them first.', '暂不支持直接上传文件夹，请压缩后再上传。'],
  sendBoxMultiLineWarn: ['Bracketed paste is off; multi-line input may execute immediately.', '当前终端未启用括号粘贴模式，多行文本可能立即逐行执行。'],
  sendBoxSendAnyway: ['Send anyway', '仍然发送'], sendBoxModifierDirect: ['Direct to terminal:', '直发终端：'],
  sendBoxModifierOnceHint: ['(next key sends directly, draft preserved)', '（按任意键直发，保留草稿）'], sendBoxModifierLockedHint: ['(locked)', '（已锁定）'],
  mentionsHeader: ['Workspace Files', '工作区文件'], mentionsLoading: ['Searching files...', '正在搜索文件...'], mentionsEmpty: ['No matching files', '无匹配文件'],
  mentionsUnavailable: ['Workspace file list unavailable (node may be offline)', '无法获取工作区文件列表（节点可能离线）'],
  slashShortcutsHeader: ['Shortcuts', '快捷宏'], popoverNavHint: ['↑↓ · ↵ · Esc'], toggleSendBox: ['Quick Input', '快捷输入'], toggleShortcutDeck: ['Shortcuts', '快捷宏面板'],
  keybarLabel: ['Terminal Quick Keys', '终端快捷按键栏'], keybarExpand: ['Expand keybar', '展开多行按键栏'], keybarCollapse: ['Collapse keybar', '收起为单行按键栏'],
  ctrlLocked: ['Ctrl locked', 'Ctrl 已锁定'], modifierOnceSuffix: ['one-shot (double-tap to lock)', '单次生效（双击锁定）'], modifierLockedSuffix: ['locked (tap to unlock)', '已锁定（单击解锁）'],
  shortcutDeckTitle: ['Shortcuts', '快捷宏'], shortcutDeckEmpty: ['No shortcuts configured yet.', '暂无快捷宏配置。'], shortcutDeckNoMatch: ['No matching shortcuts.', '无匹配的快捷键。'],
  shortcutDeckManage: ['Manage Shortcuts', '管理快捷键'], shortcutDeckPin: ['Keep open after tap', '点击后保持展开'], shortcutDeckUnpin: ['Auto-close after tap', '点击后自动收起'],
  shortcutDeckClose: ['Close deck', '收起面板'], deckTabShortcuts: ['Macros', '快捷宏'], deckTabFn: ['Fn & Symbols', '功能键'], deckTabKeyboard: ['Raw ABC', '裸键'],
  deckFnControlGroup: ['Control', '控制键'], deckFnNavGroup: ['Nav & Function', '导航与功能键'], deckFnSymbolGroup: ['Symbols', '常用符号'],
  manageToolbar: ['Customize Keybar', '自定义按键栏'], customizeMobileToolbar: ['Shortcuts & Keybar', '快捷按键与宏'], vkLabel: ['Virtual Keyboard', '虚拟键盘'],
  vkShift: ['Shift', '大小写切换'], vkBackspace: ['Backspace', '退格'], vkEnter: ['Enter', '回车'], vkSpace: ['Space', '空格'], vkClose: ['Hide virtual keyboard', '收起虚拟键盘'],
  desktopShortcuts: ['Shortcuts', '快捷键'], searchShortcutsPlaceholder: ['Filter shortcuts...', '搜索快捷键...'], pinPanel: ['Pin strip', '固定快捷条'], unpinPanel: ['Unpin strip', '取消固定'],
  runningMacro: ['Running (click to stop)', '执行中（点击中止）'], closePanel: ['Close', '关闭'], kbRecommendedSection: ['Current process', '当前进程'], kbCommonSection: ['Common', '公共快捷键'],
  kbOtherPresetsSection: ['Other processes', '其他进程'], kbProcessAutoChip: ['Auto', '自动'], kbProcessAllChip: ['All', '全部'],
  kbProcessManualHint: ['Manual process view (click to change)', '已手动切换进程视图（点击更改）'], kbProcessAutoHint: ['Auto-detected process (click to switch)', '自动识别进程（点击手动切换）'],
  kbInsertIntoSendBoxBadge: ['SendBox', '填入输入框'], kbPresetScopeField: ['Target Processes (optional)', '适用进程（可选）'],
  kbPresetScopeAll: ['Leave empty for common shortcuts available in every process.', '留空表示公共快捷键（所有进程可用）。'],
  kbProcessCustomPlaceholder: ['Add process name (e.g. pi, agy, vim)', '输入进程名（如 pi、agy、vim）'], kbProcessCustomAdd: ['Add', '添加'],
  kbFilterAll: ['All', '全部'], kbFilterCommon: ['Common', '公共'], kbTargetField: ['Execution Target', '执行方式'],
  kbTargetTerminal: ['Send directly to terminal', '直接发送到终端'], kbTargetSendBox: ['Insert into Quick Input (SendBox)', '填入快捷输入框供微调'],
  kbResetConfirmTitle: ['Reset all shortcuts to defaults?', '恢复默认快捷宏？'],
  kbResetConfirmDesc: ['This replaces all custom shortcut macros with the built-in defaults and cannot be undone.', '此操作将覆盖并清除全部自定义快捷宏，恢复为内置默认列表，且无法撤销。'],
  unifiedManagerTitle: ['Shortcuts & Keybar', '快捷按键与宏'], unifiedTabMacros: ['Macros', '快捷宏'], unifiedTabKeybar: ['Mobile Keybar', '移动按键栏'],
  kbManagerTitle: ['Shortcut Macros', '快捷宏管理'], kbNewTitle: ['New Shortcut Macro', '新建快捷宏'], kbEditTitle: ['Edit Shortcut Macro', '编辑快捷宏'],
  kbNewButton: ['New Macro', '新建宏'], kbResetDefaults: ['Reset Defaults', '恢复默认'], kbModeField: ['Macro Type', '宏类型'],
  kbModeCommand: ['Command / Text', '命令 / 文本'], kbModeChord: ['Key Chord', '组合键'], kbModeSequence: ['Multi-Step', '多步序列'],
  kbCommandPlaceholder: ['e.g. /compact or git status', '例如 /compact 或 git status'],
  kbDispatchExecute: ['Send & Enter', '发送并回车'], kbDispatchInsert: ['Send text only', '仅发送文本'], kbDispatchSendBox: ['Fill Quick Input', '填入快捷输入'],
  kbChordModifiersLabel: ['Modifiers', '修饰键'], kbChordKeyLabel: ['Key', '按键'], kbChordCharPlaceholder: ['Or type a single letter (a-z)', '或输入单个字母（a-z）'],
  kbPinToMobileKeybar: ['Pin to mobile keybar', '固定到移动端按键栏'], kbOnMobileBarBadge: ['Keybar', '按键栏'], kbPlacementField: ['Show in', '显示位置'],
  kbStepEditValue: ['Edit step value', '修改步骤内容'], kbAdvancedRawToggle: ['Advanced: Raw escape sequence', '高级：原始转义序列'], kbLabelField: ['Label', '显示名称'],
  kbLabelPlaceholder: ['Auto-filled from action if empty', '留空将按内容自动命名'], kbIconField: ['Icon', '图标'], kbShowInDesktop: ['Desktop shortcuts palette', '桌面端快捷面板'],
  kbQuickTemplates: ['Quick Templates', '常用模板'], kbStepsTitle: ['Action Sequence', '动作序列'],
  kbStepsEmpty: ['Add steps via chord recorder or key picker below.', '点击下方录制按键或虚拟键区添加步骤。'],
  kbClearSteps: ['Clear', '清空'], kbRecordStart: ['Record Key Chord', '录制组合键'], kbRecordListening: ['Press any key combination...', '请按下任意按键组合...'],
  kbTabNav: ['Nav & Control', '常用与导航'], kbTabFn: ['F1-F12'], kbTabMod: ['Ctrl / Alt'], kbTabAdvanced: ['Text / Delay / Raw', '文本 / 停顿 / 原始'],
  kbTextInput: ['Text payload', '发送文本'], kbTextPlaceholder: ['e.g. /compact', '例如 /compact'], kbAddText: ['Add Text', '添加文本'], kbAddTextEnter: ['Add Text + ↵', '文本 + 回车'],
  kbDelayLabel: ['Pause (ms)', '停顿延时 (ms)'], kbAddDelay: ['Add Delay', '添加停顿'], kbRawLabel: ['Raw escape sequence', '原始转义序列'],
  kbRawPlaceholder: ['e.g. \\e[Z or \\x03', '例如 \\e[Z 或 \\x03'], kbAddRaw: ['Add Raw', '添加原始序列'], kbMoveUp: ['Move up', '上移'], kbMoveDown: ['Move down', '下移'],
  kbMoveLeft: ['Move earlier', '前移'], kbMoveRight: ['Move later', '后移'], kbEdit: ['Edit', '编辑'], kbDelete: ['Delete', '删除'],
  kbDeleteConfirmTitle: ['Delete shortcut macro?', '删除快捷宏？'],
  kbDeleteConfirmDesc: ['This permanently removes the macro from your synced terminal preferences.', '此操作将从同步配置中永久删除该快捷宏。'],
  kbBackToList: ['Back to Macros', '返回快捷宏列表'], toolbarManagerTitle: ['Mobile Keybar', '移动按键栏'], toolbarActiveSection: ['Active Keys Preview', '当前按键栏预览'],
  toolbarActiveHint: ['Drag keycaps or tap one to reorder or remove.', '拖动键帽排序，或点选键帽前后微调与移除。'],
  toolbarActiveEmpty: ['Keybar is empty. Tap keys below to add.', '当前按键栏为空，点击下方按键即可添加。'],
  toolbarResetConfirmTitle: ['Reset mobile keybar to defaults?', '恢复默认移动按键栏？'],
  toolbarResetConfirmDesc: ['This replaces your current mobile keybar layout with the built-in default keys.', '此操作将把当前移动端按键栏恢复为内置默认排布。'],
  toolbarSelectedLabel: ['Selected:', '已选：'], toolbarLibrarySection: ['Available Keys & Macros', '可选按键与快捷宏'],
  toolbarToolModGroup: ['Panels & Modifiers', '面板与修饰键'], toolbarBuiltinGroup: ['Terminal Keys & Symbols', '终端按键与符号'],
  toolbarMacroGroup: ['Custom Macros', '自定义快捷宏'], toolbarAdd: ['Add', '添加'], toolbarRemove: ['Remove', '移除'], save: ['Save', '保存'], cancel: ['Cancel', '取消'],
})
