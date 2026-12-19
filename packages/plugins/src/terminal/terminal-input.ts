import { terminalPathBasename } from './terminal-paths.js'

export const INTERACTIVE_SHELL_COMMANDS: ReadonlySet<string> = new Set([
  'sh', 'bash', 'zsh', 'fish', 'dash', 'ash', 'ksh', 'tcsh', 'csh', 'nu', 'nushell', 'elvish', 'pwsh', 'powershell', 'cmd',
])
const WINDOWS_EXECUTABLE_SUFFIX_RE = /\.(?:exe|cmd|bat)$/i

export function normalizeCommandName(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? ''
  if (!trimmed) return ''
  const withoutDash = trimmed.startsWith('-') ? trimmed.slice(1) : trimmed
  return terminalPathBasename(withoutDash).replace(WINDOWS_EXECUTABLE_SUFFIX_RE, '').toLowerCase()
}

export const isInteractiveShellCommand = (raw: string | undefined): boolean => INTERACTIVE_SHELL_COMMANDS.has(normalizeCommandName(raw))

export function sanitizeBracketedPasteText(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\x9b]/g, '')
}
export const bracketedPasteFrame = (stripped: string): string => `\x1b[200~${stripped}\x1b[201~`
export const wrapBracketedPaste = (text: string): string => bracketedPasteFrame(sanitizeBracketedPasteText(text))
