import {
  assertSchemaCompilable, compileValidator, isPlainObject, resolveLocalSchemaReference, schemaValuePath,
  type CompiledSchemaValidator, type JsonSchema, type ValidationIssue,
} from '@helmx/protocol'

// A branch can match, depend on runtime data, or fail with a relative diagnostic.
type Match = true | undefined | ValidationIssue

const shapeKeys = ['type', 'required', 'dependentRequired', 'minProperties', 'maxProperties', 'propertyNames', 'minItems', 'maxItems']
const wholeValueKeys = ['enum', 'const', 'uniqueItems', 'contains', 'unevaluatedItems', 'unevaluatedProperties', '$dynamicRef', '$recursiveRef']

function at(key: string | number, result: Match): Match {
  if (!result || result === true) return result
  return { ...result, instancePath: schemaValuePath('', key) + (result.instancePath ?? '') }
}

// TypeBox limits the number of errors it returns. Feeding it placeholder values
// can exhaust that limit before the first real error. Split only containers with
// dynamic descendants, leaving complete subtrees to the normal validator.
export function staticInputIssue(root: JsonSchema, input: unknown, partial: ReadonlySet<unknown>): ValidationIssue | undefined {
  if (!partial.has(input)) {
    const validator = compileValidator(root)
    return validator.check(input) ? undefined : validator.errors(input)[0]
  }

  // Detached subschemas still refer to the original document. Validators with
  // explicit references bypass the protocol cache, so reuse them across rows.
  let references: Record<string, JsonSchema | boolean> | undefined
  assertSchemaCompilable(root, node => {
    const ref = node['$ref']
    if (typeof ref !== 'string') return
    const target = resolveLocalSchemaReference(root, ref)
    if (target !== undefined) (references ??= Object.create(null))[ref] = target
  })
  const validators = new Map<JsonSchema, CompiledSchemaValidator>()
  const shapes = new Map<JsonSchema, JsonSchema>()
  function check(schema: JsonSchema, value: unknown): Match {
    let validator = validators.get(schema)
    if (!validator) {
      validator = compileValidator(schema, references)
      validators.set(schema, validator)
    }
    return validator.check(value) || validator.errors(value)[0]
  }

  function match(schema: unknown, value: unknown): Match {
    if (schema === false) return { keyword: 'boolean' }
    if (!isPlainObject(schema)) return true
    if (value === undefined) return Object.keys(schema).length ? undefined : true
    if (!partial.has(value)) return check(schema, value)
    let result: Match = true
    for (const part of constraints(schema, value)) {
      if (part === undefined) result = undefined
      else if (part !== true) return part
    }
    return result
  }

  function* constraints(schema: JsonSchema, value: unknown): Generator<Match> {
    let shape = shapes.get(schema)
    if (!shape) {
      shape = Object.fromEntries(shapeKeys.filter(key => Object.hasOwn(schema, key)).map(key => [key, schema[key]]))
      shapes.set(schema, shape)
    }
    if (Object.keys(shape).length) yield check(shape, value)
    if (wholeValueKeys.some(key => Object.hasOwn(schema, key))) yield undefined
    const {
      properties, patternProperties, additionalProperties, items, prefixItems, additionalItems, dependentSchemas, dependencies,
      allOf, anyOf, oneOf, not, if: condition, then, else: otherwise, $ref,
    } = schema
    if (typeof $ref === 'string') {
      const target = references?.[$ref]
      yield target === undefined ? undefined : match(target, value)
    }
    if (Array.isArray(value)) {
      if (schema['uniqueItems'] === true && !compileValidator({ uniqueItems: true }).check(value.filter(item => !partial.has(item)))) {
        yield { keyword: 'uniqueItems', message: 'must have unique items' }
      }
      const tuple = Array.isArray(items) ? items : prefixItems
      const rest = Array.isArray(items) ? additionalItems : items
      if (tuple !== undefined || rest !== undefined) {
        for (const [i, item] of value.entries()) {
          const field = Array.isArray(tuple) && i < tuple.length ? tuple[i] : rest
          if (field !== undefined) yield at(i, match(field, item))
        }
      }
    } else if (isPlainObject(value) && (properties || patternProperties || additionalProperties !== undefined || dependentSchemas || dependencies)) {
      const patterns = Object.entries(patternProperties ?? {}).map(([key, field]) => [new RegExp(key, 'u'), field] as const)
      for (const [key, item] of Object.entries(value)) {
        const field = isPlainObject(properties) ? properties[key] : undefined
        let matched = field !== undefined
        if (matched) yield at(key, match(field, item))
        for (const [pattern, rule] of patterns) {
          if (!pattern.test(key)) continue
          matched = true
          yield at(key, match(rule, item))
        }
        if (!matched && additionalProperties !== undefined) yield at(key, match(additionalProperties, item))
        if (isPlainObject(dependentSchemas) && Object.hasOwn(dependentSchemas, key)) yield match(dependentSchemas[key], value)
        if (isPlainObject(dependencies) && Object.hasOwn(dependencies, key)) {
          const rule = dependencies[key]
          yield match(Array.isArray(rule) ? { required: rule } : rule, value)
        }
      }
    }
    if (Array.isArray(allOf)) for (const branch of allOf) yield match(branch, value)
    for (const [keyword, branches] of [['anyOf', anyOf], ['oneOf', oneOf]] as const) {
      if (!Array.isArray(branches)) continue
      const results = branches.map(branch => match(branch, value))
      const count = results.filter(result => result === true).length
      if (keyword === 'anyOf' && count) continue
      if (count > 1) yield { keyword, message: 'must match exactly one branch' }
      else if (results.includes(undefined)) yield undefined
      else if (!count) yield results[0]
    }
    if (not !== undefined) {
      const result = match(not, value)
      if (result === true) yield { keyword: 'not', message: 'matches a forbidden input combination' }
      else if (result === undefined) yield undefined
    }
    if (condition !== undefined) {
      const result = match(condition, value)
      yield result === undefined ? undefined : match(result === true ? then : otherwise, value)
    }
  }

  const result = match(root, input)
  return result === true ? undefined : result
}
