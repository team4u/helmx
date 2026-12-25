/**
 * Single-source contract reference generator for the `generative-ui` managed skill (`references/components.md`).
 *
 * Why: keeping 29 primitive prop tables, action directive fields, formats, and resource budgets hand-copied in
 * Markdown caused recurring drift against `spec-contract.ts`. Generating the structured contract block directly
 * from `SPEC_COMPONENTS`, `SPEC_ACTION_SPECS`, `SPEC_FORMATS`, and `SPEC_LIMITS` guarantees the skill matches
 * the validator and renderer byte-for-byte.
 */
import {
  MAX_AGGREGATE_ROWS,
  MAX_EXPORT_BYTES,
  MAX_EXPORT_CELL_LENGTH,
  MAX_EXPORT_CELLS,
  MAX_EXPR_DEPTH,
  MAX_EXPR_NODES,
} from './data-contract.js'
import {
  COMMON_PROPS,
  SPEC_ACTION_SPECS,
  SPEC_ACTION_TYPES,
  SPEC_COMPONENTS,
  SPEC_FORMATS,
  SPEC_LIMITS,
  type ComponentContract,
  type PropRule,
} from './spec-contract.js'

export const GENERATED_CONTRACT_BEGIN = '<!-- BEGIN GENERATED CONTRACT -->'
export const GENERATED_CONTRACT_END = '<!-- END GENERATED CONTRACT -->'

const CATEGORY_ORDER: ReadonlyArray<{ key: ComponentContract['category']; heading: string }> = [
  { key: 'layout', heading: 'Layout' },
  { key: 'display', heading: 'Display' },
  { key: 'form', heading: 'Forms & Interaction' },
  { key: 'data', heading: 'Data' },
  { key: 'chart', heading: 'Charts' },
]

function formatPropRule(name: string, rule: PropRule, required: boolean): string {
  const kinds = Array.isArray(rule.kind) ? rule.kind : [rule.kind]
  const typePart = rule.enum && rule.enum.length > 0
    ? rule.enum.join('|')
    : kinds.join('|')
  const bounds: string[] = []
  if (rule.min !== undefined || rule.max !== undefined) bounds.push(`${rule.min ?? ''}..${rule.max ?? ''}`)
  if (rule.exclusiveMin !== undefined) bounds.push(`>${rule.exclusiveMin}`)
  if (rule.localActionOnly) bounds.push('local-only')
  const detail = bounds.length > 0 ? `${typePart}, ${bounds.join(', ')}` : typePart
  return `\`${name}${required ? '' : '?'}\` (${detail})`
}

function formatComponentLine(name: string, contract: ComponentContract): string {
  const req = new Set(contract.required ?? [])
  const propList = Object.entries(contract.props)
    .map(([propName, rule]) => formatPropRule(propName, rule, req.has(propName)))
    .join(', ')
  const childNote = contract.children === 'required'
    ? '; children required'
    : contract.children === 'optional'
      ? '; children optional'
      : ''
  return `- \`${name}\`: ${propList}${childNote}`
}

