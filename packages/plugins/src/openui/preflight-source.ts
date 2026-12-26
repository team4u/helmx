import { Rejection, type SourceLocations } from './diagnostics.js'
import { autoClose, parseExpression, split, tokenize, type ASTNode } from '@openuidev/lang-core'

export const OPENUI_LIMITS = Object.freeze({
  maxBytes: 128 * 1024,
  maxTokens: 32_000,
  maxLines: 4_096,
  maxOperators: 512,
  maxNodes: 1_000,
  maxDepth: 32,
  maxWork: 100_000,
  maxStringChars: 50_000,
  maxExpandedChars: 512 * 1024,
})

// Token kinds are public on tokens but the const enum itself isn't exported.
const kind = (s: string) => tokenize(s)[0]!.t
const pairs = new Map([
  [kind('('), kind(')')],
  [kind('['), kind(']')],
  [kind('{'), kind('}')],
])
const closing = new Set<number | undefined>(pairs.values())
const operators = new Set('! - + * / % == != < > >= <= && || ? . ='.split(' ').map(kind))
const bracket = kind('['),
  endBracket = kind(']'),
  newline = kind('\n')
const paren = kind('('),
  endParen = kind(')'),
  comma = kind(','),
  nil = kind('null')
const stateRef = kind('$x'), string = kind('"x"'), number = kind('1'), boolTrue = kind('true'), boolFalse = kind('false')
const builtin = kind('@F'),
  component = kind('F'),
  identifier = kind('f')

const endsValue = new Set([endParen, endBracket, kind('}'), identifier, stateRef, string, number, nil, boolTrue, boolFalse])
const startsValue = new Set([identifier, component, builtin, stateRef, string, number, nil, boolTrue, boolFalse, kind('{')])
type Tokens = ReturnType<typeof tokenize>

// parseExpression deliberately recovers missing operands as Null, accepts missing
// separators and ignores trailing tokens. Check its consumption against the AST
// without interpreting operator precedence or re-parsing expressions.
function checkedExpression(id: string, start: number, tokens: Tokens, pending: boolean, locations: SourceLocations) {
  const path = `/${id}`
  const stack: number[] = []
  let ops = 0,
    count = 0,
    calls = 0,
    nulls = 0
  for (const [i, { t, v, start }] of tokens.entries()) {
    const close = pairs.get(t)
    if (close !== undefined) {
      stack.push(close)
      if (stack.length > OPENUI_LIMITS.maxDepth) throw new Rejection(path, 'depth_exceeded', 'Expression nesting is too deep', start)
    } else if (closing.has(t) && stack.pop() !== t) {
      throw new Rejection(path, 'syntax', 'Mismatched closing bracket', start)
    }
    // Postfix index chains can form a deep AST with bracket depth one.
    if ((operators.has(t) || (t === bracket && tokens[i - 1]?.t === endBracket)) && ++ops > OPENUI_LIMITS.maxOperators) {
      throw new Rejection(path, 'operator_limit', 'Too many operators in one statement', start)
    }
    if (typeof v === 'number' && !Number.isFinite(v)) {
      if (pending && Number.isNaN(v) && i === tokens.length - 1) return undefined
      throw new Rejection(path, 'syntax', 'Expected a finite number', start)
    }
    if (t === nil) nulls++
    if (t === paren) {
      const prev = tokens[i - 1]?.t
      if (prev === builtin || prev === component || prev === identifier) calls++
    }
    if (t !== paren && t !== endParen && !(t === comma && closing.has(tokens[i + 1]?.t))) count++
  }
  if (pending && (stack.length || operators.has(tokens.at(-1)!.t))) return undefined
  const expr = parseExpression(tokens)
  // Source alignment already visits every node. Count the expected tokens there
  // so a recovered expression cannot silently lose operands, separators or calls.
  const expected = locations.record(id, start, expr, tokens, paren, comma)
  if (stack.length || count !== expected.count || calls !== expected.calls || nulls !== expected.nulls) {
    if (pending && nulls < expected.nulls) return undefined
    const unexpected = tokens.find(({ t }, i) => i && startsValue.has(t) && endsValue.has(tokens[i - 1]!.t))
    throw new Rejection(path, 'syntax', 'Missing operand or separator, or unexpected tokens after expression', unexpected?.start ?? tokens.at(-1)?.start)
  }
  return expr
}

