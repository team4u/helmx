/**
 * SendBox bracketed-paste sanitizer & dispatcher, xterm mobile textarea hard-lock,
 * `@` workspace file mention helpers, and bilingual UI copy for `builtin:terminal`.
 *
 * Pure TypeScript module (zero React components; Fast Refresh safe).
 */
import type { LocalizedText } from '@helmx/ui'

export const DEFAULT_SENDBOX_SUBMIT_DELAY_MS = 40
export const CTRL_DOUBLE_TAP_MS = 350

export type MobileBottomPanel = 'none' | 'sendbox' | 'virtual-keyboard'
export type CtrlModifierMode = 'off' | 'once' | 'locked'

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function parseMobileBottomPanel(raw: unknown): MobileBottomPanel | undefined {
  if (raw === 'none' || raw === 'sendbox' || raw === 'virtual-keyboard') {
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
    const icon =
      typeof item['icon'] === 'string' && item['icon'].trim() !== ''
        ? item['icon'].trim()
        : 'file'
    out.push({ path, name, dir, icon })
  }
  return out
}

// ---------------------------------------------------------------------------
// Bracketed Paste Sanitizer & SendBox Dispatcher
// ---------------------------------------------------------------------------

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms)
  })
}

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
    sleep = sleepMs,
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
 * keyboards NEVER pop up while the built-in virtual keyboard, mobile SendBox, text-selection
 * overlay, or inactive viewport state is active.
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
  sendBoxMentionTrigger: { en: 'File', 'zh-CN': '文件' },
  sendBoxMentionAria: { en: 'Mention workspace file', 'zh-CN': '引用工作区文件' },
  sendBoxHint: {
    en: 'Enter to send · Shift+Enter for newline',
    'zh-CN': 'Enter 发送 · Shift+Enter 换行',
  },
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

  // MobileControls
  toggleSendBox: { en: 'Quick Input', 'zh-CN': '快捷输入' },
  keybarLabel: { en: 'Terminal Quick Keys', 'zh-CN': '终端快捷按键栏' },
  keybarExpand: { en: 'Expand keybar', 'zh-CN': '展开两行按键栏' },
  keybarCollapse: { en: 'Collapse keybar', 'zh-CN': '折叠为单行按键栏' },
  ctrlLocked: { en: 'Ctrl locked', 'zh-CN': 'Ctrl 已锁定' },

  // Virtual Keyboard
  vkLabel: { en: 'Virtual Keyboard', 'zh-CN': '虚拟键盘' },
  vkShift: { en: 'Shift', 'zh-CN': '大小写切换' },
  vkBackspace: { en: 'Backspace', 'zh-CN': '退格' },
  vkEnter: { en: 'Enter', 'zh-CN': '回车' },
  vkSpace: { en: 'Space', 'zh-CN': '空格' },
  vkClose: { en: 'Hide virtual keyboard', 'zh-CN': '收起虚拟键盘' },

  cancel: { en: 'Cancel', 'zh-CN': '取消' },
} as const satisfies Record<string, LocalizedText>
