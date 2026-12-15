/**
 * builtin:json-render 同源 Spec 契约（纯 TS、零 React、零 `@helmx/ui`，服务端 `validate_spec` 与客户端 `spec-normalize.ts` 共用）。
 *
 * 单一真源：组件注册表（名称 + Props 契约）、动作指令契约、作用域与 bind 键规则、资源预算与 `validateSpec` 诊断。
 * 诊断按 JSON Path 定位，无效子树显式降级而保留有效兄弟节点（见 `validateSpec` 的 `issues` 与 `normalization`）。
 */

// ---------------------------------------------------------------------------
// 资源预算（单一真源；文档 / validate_spec / 运行时共用）
// ---------------------------------------------------------------------------

export const SPEC_LIMITS = Object.freeze({
  /** Spec 最大嵌套深度（含根）。 */
  maxDepth: 32,
  /** 单卡 Spec 节点总数上限（树状与扁平形态一致；Tabs/Accordion 子树计入同一预算）。 */
  maxNodes: 1000,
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
  /** 表格批量动作上限（与 client/table-model.ts MAX_BATCH_ACTIONS 同值）。 */
  maxBatchActions: 8,
  /** 表格枚举筛选唯一值上限（与 table-model.ts MAX_FILTER_ENUM_VALUES 同值）。 */
  maxFilterEnumValues: 50,
  /** 分页最大每页条数（与 table-model.ts MAX_PAGE_SIZE 同值）。 */
  maxPageSize: 200,
  /** 表达式路径最大段数（防深层路径遍历）。 */
  maxPathSegments: 16,
  /** 扁平形态 elements 最大元素数。 */
  maxFlatElements: 1_000,
  /** Spec 原始 JSON 文本最大字节数。 */
  maxSpecBytes: 512 * 1024,
} as const)

// ---------------------------------------------------------------------------
// 作用域、bind 键与安全名
// ---------------------------------------------------------------------------

/** 求值作用域根名（单真源；evaluator 读取、validator 诊断“绑定作用域未声明”）。 */
export const SPEC_SCOPE_ROOTS = Object.freeze([
  '$data', '$state', '$result', // 卡片根作用域源（data / state / result）
  '$row', '$value', '$form', // 行 / 单控件 / SchemaForm 提交
  '$category', '$series', '$item', // 图表 onSelect（@charts）
  '$filter', '$selection', '$rows', // 表格 onFilterChange / onSelectionChange / batchActions（@table）
  '$docs', '$sessionDocs', // 插件公开文档（插件视图内）
] as const)
export type SpecScopeRoot = (typeof SPEC_SCOPE_ROOTS)[number]
const SCOPE_ROOT_SET: ReadonlySet<string> = new Set(SPEC_SCOPE_ROOTS)

/** 卡片根可声明的作用域对象：`data` → `$data`（不可变初始快照）、`state` → `$state`（初始状态）、`result` → `$result`（初始结果快照，须安全顶层键）。 */
export const SPEC_ROOT_SCOPE_KEYS = Object.freeze(['data', 'state', 'result'] as const)
/** 根级刷新声明：必须是单条 `helmx:action` 且带 `resultKey`（#38 收敛：禁止 helmx:send 与动作数组）。 */
export const SPEC_ROOT_REFRESH_KEYS = Object.freeze(['refresh'] as const)

/** `bind` 安全顶层状态名：字母/下划线开头，禁止原型链键。 */
export const BIND_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype'])

export const SAFE_STATE_KEY_PATTERN = BIND_KEY_PATTERN
export const isValidBindKey = (key: unknown): key is string =>
  typeof key === 'string' && BIND_KEY_PATTERN.test(key) && !FORBIDDEN_KEYS.has(key)

// ---------------------------------------------------------------------------
// 组件注册表（名称单一真源；Props 契约驱动校验与文档）
// ---------------------------------------------------------------------------

/** 属性值类型（用于校验；`expr` 表示可为绑定表达式字符串，求值后需匹配 `valueType`）。 */
export type PropKind =
  | 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'object' | 'action' | 'children' | 'unknown' | 'expr'

export interface PropRule {
  /** 允许的属性值形状；`'expr'` 表示任意绑定表达式字符串均放行（运行时求值）。 */
  kind: PropKind | readonly PropKind[]
  /** 字符串/数组/对象枚举值（字符串枚举）。 */
  enum?: readonly string[]
  /** 数值范围（number/integer）。 */
  min?: number
  max?: number
  /** 表达式求值后期望的 JS 类型（诊断“表达式结果类型不符”在运行时进行，此处仅文档化）。 */
  required?: boolean
  /** 数组元素形状（object 时列出允许的子键）。 */
  itemKeys?: readonly string[]
  /** 数组/字符串由组件专属预算（如表格行、图表点）而非通用 maxListItems/maxStringChars 约束。 */
  budget?: 'table' | 'chart' | 'markdown'
}

export interface ComponentContract {
  /** 组件分类（文档分组）。 */
  category: 'layout' | 'display' | 'form' | 'chart' | 'data'
  /** 允许的属性及规则；未列出的属性按 `unknown` 放行但以 `unknown_prop` 提示（非错误）。 */
  props: Readonly<Record<string, PropRule>>
  /** 必填属性。 */
  required?: readonly string[]
  /** 是否允许 children（树状形态）。 */
  children?: 'required' | 'optional' | 'none'
  /** 语义说明（文档与 validate_spec 输出共用）。 */
  description: string
}

/** 通用属性：任何组件均可带（visible 条件展示、密度）。 */
const COMMON_PROPS: Readonly<Record<string, PropRule>> = {
  visible: { kind: ['boolean', 'expr'] },
  density: { kind: 'string', enum: ['compact', 'comfortable'] },
}

const STRING: PropRule = { kind: 'string' }
const EXPR: PropRule = { kind: 'expr' }
const STRING_OR_EXPR: PropRule = { kind: ['string', 'expr'] }
const NUMBER_OR_EXPR: PropRule = { kind: ['number', 'expr'] }
const BOOL_OR_EXPR: PropRule = { kind: ['boolean', 'expr'] }
const ACTION: PropRule = { kind: 'action' }
const TONE_RULE: PropRule = { kind: 'string', enum: ['neutral', 'accent', 'ok', 'warn', 'err'] }
/** 格式化闭集（@data `data-format.ts` 为真源；`text` 仅供表格列显式声明纯文本）。 */
export const SPEC_FORMATS = Object.freeze(['number', 'integer', 'currency', 'percent', 'date', 'datetime', 'bytes', 'duration', 'compact', 'text'] as const)
const FORMAT_ENUM: readonly string[] = SPEC_FORMATS
const CHART_TONE: PropRule = { kind: 'string', enum: ['accent', 'ok', 'warn', 'err'] }
const SERIES_RULE: PropRule = { kind: 'array', itemKeys: ['field', 'label', 'tone'], budget: 'chart' }

