export const SPEC_LIMITS = Object.freeze({
  /** 表格最大行数（超出截断并显式提示）。 */
  maxTableRows: 500,
  /** 表格最大列数（含 rowActions / selection / expand 列）。 */
  maxTableColumns: 32,
  /** 表格单元格字符串最大长度（字符）。 */
  maxCellChars: 2_000,
  /** 图表最大数据点数（行数）。 */
  maxChartPoints: 500,
  /** 图表最大系列数。 */
  maxChartSeries: 12,
  /** Heatmap 最大网格 X×Y 单元数。 */
  maxHeatmapCells: 960,
  /** 单个字符串属性值最大长度（字符）。 */
  maxStringChars: 20_000,
  /** Markdown 组件文本最大长度（字符）。 */
  maxMarkdownChars: 50_000,
  /** options / items / actions 等列表型属性最大条目数。 */
  maxListItems: 500,
  /** SchemaForm 字段数上限。 */
  maxSchemaFields: 64,
  maxSchemaDepth: 6,
  /** 表格批量动作上限（与 client/table-model.ts MAX_BATCH_ACTIONS 同值）。 */
  maxBatchActions: 8,
  /** 表格行展开字段列表上限（与 table-model.ts MAX_EXPAND_FIELDS 同值）。 */
  maxExpandFields: 24,
  /** 表格枚举筛选唯一值上限（与 table-model.ts MAX_FILTER_ENUM_VALUES 同值）。 */
  maxFilterEnumValues: 50,
  /** 分页最大每页条数（与 table-model.ts MAX_PAGE_SIZE 同值）。 */
  maxPageSize: 200,
} as const)

const asRecord = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null

const escapeSegment = (seg: string | number): string => String(seg).replace(/~/g, '~0').replace(/\//g, '~1')
/** RFC 6901 风格 JSON Path；`/` 作为子路径分隔符只允许出现在 base 中，segment 自身的 `/` 会被转义。 */
const joinPath = (base: string, ...segments: Array<string | number>): string =>
  segments.reduce<string>((acc, seg) => (acc === '' ? `/${escapeSegment(seg)}` : `${acc}/${escapeSegment(seg)}`), base)

export function inspectSchemaFieldTree(schema: Record<string, unknown>): { path: string; message: string; limit?: true } | undefined {
  let remaining = SPEC_LIMITS.maxSchemaFields
  let choiceBudget = SPEC_LIMITS.maxListItems
  function walk(node: Record<string, unknown>, path: string, depth: number, countField: boolean): ReturnType<typeof inspectSchemaFieldTree> {
    if (depth > SPEC_LIMITS.maxSchemaDepth || (countField && --remaining < 0)) {
      return { path, message: 'SchemaForm exceeds its field count or nesting limit', limit: true }
    }
    if (asRecord(node['x-helmx'])?.['secret'] === true || node['writeOnly'] === true || node['format'] === 'password') {
      return { path, message: 'SchemaForm fields cannot hold secrets; use a secret TextInput with a secret action' }
    }
    for (const key of ['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas', 'dependencies']) {
      const mapping = asRecord(node[key])
      if (!mapping) continue
      for (const name in mapping) {
        if (!Object.hasOwn(mapping, name)) continue
        const childPath = joinPath(joinPath(path, key), name)
        if (name === '' || ['__proto__', 'constructor', 'prototype'].includes(name)) return { path: childPath, message: 'Invalid SchemaForm property name' }
        const child = asRecord(mapping[name])
        if (child) { const issue = walk(child, childPath, depth + 1, true); if (issue) return issue }
      }
    }
    for (const key of ['items', 'additionalItems', 'additionalProperties', 'contains', 'propertyNames', 'not', 'if', 'then', 'else',
      'unevaluatedProperties', 'unevaluatedItems', 'oneOf', 'anyOf', 'allOf', 'prefixItems', 'enum']) {
      const group = node[key]
      const here = joinPath(path, key)
      if (Array.isArray(group)) {
        choiceBudget -= group.length
        if (choiceBudget < 0) return { path: here, message: 'SchemaForm exceeds its option count limit', limit: true }
        if (key === 'enum') continue
        for (const [index, raw] of group.entries()) {
          const child = asRecord(raw)
          if (child) { const issue = walk(child, joinPath(here, index), depth + 1, false); if (issue) return issue }
        }
      } else {
        const child = asRecord(group)
        if (child) { const issue = walk(child, here, depth + 1, key === 'items' || key === 'additionalProperties'); if (issue) return issue }
      }
    }
  }
  return walk(schema, '', 0, false)
}
