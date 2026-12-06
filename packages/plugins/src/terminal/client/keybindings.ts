/**
 * Multi-step macro keybinding engine, named-key ANSI encoder, chord recorder,
 * bracketed-paste sanitizer, SendBox dispatcher, xterm mobile textarea hard-lock,
 * `@` mention parser, and bilingual UI copy for `builtin:terminal`.
 *
 * Pure TypeScript module (zero React components; Fast Refresh safe).
 */
import type { HelmxIconName, LocalizedText } from '@helmx/ui'
import { decodeKeySequenceInput } from './mobile-helpers.ts'

// ---------------------------------------------------------------------------
// Constants & Allowed Named Keys (mirrors backend `contracts.ts`)
// ---------------------------------------------------------------------------

export const TERMINAL_PREFERENCES_DOC = 'preferences' as const

export const DEFAULT_KEYBINDING_STEP_DELAY_MS = 20
export const DEFAULT_SENDBOX_SUBMIT_DELAY_MS = 40
export const MAX_KEYBINDING_STEPS = 64
export const MIN_DELAY_MS = 10
export const MAX_DELAY_MS = 5000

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
// Shared Preferences & Macro Keybinding Contracts
// ---------------------------------------------------------------------------

export type TerminalKeybindingStepKind = 'key' | 'text' | 'delay' | 'raw'

export interface TerminalKeybindingStep {
  kind: TerminalKeybindingStepKind
  value: string
  delayMs?: number
}

export interface TerminalKeybinding {
  id: string
  label: string
  steps: TerminalKeybindingStep[]
  showInDesktop?: boolean
  builtin?: boolean
}

export interface TerminalPreferencesDoc {
  keybindings: TerminalKeybinding[]
  mobileToolbarIds: string[]
  updatedAt: number
}

export interface WorkspaceFileItem {
  path: string
  name: string
  dir: string
  icon: string
}

export type MobileBottomPanel = 'none' | 'sendbox' | 'virtual-keyboard' | 'shortcut-deck'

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
// Built-in Agent Macros & Mobile Toolbar Catalog
// ---------------------------------------------------------------------------

export const DEFAULT_AGENT_KEYBINDINGS: readonly TerminalKeybinding[] = [
  {
    id: 'builtin-shift-tab',
    label: 'Shift+Tab',
    steps: [{ kind: 'key', value: 'BTab' }],
    showInDesktop: true,
    builtin: true,
  },
  {
    id: 'builtin-yes-enter',
    label: 'y+↵',
    steps: [
      { kind: 'text', value: 'y' },
      { kind: 'key', value: 'Enter' },
    ],
    showInDesktop: true,
    builtin: true,
  },
  {
    id: 'builtin-down-enter',
    label: '↓+↵',
    steps: [
      { kind: 'key', value: 'Down' },
      { kind: 'key', value: 'Enter' },
    ],
    showInDesktop: true,
    builtin: true,
  },
  {
    id: 'builtin-esc',
    label: 'Esc',
    steps: [{ kind: 'key', value: 'Escape' }],
    showInDesktop: true,
    builtin: true,
  },
  {
    id: 'builtin-compact',
    label: '/compact',
    steps: [
      { kind: 'text', value: '/compact' },
      { kind: 'key', value: 'Enter' },
    ],
    showInDesktop: true,
    builtin: true,
  },
  {
    id: 'builtin-enter',
    label: 'Enter',
    steps: [{ kind: 'key', value: 'Enter' }],
    showInDesktop: true,
    builtin: true,
  },
]

export interface BuiltinMobileToolbarItem {
  id: string
  label: string
  sequence: string
  modifier?: 'ctrl'
  repeatable?: boolean
  danger?: boolean
  icon?: HelmxIconName
}

export const BUILTIN_MOBILE_TOOLBAR_ITEMS: readonly BuiltinMobileToolbarItem[] = [
  { id: 'esc', label: 'Esc', sequence: '\x1b' },
  { id: 'tab', label: 'Tab', sequence: '\t' },
  { id: 'shift-tab', label: 'S-Tab', sequence: '\x1b[Z' },
  { id: 'ctrl', label: 'Ctrl', sequence: '', modifier: 'ctrl' },
  { id: 'ctrl-c', label: 'Ctrl+C', sequence: '\x03', danger: true },
  { id: 'ctrl-d', label: 'Ctrl+D', sequence: '\x04' },
  { id: 'ctrl-l', label: 'Ctrl+L', sequence: '\x0c' },
  { id: 'arrow-up', label: '↑', sequence: '\x1b[A', repeatable: true },
  { id: 'arrow-down', label: '↓', sequence: '\x1b[B', repeatable: true },
  { id: 'arrow-left', label: '←', sequence: '\x1b[D', repeatable: true },
  { id: 'arrow-right', label: '→', sequence: '\x1b[C', repeatable: true },
  { id: 'enter', label: 'Enter', sequence: '\r' },
  { id: 'backspace', label: 'BS', sequence: '\x7f', repeatable: true },
  { id: 'space', label: 'Spc', sequence: ' ' },
  { id: 'slash', label: '/', sequence: '/' },
  { id: 'pipe', label: '|', sequence: '|' },
  { id: 'tilde', label: '~', sequence: '~' },
  { id: 'minus', label: '-', sequence: '-' },
]