export const SPEC_COMPONENTS: Readonly<Record<string, ComponentContract>> = Object.freeze({
  Stack: {
    category: 'layout', description: 'Vertical/horizontal layout container.',
    props: { direction: { kind: 'string', enum: ['vertical', 'horizontal'] }, gap: NUMBER_OR_EXPR, wrap: BOOL_OR_EXPR, align: { kind: 'string', enum: ['start', 'center', 'end', 'stretch'] }, justify: { kind: 'string', enum: ['start', 'center', 'end', 'between'] } },
    children: 'optional',
  },
  Card: {
    category: 'layout', description: 'Titled card container.',
    props: { title: STRING_OR_EXPR, subtitle: STRING_OR_EXPR },
    children: 'optional',
  },
  Text: {
    category: 'display', description: 'Plain text block.',
    props: { text: { kind: ['string', 'expr'], required: true }, variant: { kind: 'string', enum: ['body', 'title', 'muted', 'mono'] }, lineClamp: { kind: 'integer', min: 1, max: 20 } },
    required: ['text'],
    children: 'none',
  },
  Badge: {
    category: 'display', description: 'Status badge.',
    props: { text: { kind: ['string', 'expr'], required: true }, tone: TONE_RULE, icon: STRING },
    required: ['text'],
    children: 'none',
  },
  Markdown: {
    category: 'display', description: 'Markdown body.',
    props: { text: { kind: ['string', 'expr'], required: true, budget: 'markdown' } },
    required: ['text'],
    children: 'none',
  },
  MetricGrid: {
    category: 'display', description: 'Grid of MetricCard.',
    props: { cols: { kind: 'integer', min: 1, max: 6 } },
    children: 'required',
  },
  MetricCard: {
    category: 'display', description: 'Single metric tile.',
    props: { label: STRING_OR_EXPR, value: { kind: ['string', 'number', 'boolean', 'expr'], required: true }, hint: STRING_OR_EXPR, tone: CHART_TONE, format: { kind: 'string', enum: FORMAT_ENUM } },
    required: ['value'],
    children: 'none',
  },
  KeyValueList: {
    category: 'display', description: 'Label/value list.',
    props: { items: { kind: 'array', itemKeys: ['label', 'key', 'value'], required: true } },
    required: ['items'],
    children: 'none',
  },
  Callout: {
    category: 'display', description: 'Inline notice.',
    props: { tone: { kind: 'string', enum: ['info', 'warn', 'err', 'ok'] }, title: STRING_OR_EXPR, text: STRING_OR_EXPR },
    children: 'optional',
  },
  Steps: {
    category: 'display', description: 'Ordered step list.',
    props: { items: { kind: 'array', itemKeys: ['title', 'label', 'detail', 'status'], required: true } },
    required: ['items'],
    children: 'none',
  },
  BarList: {
    category: 'display', description: 'Horizontal proportion bars.',
    props: { items: { kind: 'array', itemKeys: ['label', 'name', 'value', 'max'], required: true } },
    required: ['items'],
    children: 'none',
  },
  Table: {
    category: 'data', description: 'Declarative data table (sorting, search, filters, selection, batch actions, paging, summary, expand, export).',
    props: {
      columns: { kind: 'array', itemKeys: ['key', 'label', 'format', 'decimals', 'align', 'width', 'sortable', 'filterable', 'tone', 'monospace', 'badge', 'progress'], budget: 'table' },
      rows: { kind: ['array', 'expr'], required: true, budget: 'table' },
      rowKey: STRING,
      empty: STRING_OR_EXPR,
      loading: BOOL_OR_EXPR,
      dense: BOOL_OR_EXPR,
      title: STRING_OR_EXPR,
      sortable: BOOL_OR_EXPR,
      defaultSort: { kind: 'object', itemKeys: ['key', 'order'] },
      searchable: BOOL_OR_EXPR,
      searchKeys: { kind: 'array', itemKeys: [] },
      searchPlaceholder: STRING,
      filters: { kind: 'array', itemKeys: ['key', 'op', 'value'] },
      filter: { kind: 'object', itemKeys: ['field', 'value', 'allValue'] },
      onFilterChange: ACTION,
      selectable: BOOL_OR_EXPR,
      selectAllLabel: STRING,
      selectedKeys: EXPR,
      onSelectionChange: ACTION,
      batchActions: { kind: 'array', itemKeys: ['label', 'icon', 'variant', 'action', 'confirm', 'visible'], budget: 'table' },
      rowActions: { kind: 'array', itemKeys: ['label', 'tone', 'icon', 'variant', 'action', 'confirm', 'visible'], budget: 'table' },
      pagination: { kind: ['boolean', 'object'], itemKeys: ['pageSize', 'pageSizeOptions', 'showTotal'] },
      summary: { kind: 'array', itemKeys: ['key', 'agg', 'label', 'format', 'decimals'], budget: 'table' },
      expandable: { kind: ['boolean', 'object'], itemKeys: ['render'] },
      exportable: { kind: ['boolean', 'array'], itemKeys: [] },
      maxHeight: NUMBER_OR_EXPR,
    },
    required: ['rows'],
    children: 'none',
  },
  Accordion: {
    category: 'layout', description: 'Collapsible section.',
    props: { title: { kind: ['string', 'expr'], required: true }, defaultOpen: BOOL_OR_EXPR },
    required: ['title'],
    children: 'optional',
  },
  Slot: {
    category: 'layout', description: 'Plugin-view slot (plugin screens only).',
    props: { name: { kind: 'string', required: true }, mode: { kind: 'string', enum: ['list', 'single'] } },
    required: ['name'],
    children: 'optional',
  },
  TextInput: {
    category: 'form', description: 'Single-line text / number input.',
    props: {
      label: STRING_OR_EXPR, placeholder: STRING, value: EXPR, secret: { kind: 'boolean' }, bind: STRING,
      type: { kind: 'string', enum: ['text', 'number', 'password'] }, min: NUMBER_OR_EXPR, max: NUMBER_OR_EXPR, step: NUMBER_OR_EXPR, unit: STRING,
      action: ACTION, disabled: BOOL_OR_EXPR, readOnly: BOOL_OR_EXPR,
    },
    children: 'none',
  },
  Select: {
    category: 'form', description: 'Single-select dropdown.',
    props: { label: STRING_OR_EXPR, value: EXPR, options: { kind: ['array', 'expr'], itemKeys: ['label', 'value'], required: true }, action: ACTION, bind: STRING, placeholder: STRING, disabled: BOOL_OR_EXPR },
    required: ['options'],
    children: 'none',
  },
  Switch: {
    category: 'form', description: 'Boolean toggle.',
    props: { label: STRING_OR_EXPR, value: BOOL_OR_EXPR, action: ACTION, bind: STRING, disabled: BOOL_OR_EXPR },
    children: 'none',
  },
  CheckboxGroup: {
    category: 'form', description: 'Multi-select checkboxes.',
    props: { label: STRING_OR_EXPR, value: EXPR, options: { kind: ['array', 'expr'], itemKeys: ['label', 'value'], required: true }, action: ACTION, bind: STRING, submitOn: { kind: 'string', enum: ['change', 'submit'] }, disabled: BOOL_OR_EXPR },
    required: ['options'],
    children: 'none',
  },
  SchemaForm: {
    category: 'form', description: 'JSON Schema driven form.',
    props: { schema: { kind: ['object', 'expr'], required: true }, title: STRING, description: STRING, initialValues: EXPR, submitLabel: STRING, browseNodeId: STRING, action: ACTION, bind: STRING },
    required: ['schema'],
    children: 'none',
  },
  Button: {
    category: 'form', description: 'Single action button.',
    props: { label: { kind: ['string', 'expr'], required: true }, icon: STRING, variant: { kind: 'string', enum: ['primary', 'secondary', 'danger', 'ghost'] }, action: { kind: 'action', required: true }, confirm: STRING, disabled: BOOL_OR_EXPR, pendingText: STRING },
    required: ['label', 'action'],
    children: 'none',
  },
  ActionBar: {
    category: 'form', description: 'Horizontal action button group.',
    props: { actions: { kind: ['array', 'expr'], itemKeys: ['label', 'icon', 'variant', 'action', 'confirm', 'visible'] } },
    children: 'optional',
  },
  Tabs: {
    category: 'layout', description: 'Tab container; children of inactive tabs are kept alive.',
    props: { tabs: { kind: ['array', 'expr'], itemKeys: ['id', 'label', 'title', 'children'], required: true } },
    required: ['tabs'],
    children: 'none',
  },
  LineChart: {
    category: 'chart', description: 'Line chart.',
    props: { data: { kind: ['array', 'expr'], required: true, budget: 'chart' }, x: { kind: 'string', required: true }, series: SERIES_RULE, yMin: NUMBER_OR_EXPR, yMax: NUMBER_OR_EXPR, height: { kind: 'integer', min: 120, max: 320 }, showDots: BOOL_OR_EXPR, showArea: BOOL_OR_EXPR, format: { kind: 'string', enum: FORMAT_ENUM }, onSelect: ACTION, title: STRING_OR_EXPR },
    required: ['data', 'x'],
    children: 'none',
  },
  BarChart: {
    category: 'chart', description: 'Bar chart.',
    props: { data: { kind: ['array', 'expr'], required: true, budget: 'chart' }, x: { kind: 'string', required: true }, series: SERIES_RULE, layout: { kind: 'string', enum: ['auto', 'vertical', 'horizontal'] }, stacked: BOOL_OR_EXPR, yMax: NUMBER_OR_EXPR, height: { kind: 'integer', min: 120, max: 320 }, format: { kind: 'string', enum: FORMAT_ENUM }, onSelect: ACTION, title: STRING_OR_EXPR },
    required: ['data', 'x'],
    children: 'none',
  },
  DonutChart: {
    category: 'chart', description: 'Donut / pie chart.',
    props: { data: { kind: ['array', 'expr'], required: true, budget: 'chart' }, label: { kind: 'string', required: true }, value: { kind: 'string', required: true }, innerLabel: STRING_OR_EXPR, innerValue: EXPR, size: { kind: 'integer', min: 96, max: 200 }, format: { kind: 'string', enum: FORMAT_ENUM }, onSelect: ACTION, title: STRING_OR_EXPR },
    required: ['data', 'label', 'value'],
    children: 'none',
  },
  Sparkline: {
    category: 'chart', description: 'Inline sparkline.',
    props: { data: { kind: ['array', 'expr'], required: true, budget: 'chart' }, value: STRING, tone: CHART_TONE, width: { kind: 'integer', min: 60, max: 200 }, height: { kind: 'integer', min: 20, max: 60 }, compare: NUMBER_OR_EXPR },
    required: ['data'],
    children: 'none',
  },
  Progress: {
    category: 'chart', description: 'Progress bar.',
    props: { value: { kind: ['number', 'expr'], required: true }, max: NUMBER_OR_EXPR, tone: CHART_TONE, label: STRING_OR_EXPR, showValue: BOOL_OR_EXPR, striped: BOOL_OR_EXPR, segments: { kind: 'array', itemKeys: ['value', 'tone', 'label'] } },
    required: ['value'],
    children: 'none',
  },
  Heatmap: {
    category: 'chart', description: 'Heatmap grid.',
    props: { data: { kind: ['array', 'expr'], required: true, budget: 'chart' }, x: { kind: 'string', required: true }, y: { kind: 'string', required: true }, value: { kind: 'string', required: true }, colorScale: { kind: 'string', enum: ['sequential', 'diverging'] }, cellSize: { kind: 'integer', min: 10, max: 32 }, format: { kind: 'string', enum: FORMAT_ENUM }, onSelect: ACTION, title: STRING_OR_EXPR },
    required: ['data', 'x', 'y', 'value'],
    children: 'none',
  },
  Trend: {
    category: 'chart', description: 'Delta vs baseline.',
    props: { value: { kind: ['number', 'expr'], required: true }, baseline: { kind: ['number', 'expr'], required: true }, tone: { kind: 'string', enum: ['auto', 'accent', 'ok', 'warn', 'err'] }, invert: BOOL_OR_EXPR, decimals: { kind: 'integer', min: 0, max: 6 }, label: STRING_OR_EXPR, showDelta: BOOL_OR_EXPR },
    required: ['value', 'baseline'],
    children: 'none',
  },
})

