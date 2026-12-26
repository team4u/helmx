import { Rejection, SourceLocations, type Issue } from './diagnostics.js'
import { createParser, type ASTNode, type Library, type ParseResult, type Parser } from '@openuidev/lang-core'
import { checkDeclarations, resolveAlias, type ActionCatalog } from './preflight-actions.js'
import type { DataSize } from './state-data.js'
import { OPENUI_LIMITS, readProgram } from './preflight-source.js'

export { OPENUI_LIMITS }

type Call = Extract<ASTNode, { k: 'Comp' }>

const forbidden = new Set(['Query', 'Mutation', 'Run', 'OpenUrl', 'ToAssistant', 'Action'])
const unary = new Set(['Count', 'First', 'Last', 'Sum', 'Avg', 'Min', 'Max', 'Abs', 'Floor', 'Ceil'])
const operators = new Set(['==', '!=', '<', '>', '<=', '>=', 'contains'])
const metadata = new Set(['__reactive', 'steps', 'valueAST', 'typeName', 'hasDynamicProps', 'mappedProps'])
const astKinds = new Set([
  'Comp',
  'Ref',
  'StateRef',
  'RuntimeRef',
  'BinOp',
  'UnaryOp',
  'Ternary',
  'Member',
  'Index',
  'Assign',
  'Str',
  'Num',
  'Bool',
  'Null',
  'Arr',
  'Obj',
  'Ph',
])
const reservedTypes = new Set(['element', 'open_url', 'continue_conversation', 'custom_action', 'run', 'set', 'reset'])

function checkKey(path: string, name: string, property = true) {
  for (const part of name.split('.')) {
    const key = part.replace(/^\$/, '')
    if (key === 'prototype' || key in Object.prototype || (property && metadata.has(key)))
      throw new Rejection(path, 'unsafe_key', `Forbidden key ${key}`)
  }
}

function checkObject(path: string, entries: [string, ASTNode][]) {
  const keys = new Set<string>()
  for (const [key, value] of entries) {
    checkKey(path, key)
    // The evaluator recognizes AST, binding, element and plan objects by shape.
    if (
      (key === 'k' && value.k !== 'Num' && (value.k !== 'Str' || astKinds.has(value.v))) ||
      (key === 'type' && (value.k !== 'Str' || reservedTypes.has(value.v)))
    ) {
      throw new Rejection(path, 'unsafe_key', `Reserved runtime field ${key}`, value)
    }
    if (keys.has(key)) throw new Rejection(path, 'duplicate_key', `Duplicate key ${key}`, value)
    keys.add(key)
  }
}

function checkCall(path: string, call: Call, library: Library): 'component' | 'registered' | 'builtin' {
  const { name, args, fn } = call
  checkKey(path, name)
  if (forbidden.has(name)) throw new Rejection(path, 'forbidden_call', `${name} is not allowed`, call)
  const arity = (min: number, max = min) => {
    if (args.length < min || args.length > max) throw new Rejection(path, 'invalid_arguments', `Invalid argument count for @${name}`, call)
  }
  if (unary.has(name)) arity(1)
  else if (name === 'Round') arity(1, 2)
  else if (name === 'Set' || name === 'Reset') {
    if (name === 'Set') arity(2)
    else arity(1, Infinity)
    if ((name === 'Set' ? args.slice(0, 1) : args).some(a => a.k !== 'StateRef')) {
      throw new Rejection(path, 'invalid_arguments', `@${name} requires a $variable target`, call)
    }
  } else if (name === 'Sort' || name === 'Filter') {
    if (name === 'Filter') {
      arity(4)
      const op = args[2]
      if (op?.k !== 'Str' || !operators.has(op.v)) {
        throw new Rejection(
          path,
          'filter_operator',
          `Invalid @Filter operator ${op?.k === 'Str' ? op.v : ''}. Use ${[...operators].join(', ')}`,
          op,
        )
      }
    } else {
      arity(2, 3)
      const order = args[2]
      if (order && !(order.k === 'Str' && ['asc', 'desc'].includes(order.v)))
        throw new Rejection(path, 'invalid_arguments', '@Sort expects asc or desc', order)
    }
    if (args[1]?.k !== 'Str') throw new Rejection(path, 'unsafe_key', `@${name} requires a literal field path`, args[1])
    checkKey(path, args[1].v)
  } else if (name === 'Each') arity(3)
  else if (fn && (Object.hasOwn(library.actions ?? {}, name) || Object.hasOwn(library.functions ?? {}, name))) {
    if (name === 'Event') {
      if (args[0]?.k !== 'Str') throw new Rejection(path, 'unsafe_key', '@Event requires a literal path', args[0] ?? call)
      checkKey(path, args[0].v)
    }
    // The upstream parser drops null optional parameters. Never let an invalid explicit target
    // silently become the current conversation, or an invalid payload become an empty object.
    if (name === 'Send' && args.length > 1) {
      const target = args[1]!
      const literal = target.k === 'Str' ? target.v.trim() : target.k === 'Num' ? String(target.v) : ''
      const id = literal.replace(/^conversation:/, '')
      const valid = id === 'current' || (/^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id)))
      if (!valid && !(target.k === 'Comp' && target.name === 'Event')) {
        throw new Rejection(path, 'invalid_target', 'Use an explicit conversation ID, current or @Event', target)
      }
    }
    return 'registered'
  } else if (!fn && Object.hasOwn(library.components, name)) return 'component'
  else throw new Rejection(path, fn ? 'unknown-function' : 'unknown-component', `Unknown call ${fn ? '@' : ''}${name}`, call)
  return 'builtin'
}

