const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/
const CREDENTIAL_VALUE = /\b(?:sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/
const BEARER_VALUE = /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/i
const ASSIGNED_VALUE = /(?<![A-Za-z0-9_])(?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key)\s*[:=]\s*['"]?[^\s'"]{6,}/i

// Input history rejects whole messages. Keep that policy separate from display redaction.
export const containsSensitiveCredentialPattern = (text: string): boolean =>
  PRIVATE_KEY.test(text) || CREDENTIAL_VALUE.test(text) || BEARER_VALUE.test(text) || ASSIGNED_VALUE.test(text)

const SENSITIVE_INPUT_KEY_RE =
  /(?:^|[._-])(?:token|secret|password|passwd|api[_-]?key|access[_-]?key|private[_-]?key|(?:access|auth)token|authorization|auth[_-]?header|bearer|credentials?|cookie|session[_-]?id)(?:$|[._-])/
export const isSensitiveToolInputKey = (key: string): boolean =>
  SENSITIVE_INPUT_KEY_RE.test(key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase())

export const REDACTED = '[REDACTED]'
export interface RedactionResult {
  text: string
  status: 'clean' | 'redacted' | 'uncertain'
  mentionsCredential: boolean
}

const uncertain: RedactionResult = { text: REDACTED, status: 'uncertain', mentionsCredential: true }
const credentialValues = new RegExp(CREDENTIAL_VALUE.source, 'g')
const variableReference = /^\$(?:\w+|\{\w+\})$/
const quote = /["']/

// Only an assignment, an option or an authentication scheme introduces a value.
// A quoted argument can enclose the value alone or the whole key/value pair.
function credentialValue(text: string, key: string, index: number) {
  const tail = text.slice(index + key.length)
  const separator = /^["']?\s*[:=]\s*/.exec(tail) ??
    (/^-|^bearer$/i.test(key) ? /^["']?\s+/.exec(tail) : null)
  if (!separator) return
  let start = index + key.length + separator[0].length
  if (start === text.length) return
  const before = text[index - 1] ?? ''
  const outer = quote.test(before) && !quote.test(separator[0]) ? before : undefined
  const delimiter = outer ?? (quote.test(text[start]!) ? text[start] : undefined)
  if (delimiter && !outer) start++
  const auth = /(?:authorization|auth[_-]?header)$/i.test(key)
  const scheme = auth && /^(?:Bearer|Basic)\s+/i.exec(text.slice(start))
  if (scheme) start += scheme[0].length

  let end: number
  if (delimiter) {
    end = text.indexOf(delimiter, start)
    // Escaped delimiters and concatenated expressions need a parser to locate the end.
    if (end < 0 || text[end - 1] === '\\' || /^[^\s,;|&)\]}]/.test(text.slice(end + 1))) return 'uncertain'
  } else {
    const value = /^\S*/.exec(text.slice(start))![0]
    if (value !== REDACTED && /[\\`"']|\$\(|^(?:\{|\[)/.test(value)) return 'uncertain'
    end = start + value.length
    // Cookie lists and unfamiliar auth schemes can contain additional space-separated values.
    if (end < text.length && (/cookie$/i.test(key) || (auth && !scheme))) return 'uncertain'
  }
  if (end > start && !variableReference.test(text.slice(start, end))) return { start, end }
}

/** Names and references are safe to display but may select sensitive output. */
export function redactDisplayText(source: string): RedactionResult {
  if (PRIVATE_KEY.test(source)) return uncertain
  const text = source.replace(credentialValues, REDACTED).replace(/:\/\/[^/\s]+@/g, `://${REDACTED}@`)
  let mentionsCredential = false
  let result = '', cursor = 0
  for (const match of text.matchAll(/[\w.-]+/g)) {
    const key = match[0]
    if (match.index < cursor) continue
    if (/^(?:-u|--user|-p|--header|-H)$/i.test(key)) {
      // A custom header or user:password pair can carry credentials under any name.
      const tail = text.slice(match.index + key.length)
      if (!/^(?:\s+|=)["']?[^\s:"']+:\S/.test(tail)) continue
      if (/^(?:-H|--header)$/i.test(key)) return uncertain
    } else if (!isSensitiveToolInputKey(key)) continue
    mentionsCredential = true
    const span = credentialValue(text, key, match.index)
    if (span === 'uncertain') return uncertain
    if (!span) continue
    result += text.slice(cursor, span.start) + REDACTED
    cursor = span.end
  }
  if (cursor || text !== source || source.includes(REDACTED)) {
    return { text: result + text.slice(cursor), status: 'redacted', mentionsCredential: true }
  }
  return { text, status: 'clean', mentionsCredential }
}

export function redactInputField(key: string, value: unknown): unknown {
  if (isSensitiveToolInputKey(key)) return REDACTED
  return typeof value === 'string' ? redactDisplayText(value).text : value
}
