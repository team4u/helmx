import type { PrivacyKind } from './engine.js'

type Add = (start: number, end: number, kind: PrivacyKind) => void

const KNOWN_KEYS = /(?<![\w-])(?:sk-(?:proj-|svcacct-|ant-|or-v1-)?[\w-]{20,}|(?:sk|rk)_(?:live|test)_[\w-]{16,}|AIza[\w-]{35}|(?:AKIA|ASIA)[A-Z0-9]{16}|hf_[A-Za-z0-9]{30,}|SG\.[\w-]{16,}\.[\w-]{24,})(?![\w-])/g
const KNOWN_TOKENS = /(?<![\w-])(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[\w-]{22,}|glpat-[\w-]{20,}|xox[baprs]-[\w-]{15,}|xapp-[\w-]{16,}|npm_[A-Za-z0-9]{36,}|pypi-[\w-]{24,}|eyJ[\w-]+\.[\w-]+\.[\w-]+|\d{8,12}:[\w-]{35})(?![\w-])/g
const PEM_MARKER = /-----(BEGIN|END) ((?:(?:RSA|EC|DSA|OPENSSH|ENCRYPTED|PGP) )?PRIVATE KEY(?: BLOCK)?)-----/g

export function scanKnownCredentials(text: string, add: Add): void {
  for (const match of text.matchAll(KNOWN_KEYS)) add(match.index, match.index + match[0].length, 'API_KEY')
  for (const match of text.matchAll(KNOWN_TOKENS)) add(match.index, match.index + match[0].length, 'TOKEN')

  let opening: RegExpExecArray | undefined
  for (const marker of text.matchAll(PEM_MARKER)) {
    if (marker[1] === 'BEGIN') {
      opening = marker
    } else if (opening && opening[2] === marker[2] && marker.index > opening.index + opening[0].length) {
      add(opening.index, marker.index + marker[0].length, 'PRIVATE_KEY')
      opening = undefined
    }
  }
}