// Bounds describe a whole subtree. Reusing a bound never discounts a second
// occurrence of a reference, even when lang-core memoizes its materialization.
type Bound = {
  nodes: number
  depth: number
  work: number
  items: number
  event?: boolean
  refresh?: boolean
  chars: number
  literal: boolean
  deferred?: boolean
  rows?: number
  arrayLength?: number
}
const leaf = (): Bound => ({ nodes: 0, depth: 1, work: 1, items: 0, chars: 0, literal: true })

function add(total: Bound, part: Bound, times = 1) {
  total.nodes += part.nodes * times
  total.depth = Math.max(total.depth, 1 + part.depth)
  total.work += part.work * times
  total.items += part.items * times
  total.event ||= part.event
  total.refresh ||= part.refresh
  total.chars += part.chars * times
  total.literal &&= part.literal
  total.deferred ||= part.deferred
}

function enforce(path: string, size: Bound) {
  if (size.depth > OPENUI_LIMITS.maxDepth) throw new Rejection(path, 'depth_exceeded', `Maximum depth is ${OPENUI_LIMITS.maxDepth}`)
  if (size.nodes > OPENUI_LIMITS.maxNodes)
    throw new Rejection(path, 'node_limit_exceeded', `Maximum component count is ${OPENUI_LIMITS.maxNodes}`)
  if (size.work + size.items > OPENUI_LIMITS.maxWork)
    throw new Rejection(path, 'work_limit', 'Expression expansion exceeds the work budget')
  if (size.chars > OPENUI_LIMITS.maxExpandedChars) throw new Rejection(path, 'string_limit', 'Expanded text exceeds the character budget')
}