export const SPEC_COMPONENT_NAMES: readonly string[] = Object.freeze(Object.keys(SPEC_COMPONENTS).sort())
export const isSpecComponentName = (name: string): boolean => Object.hasOwn(SPEC_COMPONENTS, name)

// ---------------------------------------------------------------------------
// 动作指令契约
// ---------------------------------------------------------------------------

export const SPEC_ACTION_TYPES = Object.freeze(['helmx:action', 'helmx:open', 'helmx:send', 'state:set', 'state:reset', 'data:export'] as const)
export type SpecActionType = (typeof SPEC_ACTION_TYPES)[number]
export const SPEC_EXPORT_FORMATS = Object.freeze(['csv', 'json', 'markdown'] as const)
export type SpecExportFormat = (typeof SPEC_EXPORT_FORMATS)[number]
export const SPEC_WHEN_BUSY = Object.freeze(['steer', 'followUp', 'reject'] as const)

const ACTION_SPECS: Readonly<Record<string, { required: readonly string[]; allowed: readonly string[] }>> = Object.freeze({
  'helmx:action': { required: ['actionId'], allowed: ['type', 'pluginId', 'actionId', 'input', 'resultKey'] },
  'helmx:open': { required: ['target'], allowed: ['type', 'target', 'split'] },
  'helmx:send': { required: ['text'], allowed: ['type', 'target', 'text', 'whenBusy'] },
  'state:set': { required: ['key', 'value'], allowed: ['type', 'key', 'value'] },
  'state:reset': { required: [], allowed: ['type', 'key'] },
  'data:export': { required: ['data', 'format'], allowed: ['type', 'data', 'format', 'filename'] },
})

