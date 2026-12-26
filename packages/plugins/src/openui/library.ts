import {
  action as actionExpression,
  createLibrary,
  defineAction,
  defineComponent,
  defineFunction,
  markReactive,
  tagSchemaId,
} from '@openuidev/lang-core'
import { z } from 'zod/v4'
import { contentSchemas } from './content-contract.js'
import {
  ACTION_KEY, ACTION_KEY_HINT, EVENT, EXPORT_FORMATS, SPEC_VALUE_FORMATS,
  aggregates, badgeTones, buttonVariants, filterOps, isSafeStateKey, tones,
} from './data-contract.js'
import { SPEC_LIMITS as limits } from './spec-contract.js'

const key = z.string().refine(isSafeStateKey, 'Expected a safe top-level state key')
const label = z.string().trim().min(1).max(limits.maxStringChars)
const text = z.string().max(limits.maxStringChars).optional()
const flag = z.boolean().optional()
const scalar = z.union([z.string(), z.number(), z.boolean(), z.null()])
const record = z.record(z.string(), z.unknown())
const tone = z.enum(tones).optional()
const format = z.enum(SPEC_VALUE_FORMATS).optional()
const decimals = z.int().min(0).max(6).optional()
const field = z.strictObject({ key: label, label: text })
const exportField = field.extend({ format, decimals })
const actionId = z.string().regex(ACTION_KEY, ACTION_KEY_HINT)
const eventPath = z.string().regex(/^(?:value|form|row|rows|selection|filter|category|series|item|index)(?:\.[\w-]+)*$/)

const event = defineFunction({
  name: 'Event',
  description: 'Read the gesture payload at dispatch, e.g. @Event("row.id"), @Event("form"), @Event("value").',
  params: z.object({ path: eventPath }),
  returns: z.unknown(),
  fn: ({ path }) => ({ [EVENT]: path }),
})
const command = z.strictObject({ actionId, input: z.unknown().optional(), resultKey: key.optional() })
function register<const Name extends string, P extends z.ZodObject>(name: Name, params: P, description: string) {
  return defineAction({ name, params, description })
}

export const actions = [
  register('Call', command,
    'Call a Helmx action by its run_action ID (pluginId.actionId) on user request. Optional resultKey writes a declared $variable.'),
  register('Refresh', command.extend({ resultKey: key }),
    'User-requested read-only snapshot update by run_action ID (e.g. core:nodes.list). Use as the last argument of Card.'),
  register('Open', z.strictObject({ target: z.unknown(), split: flag }), 'Open a Helmx navigation target.'),
  register('Send', z.strictObject({
    text: z.unknown(),
    target: z.unknown().optional(),
    whenBusy: z.enum(['steer', 'followUp', 'reject']).optional(),
  }), 'Send a message, defaulting to this conversation.'),
  register('Export', z.strictObject({
    data: z.unknown(),
    format: z.enum(EXPORT_FORMATS),
    filename: text,
    columns: z.array(z.union([label, exportField])).optional(),
    title: text,
  }), 'Download local data.'),
]

