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
import { ACTION_KEY, ACTION_KEY_HINT, EVENT, EXPORT_FORMATS, isSafeStateKey, SPEC_VALUE_FORMATS } from './data-contract.js'
import { SPEC_LIMITS as limits } from './spec-contract.js'

const key = z.string().refine(isSafeStateKey, 'Expected a safe top-level state key')
const label = z.string().trim().min(1).max(limits.maxStringChars)
const text = z.string().max(limits.maxStringChars).optional()
const flag = z.boolean().optional()
const scalar = z.union([z.string(), z.number(), z.boolean(), z.null()])
const record = z.record(z.string(), z.unknown())
const tone = z.enum(['accent', 'ok', 'warn', 'err']).optional()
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
export const actions = [
  defineAction({
    name: 'Call',
    params: command,
    description: 'Call a Helmx action by its run_action ID (pluginId.actionId) on user request. Optional resultKey writes a declared $variable.',
  }),
  defineAction({
    name: 'Refresh',
    params: command.extend({ resultKey: key }),
    description: 'User-requested read-only snapshot update by run_action ID (e.g. core:nodes.list). Use as the last argument of Card.',
  }),
  defineAction({
    name: 'Open',
    params: z.strictObject({ target: z.unknown(), split: flag }),
    description: 'Open a Helmx navigation target.',
  }),
  defineAction({
    name: 'Send',
    params: z.strictObject({
      text: z.unknown(),
      target: z.unknown().optional(),
      whenBusy: z.enum(['steer', 'followUp', 'reject']).optional(),
    }),
    description: 'Send a message, defaulting to this conversation.',
  }),
  defineAction({
    name: 'Export',
    params: z.strictObject({
      data: z.unknown(),
      format: z.enum(EXPORT_FORMATS),
      filename: text,
      columns: z.array(z.union([label, exportField])).optional(),
      title: text,
    }),
    description: 'Download local data.',
  }),
]

