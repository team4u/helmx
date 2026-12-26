import type { ASTNode, tokenize } from '@openuidev/lang-core'

export class Rejection extends Error {
  constructor(
    readonly path: string,
    readonly code: string,
    message: string,
    readonly source?: ASTNode | number,
    readonly suggestion?: string,
  ) {
    super(message)
  }
}

const suggestions: Record<string, string> = {
  syntax: 'Check separators, quotes and matching brackets in this statement.',
  forbidden_source: 'Provide bare OpenUI statements without fences or scripts.',
  'no-root': 'Start with root = Card([...]).',
  'unknown-component': 'Replace the component with a name from components.',
  'unknown-function': 'Use a registered OpenUI function or action.',
  invalid_action: 'Choose an available action from the current catalog and check its input schema.',
  invalid_refresh: 'Use @Refresh only on the root Card with a read-only action and a declared result key.',
  invalid_target: 'Use a valid Helmx target such as conversation:42.',
  invalid_secret: 'Use an unbound secret TextInput and pass @Event("value") once to an x-helmx.secret string field.',
  invalid_input: 'Pass an object matching the action input schema or use @Event("form").',
  unresolved: 'Declare the referenced name in a separate statement.',
  undeclared_state: 'Declare the $variable with an initial value.',
  binding_conflict: 'Use separate variables for control inputs and action results.',
  duplicate_statement: 'Give each statement a unique name.',
  incomplete: 'Complete the pending statement.',
}

export type Issue = ReturnType<SourceLocations['issue']>

export class SourceLocations {
  private statements = new Map<string, number>()
  private components = new Map<string, number>()
  private nodes = new WeakMap<ASTNode, number>()
  constructor(private code: string) {}

  // lang-core omits offsets on literals, @calls and punctuation. Fill only the
  // gaps in its token stream, keeping raw quote escapes and comments in place.
  locateTokens(text: string, tokens: ReturnType<typeof tokenize>) {
    const raw = /"(?:[^"\\]|\\[\s\S])*"?|'(?:[^'\\]|\\[\s\S])*'?|[@$]?\w+|[!=<>]=|&&|\|\||./y
    const number = /-?\d+(?:\.\d+)?(?:[eE][+-]?\d*)?/y
    let cursor = 0
    for (const token of tokens) {
      while (/[ \t\r]/.test(text[cursor] ?? '')) cursor++
      token.start ??= cursor
      const pattern = typeof token.v === 'number' ? number : raw
      pattern.lastIndex = token.start
      cursor = pattern.test(text) ? pattern.lastIndex : token.start + 1
    }
  }

  // Align the parsed tree with tokens in source order. Grouping parentheses
  // have no node of their own. This pass never evaluates an expression.
  record(id: string, start: number, expr: ASTNode, tokens: ReturnType<typeof tokenize>, paren: number, comma: number) {
    this.statements.set(id, start)
    let i = 0
    let component = 0
    let count = 0, calls = 0, nulls = 0
    const list = (args: ASTNode[], object = false) => {
      i++
      count += Math.max(0, args.length - 1) + (object ? 2 * args.length : 0)
      for (const arg of args) {
        if (object) i += 2 // key and colon
        visit(arg)
        if (tokens[i]?.t === comma) i++
      }
      i++
    }
    const visit = (node: ASTNode) => {
      let groups = 0
      while (tokens[i]?.t === paren) { i++; groups++ }
      const offset = tokens[i]?.start ?? start
      this.nodes.set(node, offset)
      // Inline components receive a per-statement preorder index in lang-core.
      if (node.k === 'Comp' && !node.fn) this.components.set(node === expr ? id : `${id}.${component++}`, offset)
      // Parentheses are balanced separately. Compound operators use two
      // tokens, as do array/object delimiters. A call counts its name once.
      count += ['Arr', 'Obj', 'Ternary', 'Index', 'Member', 'Assign'].includes(node.k) ? 2 : 1
      if (node.k === 'Comp') calls++
      if (node.k === 'Null') nulls++
      switch (node.k) {
        case 'Comp': i++; list(node.args); break
        case 'Arr': list(node.els); break
        case 'Obj': list(node.entries.map(([, value]) => value), true); break
        case 'Assign': i += 2; visit(node.value); break
        case 'UnaryOp': i++; visit(node.operand); break
        case 'BinOp': visit(node.left); i++; visit(node.right); break
        case 'Member': visit(node.obj); i += 2; break
        case 'Index': visit(node.obj); i++; visit(node.index); i++; break
        case 'Ternary': visit(node.cond); i++; visit(node.then); i++; visit(node.else); break
        default: i++
      }
      i += groups
    }
    visit(expr)
    return { count, calls, nulls }
  }

  issue(error: Rejection, severity: 'error' | 'warning' = 'error') {
    const { path, code, message, source } = error
    const position = typeof source === 'number' ? source : source && this.nodes.get(source)
    const key = path.split('/')[1]!
    const offset = position ?? this.components.get(key) ?? this.statements.get(key) ?? this.statements.get('root') ?? 0
    const prefix = this.code.slice(0, offset)
    const line = prefix.split('\n').length
    const column = prefix.length - prefix.lastIndexOf('\n')
    const suggestion = error.suggestion ?? suggestions[code] ?? (code.includes('limit') || code.endsWith('exceeded')
      ? 'Reduce the size or nesting of this expression.'
      : 'Check the component signature, argument order and bindings at this location.')
    return { path, code, message, severity, line, column, suggestion }
  }
}
