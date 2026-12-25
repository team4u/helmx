import { isReactiveSchema, walkAST, type ASTNode, type Library } from '@openuidev/lang-core'
import { ACTION_KEY, ACTION_KEY_HINT, isSafeStateKey } from './data-contract.js'
import { Rejection } from './preflight-source.js'

type Call = Extract<ASTNode, { k: 'Comp' }>

export interface ActionCatalog {
  knownActions: ReadonlySet<string>
  forbiddenActions: ReadonlySet<string>
  actionReadOnly: ReadonlyMap<string, boolean>
  checkReferences?: boolean
  validTarget?: (target: string) => boolean
  secretFields?: ReadonlyMap<string, ReadonlySet<string>>
}

export function checkDestination(name: string, actionId: string, catalog?: ActionCatalog) {
  if (!ACTION_KEY.test(actionId)) {
    const candidate = actionId.replace(/:([\w-]+)$/, '.$1')
    const hint = catalog?.knownActions.has(candidate) ? `Use ${candidate} (pluginId.actionId)` : ACTION_KEY_HINT
    throw new Error(`Invalid action ID ${actionId}. ${hint}`)
  }
  if (!catalog || catalog.checkReferences === false) return
  if (catalog.forbiddenActions.has(actionId)) throw new Error(`Internal action ${actionId}`)
  if (!catalog.knownActions.has(actionId)) throw new Error(`Unknown action ${actionId}`)
  if (name === 'Refresh' && !catalog.actionReadOnly.get(actionId)) throw new Error(`Refresh requires a read-only action (${actionId})`)
}

// Run only after the reference graph is known to be acyclic and bounded.
export function checkDeclarations(
  definitions: Map<string, ASTNode>,
  calls: Map<Call, string>,
  library: Library,
  streaming: boolean,
  catalog?: ActionCatalog,
) {
  const bindKeys = new Set<string>()
  const forms = new Set<string>()
  const results = new Set<string>()
  const secrets = new Set<Call>()
  const states = new Set<string>()
  const resolve = (node?: ASTNode) => {
    while (node?.k === 'Ref' && definitions.has(node.n)) node = definitions.get(node.n)
    return node
  }
  function* branches(raw?: ASTNode): Generator<ASTNode> {
    const node = resolve(raw)
    if (node?.k === 'Ternary') {
      yield* branches(node.then)
      yield* branches(node.else)
    } else if (node) yield node
  }
  const roots = new Set(branches(definitions.get('root')))
  function declared(path: string, name: string) {
    if (!name.startsWith('$') || !isSafeStateKey(name.slice(1))) throw new Rejection(path, 'invalid_state', `Invalid binding ${name}`)
    if (!streaming && !definitions.has(name)) throw new Rejection(path, 'undeclared_state', `Undeclared binding ${name}`)
    return name.slice(1)
  }
  // lang-core synthesizes null declarations for missing state, including the
  // special $value in a reactive assignment. Only source declarations count.
  const placeholders = new Set<ASTNode>()
  const assignments = new Set<ASTNode>()
  for (const [id, expr] of definitions) {
    const path = `/${id}`
    if (id.startsWith('$')) {
      declared(path, id)
      states.add(id)
    }
    walkAST(expr, node => {
      if (node.k === 'Assign') {
        declared(path, node.target)
        if (node.value.k !== 'StateRef' || node.value.n !== '$value')
          throw new Rejection(path, 'invalid_binding', 'Bind controls directly to a declared $variable')
        assignments.add(node)
        placeholders.add(node.value)
      }
      if (node.k === 'StateRef' && !placeholders.has(node)) declared(path, node.n)
    })
  }
  for (const [call, path] of calls) {
    const { name, args } = call
    if (name === 'Call' || name === 'Refresh') {
      const [id, input, result] = args
      if (id?.k !== 'Str' || (result && result.k !== 'Str'))
        throw new Rejection(path, 'invalid_action', 'Expected a literal action ID and result key')
      const payload = resolve(input)
      if (payload && payload.k !== 'Obj' && !(payload.k === 'Comp' && payload.name === 'Event') && !(streaming && payload.k === 'Ref')) {
        throw new Rejection(path, 'invalid_input', 'Use an input object or @Event')
      }
      if (result) results.add(declared(path, `$${result.v}`))
      try {
        checkDestination(name, id.v, catalog)
      } catch (error) {
        throw new Rejection(path, 'invalid_action', (error as Error).message)
      }
    }
    const shape = library.components[name]?.props.shape
    if (!shape) continue
    const keys = Object.keys(shape)
    const prop = (key: string) => resolve(args[keys.indexOf(key)])
    if (name === 'Card') {
      for (const plan of branches(prop('refresh'))) {
        if (plan.k === 'Null' || (streaming && plan.k === 'Ref')) continue
        if (!roots.has(call) || plan.k !== 'Comp' || plan.name !== 'Refresh')
          throw new Rejection(path, 'invalid_refresh', 'Use @Refresh only on the root Card')
      }
    }
    const value = prop('value')
    if (shape['value'] && isReactiveSchema(shape['value'])) {
      if (value?.k === 'StateRef') bindKeys.add(declared(path, value.n))
      // Only a direct StateRef is implicitly reactive. Explicit assignments
      // retain their targets when the value is selected by a ternary.
      for (const branch of branches(value)) {
        if (branch.k !== 'Assign') continue
        bindKeys.add(declared(path, branch.target))
        assignments.delete(branch)
      }
    }
    if (name !== 'TextInput' && name !== 'SchemaForm') continue
    const config = prop('config')
    if (!config || config.k === 'Null' || (streaming && config.k === 'Ref')) continue
    if (config.k !== 'Obj') throw new Rejection(path, 'invalid_config', `${name} needs a static configuration object`)
    const option = (key: string) => resolve(config.entries.find(([k]) => k === key)?.[1])
    if (name === 'SchemaForm') {
      const bind = option('bind')
      if (!bind) continue
      if (bind.k !== 'Str') throw new Rejection(path, 'invalid_binding', 'SchemaForm.bind must be a static key')
      forms.add(declared(path, `$${bind.v}`))
      continue
    }
    const secret = option('secret')
    if (!secret) continue
    if (secret.k !== 'Bool') throw new Rejection(path, 'invalid_secret', 'TextInput.secret must be a static boolean')
    if (!secret.v) continue
    for (const [, raw] of config.entries) {
      const field = resolve(raw)
      if (field?.k !== 'Str' && field?.k !== 'Bool' && field?.k !== 'Num') {
        throw new Rejection(path, 'invalid_secret', 'Secret input configuration must be static')
      }
    }
    const action = prop('action')
    const type = option('inputType')
    if (value?.k !== 'Null' || (type && !(type.k === 'Str' && type.v === 'text'))) {
      throw new Rejection(path, 'invalid_secret', 'Secret input cannot have a default, binding or numeric type')
    }
    if (action?.k !== 'Comp' || action.name !== 'Call' || action.args.length !== 2 || resolve(action.args[1])?.k !== 'Obj') {
      throw new Rejection(path, 'invalid_secret', 'Secret input needs a static @Call with an explicit object and no result binding')
    }
    secrets.add(action)
  }
  if (assignments.size && !streaming) throw new Rejection('/', 'invalid_binding', 'Use assignments only as direct control bindings')
  for (const key of results)
    if (bindKeys.has(key) || forms.has(key)) {
      throw new Rejection(`/$${key}`, 'binding_conflict', `Action result $${key} cannot be an input`)
    }
  return { bindKeys, states, secrets, definitions }
}