const action = z.union([actionExpression(), z.strictObject({ steps: z.array(z.unknown()).length(1) })])
tagSchemaId(action, 'SingleAction')
const variant = z.enum(['primary', 'secondary', 'ghost', 'danger', 'inline']).optional()
const buttonOptions = z.strictObject({ variant, icon: text, confirm: text, disabled: flag, pendingText: text })
const rowAction = z.strictObject({ label, action, icon: text, variant, confirm: text, visible: flag })
const colTone = z.enum(['neutral', 'accent', 'ok', 'warn', 'err'])
const column = exportField.extend({
  align: z.enum(['left', 'center', 'right']).optional(),
  width: z.union([z.string(), z.number()]).optional(),
  mono: flag,
  sortable: flag,
  filterable: flag,
  badge: z.union([z.boolean(), z.strictObject({ toneMap: z.record(z.string(), colTone) })]).optional(),
  progress: z.union([z.boolean(), z.strictObject({ max: z.number().positive().optional(), tone: colTone.optional() })]).optional(),
})
const tableOptions = z.strictObject({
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
    .array(z.strictObject({ key: label, op: z.enum(['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'in']).optional(), value: z.unknown() }))
    .optional(),
  filter: z.strictObject({ field: label, value: z.unknown(), allValue: scalar.optional() }).optional(),
  onSelectionChange: action.optional(),
  onFilterChange: action.optional(),
  rowActions: z.array(rowAction).max(limits.maxBatchActions).optional(),
  rowActionsExpanded: flag,
  batchActions: z.array(rowAction).max(limits.maxBatchActions).optional(),
  pagination: z
    .union([
      z.boolean(),
      z.strictObject({
        pageSize: z.int().positive().max(limits.maxPageSize).optional(),
        pageSizeOptions: z.array(z.int().positive()).optional(),
        showTotal: flag,
      }),
    ])
    .optional(),
  summary: z
    .array(z.strictObject({ key: label, agg: z.enum(['sum', 'count', 'avg', 'min', 'max']), label: text }))
    .max(8)
    .optional(),
  expandable: z
    .union([
      z.boolean(),
      z.strictObject({ fields: z.array(field).max(limits.maxExpandFields) }),
      z.strictObject({ children: z.array(z.unknown()) }),
    ])
    .optional(),
  exportable: z.union([z.boolean(), z.array(z.enum(EXPORT_FORMATS))]).optional(),
  maxHeight: z.number().positive().optional(),
})
const tableRows = z.array(
  record.refine(
    row => Object.values(row).every(value => typeof value !== 'string' || value.length <= limits.maxCellChars),
    `Table cell exceeds ${limits.maxCellChars} characters`,
  ),
)
const data = z.array(record)
const chart = { title: text, format, onSelect: action.optional() }
const axes = { ...chart, yMax: z.number().optional(), height: z.int().min(120).max(320).optional() }
const series = z
  .array(z.strictObject({ field: label, label: text, tone }))
  .max(limits.maxChartSeries)
  .optional()
const valueStyle = { format, decimals, prefix: text, suffix: text }
const controls = z.strictObject({ disabled: flag, confirm: text })
const options = z
  .array(z.strictObject({ label, value: z.string() }))
  .min(1)
  .max(limits.maxListItems)
const optionalAction = action.optional()
const inputOptions = controls.extend({
  placeholder: text,
  inputType: z.enum(['text', 'number']).optional(),
  readOnly: flag,
  secret: flag,
  min: z.number().optional(),
  max: z.number().optional(),
  step: z.number().positive().optional(),
  unit: text,
  integer: flag,
})
const schemas = {
  ...contentSchemas,
  Card: contentSchemas.Card.extend({ refresh: optionalAction }).describe('A group of children with an optional title and manual @Refresh.'),
  Markdown: z.strictObject({ text: z.string().max(limits.maxMarkdownChars) }).describe('Rich text.'),
  Metric: z
    .strictObject({ label, value: scalar, config: z.strictObject({ hint: text, tone, ...valueStyle }).optional() })
    .describe('A large formatted value.'),
  KeyValue: z
    .strictObject({ items: z.array(z.strictObject({ label, value: scalar, ...valueStyle })).max(limits.maxListItems) })
    .describe('Labeled facts.'),
  Steps: z
    .strictObject({
      items: z
        .array(z.strictObject({ title: label, detail: text, status: z.enum(['pending', 'running', 'done', 'failed']).optional() }))
        .max(limits.maxListItems),
    })
    .describe('Ordered progress.'),
  BarList: z
    .strictObject({
      items: z.array(z.strictObject({ label, value: z.number(), max: z.number().positive().optional() })).max(limits.maxListItems),
    })
    .describe('Proportional bars.'),
  Callout: z
    .strictObject({
      text: z.string(),
      tone: z.enum(['info', 'ok', 'warn', 'err']).optional(),
      title: text,
      children: z.array(z.unknown()).optional(),
    })
    .describe('Notice.'),
  Button: z
    .strictObject({ label, action, config: buttonOptions.optional() })
    .describe('One explicit action. A danger button always asks for confirmation.'),
  TextInput: z
    .strictObject({
      label,
      value: z.union([z.string(), z.number(), z.null()]).optional(),
      action: optionalAction,
      config: inputOptions.optional(),
    })
    .describe('Bind $variable, or use null with secret:true and @Call for passwords.'),
  Select: z
    .strictObject({ label, options, value: z.string(), action: optionalAction, config: controls.extend({ placeholder: text }).optional() })
    .describe('One option.'),
  Switch: z.strictObject({ label, value: z.boolean(), action: optionalAction, config: controls.optional() }).describe('Boolean setting.'),
  CheckboxGroup: z
    .strictObject({
      label,
      options,
      value: z.array(z.string()),
      action: optionalAction,
      config: controls.extend({ submitOn: z.enum(['submit', 'change']).optional() }).optional(),
    })
    .describe('Multiple values.'),
  SchemaForm: z
    .strictObject({
      schema: record,
      action,
      config: z
        .strictObject({
          title: text,
          description: text,
          initialValues: record.optional(),
          submitLabel: text,
          browseNodeId: text,
          bind: key.optional(),
        })
        .optional(),
    })
    .describe('JSON Schema form. Submit via @Event("form").'),
  Table: z
    .strictObject({ rows: tableRows, columns: z.array(column).max(limits.maxTableColumns).optional(), config: tableOptions.optional() })
    .describe('Data table with search, filters, sort, selection, paging, export and actions.'),
  LineChart: z
    .strictObject({
      data,
      x: label,
      series,
      config: z.strictObject({ ...axes, yMin: z.number().optional(), showDots: flag, showArea: flag }).optional(),
    })
    .describe('Trends.'),
  BarChart: z
    .strictObject({
      data,
      x: label,
      series,
      config: z.strictObject({ ...axes, layout: z.enum(['auto', 'vertical', 'horizontal']).optional(), stacked: flag }).optional(),
    })
    .describe('Compare values.'),
  DonutChart: z
    .strictObject({
      data,
      label,
      value: label,
      config: z
        .strictObject({ ...chart, innerLabel: text, innerValue: scalar.optional(), size: z.int().min(96).max(200).optional() })
        .optional(),
    })
    .describe('Shares.'),
  Heatmap: z
    .strictObject({
      data,
      x: label,
      y: label,
      value: label,
      config: z
        .strictObject({
          ...chart,
          colorScale: z.enum(['sequential', 'diverging']).optional(),
          cellSize: z.int().min(10).max(32).optional(),
        })
        .optional(),
    })
    .describe('Two-dimensional heatmap.'),
  Sparkline: z
    .strictObject({
      data: z.array(z.union([z.number(), record])).max(limits.maxChartPoints),
      value: text,
      config: z
        .strictObject({
          tone,
          width: z.int().min(60).max(200).optional(),
          height: z.int().min(20).max(60).optional(),
          compare: z.number().optional(),
        })
        .optional(),
    })
    .describe('Small trend.'),
  Progress: z
    .strictObject({
      value: z.number(),
      max: z.number().positive().optional(),
      config: z
        .strictObject({
          tone,
          label: text,
          showValue: flag,
          striped: flag,
          segments: z.array(z.strictObject({ value: z.number().nonnegative(), tone, label: text })).max(limits.maxListItems).optional(),
        })
        .optional(),
    })
    .describe('Progress bar. Use a 0–1 fraction or provide max. Segments must be nonnegative and sum to value.'),
  Trend: z
    .strictObject({
      value: z.number(),
      baseline: z.number(),
      config: z
        .strictObject({
          tone: z.enum(['auto', 'accent', 'ok', 'warn', 'err']).optional(),
          invert: flag,
          decimals,
          label: text,
          showDelta: flag,
        })
        .optional(),
    })
    .describe('Delta vs baseline.'),
}
export type ComponentName = keyof typeof schemas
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