const DANGEROUS_NAVIGATION_SCHEMES = /^(javascript|data|vbscript|file):/i

export const isDangerousNavigationTarget = (target: string): boolean => DANGEROUS_NAVIGATION_SCHEMES.test(target.trim())

// ---------------------------------------------------------------------------
// 诊断
// ---------------------------------------------------------------------------

export type SpecIssueCode =
  | 'spec_not_object'
  | 'spec_too_large'
  | 'missing_component'
  | 'unknown_component'
  | 'invalid_root'
  | 'flat_missing_element'
  | 'flat_circular_reference'
  | 'flat_duplicate_reference'
  | 'depth_exceeded'
  | 'node_limit_exceeded'
  | 'invalid_prop_type'
  | 'invalid_prop_value'
  | 'required_prop_missing'
  | 'unknown_prop'
  | 'list_limit_exceeded'
  | 'table_rows_exceeded'
  | 'table_columns_exceeded'
  | 'chart_points_exceeded'
  | 'chart_series_exceeded'
  | 'heatmap_cells_exceeded'
  | 'string_too_long'
  | 'invalid_action'
  | 'invalid_action_type'
  | 'dangerous_input'
  | 'invalid_bind_key'
  | 'invalid_state_key'
  | 'scope_not_declared'
  | 'invalid_scope'
  | 'schema_form_invalid'
  | 'path_not_found'

export interface SpecIssue {
  /** JSON Path（RFC 6901 风格，`/children/0/props/rows`）。 */
  path: string
  code: SpecIssueCode
  /** 英文机器可读消息（CLI / 日志）。 */
  message: string
  /** 严重级别：`error` 阻断渲染该子树；`warning` 保留渲染但提示。 */
  severity: 'error' | 'warning'
}

export interface SpecValidationResult {
  ok: boolean
  issues: SpecIssue[]
  /** 规范化后的结构统计（供工作台 / validate_spec 输出）。 */
  stats: { nodes: number; depth: number; components: string[] }
  /** 校验通过时可用的规范化根（服务端不渲染，仅返回给调用方确认结构）。 */
  normalized?: SpecNormalizedRoot
}

export interface SpecNormalizedRoot {
  component: string
  props: Record<string, unknown>
  children: SpecNormalizedNode[]
}

export interface SpecNormalizedNode extends SpecNormalizedRoot {}

// ---------------------------------------------------------------------------
// 校验器
// ---------------------------------------------------------------------------

export interface ValidateSpecOptions {
  /** 已声明的动作目录（`pluginId:actionId`），用于诊断 `helmx:action` 引用不存在动作。缺省跳过该检查。 */
  knownActions?: ReadonlySet<string>
  /** 禁止出现的 `helmx:action` 目标（如含 `internal` 可见性），命中即 `dangerous_input`。 */
  forbiddenActions?: ReadonlySet<string>
  /** 跳过资源预算（工作台校验草稿时可用）。 */
  skipLimits?: boolean
  /** 服务端只接受 `spec` 为 JSON 对象；文本长度上限。 */
  maxBytes?: number
}

const asRecord = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null