export const DEFAULT_MOBILE_TOOLBAR_IDS: readonly string[] = [
  'esc',
  'tab',
  'ctrl',
  'ctrl-c',
  'arrow-up',
  'arrow-down',
  'arrow-left',
  'arrow-right',
  'enter',
  'kb:builtin-shift-tab',
]

export interface ResolvedMobileToolbarItem {
  id: string
  kind: 'builtin' | 'keybinding'
  label: string
  sequence?: string
  modifier?: 'ctrl'
  repeatable?: boolean
  danger?: boolean
  keybinding?: TerminalKeybinding
}

const BUILTIN_TOOLBAR_BY_ID = new Map<string, BuiltinMobileToolbarItem>(
  BUILTIN_MOBILE_TOOLBAR_ITEMS.map((item) => [item.id, item]),
)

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
      keybinding: kb,
    }
  }
  const normalizedId = id.startsWith('builtin:') ? id.slice('builtin:'.length) : id
  const builtin = BUILTIN_TOOLBAR_BY_ID.get(normalizedId)
  if (!builtin) return null
  return {
    id: builtin.id,
    kind: 'builtin',
    label: builtin.label,
    sequence: builtin.sequence,
    ...(builtin.modifier !== undefined ? { modifier: builtin.modifier } : {}),
    ...(builtin.repeatable === true ? { repeatable: true } : {}),
    ...(builtin.danger === true ? { danger: true } : {}),
  }
}

