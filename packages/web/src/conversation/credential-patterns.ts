const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/
const CREDENTIAL_VALUE = /\b(?:sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/
const BEARER_VALUE = /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/i
const URL_PASSWORD = /:\/\/[^/:\s]+:([^/@\s]+)@/g
const CREDENTIAL_FIELD = /(?:password|passwd|secret|token|api[_-]?key|access[_-]?token|auth[_-]?(?:token|header)|private[_-]?key)/i
const SAFE_VALUE = /(?:\{\{HX_\w+\}\}|\[REDACTED\]|\$(?:\w+|\{\w+\}))/.source
const VALUE = `['"]?(${SAFE_VALUE}(?=$|[\\s'",;|&)\\]}])|[^\\s'"]{6,})`
const ASSIGNED_VALUE = new RegExp(`(?<![\\w-])(?:--)?${CREDENTIAL_FIELD.source}["']?\\s*[:=]\\s*${VALUE}`, 'gi')
const FLAG_VALUE = new RegExp(`--${CREDENTIAL_FIELD.source}\\s+${VALUE}`, 'gi')
const SAFE_CREDENTIAL_VALUE = new RegExp(`^${SAFE_VALUE}$`)

// This check only gates browser storage and clipboard actions. Display uses server content.
export function containsSensitiveCredentialPattern(text: string): boolean {
  if (PRIVATE_KEY.test(text) || CREDENTIAL_VALUE.test(text) || BEARER_VALUE.test(text)) return true
  return [ASSIGNED_VALUE, FLAG_VALUE, URL_PASSWORD].some(pattern => {
    for (const match of text.matchAll(pattern)) {
      if (!SAFE_CREDENTIAL_VALUE.test(match[1]!)) return true
    }
    return false
  })
}
