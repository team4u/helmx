/** Browser-safe subset for fixed internal DTOs only. */
import type { Schema } from './schema-builder.js'
import { codePointLength, isPlainObject } from './utils.js'

export function validateMiniSchemaNode(schema: Schema, value: unknown, path: string): string | null {
  return check(schema as MiniSchemaNode, value, path)
}

interface MiniSchemaNode {
  readonly type?: 'object' | 'array' | 'string' | 'integer' | 'boolean'
  readonly const?: unknown
  readonly minLength?: number
  readonly maxLength?: number
  readonly minimum?: number
  readonly maximum?: number
  readonly maxItems?: number
  readonly properties?: Readonly<Record<string, MiniSchemaNode>>
  readonly required?: readonly string[]
  readonly additionalProperties?: boolean
  readonly items?: MiniSchemaNode
  readonly pattern?: string
  readonly anyOf?: readonly MiniSchemaNode[]
  readonly oneOf?: readonly MiniSchemaNode[]
}

function check(schema: MiniSchemaNode, value: unknown, path: string): string | null {
  if (Object.hasOwn(schema, 'const')) return value === schema.const ? null : `${path} must equal ${JSON.stringify(schema.const)}`
  if (schema.anyOf !== undefined) {
    return schema.anyOf.some(branch => check(branch, value, path) === null) ? null : `${path} must match an allowed shape`
  }
  if (schema.oneOf !== undefined) {
    let matches = 0
    for (const branch of schema.oneOf) if (check(branch, value, path) === null) matches += 1
    return matches === 1 ? null : `${path} must match exactly one allowed shape`
  }
  switch (schema.type) {
    case 'object': {
      if (!isPlainObject(value)) return `${path} must be a plain object`
      for (const key of schema.required ?? []) if (!Object.hasOwn(value, key)) return `${path} must have required property '${key}'`
      if (schema.additionalProperties === false && schema.properties) {
        for (const key of Object.keys(value)) if (!Object.hasOwn(schema.properties, key)) return `${path} must NOT have additional properties ('${key}')`
      }
      for (const [key, propSchema] of Object.entries(schema.properties ?? {})) {
        if (!Object.hasOwn(value, key)) continue
        const err = check(propSchema, value[key], path === '(root)' ? `/${key}` : `${path}/${key}`)
        if (err !== null) return err
      }
      return null
    }
    case 'array': {
      if (!Array.isArray(value)) return `${path} must be an array`
      if (schema.maxItems !== undefined && value.length > schema.maxItems) return `${path} must NOT have more than ${schema.maxItems} items`
      if (schema.items) {
        for (let i = 0; i < value.length; i += 1) {
          const itemPath = `${path}/${i}`
          if (!Object.hasOwn(value, i)) return `${itemPath} must not be a sparse array hole`
          const err = check(schema.items, value[i], itemPath)
          if (err !== null) return err
        }
      }
      return null
    }
    case 'string':
      if (typeof value !== 'string') return `${path} must be a string`
      if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) return `${path} must match ${schema.pattern}`
      if (schema.minLength !== undefined && codePointLength(value) < schema.minLength) return `${path} must NOT have fewer than ${schema.minLength} characters`
      if (schema.maxLength !== undefined && codePointLength(value) > schema.maxLength) return `${path} must NOT have more than ${schema.maxLength} characters`
      return null
    case 'integer':
      if (typeof value !== 'number' || !Number.isInteger(value)) return `${path} must be an integer`
      if (schema.minimum !== undefined && value < schema.minimum) return `${path} must be >= ${schema.minimum}`
      if (schema.maximum !== undefined && value > schema.maximum) return `${path} must be <= ${schema.maximum}`
      return null
    case 'boolean':
      return typeof value === 'boolean' ? null : `${path} must be a boolean`
    default:
      return `${path} has unsupported schema node`
  }
}
