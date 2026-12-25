import {
  evaluate,
  isElementNode,
  isReactiveAssign,
  type ActionPlan,
  type ActionStep,
  type ElementNode,
  type EvaluationContext,
  type Store,
} from '@openuidev/lang-core'
import { createRendererRuntime } from '@openuidev/lang-core/runtime'
import { Rejection } from './diagnostics.js'
import { EVENT, isSafeStateKey } from './data-contract.js'
import { bindings, componentSchemas, library, type ComponentName } from './library.js'
import { checkDestination, type ActionCatalog } from './preflight-actions.js'
import { checkPublicInput, checkSecretAction, secretFields } from './secret.js'
import { measureData } from './state-data.js'
import { preflight } from './preflight.js'
import { inspectSchemaFieldTree } from './spec-contract.js'

export type { ActionCatalog }

export function singleStep(plan: unknown): ActionStep {
  const steps = (plan as ActionPlan | null)?.steps
  const step = steps?.[0]
  if (!Array.isArray(steps) || steps.length !== 1 || !step) throw new Error('Expected exactly one action')
  if (step.type === 'set' || step.type === 'reset') return step
  if (step.type !== 'custom_action' || !Object.hasOwn(library.actions, step.name)) throw new Error('Unsupported action')
  const def = library.actions[step.name as keyof typeof library.actions]
  def.params.parse(step.params)
  return step
}

export function controlProps(node: ElementNode, get: (key: string) => unknown) {
  let props = node.props
  const schema = componentSchemas[node.typeName as ComponentName]
  // Positional null skips an optional slot (e.g. a local number input without an action).
  for (const [name, arg] of Object.entries(props)) {
    if (arg !== null || !schema?.shape[name]?.safeParse(undefined).success) continue
    if (props === node.props) props = { ...props }
    delete props[name]
  }
  const value = props['value']
  if (!isReactiveAssign(value) || !bindings.has(node.typeName)) return { props, bind: undefined }
  if (value.expr.k !== 'StateRef' || value.expr.n !== '$value') throw new Error('Bind controls directly to a declared $variable')
  const bind = value.target.slice(1)
  if (!isSafeStateKey(bind) || !value.target.startsWith('$')) throw new Error('Invalid binding')
  return { props: { ...props, value: get(bind) } as Record<string, unknown>, bind }
}

export function checkAction(step: ActionStep, declarations: Record<string, unknown>, catalog?: ActionCatalog, secret = false) {
  const actionId = step.type === 'custom_action' ? step.params['actionId'] : undefined
  const manifest = typeof actionId === 'string' && step.type === 'custom_action' ? checkDestination(step.name, actionId, catalog) : undefined
  if (secret) checkSecretAction(step, catalog ? secretFields(manifest) : undefined)
  function declared(name: string) {
    if (!name.startsWith('$') || !isSafeStateKey(name.slice(1)) || !Object.hasOwn(declarations, name))
      throw new Error(`Undeclared binding ${name}`)
  }
  if (step.type === 'set') {
    declared(step.target)
    return
  }
  if (step.type === 'reset') {
    step.targets.forEach(declared)
    return
  }
  if (step.type !== 'custom_action') throw new Error('Unsupported action')
  const { resultKey, target } = step.params
  if (resultKey !== undefined) declared(`$${resultKey}`)
  if (step.name === 'Open' && !(target && typeof target === 'object' && EVENT in target)) {
    if (typeof target !== 'string' || !(catalog?.validTarget ?? isNavigationTarget)(target))
      throw new Rejection('/', 'invalid_target', 'Invalid Helmx target')
  }
  if (!secret) checkPublicInput(step.params['input'], manifest)
  return manifest
}

const isNavigationTarget = (target: string) => /^(?:conversation|artifact|screen|agent):[^\s]+$/.test(target)