export function readProgram(code: string, streaming: boolean, locations: SourceLocations) {
  if (code.length > OPENUI_LIMITS.maxBytes || new TextEncoder().encode(code).length > OPENUI_LIMITS.maxBytes) {
    throw new Rejection('/', 'input_limit', `Program exceeds ${OPENUI_LIMITS.maxBytes} bytes`)
  }
  // Never accept message sections or fences. Validation and rendering must see the same bare DSL.
  const forbidden = /\]\]>openui:|```|<\s*\/?\s*script\b|javascript\s*:/i.exec(code)
  if (forbidden) {
    throw new Rejection('/', 'forbidden_source', 'Scripts, fences and OpenUI message bundles are not allowed', forbidden.index)
  }
  // autoClose doesn't skip comments. Mask them without changing split offsets.
  const text = code.replace(
    /"(?:[^"\\]|\\(?:[\s\S]|$))*"?|'(?:[^'\\]|\\(?:[\s\S]|$))*'?|(?:#|\/\/)[^\n]*|[^\w\s@$.+*/%!=<>?:,&|()[\]{}-]/g,
    (s, offset: number) => {
      if (s[0] === '#' || s[0] === '/') return ' '.repeat(s.length)
      if (s[0] === '"' || s[0] === "'") return s
      throw new Rejection('/', 'syntax', `Unexpected character ${s}`, offset)
    },
  )
  const tokens = tokenize(text)
  if (tokens.length > OPENUI_LIMITS.maxTokens) throw new Rejection('/', 'token_limit', 'Too many tokens')
  // split scans ahead from each newline for a multiline ternary continuation.
  if (tokens.filter(t => t.t === newline).length >= OPENUI_LIMITS.maxLines) throw new Rejection('/', 'line_limit', 'Too many source lines')
  locations.locateTokens(text, tokens)
  const statements = split(tokens)
  const definitions = new Map<string, ASTNode>()
  let end = 0
  for (const { id, tokens: rhs, start, end: stop } of statements) {
    if (start == null || stop == null || text.slice(end, start).trim()) {
      throw new Rejection('/', 'syntax', 'Expected a name = expression statement', end + text.slice(end).search(/\S/))
    }
    const path = `/${id}`
    const pending = streaming && stop === text.length
    const incomplete = autoClose(text.slice(start, stop)).wasIncomplete
    if (incomplete && !pending) throw new Rejection(path, 'syntax', 'Unclosed string or bracket', stop)
    const expr = checkedExpression(id, start, rhs, pending, locations)
    if (incomplete || !expr) break
    // A trailing name may still grow into a reference or a call.
    if (pending && expr.k === 'Ref' && expr.n !== id && !definitions.has(expr.n)) break
    if (definitions.has(id)) throw new Rejection(path, 'duplicate_statement', `Duplicate statement ${id}`, start)
    definitions.set(id, expr)
    end = stop
  }
  // split silently skips lines without a complete assignment, including `x =`.
  const tail = text.slice(end).trim()
  const partial = definitions.size < statements.length || /^(?:\$?[A-Za-z_]\w*(?:[ \t]*=[ \t]*[@$]?)?|\$)$/.test(tail)
  if (tail && !(streaming && partial)) {
    throw new Rejection('/', 'syntax', 'Expected a name = expression statement', end + text.slice(end).search(/\S/))
  }
  return { definitions, program: code.slice(0, end).trim(), pending: !!tail }
}
