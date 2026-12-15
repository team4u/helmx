/** 增量部分 JSON 扫描器：流式未闭合的 JSON 只扫描新增后缀，产出可直接渲染的前缀树（纯 TS，无 React）。 */

export type PartialJsonResult =
  | { kind: 'complete'; value: unknown }
  | { kind: 'partial'; value: unknown; completedValues: number; pendingText: string | null }
  | { kind: 'invalid'; reason: string }

/** 前缀树中「仍在到达」的叶子以省略号收尾，任何只读原语都能把它当普通文本展示。 */
export const PARTIAL_ELLIPSIS = '…'

interface ObjectFrame {
  kind: 'object'
  value: Record<string, unknown>
  key: string | undefined
  phase: 'key' | 'colon' | 'value' | 'comma'
}
interface ArrayFrame { kind: 'array'; value: unknown[]; phase: 'value' | 'comma' }
type Frame = ObjectFrame | ArrayFrame

export interface PartialJsonScanState {
  stack: Frame[]
  pos: number
  rootValue: unknown
  rootDone: boolean
  completedValues: number
  /** 本次扫描实际消费的字符数（用于验证增量推进不重扫前缀）。 */
  scannedChars: number
}

export const createScanState = (): PartialJsonScanState => ({
  stack: [], pos: 0, rootValue: undefined, rootDone: false, completedValues: 0, scannedChars: 0,
})

const isWs = (c: string): boolean => c === ' ' || c === '\t' || c === '\n' || c === '\r'

/** 自有属性写入：`__proto__` 等键不得触发原型 setter。 */
const setOwn = (target: Record<string, unknown>, key: string, value: unknown): void => {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true })
}
const HEX4_RE = /^[0-9a-fA-F]{4}$/

type StringScan = { end: number; value: string } | 'unterminated' | 'invalid'

function scanString(text: string, start: number): StringScan {
  let i = start + 1
  let out = ''
  let chunkStart = i
  while (i < text.length) {
    const c = text[i]!
    if (c === '"') return { end: i + 1, value: out + text.slice(chunkStart, i) }
    if (c === '\\') {
      if (i + 1 >= text.length) return 'unterminated'
      out += text.slice(chunkStart, i)
      const e = text[i + 1]!
      if (e === 'u') {
        if (i + 6 > text.length) return 'unterminated'
        const hex = text.slice(i + 2, i + 6)
        if (!HEX4_RE.test(hex)) return 'invalid'
        out += String.fromCharCode(parseInt(hex, 16))
        i += 6
      } else {
        const simple: Record<string, string> = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' }
        const mapped = Object.prototype.hasOwnProperty.call(simple, e) ? simple[e] : undefined
        if (mapped === undefined) return 'invalid'
        out += mapped
        i += 2
      }
      chunkStart = i
      continue
    }
    if (c === '\n' || c === '\r') return 'invalid'
    i++
  }
  return 'unterminated'
}

/** 未闭合字符串的可读前缀：尽力反转义，失败则原样返回（仍带省略号提示「仍在到达」）。 */
function partialStringText(text: string, start: number): string {
  const raw = text.slice(start + 1)
  try {
    const parsed = JSON.parse(`"${raw}"`) as unknown
    return typeof parsed === 'string' ? parsed : raw
  } catch {
    return raw
  }
}

type NumberScan = { end: number; value: number } | 'partial' | 'invalid'
const isDigit = (c: string): boolean => c >= '0' && c <= '9'

function scanNumber(text: string, start: number): NumberScan {
  let i = start
  const n = text.length
  if (text[i] === '-') { i++; if (i >= n) return 'partial' }
  if (!isDigit(text[i]!)) return 'invalid'
  if (text[i] === '0') i++
  else while (i < n && isDigit(text[i]!)) i++
  if (i >= n) return 'partial'
  if (text[i] === '.') {
    i++
    if (i >= n) return 'partial'
    if (!isDigit(text[i]!)) return 'invalid'
    while (i < n && isDigit(text[i]!)) i++
    if (i >= n) return 'partial'
  }
  if (text[i] === 'e' || text[i] === 'E') {
    i++
    if (i >= n) return 'partial'
    if (text[i] === '+' || text[i] === '-') { i++; if (i >= n) return 'partial' }
    if (!isDigit(text[i]!)) return 'invalid'
    while (i < n && isDigit(text[i]!)) i++
  }
  return { end: i, value: Number(text.slice(start, i)) }
}