const LIMIT_LABELS: ReadonlyArray<readonly [string, number]> = [
  ['MAX_SPEC_DEPTH', SPEC_LIMITS.maxDepth],
  ['MAX_SPEC_NODES', SPEC_LIMITS.maxNodes],
  ['MAX_FLAT_ELEMENTS', SPEC_LIMITS.maxFlatElements],
  ['MAX_TABLE_ROWS', SPEC_LIMITS.maxTableRows],
  ['MAX_TABLE_COLUMNS', SPEC_LIMITS.maxTableColumns],
  ['MAX_CELL_CHARS', SPEC_LIMITS.maxCellChars],
  ['MAX_CHART_POINTS', SPEC_LIMITS.maxChartPoints],
  ['MAX_CHART_SERIES', SPEC_LIMITS.maxChartSeries],
  ['MAX_HEATMAP_CELLS', SPEC_LIMITS.maxHeatmapCells],
  ['MAX_STRING_CHARS', SPEC_LIMITS.maxStringChars],
  ['MAX_MARKDOWN_CHARS', SPEC_LIMITS.maxMarkdownChars],
  ['MAX_LIST_ITEMS', SPEC_LIMITS.maxListItems],
  ['MAX_SCHEMA_FIELDS', SPEC_LIMITS.maxSchemaFields],
  ['MAX_BATCH_ACTIONS', SPEC_LIMITS.maxBatchActions],
  ['MAX_EXPAND_FIELDS', SPEC_LIMITS.maxExpandFields],
  ['MAX_FILTER_ENUM_VALUES', SPEC_LIMITS.maxFilterEnumValues],
  ['MAX_PAGE_SIZE', SPEC_LIMITS.maxPageSize],
  ['MAX_PATH_SEGMENTS', SPEC_LIMITS.maxPathSegments],
  ['MAX_SPEC_BYTES', SPEC_LIMITS.maxSpecBytes],
  ['MAX_EXPR_DEPTH', MAX_EXPR_DEPTH],
  ['MAX_EXPR_NODES', MAX_EXPR_NODES],
  ['MAX_AGGREGATE_ROWS', MAX_AGGREGATE_ROWS],
  ['MAX_EXPORT_CELLS', MAX_EXPORT_CELLS],
  ['MAX_EXPORT_CELL_LENGTH', MAX_EXPORT_CELL_LENGTH],
  ['MAX_EXPORT_BYTES', MAX_EXPORT_BYTES],
]

/** Render the canonical contract reference Markdown block directly from `spec-contract.ts` and `data-contract.ts`. */
export function renderContractReferenceSection(): string {
  const entries = Object.entries(SPEC_COMPONENTS)
  const lines: string[] = [
    `## Generated Contract Reference (${entries.length} primitives, ${SPEC_ACTION_TYPES.length} actions)`,
    '',
    `Common props on every primitive: ${Object.entries(COMMON_PROPS).map(([k, r]) => formatPropRule(k, r, false)).join(', ')}.`,
  ]

  for (const { key, heading } of CATEGORY_ORDER) {
    const group = entries.filter(([, c]) => c.category === key)
    if (group.length === 0) continue
    lines.push('', `### ${heading} (${group.length})`, '')
    for (const [name, contract] of group) lines.push(formatComponentLine(name, contract))
  }

  lines.push('', `### Action Directives (${SPEC_ACTION_TYPES.length})`, '')
  for (const actionType of SPEC_ACTION_TYPES) {
    const spec = SPEC_ACTION_SPECS[actionType]!
    const req = new Set(spec.required)
    const fields = spec.allowed
      .filter((k) => k !== 'type')
      .map((k) => `\`${k}${req.has(k) ? '' : '?'}\``)
      .join(', ')
    lines.push(`- \`${actionType}\`: ${fields}`)
  }

  lines.push('', '### Shared Formats', '')
  lines.push(`\`${SPEC_FORMATS.join(' | ')}\``)

  lines.push('', '### Spec Limits (validator + renderer single budget)', '')
  lines.push(LIMIT_LABELS.map(([label, value]) => `\`${label} = ${value}\``).join(', '))

  return lines.join('\n')
}

/** Replace the generated contract block between BEGIN/END markers; fails loudly if markers are missing. */
export function injectContractReference(markdown: string): string {
  const beginIdx = markdown.indexOf(GENERATED_CONTRACT_BEGIN)
  const endIdx = markdown.indexOf(GENERATED_CONTRACT_END)
  if (beginIdx === -1 || endIdx === -1 || endIdx < beginIdx) {
    throw new Error(`Missing ${GENERATED_CONTRACT_BEGIN} / ${GENERATED_CONTRACT_END} markers in components.md`)
  }
  const before = markdown.slice(0, beginIdx + GENERATED_CONTRACT_BEGIN.length)
  const after = markdown.slice(endIdx)
  return `${before}\n${renderContractReferenceSection()}\n${after}`
}
