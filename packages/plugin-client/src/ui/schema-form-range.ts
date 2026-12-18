import { schemaDateRangeFormat } from '@helmx/protocol/browser'
import type { SchemaFormFieldSpec } from './schema-form-model.js'

export function schemaFormRangeEndpoints(field: SchemaFormFieldSpec): { start: SchemaFormFieldSpec; end: SchemaFormFieldSpec } | undefined {
  const format = schemaDateRangeFormat(field.widget)
  if (field.kind !== 'object' || format === undefined) return undefined
  const start = field.fields?.find((child) => child.key === 'start')
  const end = field.fields?.find((child) => child.key === 'end')
  if (start?.kind !== 'string' || start.format !== format || end?.kind !== 'string' || end.format !== format) return undefined
  return { start, end }
}