const escapeSegment = (seg: string | number): string => String(seg).replace(/~/g, '~0').replace(/\//g, '~1')
/** RFC 6901 风格 JSON Path；`/` 作为子路径分隔符只允许出现在 base 中，segment 自身的 `/` 会被转义。 */
const joinPath = (base: string, ...segments: Array<string | number>): string =>
  segments.reduce<string>((acc, seg) => (acc === '' ? `/${escapeSegment(seg)}` : `${acc}/${escapeSegment(seg)}`), base)

const isBindingExpr = (v: unknown): v is string =>
  typeof v === 'string' && /^\s*(\/\$|\{\$[\w$]*[\.\[\}])/.test(v)

const isExprLike = (v: unknown): boolean =>
  typeof v === 'string' && (v.includes('{$') || /^\s*\/\$/.test(v))

class SpecBudget {
  count = 0
  maxDepthSeen = 0
  readonly components = new Set<string>()
  constructor(readonly limits: typeof SPEC_LIMITS, readonly skip: boolean) {}
  claim(path: string, depth: number, issues: SpecIssue[], report: (issue: SpecIssue) => boolean): boolean {
    this.maxDepthSeen = Math.max(this.maxDepthSeen, depth)
    if (!this.skip && depth > this.limits.maxDepth) {
      return report({ path, code: 'depth_exceeded', message: `Spec exceeds the maximum nesting depth (${this.limits.maxDepth})`, severity: 'error' })
    }
    this.count += 1
    if (!this.skip && this.count > this.limits.maxNodes) {
      return report({ path, code: 'node_limit_exceeded', message: `Spec exceeds the maximum node count (${this.limits.maxNodes})`, severity: 'error' })
    }
    return true
  }
}

interface ValidationCtx {
  issues: SpecIssue[]
  budget: SpecBudget
  opts: ValidateSpecOptions
  report(issue: SpecIssue): boolean
}

const makeCtx = (opts: ValidateSpecOptions): ValidationCtx => {
  const issues: SpecIssue[] = []
  return {
    issues,
    budget: new SpecBudget(SPEC_LIMITS, opts.skipLimits === true),
    opts,
    report(issue) {
      issues.push(issue)
      return false
    },
  }
}

const pushWarning = (ctx: ValidationCtx, path: string, code: SpecIssueCode, message: string): void => {
  ctx.issues.push({ path, code, message, severity: 'warning' })
}

/** 校验单个属性值；返回 `true` 表示值合法（或为表达式，运行时再查）。 */
function checkProp(ctx: ValidationCtx, path: string, rule: PropRule | undefined, value: unknown, component: string): boolean {
  if (rule === undefined) {
    if (value !== undefined) pushWarning(ctx, path, 'unknown_prop', `Component ${component} does not declare prop "${path.split('/').pop() ?? ''}"`)
    return true
  }
  // 任何绑定表达式（/{$x} / {$x.y} / 内嵌 {$...}）均放行，运行时求值后再按组件语义处理。
  if (isExprLike(value)) return true
  const kinds = Array.isArray(rule.kind) ? rule.kind : [rule.kind]
  if (kinds.includes('unknown')) return true
  if (value === undefined) return true
  // `expr` 允许任意非字符串字面量（运行时求值结果可为任意类型）；字符串仍按其它 kind 校验，纯表达式已在上方放行。
  if (kinds.includes('expr') && typeof value !== 'string') return true

  const typeOf = (v: unknown): string => (Array.isArray(v) ? 'array' : v === null ? 'null' : typeof v)
  const actual = typeOf(value)
  const ok = kinds.some((k): boolean => {
    if (k === 'number') return actual === 'number' && Number.isFinite(value as number)
    if (k === 'integer') return actual === 'number' && Number.isInteger(value as number)
    if (k === 'string') return actual === 'string'
    if (k === 'boolean') return actual === 'boolean'
    if (k === 'array') return actual === 'array'
    if (k === 'object') return actual === 'object'
    if (k === 'action') return actual === 'object' && typeof (value as Record<string, unknown>)['type'] === 'string'
    return false
  })
  if (!ok) {
    return ctx.report({ path, code: 'invalid_prop_type', message: `Expected ${kinds.filter((k) => k !== 'expr').join('|') || 'any'} but received ${actual}`, severity: 'error' })
  }
  if (rule.enum && actual === 'string' && !rule.enum.includes(value as string)) {
    return ctx.report({ path, code: 'invalid_prop_value', message: `Value "${value}" is not one of ${rule.enum.join('|')}`, severity: 'error' })
  }
  if (actual === 'number') {
    const n = value as number
    if (rule.min !== undefined && n < rule.min) return ctx.report({ path, code: 'invalid_prop_value', message: `Value ${n} is below minimum ${rule.min}`, severity: 'error' })
    if (rule.max !== undefined && n > rule.max) return ctx.report({ path, code: 'invalid_prop_value', message: `Value ${n} is above maximum ${rule.max}`, severity: 'error' })
  }
  if (actual === 'array' && !ctx.budget.skip) {
    const arr = value as unknown[]
    if (rule.budget === undefined && arr.length > SPEC_LIMITS.maxListItems) {
      return ctx.report({ path, code: 'list_limit_exceeded', message: `Array has ${arr.length} items (max ${SPEC_LIMITS.maxListItems})`, severity: 'error' })
    }
    if (rule.itemKeys && arr.length > 0) {
      const sample = asRecord(arr[0])
      if (sample) {
        for (const key of Object.keys(sample)) {
          if (!rule.itemKeys.includes(key)) pushWarning(ctx, joinPath(path, 0, key), 'unknown_prop', `Item key "${key}" is not part of the ${component} contract`)
        }
      }
    }
  }
  if (actual === 'string' && !ctx.budget.skip) {
    const len = (value as string).length
    const limit = rule.budget === 'markdown' ? SPEC_LIMITS.maxMarkdownChars : SPEC_LIMITS.maxStringChars
    if (len > limit) return ctx.report({ path, code: 'string_too_long', message: `String length ${len} exceeds ${limit}`, severity: 'error' })
  }
  return true
}

function checkAction(ctx: ValidationCtx, path: string, raw: unknown, report: (issue: SpecIssue) => boolean): boolean {
  if (raw === undefined || raw === null) return true
  const action = asRecord(raw)
  if (!action) return report({ path, code: 'invalid_action', message: 'Action must be an object', severity: 'error' })
  const type = action['type']
  if (typeof type !== 'string') return report({ path: joinPath(path, 'type'), code: 'invalid_action_type', message: 'Action is missing a string "type"', severity: 'error' })
  const spec = Object.hasOwn(ACTION_SPECS, type) ? ACTION_SPECS[type] : undefined
  if (!spec) return report({ path: joinPath(path, 'type'), code: 'invalid_action_type', message: `Unknown action type "${type}" (expected ${SPEC_ACTION_TYPES.join('|')})`, severity: 'error' })
  let ok = true
  for (const key of spec.required) {
    if (action[key] === undefined || action[key] === null || action[key] === '') {
      ok = report({ path: joinPath(path, key), code: 'invalid_action', message: `${type} requires "${key}"`, severity: 'error' }) && ok
    }
  }
  for (const key of Object.keys(action)) {
    if (!spec.allowed.includes(key)) pushWarning(ctx, joinPath(path, key), 'unknown_prop', `"${key}" is not a recognized field of ${type}`)
  }
  if (type === 'state:set') {
    const key = action['key']
    if (!isValidBindKey(key)) ok = report({ path: joinPath(path, 'key'), code: 'invalid_state_key', message: `state:key "${String(key)}" must match ${BIND_KEY_PATTERN.source}`, severity: 'error' }) && ok
  }
  if (type === 'state:reset' && action['key'] !== undefined && !isValidBindKey(action['key'])) {
    ok = report({ path: joinPath(path, 'key'), code: 'invalid_state_key', message: `state:reset key "${String(action['key'])}" must match ${BIND_KEY_PATTERN.source}`, severity: 'error' }) && ok
  }
  if (type === 'helmx:action') {
    const pluginId = typeof action['pluginId'] === 'string' ? action['pluginId'] : undefined
    const actionId = action['actionId']
    if (pluginId && typeof actionId === 'string') {
      const qualified = `${pluginId}:${actionId}`
      if (ctx.opts.forbiddenActions?.has(qualified)) {
        ok = report({ path: joinPath(path, 'actionId'), code: 'dangerous_input', message: `Action "${qualified}" cannot be invoked from a card`, severity: 'error' }) && ok
      } else if (ctx.opts.knownActions && !ctx.opts.knownActions.has(qualified)) {
        pushWarning(ctx, joinPath(path, 'actionId'), 'path_not_found', `Action "${qualified}" is not registered in the current runtime`)
      }
    } else if (pluginId === undefined && ctx.opts.knownActions) {
      pushWarning(ctx, joinPath(path, 'pluginId'), 'path_not_found', 'helmx:action without pluginId relies on the chat host default; chat cards should pass pluginId explicitly')
    }
    const resultKey = action['resultKey']
    if (resultKey !== undefined && !isValidBindKey(resultKey)) {
      ok = report({ path: joinPath(path, 'resultKey'), code: 'invalid_state_key', message: `resultKey "${String(resultKey)}" must match ${BIND_KEY_PATTERN.source}`, severity: 'error' }) && ok
    }
  }
  if (type === 'helmx:open') {
    const target = action['target']
    if (typeof target === 'string' && !isBindingExpr(target) && isDangerousNavigationTarget(target)) {
      ok = report({ path: joinPath(path, 'target'), code: 'dangerous_input', message: `Navigation target scheme is not allowed: ${target}`, severity: 'error' }) && ok
    }
  }
  if (type === 'helmx:send') {
    const whenBusy = action['whenBusy']
    if (whenBusy !== undefined && !(SPEC_WHEN_BUSY as readonly string[]).includes(whenBusy as string)) {
      ok = report({ path: joinPath(path, 'whenBusy'), code: 'invalid_action', message: `whenBusy "${String(whenBusy)}" must be one of ${SPEC_WHEN_BUSY.join('|')}`, severity: 'error' }) && ok
    }
  }
  if (type === 'data:export') {
    const format = action['format']
    if (format !== undefined && !(SPEC_EXPORT_FORMATS as readonly unknown[]).includes(format)) {
      ok = report({ path: joinPath(path, 'format'), code: 'invalid_action', message: `format "${String(format)}" must be one of ${SPEC_EXPORT_FORMATS.join('|')}`, severity: 'error' }) && ok
    }
  }
  return ok
}

/** 承载动作（单个指令或 `[{label, action}]` 列表）的属性名；这些属性走 `checkActionList` 而非普通值校验。 */
const ACTION_LIST_PROPS: ReadonlySet<string> = new Set(['action', 'actions', 'onSelect', 'rowActions', 'batchActions'])

/** `rowActions` / `batchActions` / `actions` 是动作对象数组，逐项校验。 */
function checkActionList(ctx: ValidationCtx, path: string, raw: unknown): boolean {
  if (!Array.isArray(raw)) return checkAction(ctx, path, raw, (issue) => { ctx.issues.push(issue); return false })
  let ok = true
  raw.forEach((item, i) => {
    const rec = asRecord(item)
    if (!rec) {
      ok = ctx.report({ path: joinPath(path, i), code: 'invalid_action', message: 'Action list item must be an object', severity: 'error' }) && ok
      return
    }
    if (rec['action'] === undefined) {
      ok = ctx.report({ path: joinPath(path, i, 'action'), code: 'invalid_action', message: 'Action list item requires "action"', severity: 'error' }) && ok
      return
    }
    const itemOk = checkAction(ctx, joinPath(path, i, 'action'), rec['action'], (issue) => { ctx.issues.push(issue); return false })
    if (!itemOk) ok = false
    if (rec['label'] === undefined && rec['visible'] !== false) pushWarning(ctx, joinPath(path, i, 'label'), 'unknown_prop', 'Action list item has no label')
  })
  return ok
}

function checkNode(ctx: ValidationCtx, node: Record<string, unknown>, path: string, depth: number, parentComponent: string | undefined): SpecNormalizedNode | null {
  const component = typeof node['component'] === 'string' ? node['component'] : typeof node['type'] === 'string' ? node['type'] : ''
  const contract = Object.hasOwn(SPEC_COMPONENTS, component) ? SPEC_COMPONENTS[component] : undefined
  if (!contract) {
    ctx.report({ path: joinPath(path, 'component'), code: 'unknown_component', message: `Unregistered component: ${component || '(empty)'}`, severity: 'error' })
    return null
  }
  if (!ctx.budget.claim(path, depth, ctx.issues, ctx.report)) return null
  ctx.budget.components.add(component)

  const props: Record<string, unknown> = {}
  let ok = true
  for (const [key, value] of Object.entries(node)) {
    if (key === 'component' || key === 'type' || key === 'children') continue
    const propPath = joinPath(path, key)
    const rule: PropRule | undefined = Object.hasOwn(contract.props, key)
      ? contract.props[key]
      : Object.hasOwn(COMMON_PROPS, key) ? COMMON_PROPS[key] : undefined
    const valueOk = ACTION_LIST_PROPS.has(key)
      ? checkActionList(ctx, propPath, value)
      : checkProp(ctx, propPath, rule, value, component)
    if (!valueOk) ok = false
    if (value !== undefined && !FORBIDDEN_KEYS.has(key)) props[key] = value
  }
  for (const requiredKey of contract.required ?? []) {
    if (props[requiredKey] === undefined) {
      ok = ctx.report({ path: joinPath(path, requiredKey), code: 'required_prop_missing', message: `Component ${component} requires "${requiredKey}"`, severity: 'error' }) && ok
    }
  }
  if (contract.children === 'none' && node['children'] !== undefined) {
    pushWarning(ctx, joinPath(path, 'children'), 'unknown_prop', `Component ${component} does not render children`)
  }

  // 组件专属预算：表格 / 图表
  if (!ctx.budget.skip && component === 'Table') {
    const rows = props['rows']
    if (Array.isArray(rows)) {
      if (rows.length > SPEC_LIMITS.maxTableRows) {
        ok = ctx.report({ path: joinPath(path, 'rows'), code: 'table_rows_exceeded', message: `Table has ${rows.length} rows (max ${SPEC_LIMITS.maxTableRows}); excess rows are truncated`, severity: 'warning' }) && ok
      }
      const columns = Array.isArray(props['columns']) ? (props['columns'] as unknown[]).length : rows.length > 0 && asRecord(rows[0]) ? Object.keys(asRecord(rows[0])!).length : 0
      const extra = (Array.isArray(props['rowActions']) && (props['rowActions'] as unknown[]).length > 0 ? 1 : 0)
        + (props['selectable'] === true ? 1 : 0) + (props['expandable'] !== undefined && props['expandable'] !== false ? 1 : 0)
      if (columns + extra > SPEC_LIMITS.maxTableColumns) {
        ok = ctx.report({ path: joinPath(path, 'columns'), code: 'table_columns_exceeded', message: `Table has ${columns + extra} columns (max ${SPEC_LIMITS.maxTableColumns})`, severity: 'error' }) && ok
      }
    }
  }
  const chartKind = component === 'LineChart' || component === 'BarChart' || component === 'DonutChart' || component === 'Heatmap' || component === 'Sparkline'
  if (!ctx.budget.skip && chartKind) {
    const data = props['data']
    if (Array.isArray(data) && data.length > SPEC_LIMITS.maxChartPoints) {
      ok = ctx.report({ path: joinPath(path, 'data'), code: 'chart_points_exceeded', message: `${component} has ${data.length} points (max ${SPEC_LIMITS.maxChartPoints}); excess points are truncated`, severity: 'warning' }) && ok
    }
    if (Array.isArray(props['series']) && (props['series'] as unknown[]).length > SPEC_LIMITS.maxChartSeries) {
      ok = ctx.report({ path: joinPath(path, 'series'), code: 'chart_series_exceeded', message: `${component} has ${(props['series'] as unknown[]).length} series (max ${SPEC_LIMITS.maxChartSeries})`, severity: 'error' }) && ok
    }
    if (component === 'Heatmap' && Array.isArray(data) && data.length > SPEC_LIMITS.maxHeatmapCells) {
      ok = ctx.report({ path: joinPath(path, 'data'), code: 'heatmap_cells_exceeded', message: `Heatmap has ${data.length} cells (max ${SPEC_LIMITS.maxHeatmapCells})`, severity: 'error' }) && ok
    }
  }

  // bind 作用域诊断
  if (typeof props['bind'] === 'string' && !isValidBindKey(props['bind'])) {
    ok = ctx.report({ path: joinPath(path, 'bind'), code: 'invalid_bind_key', message: `bind "${props['bind']}" must match ${BIND_KEY_PATTERN.source}`, severity: 'error' }) && ok
  }

  // SchemaForm 字段预算（标准 JSON Schema properties 数量）
  if (!ctx.budget.skip && component === 'SchemaForm' && asRecord(props['schema'])) {
    const properties = asRecord(asRecord(props['schema'])!['properties'])
    const fieldCount = properties ? Object.keys(properties).length : 0
    if (fieldCount > SPEC_LIMITS.maxSchemaFields) {
      ok = ctx.report({ path: joinPath(path, 'schema', 'properties'), code: 'list_limit_exceeded', message: `SchemaForm declares ${fieldCount} fields (max ${SPEC_LIMITS.maxSchemaFields})`, severity: 'error' }) && ok
    }
  }

  const children: SpecNormalizedNode[] = []
  if (contract.children !== 'none' && Array.isArray(node['children'])) {
    node['children'].forEach((child, i) => {
      const childPath = joinPath(path, 'children', i)
      if (typeof child === 'string') {
        if (ctx.budget.claim(childPath, depth + 1, ctx.issues, ctx.report)) children.push({ component: 'Text', props: { variant: 'body', text: child }, children: [] })
        return
      }
      const childRec = asRecord(child)
      if (!childRec) {
        ctx.report({ path: childPath, code: 'invalid_root', message: 'Child must be an object or a string', severity: 'error' })
        return
      }
      const built = checkNode(ctx, childRec, childPath, depth + 1, component)
      if (built) children.push(built)
      else if (ok) ok = false
    })
  }
  // Table 展开子树计入统一预算（expandable.render 为 Spec 节点数组时；{key,label} 字段列表不计）。
  if (component === 'Table' && !ctx.budget.skip) {
    const expand = asRecord(props['expandable'])
    const render = expand?.['render']
    if (Array.isArray(render) && render.length > 0 && asRecord(render[0]) && typeof asRecord(render[0])!['component'] === 'string') {
      render.forEach((child, j) => {
        const childRec = asRecord(child)
        if (childRec) {
          if (checkNode(ctx, childRec, joinPath(path, 'expandable', 'render', j), depth + 2, component) === null) ok = false
        }
      })
    }
    if (Array.isArray(props['batchActions']) && (props['batchActions'] as unknown[]).length > SPEC_LIMITS.maxBatchActions) {
      ok = ctx.report({ path: joinPath(path, 'batchActions'), code: 'list_limit_exceeded', message: `batchActions has ${(props['batchActions'] as unknown[]).length} items (max ${SPEC_LIMITS.maxBatchActions})`, severity: 'error' }) && ok
    }
  }

  // Tabs 子树计入统一预算（tabs[].children 与树状 children 同一 maxNodes / maxDepth 预算）。
  if (component === 'Tabs' && Array.isArray(props['tabs'])) {
    (props['tabs'] as unknown[]).forEach((tab, i) => {
      const tabChildren = asRecord(tab)?.['children']
      if (!Array.isArray(tabChildren)) return
      tabChildren.forEach((child, j) => {
        if (typeof child === 'string') {
          ctx.budget.claim(joinPath(path, 'tabs', i, 'children', j), depth + 2, ctx.issues, ctx.report)
          return
        }
        const childRec = asRecord(child)
        if (childRec) {
          const built = checkNode(ctx, childRec, joinPath(path, 'tabs', i, 'children', j), depth + 2, component)
          if (built === null) ok = false
        } else {
          ctx.report({ path: joinPath(path, 'tabs', i, 'children', j), code: 'invalid_root', message: 'Tab child must be an object or a string', severity: 'error' })
        }
      })
    })
  }
  void parentComponent
  if (!ok) return null
  return { component, props, children }
}

/** 根 `refresh` 契约：`{ type:'helmx:action', pluginId?, actionId, input?, resultKey }`，禁止 helmx:send / 动作数组 / 缺 resultKey。 */
function checkRootRefresh(ctx: ValidationCtx, raw: unknown): void {
  const report = (path: string, message: string): void => { ctx.issues.push({ path, code: 'invalid_action', message, severity: 'error' }) }
  if (Array.isArray(raw)) { report('/refresh', 'refresh must be a single helmx:action object with resultKey (action arrays are not allowed)'); return }
  const rec = asRecord(raw)
  if (!rec) { report('/refresh', 'refresh must be a helmx:action object with resultKey'); return }
  if (rec['type'] !== 'helmx:action') { report('/refresh/type', 'refresh must be type "helmx:action" (helmx:send is not allowed)'); return }
  if (typeof rec['actionId'] !== 'string' || rec['actionId'] === '') { report('/refresh/actionId', 'refresh requires actionId'); return }
  if (!isValidBindKey(rec['resultKey'])) { report('/refresh/resultKey', `refresh requires resultKey matching ${BIND_KEY_PATTERN.source}`); return }
  if (!checkAction(ctx, '/refresh', rec, (issue) => { ctx.issues.push(issue); return false })) return
}

/**
 * 诊断表达式引用的作用域根是否可用：`$data` / `$state` 需要卡片根声明 `data` / `state`（或运行时注入），`$result` 需要至少一个 `resultKey`。
 * `$row/$value/$form/$category/$series/$item` 由组件运行时注入，不在此诊断；未知 `$xxx` 根提示 `scope_not_declared`。
 */
function checkScopeReferences(ctx: ValidationCtx, root: Record<string, unknown>, declared: ReadonlySet<string>): void {
  const CARD_ROOT_SCOPES: ReadonlySet<string> = new Set(['$data', '$state', '$result'])
  const walk = (value: unknown, path: string): void => {
    if (typeof value === 'string') {
      const m = /^\s*(?:\/\$|\{\$)([A-Za-z_][\w$]*)/.exec(value)
      if (!m?.[1]) return
      const scope = `$${m[1]}`
      if (!SCOPE_ROOT_SET.has(scope)) {
        pushWarning(ctx, path, 'scope_not_declared', `Scope "${scope}" is not a known scope root (expected ${SPEC_SCOPE_ROOTS.join('|')})`)
      } else if (CARD_ROOT_SCOPES.has(scope) && !declared.has(scope)) {
        pushWarning(ctx, path, 'scope_not_declared', `Scope "${scope}" is referenced but the card declares no "${scope.slice(1)}" source`)
      }
      return
    }
    if (Array.isArray(value)) { value.forEach((v, i) => walk(v, joinPath(path, i))); return }
    const rec = asRecord(value)
    if (rec) for (const [k, v] of Object.entries(rec)) walk(v, joinPath(path, k))
  }
  for (const [k, v] of Object.entries(root)) if (k !== 'data' && k !== 'state' && k !== 'elements') walk(v, `/${k}`)
}

/**
 * 校验 JSON Render Spec（树状简写 / 扁平形态）。返回诊断列表与统计；`ok === true` 当且仅当无 `error` 级 issue。
 *
 * 局部降级：`children` 中单个非法节点只产生该节点的 `error` issue，兄弟节点继续校验并保留。
 */
export function validateSpec(spec: unknown, options: ValidateSpecOptions = {}): SpecValidationResult {
  const ctx = makeCtx(options)
  const maxBytes = options.maxBytes ?? SPEC_LIMITS.maxSpecBytes
  if (!ctx.budget.skip) {
    let bytes = -1
    try { bytes = JSON.stringify(spec)?.length ?? -1 } catch { bytes = -1 }
    if (bytes > maxBytes) {
      ctx.report({ path: '', code: 'spec_too_large', message: `Spec is ${bytes} bytes (max ${maxBytes})`, severity: 'error' })
      return { ok: false, issues: ctx.issues, stats: { nodes: 0, depth: 0, components: [] } }
    }
  }
  const record = asRecord(spec)
  if (!record) {
    ctx.report({ path: '', code: 'spec_not_object', message: 'Spec must be a JSON object', severity: 'error' })
    return { ok: false, issues: ctx.issues, stats: { nodes: 0, depth: 0, components: [] } }
  }

  const declared = new Set<string>()
  if (asRecord(record['data'])) declared.add('$data')
  if (asRecord(record['state'])) declared.add('$state')
  // 根 `result` 为 `$result` 初始快照：键必须是安全顶层名，且与运行时写入的 resultKey 命名空间一致。
  const rootResult = asRecord(record['result'])
  if (rootResult) {
    declared.add('$result')
    for (const key of Object.keys(rootResult)) {
      if (!isValidBindKey(key)) ctx.report({ path: joinPath('/result', key), code: 'invalid_state_key', message: `result key "${key}" must match ${BIND_KEY_PATTERN.source}`, severity: 'error' })
    }
  }
  // resultKey 声明 $result 作用域（先于作用域诊断，避免误报）。
  if (collectResultKeys(spec).length > 0) declared.add('$result')
  // 根 `refresh`：严格单条 helmx:action + resultKey（#38），否则 error。
  if (record['refresh'] !== undefined) checkRootRefresh(ctx, record['refresh'])

  let normalized: SpecNormalizedNode | null = null
  if (isFlatSpec(spec)) {
    const rootId = record['root'] as string
    const elements = asRecord(record['elements'])!
    if (Object.keys(elements).length > SPEC_LIMITS.maxFlatElements && !ctx.budget.skip) {
      ctx.report({ path: '/elements', code: 'node_limit_exceeded', message: `Flat spec declares ${Object.keys(elements).length} elements (max ${SPEC_LIMITS.maxFlatElements})`, severity: 'error' })
    }
    if (!Object.prototype.hasOwnProperty.call(elements, rootId)) {
      ctx.report({ path: '/root', code: 'flat_missing_element', message: `Flat spec root element "${rootId}" is missing or invalid`, severity: 'error' })
    } else {
      const visiting = new Set<string>()
      const visited = new Set<string>()
      const build = (id: string, path: string, depth: number): SpecNormalizedNode | null => {
        if (visited.has(id)) {
          ctx.report({ path, code: 'flat_duplicate_reference', message: `Element ${id} is referenced more than once`, severity: 'error' })
          return null
        }
        if (visiting.has(id)) {
          ctx.report({ path, code: 'flat_circular_reference', message: `Element ${id} has a circular reference`, severity: 'error' })
          return null
        }
        if (FORBIDDEN_KEYS.has(id) || id in Object.prototype) {
          ctx.report({ path, code: 'dangerous_input', message: `Element id "${id}" is forbidden (prototype-chain key)`, severity: 'error' })
          return null
        }
        const elem = Object.prototype.hasOwnProperty.call(elements, id) ? asRecord(elements[id]) : null
        if (!elem) {
          ctx.report({ path, code: 'flat_missing_element', message: `Element ${id} is missing or invalid`, severity: 'error' })
          return null
        }
        visiting.add(id)
        const node: Record<string, unknown> = { ...(asRecord(elem['props']) ?? {}), component: elem['component'] ?? elem['type'] }
        const childIds = Array.isArray(elem['children']) ? elem['children'] : elem['children'] !== undefined ? [elem['children']] : []
        const built = checkNode(ctx, node, path, depth, undefined)
        if (built && childIds.length > 0) {
          built.children = []
          childIds.forEach((childId, i) => {
            if (typeof childId !== 'string') return
            const child = build(childId, joinPath(path, 'children', i), depth + 1)
            if (child) built.children.push(child)
          })
        }
        visiting.delete(id)
        visited.add(id)
        return built
      }
      normalized = build(rootId, '', 1)
      checkScopeReferences(ctx, { ...record, elements: undefined }, declared)
    }
  } else {
    const component = typeof record['component'] === 'string' ? record['component'] : typeof record['type'] === 'string' ? record['type'] : ''
    if (!component) {
      ctx.report({ path: '', code: 'missing_component', message: 'Spec is missing the component/type field (neither the tree shorthand nor the flat form)', severity: 'error' })
    } else {
      // 根上 data/state/result 是作用域源（运行时注入 $data/$state/$result），refresh 是刷新声明；均不作为组件属性，
      // 但组件契约显式声明的同名属性（如图表 data）保留。
      const rootContract = Object.hasOwn(SPEC_COMPONENTS, component) ? SPEC_COMPONENTS[component] : undefined
      const node: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(record)) {
        const rootOnlyKey = (k === 'data' || k === 'state' || k === 'result' || k === 'refresh')
        if (rootOnlyKey && !(rootContract && Object.hasOwn(rootContract.props, k))) continue
        node[k] = v
      }
      normalized = checkNode(ctx, node, '', 1, undefined)
      checkScopeReferences(ctx, record, declared)
    }
  }

  const errors = ctx.issues.filter((i) => i.severity === 'error')
  return {
    ok: errors.length === 0,
    issues: ctx.issues,
    stats: { nodes: ctx.budget.count, depth: ctx.budget.maxDepthSeen, components: [...ctx.budget.components].sort() },
    ...(normalized && errors.length === 0 ? { normalized } : {}),
  }
}

/** 扁平形态判定（与客户端 `isFlatSpec` 同源）。 */
export function isFlatSpec(spec: unknown): boolean {
  const rec = asRecord(spec)
  return rec !== null && typeof rec['root'] === 'string' && rec['root'] !== '' && asRecord(rec['elements']) !== null
}

// ---------------------------------------------------------------------------
// 文本预算：服务端 validate_spec 输入上限（原始 JSON 文本）
// ---------------------------------------------------------------------------

export const VALIDATE_SPEC_MAX_INPUT_BYTES = SPEC_LIMITS.maxSpecBytes

/** 统计 Spec 中声明的 `resultKey` 集合（工作台 / 运行时初始快照衔接用）。 */
export function collectResultKeys(spec: unknown): string[] {
  const keys = new Set<string>()
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) { value.forEach(walk); return }
    if (!asRecord(value)) return
    const rec = value as Record<string, unknown>
    if (rec['type'] === 'helmx:action' && typeof rec['resultKey'] === 'string' && isValidBindKey(rec['resultKey'])) keys.add(rec['resultKey'])
    for (const v of Object.values(rec)) walk(v)
  }
  walk(spec)
  return [...keys].sort()
}