type LiteralScan = { end: number; value: unknown } | 'partial' | 'invalid'
const LITERALS: ReadonlyArray<readonly [string, unknown]> = [['true', true], ['false', false], ['null', null]]

function scanLiteral(text: string, start: number): LiteralScan {
  const rest = text.slice(start)
  for (const [lit, value] of LITERALS) {
    if (rest.startsWith(lit)) return { end: start + lit.length, value }
    if (lit.startsWith(rest)) return 'partial'
  }
  return 'invalid'
}

/**
 * 扫描一段 JSON 文本；`state` 可跨帧复用：输入为上一帧的追加（startsWith）时从 `state.pos` 继续，
 * 仅重扫末尾未完成的 token。返回 partial 时已把 `state.pos` 回退到安全重启点。
 */
export function scanPartialJson(text: string, state: PartialJsonScanState = createScanState()): PartialJsonResult {
  const start = state.pos
  let i = state.pos
  const n = text.length
  let pendingToken: string | null = null

  const fail = (reason: string): PartialJsonResult => {
    Object.assign(state, createScanState())
    return { kind: 'invalid', reason }
  }
  const skipWs = (): void => { while (i < n && isWs(text[i]!)) i++ }
  const settle = (): PartialJsonResult => { state.pos = i; state.scannedChars += i - start; return buildPartial(state, pendingToken) }

  const attach = (value: unknown): void => {
    const top = state.stack.at(-1)
    if (top === undefined) { state.rootValue = value; state.rootDone = true }
    else if (top.kind === 'object') { setOwn(top.value, top.key!, value); top.phase = 'comma' }
    else { top.value.push(value); top.phase = 'comma' }
    state.completedValues++
  }
  const pushFrame = (frame: Frame): void => {
    const top = state.stack.at(-1)
    if (top === undefined) state.rootValue = frame.value
    else if (top.kind === 'object') { setOwn(top.value, top.key!, frame.value); top.phase = 'comma' }
    else { top.value.push(frame.value); top.phase = 'comma' }
    state.stack.push(frame)
  }
  const popFrame = (): void => {
    state.stack.pop()
    state.completedValues++
    if (state.stack.length === 0) state.rootDone = true
  }

  type ValueOutcome = 'consumed' | 'pushed' | 'partial' | { invalid: string }
  const parseValue = (): ValueOutcome => {
    const c = text[i]!
    if (c === '{') { pushFrame({ kind: 'object', value: {}, key: undefined, phase: 'key' }); i++; return 'pushed' }
    if (c === '[') { pushFrame({ kind: 'array', value: [], phase: 'value' }); i++; return 'pushed' }
    if (c === '"') {
      const s = scanString(text, i)
      if (s === 'invalid') return { invalid: 'Invalid string escape in JSON' }
      if (s === 'unterminated') { pendingToken = partialStringText(text, i) + PARTIAL_ELLIPSIS; state.pos = i; return 'partial' }
      attach(s.value); i = s.end; return 'consumed'
    }
    if (c === '-' || isDigit(c)) {
      const r = scanNumber(text, i)
      if (r === 'invalid') return { invalid: 'Invalid number in JSON' }
      if (r === 'partial') { pendingToken = text.slice(i) + PARTIAL_ELLIPSIS; state.pos = i; return 'partial' }
      attach(r.value); i = r.end; return 'consumed'
    }
    if (c === 't' || c === 'f' || c === 'n') {
      const r = scanLiteral(text, i)
      if (r === 'invalid') return { invalid: 'Invalid literal in JSON' }
      if (r === 'partial') { pendingToken = PARTIAL_ELLIPSIS; state.pos = i; return 'partial' }
      attach(r.value); i = r.end; return 'consumed'
    }
    return { invalid: `Unexpected character ${JSON.stringify(c)} in JSON` }
  }

  for (;;) {
    skipWs()
    if (i >= n) {
      if (state.stack.length === 0 && state.rootDone && pendingToken === null) {
        state.pos = i; state.scannedChars += i - start
        return { kind: 'complete', value: state.rootValue }
      }
      return settle()
    }
    const top = state.stack.at(-1)
    if (top === undefined) {
      if (state.rootDone) return fail('Unexpected trailing content after JSON value')
      const r = parseValue()
      if (typeof r === 'object') return fail(r.invalid)
      if (r === 'partial') { state.scannedChars += state.pos - start; return buildPartial(state, pendingToken) }
      continue
    }
    if (top.kind === 'object') {
      if (top.phase === 'key') {
        if (text[i] === '}') {
          if (Object.keys(top.value).length > 0) return fail('Trailing comma in JSON object')
          i++; popFrame(); state.pos = i; continue
        }
        if (text[i] !== '"') return fail('Expected object key in JSON')
        const s = scanString(text, i)
        if (s === 'invalid') return fail('Invalid string escape in JSON')
        if (s === 'unterminated') { state.pos = i; state.scannedChars += i - start; return buildPartial(state, null) }
        top.key = s.value; top.phase = 'colon'; i = s.end; continue
      }
      if (top.phase === 'colon') {
        if (text[i] !== ':') return fail('Expected ":" in JSON object')
        top.phase = 'value'; i++; continue
      }
      if (top.phase === 'value') {
        const r = parseValue()
        if (typeof r === 'object') return fail(r.invalid)
        if (r === 'partial') { state.scannedChars += state.pos - start; return buildPartial(state, pendingToken) }
        continue
      }
      if (text[i] === ',') { top.phase = 'key'; i++; continue }
      if (text[i] === '}') { i++; popFrame(); continue }
      return fail('Expected "," or "}" in JSON object')
    }
    if (top.phase === 'value') {
      if (text[i] === ']') { i++; popFrame(); continue }
      const r = parseValue()
      if (typeof r === 'object') return fail(r.invalid)
      if (r === 'partial') { state.scannedChars += state.pos - start; return buildPartial(state, pendingToken) }
      continue
    }
    if (text[i] === ',') { top.phase = 'value'; i++; continue }
    if (text[i] === ']') { i++; popFrame(); continue }
    return fail('Expected "," or "]" in JSON array')
  }
}

