import { autoClose, parseExpression, split, tokenize, walkAST, type ASTNode } from '@openuidev/lang-core'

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

export class Rejection extends Error {
  constructor(
    readonly path: string,
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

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
const builtin = kind('@F'),
  component = kind('F'),
  identifier = kind('f')

type Tokens = ReturnType<typeof tokenize>

// parseExpression deliberately recovers missing operands as Null, accepts missing
// separators and ignores trailing tokens. Check its consumption against the AST
// without interpreting operator precedence or re-parsing expressions.
function checkedExpression(path: string, tokens: Tokens, pending: boolean): ASTNode | undefined {
  const stack: number[] = []
  let ops = 0,
    count = 0,
    calls = 0,
    nulls = 0
  for (const [i, { t, v }] of tokens.entries()) {
    const close = pairs.get(t)
    if (close !== undefined) {
      stack.push(close)
      if (stack.length > OPENUI_LIMITS.maxDepth) throw new Rejection(path, 'depth_exceeded', 'Expression nesting is too deep')
    } else if (closing.has(t) && stack.pop() !== t) {
      throw new Rejection(path, 'syntax', 'Mismatched closing bracket')
    }
    // Postfix index chains can form a deep AST with bracket depth one.
    if ((operators.has(t) || (t === bracket && tokens[i - 1]?.t === endBracket)) && ++ops > OPENUI_LIMITS.maxOperators) {
      throw new Rejection(path, 'operator_limit', 'Too many operators in one statement')
    }
    if (typeof v === 'number' && !Number.isFinite(v)) {
      if (pending && Number.isNaN(v) && i === tokens.length - 1) return undefined
      throw new Rejection(path, 'syntax', 'Expected a finite number')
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
  walkAST(expr, node => {
    // One token per leaf, operator, or call name. Parentheses include grouping
    // and are accounted for separately by bracket balance and call count.
    count--
    switch (node.k) {
      case 'Comp':
        calls--
        count -= Math.max(0, node.args.length - 1)
        break
      case 'Arr':
        count -= 1 + Math.max(0, node.els.length - 1)
        break
      case 'Obj':
        count -= 1 + 2 * node.entries.length + Math.max(0, node.entries.length - 1)
        break
      case 'Ternary':
      case 'Index':
      case 'Member':
      case 'Assign':
        count--
        break
      case 'Null':
        nulls--
        break
    }
  })
  if (stack.length || count || calls || nulls) {
    if (pending && nulls < 0) return undefined
    throw new Rejection(path, 'syntax', 'Missing operand or separator, or unexpected tokens after expression')
  }
  return expr
}

export function readProgram(code: string, streaming: boolean) {
  if (code.length > OPENUI_LIMITS.maxBytes || new TextEncoder().encode(code).length > OPENUI_LIMITS.maxBytes) {
    throw new Rejection('/', 'input_limit', `Program exceeds ${OPENUI_LIMITS.maxBytes} bytes`)
  }
  // The renderer extracts message sections and markdown fences before parsing.
  // Only bare DSL may cross this boundary, so both passes see the same program.
  if (/\]\]>openui:|```|<\s*\/?\s*script\b|javascript\s*:/i.test(code)) {
    throw new Rejection('/', 'forbidden_source', 'Scripts, fences and OpenUI message bundles are not allowed')
  }
  // autoClose doesn't skip comments. Mask them without changing split offsets.
  const text = code.replace(
    /"(?:[^"\\]|\\(?:[\s\S]|$))*"?|'(?:[^'\\]|\\(?:[\s\S]|$))*'?|(?:#|\/\/)[^\n]*|[^\w\s@$.+*/%!=<>?:,&|()[\]{}-]/g,
    s => {
      if (s[0] === '#' || s[0] === '/') return ' '.repeat(s.length)
      if (s[0] === '"' || s[0] === "'") return s
      throw new Rejection('/', 'syntax', `Unexpected character ${s}`)
    },
  )
  const tokens = tokenize(text)
  if (tokens.length > OPENUI_LIMITS.maxTokens) throw new Rejection('/', 'token_limit', 'Too many tokens')
  // split scans ahead from each newline for a multiline ternary continuation.
  if (tokens.filter(t => t.t === newline).length >= OPENUI_LIMITS.maxLines) throw new Rejection('/', 'line_limit', 'Too many source lines')
  const statements = split(tokens)
  const definitions = new Map<string, ASTNode>()
  let end = 0
  for (const { id, tokens: rhs, start, end: stop } of statements) {
    if (start == null || stop == null || text.slice(end, start).trim()) {
      throw new Rejection('/', 'syntax', 'Expected a name = expression statement')
    }
    const path = `/${id}`
    const pending = streaming && stop === text.length
    const incomplete = autoClose(text.slice(start, stop)).wasIncomplete
    if (incomplete && !pending) throw new Rejection(path, 'syntax', 'Unclosed string or bracket')
    const expr = checkedExpression(path, rhs, pending)
    if (incomplete || !expr) break
    // A trailing name may still grow into a reference or a call.
    if (pending && expr.k === 'Ref' && expr.n !== id && !definitions.has(expr.n)) break
    if (definitions.has(id)) throw new Rejection(path, 'duplicate_statement', `Duplicate statement ${id}`)
    definitions.set(id, expr)
    end = stop
  }
  // split silently skips lines without a complete assignment, including `x =`.
  const tail = text.slice(end).trim()
  const partial = definitions.size < statements.length || /^(?:\$?[A-Za-z_]\w*(?:[ \t]*=[ \t]*[@$]?)?|\$)$/.test(tail)
  if (tail && !(streaming && partial)) {
    throw new Rejection('/', 'syntax', 'Expected a name = expression statement')
  }
  return { definitions, program: code.slice(0, end).trim(), pending: !!tail }
}