/** Validate evaluated values too. Parser recovery or a bad dynamic value must never arm a malformed control. */
export function checkTree(root: ElementNode, store: Pick<Store, 'get'>, declarations: Record<string, unknown>, catalog?: ActionCatalog) {
  const bound = new Set<string>()
  const results = new Set<string>()
  let title = ''
  let count = 0
  let current = 'root'
  function visit(candidate: unknown, displayOnly = false): void {
    if (candidate == null) return
    if (Array.isArray(candidate)) {
      candidate.forEach(item => visit(item, displayOnly))
      return
    }
    if (!isElementNode(candidate)) throw new Error('Expected a component in a child slot')
    current = candidate.componentId ?? candidate.statementId ?? current
    const name = candidate.typeName
    if (++count > 1000 || !Object.hasOwn(componentSchemas, name)) throw new Error(`Invalid component or node limit exceeded (${name})`)
    if (displayOnly && (bindings.has(name) || ['Table', 'SchemaForm', 'Tabs', 'Accordion', 'Button'].includes(name)))
      throw new Error('Table details are display-only')
    const { props, bind } = controlProps(candidate, key => store.get(`$${key}`))
    const config = (props['config'] ?? {}) as Record<string, unknown>
    const secret = name === 'TextInput' && config['secret'] === true
    if (bind) {
      if (!Object.hasOwn(declarations, `$${bind}`)) throw new Error(`Undeclared binding $${bind}`)
      bound.add(bind)
    }
    if (bindings.has(name) && !bind && !props['action']) throw new Error(`${name} needs a $variable or an action`)
    if (secret && (props['value'] != null || bind || config['inputType'] === 'number'))
      throw new Error('Secret input cannot have a default or binding')
    if (name === 'SchemaForm') {
      if (typeof config['bind'] === 'string' && !Object.hasOwn(declarations, `$${config['bind']}`))
        throw new Error(`Undeclared binding $${config['bind']}`)
      const problem = inspectSchemaFieldTree(props['schema'] as Record<string, unknown>)
      if (problem) throw new Error(problem.message)
    }
    if (!displayOnly) {
      const checked = componentSchemas[name as ComponentName].safeParse(props)
      if (!checked.success) {
        const error = checked.error.issues[0]!
        throw new Error(`${name}.${error.path.join('.')}: ${error.message}`)
      }
    }
    if (name === 'Progress' && Array.isArray(config.segments) && config.segments.length) {
      const total = config.segments.reduce((n: number, segment: { value: number }) => n + segment.value, 0)
      if (!Number.isFinite(total) || Math.abs(total - Number(props.value)) > 1e-9 * Math.max(1, total))
        throw new Error('Progress.value must equal the sum of its segments. Derive both from the same data.')
    }
    if (!title) {
      const heading = props['title'] ?? (name === 'Text' ? (props['text'] ?? props['value']) : undefined)
      if (typeof heading === 'string') title = heading.slice(0, 80)
    }
    function check(plan: unknown, slot: string) {
      if (plan === undefined) return
      if (displayOnly) throw new Error('Table details cannot dispatch actions')
      const step = singleStep(plan)
      checkAction(step, declarations, catalog, secret)
      if (['onSelectionChange', 'onFilterChange'].includes(slot) && step.type !== 'set' && step.type !== 'reset')
        throw new Error(`${slot} only accepts @Set or @Reset`)
      const refresh = step.type === 'custom_action' && step.name === 'Refresh'
      if ((slot === 'refresh') !== refresh || (refresh && candidate !== root)) throw new Error('Use @Refresh only on the root Card')
      if (step.type === 'custom_action' && typeof step.params['resultKey'] === 'string') results.add(step.params['resultKey'])
    }
    check(props['action'], 'action')
    check(props['refresh'], 'refresh')
    for (const key of ['onSelect', 'onSelectionChange', 'onFilterChange']) check(config[key], key)
    for (const key of ['rowActions', 'batchActions'])
      for (const item of (config[key] ?? []) as { action: unknown }[]) check(item.action, key)
    visit(props['children'], displayOnly)
    for (const tab of (props['tabs'] ?? []) as { children: unknown }[]) visit(tab.children, displayOnly)
    visit((config['expandable'] as { children?: unknown })?.children, true)
  }
  try {
    visit(root)
  } catch (error) {
    const issue = error instanceof Rejection ? error : undefined
    throw new Rejection(`/${current}`, issue?.code ?? 'invalid_program', error instanceof Error ? error.message : 'Invalid component', issue?.source, issue?.suggestion)
  }
  for (const key of results) if (bound.has(key)) throw new Error(`Action result $${key} cannot be a saved input`)
  return { bindKeys: bound, title }
}

