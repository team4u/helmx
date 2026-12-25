import { compileValidator, parseNavigationTarget, schemaValuePath, type ActionManifest, type ValidationIssue } from '@helmx/protocol'
import { evaluate, walkAST, type ASTNode, type EvaluationContext } from '@openuidev/lang-core'
import { actionKey } from './data-contract.js'
import { Rejection } from './diagnostics.js'
import { library } from './library.js'
import { OPENUI_LIMITS } from './preflight.js'
import { inspectProgram, type ActionCatalog } from './program.js'
import { SPEC_LIMITS } from './spec-contract.js'

// Fold immutable expressions with the renderer’s evaluator. The context has
// no functions, actions, event scope or state. A local iterator is also dynamic.
function constant(node: ASTNode, definitions: Map<string, ASTNode>): unknown {
  let dynamic = false
  const context: EvaluationContext = {
    getState: () => { dynamic = true },
    resolveRef: name => {
      const definition = definitions.get(name)
      if (definition) return fold(definition)
      dynamic = true
    },
  }
  function fold(expr: ASTNode): unknown {
    walkAST(expr, part => {
      if (part.k === 'Comp' || part.k === 'Assign') dynamic = true
    })
    if (!dynamic) return evaluate(expr, context)
  }
  const value = fold(node)
  return dynamic ? undefined : value
}

// A missing required key or an extra key is known even if a sibling value is
// provided by the gesture. A union/condition depending on that value is not.
const structural = new Set(['required', 'additionalProperties', 'type', 'minProperties', 'maxProperties', 'minItems', 'maxItems'])
const checkInput: NonNullable<ActionCatalog['checkInput']> = (manifest, input, definitions, path, call) => {
  if (input?.k === 'Comp') return // @Event("form") supplies the entire object
  const sources = new Map<string, ASTNode>()
  const unknown = new Set<string>()
  const partial = new Set<string>()
  function read(node: ASTNode, pointer: string): unknown {
    while (node.k === 'Ref' && definitions.has(node.n)) node = definitions.get(node.n)!
    sources.set(pointer, node)
    switch (node.k) {
      case 'Str': case 'Bool': case 'Num': return node.v
      case 'Null': return null
      case 'Arr': return node.els.map((item, i) => read(item, schemaValuePath(pointer, i)))
      case 'Obj': return Object.fromEntries(node.entries.map(([key, item]) => [key, read(item, schemaValuePath(pointer, key))]))
      default: {
        const value = constant(node, definitions)
        if (value !== undefined) return value
        unknown.add(pointer)
        while (pointer) {
          pointer = pointer.slice(0, pointer.lastIndexOf('/'))
          partial.add(pointer)
        }
        return null
      }
    }
  }
  const value = input ? read(input, '') : {}
  const validator = compileValidator(manifest.inputSchema)
  if (validator.check(value)) return
  const issue = validator.errors(value).find(({ instancePath = '', keyword = '', schemaPath }: ValidationIssue & { schemaPath?: string }) => {
    if (!unknown.size) return true
    if (/\/(?:anyOf|oneOf|if|then|else|not|contains)(?:\/|$)/.test(schemaPath ?? '')) return false
    if (unknown.has(instancePath)) return false
    return !partial.has(instancePath) || structural.has(keyword)
  })
  if (!issue) return
  const pointer = issue.instancePath ?? ''
  const extra = issue.params?.['additionalProperties']
  const missing = issue.params?.['requiredProperties']
  const field = Array.isArray(extra) ? extra[0] : Array.isArray(missing) ? missing[0] : undefined
  const location = typeof field === 'string' ? schemaValuePath(pointer, field) : pointer
  const reason = issue.keyword === 'boolean' ? 'field is not allowed' : issue.message ?? 'invalid value'
  throw new Rejection(`${path}/input${location}`, 'invalid_input', `Action input${location} ${reason}`,
    sources.get(location) ?? sources.get(pointer) ?? input ?? call,
    `Check ${location || 'the input object'} against the input schema of ${actionKey(manifest)}.`)
}

export function validateOpenUi(code: string, manifests: readonly ActionManifest[], checkActions = true) {
  const actions = new Map(manifests.map(manifest => [actionKey(manifest), manifest]))
  const { ok, issues, nodes, depth, components } = inspectProgram(code, false, {
    getActionManifest: id => actions.get(id),
    validTarget: target => !!parseNavigationTarget(target),
    checkReferences: checkActions,
    checkInput,
  })
  return {
    ok,
    issues,
    stats: { nodes, depth, components },
    limits: { ...SPEC_LIMITS, ...OPENUI_LIMITS },
    components: Object.keys(library.components),
    actionTypes: ['Set', 'Reset', ...Object.keys(library.actions)],
  }
}