function inspect(definitions: Map<string, ASTNode>, library: Library, streaming: boolean, state?: ReadonlyMap<string, DataSize>) {
  const memo = new Map<string, Bound>()
  const active = new Set<string>()
  const referenced = new Set<string>()
  const components = new Set<string>()
  const calls = new Map<Call, string>()
  const declare = (name: string, level: number): Bound => {
    const path = `/${name}`
    checkKey(path, name, false)
    const cached = memo.get(name)
    if (cached) return cached
    if (active.has(name)) throw new Rejection(path, 'cycle', `Circular reference to ${name}`)
    active.add(name)
    // A default expression runs once. After initialization, substitute the
    // current data size at every use, never its original initializer's size.
    const data = state?.get(name)
    const size = data ? { ...leaf(), ...data, literal: false } : visit(definitions.get(name)!, path, level, new Map())
    // The renderer serializes all defaults. Elements and deferred assignments
    // would retain ASTs, including duplicate args/mappedProps subtrees.
    if (name.startsWith('$') && (size.nodes || size.deferred)) {
      throw new Rejection(path, 'invalid_state', 'State defaults cannot contain components or deferred assignments')
    }
    active.delete(name)
    memo.set(name, size)
    return size
  }

  function visit(node: ASTNode, path: string, level: number, scope: Map<string, Bound>): Bound {
    if (level > OPENUI_LIMITS.maxDepth) throw new Rejection(path, 'depth_exceeded', 'Reference or expression nesting is too deep')
    const size = leaf()
    const child = (n: ASTNode) => {
      const part = visit(n, path, level + 1, scope)
      add(size, part)
      return part
    }
    switch (node.k) {
      case 'Ref':
      case 'StateRef': {
        checkKey(path, node.n, false)
        const local = scope.get(node.n)
        if (local) return local
        if (!definitions.has(node.n)) {
          if (node.k === 'Ref' && !streaming) throw new Rejection(path, 'unresolved', `Unknown reference ${node.n}`, node)
          // lang-core auto-declares state variables, including $value.
          size.literal = false
          break
        }
        referenced.add(node.n)
        const value = declare(node.n, level + 1)
        add(size, value)
        size.arrayLength = value.arrayLength
        if (node.k === 'Ref') size.rows = value.rows
        else size.literal = false // mutable state can never certify an iteration bound
        break
      }
      case 'Obj':
        checkObject(path, node.entries)
        for (const [key, value] of node.entries) {
          size.chars += key.length
          child(value)
        }
        size.chars = Math.max(size.chars, '[object Object]'.length)
        break
      case 'Arr':
        node.els.forEach(child)
        size.chars += Math.max(0, node.els.length - 1)
        if (size.literal) size.rows = node.els.length
        break
      case 'Str':
        if (node.v.length > OPENUI_LIMITS.maxStringChars) throw new Rejection(path, 'string_limit', 'String literal is too long')
        size.chars = node.v.length
        break
      case 'Bool':
      case 'Null':
      case 'Num':
        size.chars = 24
        break
      case 'Comp': {
        const kind = checkCall(path, node, library)
        if (kind !== 'builtin') calls.set(node, path)
        if (kind === 'component') {
          components.add(node.name)
          size.nodes++
        }
        size.literal = false
        if (node.name !== 'Each') {
          const [first, field, third, value] = node.args.map(child)
          if (node.name === 'Event') size.event = true
          if (node.name === 'Set' || Object.hasOwn(library.actions ?? {}, node.name)) size.event = false
          if (size.refresh && node.name === 'Card' && third?.refresh && !first?.refresh && !field?.refresh) {
            size.refresh = false
          } else if (size.refresh) throw new Rejection(path, 'invalid_refresh', 'Use @Refresh only on the root Card', node)
          if (node.name === 'Refresh') size.refresh = true
          if (node.name === 'Filter' || node.name === 'Sort') {
            size.rows = first!.rows
            // A mutable array has a known cost in this frame, but cannot
            // certify the static bound required by @Each.
            size.arrayLength = first!.arrayLength
            const comparisons = size.rows ?? size.arrayLength ?? first!.work + first!.items
            size.chars += comparisons * (field!.chars + (value?.chars ?? 0))
          }
          // walkAST and @Each substitution traverse both args and mappedProps.
          if (node.name !== 'Set' && node.name !== 'Reset') size.work = 2 * size.work - 1
          break
        }
        const source = child(node.args[0]!)
        if (source.rows === undefined)
          throw new Rejection(path, 'unbounded_each', '@Each requires a static array or a bounded selection from static arrays')
        const iterator = node.args[1]!
        const name = iterator.k === 'Ref' ? iterator.n : iterator.k === 'Str' ? iterator.v : ''
        checkKey(path, name, false)
        if (!/^[A-Za-z_]\w*$/.test(name) || scope.has(name) || definitions.has(name)) {
          throw new Rejection(path, 'invalid_iterator', 'Expected a distinct @Each iterator name')
        }
        // Per reference to the iterator, substitution copies at most the whole
        // source across all rows. Check even an empty array's template once.
        const times = Math.max(1, source.rows)
        const inner = new Map(scope)
        inner.set(name, {
          ...source,
          rows: undefined,
          arrayLength: undefined,
          work: Math.ceil(source.work / times),
          items: Math.ceil(source.items / times),
          chars: Math.ceil(source.chars / times),
        })
        add(size, visit(node.args[2]!, path, level + 1, inner), times)
        break
      }
      case 'Ternary': {
        child(node.cond)
        const a = child(node.then),
          b = child(node.else)
        if (a.rows !== undefined && b.rows !== undefined) size.rows = Math.max(a.rows, b.rows)
        size.literal = false
        break
      }
      case 'Index':
        if (node.index.k !== 'Str' && node.index.k !== 'Num') throw new Rejection(path, 'unsafe_key', 'Index must be a literal')
        checkKey(path, String(node.index.v))
        child(node.obj)
        child(node.index)
        size.literal = false
        break
      case 'Member':
        checkKey(path, node.field)
        child(node.obj)
        size.literal = false
        break
      case 'BinOp':
        child(node.left)
        child(node.right)
        size.literal = false
        break
      case 'UnaryOp':
        child(node.operand)
        size.literal = false
        break
      case 'Assign':
        checkKey(path, node.target)
        child(node.value)
        size.literal = false
        size.deferred = true
        break
      default:
        throw new Rejection(path, 'syntax', 'Unexpected runtime reference')
    }
    if (size.event && !(node.k === 'Obj' || node.k === 'Arr' || node.k === 'Ref' || (node.k === 'Comp' && node.name === 'Event'))) {
      throw new Rejection(path, 'invalid_event', 'Use @Event directly inside an action', node)
    }
    enforce(path, size)
    return size
  }

  for (const name of definitions.keys()) declare(name, 1)
  const total = leaf()
  for (const [name, size] of memo) {
    if (!referenced.has(name) || name === 'root' || name.startsWith('$')) add(total, size)
  }
  total.depth-- // exclude the synthetic program container
  if (total.event) throw new Rejection('/', 'invalid_event', 'Use @Event directly inside an action')
  if (total.refresh) throw new Rejection('/', 'invalid_refresh', 'Use @Refresh only on the root Card')
  enforce('/', total)
  return { nodes: total.nodes, depth: total.depth, components: [...components], calls }
}

