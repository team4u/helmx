import type { ActionManifest } from '@helmx/protocol/browser'
import { isReactiveSchema, walkAST, type ASTNode, type Library } from '@openuidev/lang-core'
import { ACTION_KEY, ACTION_KEY_HINT, isSafeStateKey } from './data-contract.js'
import { Rejection } from './diagnostics.js'
import { secretFields } from './secret.js'

type Call = Extract<ASTNode, { k: 'Comp' }>

export interface ActionCatalog {
  getActionManifest(id: string): ActionManifest | undefined
  validTarget(target: string): boolean
  checkReferences?: boolean
  checkInput?(manifest: ActionManifest, input: ASTNode | undefined, definitions: Map<string, ASTNode>, path: string, call: Call): void
}

export function checkDestination(name: string, actionId: string, catalog?: ActionCatalog, path = '/', source?: ASTNode) {
  if (!ACTION_KEY.test(actionId)) {
    const candidate = actionId.replace(/:([\w-]+)$/, '.$1')
    const hint = catalog?.getActionManifest(candidate) ? `Use ${candidate} (pluginId.actionId)` : ACTION_KEY_HINT
    throw new Rejection(path, 'invalid_action', `Invalid action ID ${actionId}. ${hint}`, source, hint)
  }
  if (!catalog) return
  const manifest = catalog.getActionManifest(actionId)
  if (!manifest && catalog.checkReferences === false) return
  if (!manifest) throw new Rejection(path, 'invalid_action', `Unknown action ${actionId}`, source)
  if (manifest.visibility === 'internal') throw new Rejection(path, 'invalid_action', `Internal action ${actionId}`, source)
  if (name === 'Refresh' && manifest.readOnly !== true)
    throw new Rejection(path, 'invalid_refresh', `Refresh requires a read-only action (${actionId})`, source)
  return manifest
}

