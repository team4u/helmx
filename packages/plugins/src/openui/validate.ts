import { parseNavigationTarget, schemaValuePath, type ActionManifest } from '@helmx/protocol'
import { evaluate, walkAST, type ASTNode, type EvaluationContext } from '@openuidev/lang-core'
import { actionKey } from './data-contract.js'
import { Rejection } from './diagnostics.js'
import { library } from './library.js'
import { OPENUI_LIMITS } from './preflight.js'
import { inspectProgram, type ActionCatalog } from './program.js'
import { SPEC_LIMITS } from './spec-contract.js'
import { staticInputIssue } from './static-input.js'

// Only lang-core's pure builtins run here. No component, action, registered
// function or mutable state is available in this evaluation context.
const pure = new Set(['Count', 'First', 'Last', 'Sum', 'Avg', 'Min', 'Max', 'Abs', 'Floor', 'Ceil', 'Round', 'Filter', 'Sort', 'Each'])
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
      if ((part.k === 'Comp' && !pure.has(part.name)) || part.k === 'Assign') dynamic = true
    })
    if (!dynamic) return evaluate(expr, context)
  }
  const value = fold(node)
  return dynamic ? undefined : value
}

const checkInput: NonNullable<ActionCatalog['checkInput']> = (manifest, input, definitions, path, call) => {
  if (input?.k === 'Comp') return // @Event("form") supplies the entire object
  const partial = new Set<unknown>([undefined])
  function resolve(node: ASTNode) {
    while (node.k === 'Ref' && definitions.has(node.n)) node = definitions.get(node.n)!
    return node
  }
  function read(raw: ASTNode): unknown {
    const node = resolve(raw)
    switch (node.k) {
      case 'Str': case 'Bool': case 'Num': return node.v
      case 'Null': return null
      case 'Arr': case 'Obj': {
        const value = node.k === 'Arr' ? node.els.map(read) : Object.fromEntries(node.entries.map(([key, item]) => [key, read(item)]))
        const children = Array.isArray(value) ? value : Object.values(value)
        if (children.some(item => partial.has(item))) partial.add(value)
        return value
      }
      default: return constant(node, definitions)
    }
  }
  const issue = staticInputIssue(manifest.inputSchema, input ? read(input) : {}, partial)
  if (!issue) return
  const pointer = issue.instancePath ?? ''
  const extra = issue.params?.['additionalProperties']
  const missing = issue.params?.['requiredProperties']
  const field = Array.isArray(extra) ? extra[0] : Array.isArray(missing) ? missing[0] : undefined
  const location = typeof field === 'string' ? schemaValuePath(pointer, field) : pointer
  // Resolve just the failing pointer. Indexing every element by its full path
  // would duplicate a long property name once per array item.
  let source: ASTNode = input ?? call
  // Empty object keys are legal here, unlike schema form field names.
  for (const segment of location.split('/').slice(1)) {
    const key = segment.replaceAll('~1', '/').replaceAll('~0', '~')
    const next: ASTNode | undefined = source.k === 'Obj' ? source.entries.find(([k]) => k === key)?.[1]
      : source.k === 'Arr' ? source.els[Number(key)] : undefined
    if (!next) break
    source = resolve(next)
  }
  const reason = issue.keyword === 'boolean' ? 'field is not allowed' : issue.message ?? 'invalid value'
  throw new Rejection(`${path}/input${location}`, 'invalid_input', `Action input${location} ${reason}`, source,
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