const action = z.union([actionExpression(), z.strictObject({ steps: z.array(z.unknown()).length(1) })])
tagSchemaId(action, 'SingleAction')
const variant = z.enum(buttonVariants).optional()
const optionalAction = action.optional()
const positive = z.number().positive().optional()
const number = z.number().optional()
const range = (min: number, max: number) => z.int().min(min).max(max).optional()
const settings = <S extends z.ZodRawShape>(shape: S) => z.strictObject(shape).optional()
const list = <S extends z.ZodRawShape>(shape: S, max: number = limits.maxListItems) => z.array(z.strictObject(shape)).max(max)
const rowAction = z.strictObject({ label, action, icon: text, variant, confirm: text, visible: flag })
const colTone = z.enum(badgeTones)
const column = exportField.extend({
  align: z.enum(['left', 'center', 'right']).optional(),
  width: z.union([z.string(), z.number()]).optional(),
  mono: flag,
  sortable: flag,
  filterable: flag,
  badge: z.union([z.boolean(), z.strictObject({ toneMap: z.record(z.string(), colTone) })]).optional(),
  progress: z.union([z.boolean(), z.strictObject({ max: positive, tone: colTone.optional() })]).optional(),
})
const actionList = z.array(rowAction).max(limits.maxBatchActions).optional()
const tableOptions = settings({
  rowKey: text,
  title: text,
  dense: flag,
  loading: flag,
  empty: text,
  sortable: flag,
  searchable: flag,
  searchKeys: z.array(label).optional(),
  searchPlaceholder: text,
  selectable: flag,
  selectAllLabel: text,
  defaultSort: z.strictObject({ key: label, order: z.enum(['asc', 'desc']) }).optional(),
  selectedKeys: z.array(z.union([z.string(), z.number()])).optional(),
  filters: z
    .array(z.strictObject({ key: label, op: z.enum(filterOps).optional(), value: z.unknown() }))
    .optional(),
  filter: z.strictObject({ field: label, value: z.unknown(), allValue: scalar.optional() }).optional(),
  onSelectionChange: optionalAction,
  onFilterChange: optionalAction,
  rowActions: actionList,
  rowActionsExpanded: flag,
  batchActions: actionList,
  pagination: z.union([z.boolean(), z.strictObject({
    pageSize: z.int().positive().max(limits.maxPageSize).optional(),
    pageSizeOptions: z.array(z.int().positive()).optional(),
    showTotal: flag,
  })]).optional(),
  summary: list({ key: label, agg: z.enum(aggregates), label: text }, 8).optional(),
  expandable: z.union([
    z.boolean(),
    z.strictObject({ fields: z.array(field).max(limits.maxExpandFields) }),
    z.strictObject({ children: z.array(z.unknown()) }),
  ]).optional(),
  exportable: z.union([z.boolean(), z.array(z.enum(EXPORT_FORMATS))]).optional(),
  maxHeight: positive,
})
const tableRows = z.array(
  record.refine(
    row => Object.values(row).every(value => typeof value !== 'string' || value.length <= limits.maxCellChars),
    `Table cell exceeds ${limits.maxCellChars} characters`,
  ),
)
const data = z.array(record)
const chart = { title: text, format, onSelect: optionalAction }
const axes = { ...chart, yMax: number, height: range(120, 320) }
const series = list({ field: label, label: text, tone }, limits.maxChartSeries).optional()
const cartesian = { data, x: label, series }
const valueStyle = { format, decimals, prefix: text, suffix: text }
const controls = { disabled: flag, confirm: text }
const options = z.array(z.strictObject({ label, value: z.string() })).min(1).max(limits.maxListItems)
const input = { ...controls, placeholder: text }

// Property order is the positional DSL signature. Keep the optional config slot last.
function component<S extends z.ZodRawShape>(description: string, props: S) {
  return z.strictObject(props).describe(description)
}