export function prepareProgram(code: string, streaming = false, catalog?: ActionCatalog) {
  const { analysis, ...checked } = preflight(code, library, streaming, catalog)
  const { issues, program } = checked
  if (!analysis || issues.some(issue => issue.severity === 'error') || !program) return { ...checked, ready: null }
  try {
    let diagnostics: string[] = []
    const runtime = createRendererRuntime({
      library,
      callbacks: () => ({
        onError(errors) {
          diagnostics = errors.filter(error => error.severity !== 'warning').map(error => error.message)
        },
      }),
    })
    const { view: renderer } = runtime.render(program, streaming)
    const parsed = runtime.getParseResult()
    if (!parsed || parsed.queryStatements.length || parsed.mutationStatements.length) throw new Error('Expected a local OpenUI program')
    const { states, bindKeys, checkState } = analysis
    const defaults = Object.fromEntries([...states].map(name => [name, parsed.stateDeclarations[name]]))
    let sizes = new Map(Object.entries(defaults).map(([name, value]) => [name, measureData(value)]))
    if (sizes.size) checkState(sizes)
    // lang-core unwraps one field envelope on every read. Wrap even plain
    // objects so a business property named "value" survives that operation.
    renderer.store.initialize(Object.fromEntries(Object.entries(defaults).map(([name, value]) => [name, { value }])), {})
    const read = (name: string) => renderer.getFieldValue(undefined, name)
    const get = (key: string) => read(`$${key}`)
    const write = (key: unknown, value: unknown) => {
      if (!isSafeStateKey(key) || !states.has(`$${key}`)) throw new Error('Invalid or undeclared state key')
      const name = `$${key}`
      const next = new Map(sizes).set(name, measureData(value))
      checkState(next)
      sizes = next
      renderer.setFieldValue(undefined, undefined, name, value, false)
    }
    // Expose subscriptions and evaluation, keeping all writes behind checkState.
    const { subscribe, getSnapshot } = renderer.store
    const view = {
      store: { subscribe, getSnapshot, get: read },
      isStreaming: renderer.isStreaming,
      evaluationContext: renderer.evaluationContext,
    }
    if (!streaming && analysis.secrets.size) {
      // Inactive branches have no rendered action plan. Let lang-core evaluate
      // just the checked calls with their immutable statement references.
      const context: EvaluationContext = {
        ...view.evaluationContext,
        resolveRef(name) {
          const expr = analysis.definitions.get(name)
          return expr ? evaluate(expr, context) : undefined
        },
      }
      for (const [action, path] of analysis.secrets) {
        try {
          checkAction(singleStep(evaluate(action, context)), defaults, catalog, true)
        } catch (error) {
          throw new Rejection(path, 'invalid_secret', (error as Error).message, action.args[1])
        }
      }
    }
    const render = () => {
      const { tree } = runtime.render(program, streaming)
      runtime.reportOnServer()
      if (!streaming && diagnostics.length) throw new Error(diagnostics.join('\n').slice(0, 800))
      if (!tree.root || tree.root.typeName !== 'Card') throw new Error('Start with root = Card([...])')
      return tree.root
    }
    const root = render()
    const title = streaming ? '' : checkTree(root, view.store, defaults, catalog).title
    return { ...checked, ready: { render, view, defaults, root, title, bindKeys, get, write } }
  } catch (error) {
    if (!streaming) {
      const rejection = error instanceof Rejection ? error : new Rejection('/root', 'invalid_program', error instanceof Error ? error.message : 'Invalid OpenUI program')
      issues.push(analysis.locations.issue(rejection))
    }
    return { ...checked, ready: null }
  }
}

export function inspectProgram(code: string, streaming = false, catalog?: ActionCatalog) {
  const { ready, ...checked } = prepareProgram(code, streaming, catalog)
  return { ...checked, ok: !!ready, title: ready?.title ?? '', bindKeys: ready?.bindKeys ?? new Set<string>() }
}
export type ReadyProgram = NonNullable<ReturnType<typeof prepareProgram>['ready']>