const FIELD = /(?<![\w.-])(?:(--[A-Za-z_][\w.-]{0,127})(?:[ \t]*=[ \t]*|[ \t]+)|"([A-Za-z_][\w.-]{0,127})"[ \t]*[:=][ \t]*|'([A-Za-z_][\w.-]{0,127})'[ \t]*[:=][ \t]*|([A-Za-z_][\w.-]{0,127})[ \t]*[:=][ \t]*)/g
const QUOTED_VALUE = /"((?:[^"\\\r\n]|\\[^\r\n])*)"|'((?:[^'\\\r\n]|\\[^\r\n])*)'|`((?:[^`\\\r\n]|\\[^\r\n])*)`/y
const BARE_VALUE = /[^\s"'`<>{}()[\],;&|]+/y
const AUTH_SCHEME = /([A-Za-z][\w-]{0,31})[ \t]+/y
const NEXT_FIELD = /([A-Za-z_][\w.-]{0,127})[:=]/y
const COMMON_SCHEME = /^(?:bearer|basic|token|apikey|negotiate|ntlm)$/i
const PARAMETER_SCHEME = /^(?:digest|signature|aws4-hmac-sha256|oauth|hawk)(?=[ \t]|$)/i
const AUTH_PARAMETER = /[ \t,]+([a-z][\w-]*)[ \t]*=[ \t]*/iy
const AUTH_SECRET = /^(?:response|signature|oauth_token|oauth_signature|token|mac)$/i
const STANDALONE_AUTH = /(?<![\w./-])(bearer|basic)[ \t]+/gi
const USERINFO = /(?<![\w+.-])[a-z][\w+.-]{0,31}:\/\/[^\s/?:@#"'`<>\\]+:([^\s/?@#"'`<>\\]+)@/gi
const USER_FLAG = /(?<![\w.-])(?:-u|--user|--proxy-user)(?:[ \t]*=[ \t]*|[ \t]+)/g
const SAMPLE_VALUE = /^(?:redacted|placeholder|your[_-](?:[\w-]+[_-])?(?:key|token|password|secret)(?:[_-]here)?|\*+|\.{2,})$/i
const BARE_LITERAL = /^(?:true|false|null|undefined|none)$/i

type Value = { start: number; end: number }

function readValue(text: string, start: number): Value | undefined {
  if (text[start] === '#' || text[start] === '\\' || text.startsWith('$(', start)) return
  const quoted = text[start] === '"' || text[start] === "'" || text[start] === '`'
  const expression = quoted ? QUOTED_VALUE : BARE_VALUE
  expression.lastIndex = start
  const match = expression.exec(text)
  if (!match) return
  const end = expression.lastIndex - Number(quoted)
  start += Number(quoted)
  return { start, end }
}

export function fieldKind(name: string): PrivacyKind | 'authorization' | undefined {
  const parts = name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase().split(/[_.-]+/)
  if (parts.at(-1) === 'value') parts.pop()
  const last = parts.at(-1)
  const compact = parts.join('')
  if (last === 'authorization' || last === 'authentication' || last === 'auth') return 'authorization'
  if (compact.endsWith('privatekey')) return 'PRIVATE_KEY'
  if (/(?:api|auth|access|subscription|signing|encryption|secret)key$|accesskeyid$/.test(compact) || /^(?:openai|anthropic|gemini|google|groq|stripe|mistral|deepseek|tavily|openrouter)key$/.test(compact)) return 'API_KEY'
  if (/(?:password(?:confirm(?:ation)?)?|passwd|passphrase)$/.test(compact) || last === 'pwd' || last === 'pass') return 'PASSWORD'
  if (last === 'token' || last === 'secret' || last === 'credential' || /(?:clientsecret|authtoken|accesstoken|refreshtoken|sessiontoken|bearertoken|idtoken|csrftoken|xsrftoken|sessionid)$/.test(compact) || /^(?:pat|jwt|sid|session|connectsid|jsessionid|phpsessid|awssecretaccesskey)$/.test(compact)) return 'TOKEN'
}

function emitValue(text: string, value: Value, kind: PrivacyKind, add: Add): void {
  if (value.start >= value.end) return
  // Limit sample checks to short values and leave their original source spelling intact.
  if (value.end - value.start <= 128) {
    const source = text.slice(value.start, value.end)
    const quoted = text[value.start - 1] === '"' || text[value.start - 1] === "'" || text[value.start - 1] === '`'
    if (SAMPLE_VALUE.test(source) || (!quoted && BARE_LITERAL.test(source))) return
  }
  add(value.start, value.end, kind)
}

function authorizationValue(text: string, value: Value): Value | undefined {
  AUTH_SCHEME.lastIndex = value.start
  const scheme = AUTH_SCHEME.exec(text)
  const plain = text.slice(value.start, value.end)
  if (COMMON_SCHEME.test(plain)) return scheme ? readValue(text, AUTH_SCHEME.lastIndex) : undefined
  if (!scheme) return value
  const start = AUTH_SCHEME.lastIndex
  const payload = start < value.end ? { start, end: value.end } : readValue(text, start)
  if (payload && /^[^\s=]+={0,2}$/.test(text.slice(payload.start, payload.end))) return payload
  if (start > value.end) return value
}

function scanAuthParameters(text: string, value: Value, scheme: string, add: Add): number {
  const quote = text[value.start - 1]
  const limit = quote === '"' || quote === "'" || quote === '`' ? value.end : text.length
  let cursor = value.start + scheme.length
  while (cursor < limit) {
    AUTH_PARAMETER.lastIndex = cursor
    const parameter = AUTH_PARAMETER.exec(text)
    if (!parameter) break
    const parameterStart = AUTH_PARAMETER.lastIndex
    const payload = readValue(text, parameterStart)
    if (!payload || payload.end > limit) break
    cursor = payload.end + Number(payload.start !== parameterStart)
    if (AUTH_SECRET.test(parameter[1]!)) emitValue(text, payload, 'TOKEN', add)
    if (scheme.toLowerCase() === 'aws4-hmac-sha256' && parameter[1]!.toLowerCase() === 'credential') {
      const slash = text.slice(payload.start, payload.end).indexOf('/')
      const end = slash === -1 ? payload.end : payload.start + slash
      if (end > payload.start) emitValue(text, { start: payload.start, end }, 'API_KEY', add)
    }
  }
  return cursor
}

export function scanCredentialFields(text: string, add: Add): void {
  const fields = new RegExp(FIELD)
  for (let match = fields.exec(text); match; match = fields.exec(text)) {
    const kind = fieldKind(match[1] ?? match[2] ?? match[3] ?? match[4]!)
    if (!kind) continue
    const start = match.index + match[0].length
    if (/[ \t]$/.test(match[0])) {
      NEXT_FIELD.lastIndex = start
      const next = NEXT_FIELD.exec(text)
      if (next && fieldKind(next[1]!)) continue
    }
    const value = readValue(text, start)
    if (!value) continue
    const beforeField = text[match.index - 1]
    if (value.start === start && !match[1] && beforeField !== '?' && beforeField !== '&') {
      // Type annotations and property reads are common in source files. A quoted literal still needs protection.
      const token = text.slice(start, value.end)
      if (match[0].includes(':') && /^(?:string|number|boolean|unknown|object|any|never|void|str|int|bytes)$/.test(token)) continue
      if (/^(?:this|config|options|opts|settings|credentials|env|args|params|input|req|ctx)\.[a-zA-Z_$][\w$.]*$/.test(token)) continue
      if (/^[a-zA-Z_$][\w$.]*$/.test(token) && text[value.end] === '(') continue
    }
    if (beforeField === '?' || beforeField === '&') {
      const hash = text.slice(value.start, value.end).indexOf('#')
      if (hash !== -1) value.end = value.start + hash
      if (value.start === value.end) continue
    }
    if (kind === 'authorization') {
      const parameterized = PARAMETER_SCHEME.exec(text.slice(value.start, Math.min(value.end, value.start + 64)))
      if (parameterized) {
        fields.lastIndex = scanAuthParameters(text, value, parameterized[0], add)
        continue
      }
    }
    const payload = kind === 'authorization' ? authorizationValue(text, value) : value
    if (payload) {
      emitValue(text, payload, kind === 'authorization' ? 'TOKEN' : kind, add)
      // A value can contain field-like text. Resume at its end to avoid rescanning it.
      fields.lastIndex = payload.end
    }
  }
  for (const match of text.matchAll(STANDALONE_AUTH)) {
    const value = readValue(text, match.index + match[0].length)
    if (!value) continue
    const payload = text.slice(value.start, value.end)
    if (match[1]!.toLowerCase() === 'basic') {
      if (!/^[\w+/]{4,}={0,2}$/.test(payload) || !Buffer.from(payload, 'base64').includes(58)) continue
    } else if (!/^[A-Za-z0-9._~+/%-]{6,}={0,2}$/.test(payload) || /^[A-Za-z]{1,19}$/.test(payload)) continue
    emitValue(text, value, 'TOKEN', add)
  }
  for (const match of text.matchAll(USERINFO)) {
    const end = match.index + match[0].length - 1
    emitValue(text, { start: end - match[1]!.length, end }, 'PASSWORD', add)
  }
  for (const match of text.matchAll(USER_FLAG)) {
    const value = readValue(text, match.index + match[0].length)
    if (!value) continue
    const colon = text.slice(value.start, value.end).indexOf(':')
    if (colon !== -1 && value.start + colon + 1 < value.end) {
      emitValue(text, { start: value.start + colon + 1, end: value.end }, 'PASSWORD', add)
    }
  }
}