/** 沿栈浅拷贝出前缀树：已完成子树共享引用（不会再变），只有栈上容器路径被复制。 */
function buildPartial(state: PartialJsonScanState, pendingToken: string | null): PartialJsonResult {
  const stack = state.stack
  const pendingText = pendingToken === null ? null : pendingToken.endsWith(PARTIAL_ELLIPSIS) ? pendingToken.slice(0, -PARTIAL_ELLIPSIS.length) : pendingToken
  if (stack.length === 0) {
    return { kind: 'partial', value: pendingToken ?? undefined, completedValues: state.completedValues, pendingText }
  }
  let acc: unknown
  for (let k = stack.length - 1; k >= 0; k--) {
    const f = stack[k]!
    const last = k === stack.length - 1
    if (f.kind === 'object') {
      const clone: Record<string, unknown> = { ...f.value }
      if (last) { if (pendingToken !== null && f.phase === 'value' && f.key !== undefined) setOwn(clone, f.key, pendingToken) }
      else setOwn(clone, f.key!, acc)
      acc = clone
    } else {
      const clone: unknown[] = f.value.slice()
      if (last) { if (pendingToken !== null && f.phase === 'value') clone.push(pendingToken) }
      else clone[clone.length - 1] = acc
      acc = clone
    }
  }
  return { kind: 'partial', value: acc, completedValues: state.completedValues, pendingText }
}

export interface IncrementalPartialJson {
  /** 同一 `code` 重复调用返回同一引用；追加输入只扫描新增后缀；整体替换则从头重扫。 */
  parse(code: string): PartialJsonResult
}

export function createIncrementalPartialJson(): IncrementalPartialJson {
  let prev: string | null = null
  let state = createScanState()
  let last: PartialJsonResult | null = null
  return {
    parse(code) {
      if (prev !== null && last !== null && code === prev) return last
      const resumable = prev !== null && last !== null && last.kind === 'partial' && code.length > prev.length && code.startsWith(prev)
      if (!resumable) state = createScanState()
      const result = scanPartialJson(code, state)
      prev = code
      last = result
      return result
    },
  }
}