const schemas = {
  ...contentSchemas,
  Card: contentSchemas.Card.extend({ refresh: optionalAction }).describe('A group of children with an optional title and manual @Refresh.'),
  Markdown: component('Rich text.', { text: z.string().max(limits.maxMarkdownChars) }),
  Metric: component('A large formatted value.', { label, value: scalar, config: settings({ hint: text, tone, ...valueStyle }) }),
  KeyValue: component('Labeled facts.', { items: list({ label, value: scalar, ...valueStyle }) }),
  Steps: component('Ordered progress.', {
    items: list({ title: label, detail: text, status: z.enum(['pending', 'running', 'done', 'failed']).optional() }),
  }),
  BarList: component('Proportional bars.', { items: list({ label, value: z.number(), max: positive }) }),
  Callout: component('Notice.', {
    text: z.string(), tone: z.enum(['info', 'ok', 'warn', 'err']).optional(), title: text, children: z.array(z.unknown()).optional(),
  }),
  Button: component('One explicit action. A danger button always asks for confirmation.', {
    label, action, config: settings({ variant, icon: text, confirm: text, disabled: flag, pendingText: text }),
  }),
  TextInput: component('Bind $variable, or use null with secret:true and @Call for passwords.', {
    label, value: z.union([z.string(), z.number(), z.null()]).optional(), action: optionalAction,
    config: settings({
      ...input, inputType: z.enum(['text', 'number']).optional(), readOnly: flag, secret: flag,
      min: number, max: number, step: positive, unit: text, integer: flag,
    }),
  }),
  Select: component('One option.', { label, options, value: z.string(), action: optionalAction, config: settings(input) }),
  Switch: component('Boolean setting.', { label, value: z.boolean(), action: optionalAction, config: settings(controls) }),
  CheckboxGroup: component('Multiple values.', {
    label, options, value: z.array(z.string()), action: optionalAction,
    config: settings({ ...controls, submitOn: z.enum(['submit', 'change']).optional() }),
  }),
  SchemaForm: component('JSON Schema form. Submit via @Event("form").', {
    schema: record, action,
    config: settings({
      title: text, description: text, initialValues: record.optional(),
      submitLabel: text, browseNodeId: text, bind: key.optional(),
    }),
  }),
  Table: component('Data table with search, filters, sort, selection, paging, export and actions.', {
    rows: tableRows, columns: z.array(column).max(limits.maxTableColumns).optional(), config: tableOptions,
  }),
  LineChart: component('Trends.', {
    ...cartesian, config: settings({ ...axes, yMin: number, showDots: flag, showArea: flag }),
  }),
  BarChart: component('Compare values.', {
    ...cartesian, config: settings({ ...axes, layout: z.enum(['auto', 'vertical', 'horizontal']).optional(), stacked: flag }),
  }),
  DonutChart: component('Shares.', {
    data, label, value: label, config: settings({ ...chart, innerLabel: text, innerValue: scalar.optional(), size: range(96, 200) }),
  }),
  Heatmap: component('Two-dimensional heatmap.', {
    data, x: label, y: label, value: label,
    config: settings({ ...chart, colorScale: z.enum(['sequential', 'diverging']).optional(), cellSize: range(10, 32) }),
  }),
  Sparkline: component('Small trend.', {
    data: z.array(z.union([z.number(), record])).max(limits.maxChartPoints), value: text,
    config: settings({ tone, width: range(60, 200), height: range(20, 60), compare: number }),
  }),
  Progress: component('Progress bar. Use a 0–1 fraction or provide max. Segments must be nonnegative and sum to value.', {
    value: z.number(), max: positive,
    config: settings({
      tone, label: text, showValue: flag, striped: flag,
      segments: list({ value: z.number().nonnegative(), tone, label: text }).optional(),
    }),
  }),
  Trend: component('Delta vs baseline.', {
    value: z.number(), baseline: z.number(),
    config: settings({ tone: z.enum(['auto', ...tones]).optional(), invert: flag, decimals, label: text, showDelta: flag }),
  }),
}
export type ComponentName = keyof typeof schemas
export type ComponentProps<K extends ComponentName> = z.infer<(typeof schemas)[K]>
export const componentSchemas: Record<ComponentName, z.ZodObject> = schemas
export const bindings = new Set(['ChoiceGroup', 'Select', 'Switch', 'TextInput', 'CheckboxGroup'])
for (const name of bindings) markReactive(componentSchemas[name as ComponentName].shape['value']!)
const definitions = createLibrary({
  root: 'Card',
  functions: [event],
  actions,
  components: Object.entries(componentSchemas).map(([name, props]) =>
    defineComponent({
      name,
      props,
      description: props.description ?? name,
      component: name,
    }),
  ),
})

// This registry never changes after startup. Creating the Zod schema for each streamed token
// dominates parse time even for a tiny card. The two consumers treat the schema as immutable.
const jsonSchema = definitions.toJSONSchema()
export const library = { ...definitions, toJSONSchema: () => jsonSchema }