// Run only after the reference graph is known to be acyclic and bounded.
export function resolveAlias(definitions: Map<string, ASTNode>, node: ASTNode): ASTNode {
  while (node.k === 'Ref' && definitions.has(node.n)) node = definitions.get(node.n)!
  return node
}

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
  const secrets = new Map<Call, string>()
  const states = new Set<string>()
  const resolve = (node?: ASTNode) => node && resolveAlias(definitions, node)
  function* branches(raw?: ASTNode): Generator<ASTNode> {
    const node = resolve(raw)
    if (node?.k === 'Ternary') {
      yield* branches(node.then)
      yield* branches(node.else)
    } else if (node) yield node
  }
  // Follow immutable references, including shared plans used by different controls.
  function checkEvents(node: ASTNode | undefined, path: string, slot: string, fields: string[]) {
    if (!node) return
    const seen = new Set<ASTNode>()
    function visit(expr: ASTNode) {
      if (seen.has(expr)) return
      seen.add(expr)
      walkAST(expr, part => {
        if (part.k === 'Ref') {
          const ref = definitions.get(part.n)
          if (ref) visit(ref)
        }
        if (part.k !== 'Comp' || part.name !== 'Event') return
        const arg = part.args[0]
        if (arg?.k !== 'Str' || fields.includes(arg.v.split('.')[0]!)) return
        throw new Rejection(path, 'invalid_event', `${slot} cannot provide @Event("${arg.v}")`, arg,
          fields.length ? `Use an event field from ${fields.join(', ')}.` : 'Use a declared $variable or a literal instead of @Event.')
      })
    }
    visit(node)
  }
  const roots = new Set(branches(definitions.get('root')))
  function declared(path: string, name: string, source?: ASTNode) {
    if (!name.startsWith('$') || !isSafeStateKey(name.slice(1))) throw new Rejection(path, 'invalid_state', `Invalid binding ${name}`, source)
    if (!streaming && !definitions.has(name)) throw new Rejection(path, 'undeclared_state', `Undeclared binding ${name}`, source)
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
        declared(path, node.target, node)
        if (node.value.k !== 'StateRef' || node.value.n !== '$value')
          throw new Rejection(path, 'invalid_binding', 'Bind controls directly to a declared $variable')
        assignments.add(node)
        placeholders.add(node.value)
      }
      if (node.k === 'StateRef' && !placeholders.has(node)) declared(path, node.n, node)
    })
  }
  for (const [call, path] of calls) {
    const { name, args } = call
    if (name === 'Open') {
      for (const target of branches(args[0])) {
        if (target.k === 'Str' ? catalog && !catalog.validTarget(target.v) : ['Num', 'Bool', 'Null', 'Obj', 'Arr'].includes(target.k))
          throw new Rejection(`${path}/target`, 'invalid_target', 'Invalid Helmx target', target)
      }
    }
    const shape = library.components[name]?.props.shape
    if (!shape) continue
    const keys = Object.keys(shape)
    const prop = (key: string) => resolve(args[keys.indexOf(key)])
    checkEvents(prop('action'), path, name, name === 'SchemaForm' ? ['form', 'value'] : name === 'Button' ? [] : ['value'])
    for (const config of branches(prop('config'))) {
      if (config.k !== 'Obj') continue
      for (const [slot, plan] of config.entries) {
        if (slot === 'onSelect') checkEvents(plan, path, slot, ['category', 'series', 'item', 'index', 'value'])
        if (slot === 'rowActions') checkEvents(plan, path, slot, ['row'])
        if (slot === 'batchActions' || slot === 'onSelectionChange') checkEvents(plan, path, slot, ['rows', 'selection'])
        if (slot === 'onFilterChange') checkEvents(plan, path, slot, ['filter'])
      }
    }
    if (name === 'Card') {
      checkEvents(prop('refresh'), path, 'Refresh', [])
      for (const plan of branches(prop('refresh'))) {
        if (plan.k === 'Null' || (streaming && plan.k === 'Ref')) continue
        if (!roots.has(call) || plan.k !== 'Comp' || plan.name !== 'Refresh')
          throw new Rejection(path, 'invalid_refresh', 'Use @Refresh only on the root Card', plan)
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
    if (secret.k !== 'Bool') throw new Rejection(path, 'invalid_secret', 'TextInput.secret must be a static boolean', secret)
    if (!secret.v) continue
    for (const [, raw] of config.entries) {
      const field = resolve(raw)
      if (field?.k !== 'Str' && field?.k !== 'Bool' && field?.k !== 'Num') {
        throw new Rejection(path, 'invalid_secret', 'Secret input configuration must be static', raw)
      }
    }
    const action = prop('action')
    const type = option('inputType')
    if (value?.k !== 'Null' || (type && !(type.k === 'Str' && type.v === 'text'))) {
      throw new Rejection(path, 'invalid_secret', 'Secret input cannot have a default, binding or numeric type', value ?? call)
    }
    if (action?.k !== 'Comp' || action.name !== 'Call' || action.args.length !== 2 || resolve(action.args[1])?.k !== 'Obj') {
      throw new Rejection(path, 'invalid_secret', 'Secret input needs a static @Call with an explicit object and no result binding', action ?? call)
    }
    secrets.set(action, path)
  }
  // Discover every secret control before checking its action. The @Call may
  // be declared separately and precede its TextInput in source order.
  for (const [call, path] of calls) {
    const { name, args } = call
    if (name !== 'Call' && name !== 'Refresh') continue
    const [id, input, result] = args
    if (id?.k !== 'Str' || (result && result.k !== 'Str'))
      throw new Rejection(path, 'invalid_action', 'Expected a literal action ID and result key', id?.k === 'Str' ? result : id ?? call)
    const payload = resolve(input)
    if (payload && payload.k !== 'Obj' && !(payload.k === 'Comp' && payload.name === 'Event') && !(streaming && payload.k === 'Ref')) {
      throw new Rejection(path, 'invalid_input', 'Use an input object or @Event', payload)
    }
    if (result) results.add(declared(path, `$${result.v}`, result))
    const manifest = checkDestination(name, id.v, catalog, `${path}/actionId`, id)
    if (!manifest || streaming) continue
    const fields = secretFields(manifest, `${path}/actionId`, id)
    if (payload?.k === 'Obj') {
      for (const [key, raw] of payload.entries) {
        if (!fields.has(key)) continue
        const field = resolve(raw)
        if (!secrets.has(call) || field?.k !== 'Comp' || field.name !== 'Event')
          throw new Rejection(`${path}/input/${key}`, 'invalid_secret', 'Secret fields require a secret TextInput', raw)
      }
    }
    catalog?.checkInput?.(manifest, payload, definitions, path, call)
  }
  if (assignments.size && !streaming) throw new Rejection('/', 'invalid_binding', 'Use assignments only as direct control bindings')
  for (const key of results)
    if (bindKeys.has(key) || forms.has(key)) {
      throw new Rejection(`/$${key}`, 'binding_conflict', `Action result $${key} cannot be an input`)
    }
  return { bindKeys, states, secrets, definitions }
}