// Only compiled parameter maps are shared. Every card has its own statements and state.
const parsers = new WeakMap<Library, Parser>()

type Analysis = ReturnType<typeof checkDeclarations> & {
  parsed: ParseResult
  locations: SourceLocations
  checkState(state: ReadonlyMap<string, DataSize>): void
}

export function preflight(code: string, library: Library, streaming = false, catalog?: ActionCatalog) {
  const issues: Issue[] = []
  const locations = new SourceLocations(code)
  const result = { program: '', pendingTitle: undefined as string | undefined, issues, nodes: 0, depth: 0, components: [] as string[], analysis: undefined as Analysis | undefined }
  try {
    const { definitions, program, pending } = readProgram(code, streaming, locations)
    // Pending titles must come from a complete literal, never from evaluating a partial expression.
    const root = definitions.get('root')
    const title = root?.k === 'Comp' && root.name === 'Card' ? root.args[1] : undefined
    const literal = title?.k === 'Ref' ? definitions.get(title.n) : title
    if (literal?.k === 'Str') result.pendingTitle = literal.v.trim().slice(0, 80)
    if (pending) issues.push(locations.issue(new Rejection('/', 'incomplete', 'Waiting for the rest of the statement', code.length), 'warning'))
    if (!definitions.size) {
      if (!streaming) throw new Rejection('/', 'no-root', 'Expected an OpenUI program')
      return result
    }
    const { nodes, depth, components, calls } = inspect(definitions, library, streaming)
    Object.assign(result, { nodes, depth, components })
    const declarations = checkDeclarations(definitions, calls, library, streaming, catalog)
    // createParser can evaluate state defaults. Only call it after checking the
    // entire graph, including unreachable statements and both ternary branches.
    const schema = library.toJSONSchema()
    // Expression-mode materialization (e.g. @Each templates) only maps positional
    // props. Check the positions and scalar literals against the original schemas.
    for (const [call, path] of calls) {
      const { name, args, fn } = call
      const def = fn ? (schema.actions?.[name] ?? schema.functions?.[name])?.params : schema.$defs?.[name]
      const keys = Object.keys(def?.properties ?? {})
      if (args.length > keys.length) throw new Rejection(path, 'excess-args', `${name} takes at most ${keys.length} arguments`, args[keys.length])
      const shape = fn ? (library.actions?.[name] ?? library.functions?.[name])?.params.shape : library.components[name]?.props.shape
      for (const [i, key] of keys.entries()) {
        const arg = args[i] && resolveAlias(definitions, args[i])
        const required = def?.required?.includes(key) && (def.properties?.[key] as { default?: unknown })?.default === undefined
        if (i >= args.length && required) throw new Rejection(`${path}/${key}`, 'missing-required', `${name} requires ${key}`, call)
        if (arg?.k === 'Str' || arg?.k === 'Num' || arg?.k === 'Bool' || (arg?.k === 'Null' && required)) {
          const checked = shape?.[key]?.safeParse(arg.k === 'Null' ? null : arg.v)
          if (checked && !checked.success) throw new Rejection(`${path}/${key}`, 'type-mismatch', `${name}.${key} ${checked.error.issues[0]!.message}`, arg)
        }
      }
    }
    let parser = parsers.get(library)
    if (!parser) {
      parser = createParser(schema, library.root)
      parsers.set(library, parser)
    }
    const parsed = parser.parse(program)
    const { meta } = parsed
    for (const { code, message, path, statementId, severity } of meta.errors) {
      issues.push(locations.issue(new Rejection(`/${statementId ?? 'root'}${path}`, code, message), severity))
    }
    if (meta.incomplete || (!streaming && meta.unresolved.length))
      throw new Rejection('/', 'unresolved', 'Incomplete or unresolved program')
    if (streaming && !definitions.has('root')) {
      for (const issue of issues) if (issue.code === 'no-root') issue.severity = 'warning'
    } else if (!issues.some(i => i.severity === 'error')) {
      result.program = program
      result.analysis = {
        ...declarations, parsed, locations,
        checkState: state => { inspect(definitions, library, streaming, state) },
      }
    }
  } catch (error) {
    const rejection =
      error instanceof Rejection ? error : new Rejection('/', 'parse-failed', 'Cannot validate the OpenUI program')
    issues.push(locations.issue(rejection, streaming && rejection.code === 'unresolved' ? 'warning' : 'error'))
  }
  return result
}