// ---------------------------------------------------------------------------
// Defensive Preferences & Panel State Parsers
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
  return { kind, value: rawValue.slice(0, 2000) }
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
      seenIds.add(id)
      parsed.push({
        id,
        label: label.slice(0, 48),
        steps,
        showInDesktop: item['showInDesktop'] !== false,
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
  if (
    raw === 'none' ||
    raw === 'sendbox' ||
    raw === 'virtual-keyboard' ||
    raw === 'shortcut-deck'
  ) {
    return raw
  }
  return undefined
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
    const icon = typeof item['icon'] === 'string' && item['icon'].trim() !== '' ? item['icon'].trim() : 'file'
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
    const clipped = step.value.length > 20 ? `${step.value.slice(0, 19)}...` : step.value
    return clipped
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
  return steps.map((step) => formatKeybindingStep(step)).join(' ')
}

// ---------------------------------------------------------------------------
// Abortable Multi-Step Macro Runner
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
 * Creates an abortable sequential macro executor.
 * - Single non-delay steps dispatch synchronously with zero timer overhead.
 * - Multi-step macros run `key` / `text` / `delay` / `raw` steps sequentially and
 *   abort cleanly on `cancel()`, `Esc`/`Ctrl+C`, unmount, or external `AbortSignal`.
 */
export function createKeybindingRunner(
  sendSequence: (sequence: string) => void,
  options: KeybindingRunnerOptions = {},
): KeybindingRunner {
  const defaultStepDelayMs = options.defaultStepDelayMs ?? DEFAULT_KEYBINDING_STEP_DELAY_MS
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

    // Cancel any previously running macro before starting a new one.
    cancel()

    // Single non-delay step executes synchronously with zero async overhead.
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
 * keyboards NEVER pop up while the built-in virtual keyboard or shortcut deck is open.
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
  steps: readonly TerminalKeybindingStep[]
}

export const KEYBINDING_QUICK_TEMPLATES: readonly KeybindingQuickTemplate[] = [
  {
    id: 'tpl-shift-tab',
    label: 'Shift+Tab',
    steps: [{ kind: 'key', value: 'BTab' }],
  },
  {
    id: 'tpl-yes-enter',
    label: 'y+↵',
    steps: [
      { kind: 'text', value: 'y' },
      { kind: 'key', value: 'Enter' },
    ],
  },
  {
    id: 'tpl-ctrl-c',
    label: 'Ctrl+C',
    steps: [{ kind: 'key', value: 'C-c' }],
  },
  {
    id: 'tpl-esc',
    label: 'Esc',
    steps: [{ kind: 'key', value: 'Escape' }],
  },
  {
    id: 'tpl-compact',
    label: '/compact+↵',
    steps: [
      { kind: 'text', value: '/compact' },
      { kind: 'key', value: 'Enter' },
    ],
  },
  {
    id: 'tpl-down-enter',
    label: '↓+↵',
    steps: [
      { kind: 'key', value: 'Down' },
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
    en: 'Type command or @ to mention workspace files...',
    'zh-CN': '输入命令或文本，输入 @ 自动补全工作区文件...',
  },
  sendBoxPlaceholderDisabled: {
    en: 'Reconnecting... draft is preserved',
    'zh-CN': '正在重连，可继续草拟输入...',
  },
  sendBoxSend: { en: 'Send', 'zh-CN': '发送' },
  sendBoxInsert: { en: 'Insert', 'zh-CN': '仅插入' },
  sendBoxClose: { en: 'Hide quick input', 'zh-CN': '收起输入栏' },
  sendBoxMultiLineWarn: {
    en: 'Bracketed paste is off; multi-line input may execute immediately.',
    'zh-CN': '当前终端未启用括号粘贴模式，多行文本可能立即逐行执行。',
  },
  sendBoxSendAnyway: { en: 'Send anyway', 'zh-CN': '仍然发送' },
  mentionsHeader: { en: 'Workspace Files', 'zh-CN': '工作区文件' },
  mentionsLoading: { en: 'Searching files...', 'zh-CN': '正在搜索文件...' },
  mentionsEmpty: { en: 'No matching files', 'zh-CN': '无匹配文件' },
  mentionsUnavailable: {
    en: 'Workspace file list unavailable (node may be offline)',
    'zh-CN': '无法获取工作区文件列表（节点可能离线）',
  },

  // MobileControls & Shortcut Deck
  shortcutDeckTitle: { en: 'Shortcuts', 'zh-CN': '快捷宏' },
  shortcutDeckEmpty: {
    en: 'No shortcuts configured yet.',
    'zh-CN': '暂无快捷宏配置。',
  },
  shortcutDeckManage: { en: 'Manage', 'zh-CN': '管理' },
  shortcutDeckClose: { en: 'Close shortcuts', 'zh-CN': '收起快捷宏' },
  toggleSendBox: { en: 'Quick Input', 'zh-CN': '快捷输入' },
  toggleShortcutDeck: { en: 'Shortcut Deck', 'zh-CN': '快捷宏面板' },
  manageToolbar: { en: 'Customize Toolbar', 'zh-CN': '管理工具栏' },

  // Virtual Keyboard
  vkLabel: { en: 'Virtual Keyboard', 'zh-CN': '虚拟键盘' },
  vkShift: { en: 'Shift', 'zh-CN': '大小写切换' },
  vkBackspace: { en: 'Backspace', 'zh-CN': '退格' },
  vkEnter: { en: 'Enter', 'zh-CN': '回车' },
  vkSpace: { en: 'Space', 'zh-CN': '空格' },
  vkClose: { en: 'Hide virtual keyboard', 'zh-CN': '收起虚拟键盘' },

  // Desktop Shortcut Popover
  desktopShortcuts: { en: 'Shortcuts', 'zh-CN': '快捷宏' },
  pinPanel: { en: 'Pin panel', 'zh-CN': '固定面板' },
  unpinPanel: { en: 'Unpin panel', 'zh-CN': '取消固定' },
  runningMacro: { en: 'Running (click to stop)', 'zh-CN': '执行中（点击中止）' },
  closePanel: { en: 'Close', 'zh-CN': '关闭' },

  // KeybindingManagerDrawer
  kbManagerTitle: { en: 'Shortcut Macros', 'zh-CN': '快捷宏管理' },
  kbNewTitle: { en: 'New Shortcut Macro', 'zh-CN': '新建快捷宏' },
  kbEditTitle: { en: 'Edit Shortcut Macro', 'zh-CN': '编辑快捷宏' },
  kbNewButton: { en: 'New Macro', 'zh-CN': '新建宏' },
  kbResetDefaults: { en: 'Reset Defaults', 'zh-CN': '恢复默认' },
  kbLabelField: { en: 'Label', 'zh-CN': '显示名称' },
  kbLabelPlaceholder: { en: 'e.g. Shift+Tab or /compact', 'zh-CN': '例如 Shift+Tab 或 /compact' },
  kbShowInDesktop: { en: 'Show in desktop popover', 'zh-CN': '在桌面端快捷浮层中显示' },
  kbQuickTemplates: { en: 'Quick Templates', 'zh-CN': '快捷模板' },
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
  kbBackToList: { en: 'Back', 'zh-CN': '返回列表' },

  // MobileToolbarManagerDrawer
  toolbarManagerTitle: { en: 'Mobile Toolbar', 'zh-CN': '移动端工具栏管理' },
  toolbarActiveSection: { en: 'Active Toolbar Keys', 'zh-CN': '当前工具栏按键' },
  toolbarActiveHint: {
    en: 'Drag or use arrows to reorder keys.',
    'zh-CN': '支持拖动或点击箭头调整排序。',
  },
  toolbarActiveEmpty: {
    en: 'Toolbar is empty. Add keys from the library below.',
    'zh-CN': '当前工具栏为空，请从下方添加按键。',
  },
  toolbarLibrarySection: { en: 'Available Keys & Macros', 'zh-CN': '可选按键与快捷宏' },
  toolbarBuiltinGroup: { en: 'Built-in Keys', 'zh-CN': '内置按键' },
  toolbarMacroGroup: { en: 'Shortcut Macros', 'zh-CN': '自定义快捷宏' },
  toolbarAdd: { en: 'Add', 'zh-CN': '添加' },
  toolbarRemove: { en: 'Remove', 'zh-CN': '移除' },
  save: { en: 'Save', 'zh-CN': '保存' },
  cancel: { en: 'Cancel', 'zh-CN': '取消' },
} as const satisfies Record<string, LocalizedText>
