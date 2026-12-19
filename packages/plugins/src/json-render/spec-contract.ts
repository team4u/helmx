/**
 * builtin:json-render 同源 Spec 契约（纯 TS、零 React、零 `@helmx/ui`，服务端 `validate_spec` 与客户端 `spec-normalize.ts` 共用）。
 *
 * 单一真源：组件注册表（名称 + Props 契约）与动作指令契约在本文件；格式化/表达式/作用域/状态键/导出枚举与
 * 数据预算来自同目录 `data-contract.ts`（@data 维护，零依赖），此处仅再导出，绝不复制。
 * 诊断按 JSON Path 定位，无效子树显式降级而保留有效兄弟节点（见 `validateSpec` 的 `issues`）。
 */
import {
  EXPORT_FORMATS,
  MAX_AGGREGATE_ROWS,
  MAX_EXPORT_BYTES,
  MAX_EXPORT_CELL_LENGTH,
  MAX_EXPORT_CELLS,
  MAX_EXPR_DEPTH,
  MAX_EXPR_NODES,
  SCOPE_ROOTS,
  SPEC_VALUE_FORMATS,
  STATE_KEY_RE,
  isAggregateOp,
  isArithOp,
  isCompareOp,
  isExportFormat,
  isSafeStateKey,
  isScopeRoot,
} from './data-contract.js'

export {
  AGGREGATE_OPS, ARITH_OPS, COMPARE_OPS, EXPORT_FORMATS, SCOPE_ROOTS, SPEC_VALUE_FORMATS, STATE_KEY_RE,
  isAggregateOp, isArithOp, isCompareOp, isExportFormat, isSafeStateKey, isScopeRoot, isSpecValueFormat,
} from './data-contract.js'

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
  maxSchemaDepth: 6,
  /** 表格批量动作上限（与 client/table-model.ts MAX_BATCH_ACTIONS 同值）。 */
  maxBatchActions: 8,
  /** 表格行展开字段列表上限（与 table-model.ts MAX_EXPAND_FIELDS 同值）。 */
  maxExpandFields: 24,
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
  /** 以下为 @data 真源（data-contract.ts）预算的只读镜像，validate_spec 输出统一暴露。 */
  maxExprDepth: MAX_EXPR_DEPTH,
  maxExprNodes: MAX_EXPR_NODES,
  maxAggregateRows: MAX_AGGREGATE_ROWS,
  maxExportCells: MAX_EXPORT_CELLS,
  maxExportCellLength: MAX_EXPORT_CELL_LENGTH,
  maxExportBytes: MAX_EXPORT_BYTES,
} as const)

// ---------------------------------------------------------------------------
// 作用域、bind 键与安全名（真源 data-contract.ts；此处仅别名与再导出）
// ---------------------------------------------------------------------------

/** 求值作用域根名（真源 `SCOPE_ROOTS`；evaluator 读取、validator 诊断“绑定作用域未声明”）。 */
export const SPEC_SCOPE_ROOTS = SCOPE_ROOTS
export type SpecScopeRoot = (typeof SCOPE_ROOTS)[number]

/** 卡片根可声明的作用域对象：`data` → `$data`（不可变初始快照）、`state` → `$state`（初始状态）、`result` → `$result`（初始结果快照，须安全顶层键）。 */
export const SPEC_ROOT_SCOPE_KEYS = Object.freeze(['data', 'state', 'result'] as const)
/** 根级刷新声明：必须是单条 `helmx:action` 且带 `resultKey`（#38 收敛：禁止 helmx:send 与动作数组）。 */
export const SPEC_ROOT_REFRESH_KEYS = Object.freeze(['refresh'] as const)

/** `bind` 安全顶层状态名（真源 `STATE_KEY_RE`）：字母/下划线开头，禁止原型链键。 */
export const BIND_KEY_PATTERN = STATE_KEY_RE
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype'])

export const SAFE_STATE_KEY_PATTERN = STATE_KEY_RE
export const isValidBindKey = isSafeStateKey

// ---------------------------------------------------------------------------
// 组件注册表（名称单一真源；Props 契约驱动校验与文档）
// ---------------------------------------------------------------------------

/** 属性值类型（用于校验；`expr` 表示可为绑定表达式字符串，求值后需匹配 `valueType`）。 */
export type PropKind =
  | 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'object' | 'action' | 'children' | 'unknown' | 'expr'
  /** @data `evaluateCondition` 条件对象：boolean | 路径/表达式字符串 | {op,left,right,not} | {and|or|not}。 */
  | 'condition'
  /** @data `evaluateComputedValue` 计算对象：{$ref} | {value,default} | {op,args} | {data,op,field,where,empty} | {data,where,select,limit}。 */
  | 'computed'

export interface ArrayLimitRule {
  max: number
  code: SpecIssueCode
  severity: 'error' | 'warning'
  unit: string
  truncated?: boolean
}

export interface PropRule {
  /** 允许的属性值形状；`'expr'` 表示任意绑定表达式字符串均放行（运行时求值）。 */
  kind: PropKind | readonly PropKind[]
  /** 字符串/数组/对象枚举值（字符串枚举）。 */
  enum?: readonly string[]
  /** 数值范围（number/integer）；`exclusiveMin` 用于必须严格大于某值的属性（如 step > 0）。 */
  min?: number
  max?: number
  exclusiveMin?: number
  /** 表达式求值后期望的 JS 类型（诊断“表达式结果类型不符”在运行时进行，此处仅文档化）。 */
  required?: boolean
  /** 数组元素形状（object 时列出允许的子键）。 */
  itemKeys?: readonly string[]
  /** 数组元素必填的非空字符串字段（如 `expandable.fields[].key` / `data:export.columns[].key`）。 */
  itemRequired?: readonly string[]
  /** 数组元素是否也接受纯字符串简写（如 `data:export.columns` 支持 `'name' | { key, ... }`）。 */
  itemStringAllowed?: boolean
  /** 数组元素子字段规则（对数组中每一项对象校验字段类型与 computed 形状）。 */
  itemProps?: Readonly<Record<string, PropRule>>
  /** 对象属性子字段规则（递归复用 checkProp，如 `Table.expandable`）。 */
  nestedProps?: Readonly<Record<string, PropRule>>
  /** 数组专属预算规则（按声明顺序校验；存在时跳过通用 maxListItems）。 */
  arrayLimits?: readonly ArrayLimitRule[]
  /** 用 SchemaForm 专用的字段树预算校验此属性。 */
  schemaFields?: boolean
  /** 动作属性仅允许本地状态指令（`state:set` / `state:reset`）；否则 warning。 */
  localActionOnly?: boolean
  /** 数组元素为嵌套 Spec 子树，统一计入 SpecBudget；`displayOnly` 同时拒绝子树内动作属性。 */
  childSubtree?: 'any' | 'displayOnly'
  /** 字符串或无专属数组规则时的预算分类（如 markdown 文本长度）。 */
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
export const COMMON_PROPS: Readonly<Record<string, PropRule>> = Object.freeze({
  visible: { kind: 'condition' },
  density: { kind: 'string', enum: ['compact', 'comfortable'] },
})

const STRING: PropRule = { kind: 'string' }
const EXPR: PropRule = { kind: 'expr' }
const STRING_OR_EXPR: PropRule = { kind: ['string', 'expr'] }
const STRING_OR_COMPUTED: PropRule = { kind: ['string', 'expr', 'computed'] }
const SCALAR_OR_COMPUTED: PropRule = { kind: ['string', 'number', 'boolean', 'expr', 'computed'] }
const NUMBER_OR_EXPR: PropRule = { kind: ['number', 'expr'] }
const NUMBER_OR_COMPUTED: PropRule = { kind: ['number', 'expr', 'computed'] }
const BOOL_OR_EXPR: PropRule = { kind: ['boolean', 'expr'] }
const ACTION: PropRule = { kind: 'action' }
const LOCAL_ACTION: PropRule = { kind: 'action', localActionOnly: true }
const TONE_RULE: PropRule = { kind: 'string', enum: ['neutral', 'accent', 'ok', 'warn', 'err'] }
/** 格式化闭集（真源 `SPEC_VALUE_FORMATS`，@data 维护）。 */
export const SPEC_FORMATS = SPEC_VALUE_FORMATS
const FORMAT_ENUM: readonly string[] = SPEC_FORMATS
const CHART_TONE: PropRule = { kind: 'string', enum: ['accent', 'ok', 'warn', 'err'] }
const CHART_POINTS_LIMIT: ArrayLimitRule = {
  max: SPEC_LIMITS.maxChartPoints, code: 'chart_points_exceeded', severity: 'warning', unit: 'points', truncated: true,
}
const CHART_DATA_RULE: PropRule = {
  kind: ['array', 'expr', 'computed'], required: true, budget: 'chart', arrayLimits: [CHART_POINTS_LIMIT],
}
const SERIES_RULE: PropRule = {
  kind: 'array', itemKeys: ['field', 'label', 'tone'], budget: 'chart',
  arrayLimits: [{ max: SPEC_LIMITS.maxChartSeries, code: 'chart_series_exceeded', severity: 'error', unit: 'series' }],
}
const EXPORT_COLUMNS_RULE: PropRule = {
  kind: ['array', 'expr'],
  itemStringAllowed: true,
  itemKeys: ['key', 'label', 'format', 'decimals'],
  itemRequired: ['key'],
  itemProps: {
    key: STRING,
    label: STRING,
    format: { kind: 'string', enum: FORMAT_ENUM },
    decimals: { kind: 'integer', min: 0, max: 6 },
  },
}

export const SPEC_COMPONENTS: Readonly<Record<string, ComponentContract>> = Object.freeze({
  Stack: {
    category: 'layout', description: 'Vertical/horizontal layout container.',
    props: { direction: { kind: 'string', enum: ['vertical', 'horizontal'] }, gap: NUMBER_OR_EXPR, wrap: BOOL_OR_EXPR, align: { kind: 'string', enum: ['start', 'center', 'end', 'stretch'] }, justify: { kind: 'string', enum: ['start', 'center', 'end', 'between'] } },
    children: 'optional',
  },
  Card: {
    category: 'layout', description: 'Titled card container.',
    props: { title: STRING_OR_COMPUTED, subtitle: STRING_OR_COMPUTED },
    children: 'optional',
  },
  Text: {
    category: 'display', description: 'Plain text block.',
    props: { text: { kind: ['string', 'number', 'boolean', 'expr', 'computed'], required: true }, variant: { kind: 'string', enum: ['body', 'title', 'muted', 'mono'] }, lineClamp: { kind: 'integer', min: 1, max: 20 } },
    required: ['text'],
    children: 'none',
  },
  Badge: {
    category: 'display', description: 'Status badge.',
    props: { text: { kind: ['string', 'number', 'boolean', 'expr', 'computed'], required: true }, tone: TONE_RULE, icon: STRING },
    required: ['text'],
    children: 'none',
  },
  Markdown: {
    category: 'display', description: 'Markdown body.',
    props: { text: { kind: ['string', 'expr', 'computed'], required: true, budget: 'markdown' } },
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
    props: {
      label: STRING_OR_COMPUTED, value: { kind: ['string', 'number', 'boolean', 'expr', 'computed'], required: true }, hint: STRING_OR_COMPUTED, tone: CHART_TONE,
      format: { kind: 'string', enum: FORMAT_ENUM }, decimals: { kind: 'integer', min: 0, max: 6 }, prefix: STRING, suffix: STRING,
    },
    required: ['value'],
    children: 'none',
  },
  KeyValueList: {
    category: 'display', description: 'Label/value list.',
    props: {
      items: {
        kind: ['array', 'expr', 'computed'],
        itemKeys: ['label', 'key', 'value', 'format', 'decimals', 'prefix', 'suffix'],
        itemProps: {
          label: STRING_OR_COMPUTED,
          value: SCALAR_OR_COMPUTED,
          format: { kind: 'string', enum: FORMAT_ENUM },
          decimals: { kind: 'integer', min: 0, max: 6 },
          prefix: STRING,
          suffix: STRING,
        },
        required: true,
      },
    },
    required: ['items'],
    children: 'none',
  },
  Callout: {
    category: 'display', description: 'Inline notice.',
    props: { tone: { kind: 'string', enum: ['info', 'warn', 'err', 'ok'] }, title: STRING_OR_COMPUTED, text: STRING_OR_COMPUTED },
    children: 'optional',
  },
  Steps: {
    category: 'display', description: 'Ordered step list.',
    props: {
      items: {
        kind: ['array', 'expr', 'computed'],
        itemKeys: ['title', 'label', 'detail', 'status'],
        itemProps: {
          title: STRING_OR_COMPUTED,
          label: STRING_OR_COMPUTED,
          detail: STRING_OR_COMPUTED,
          status: STRING_OR_COMPUTED,
        },
        required: true,
      },
    },
    required: ['items'],
    children: 'none',
  },
  BarList: {
    category: 'display', description: 'Horizontal proportion bars.',
    props: {
      items: {
        kind: ['array', 'expr', 'computed'],
        itemKeys: ['label', 'name', 'value', 'max'],
        itemProps: {
          label: STRING_OR_COMPUTED,
          name: STRING_OR_COMPUTED,
          value: NUMBER_OR_COMPUTED,
          max: NUMBER_OR_COMPUTED,
        },
        required: true,
      },
    },
    required: ['items'],
    children: 'none',
  },
  Table: {
    category: 'data', description: 'Declarative data table (sorting, search, filters, selection, batch actions, paging, summary, expand, export).',
    props: {
      columns: { kind: 'array', itemKeys: ['key', 'label', 'format', 'decimals', 'align', 'width', 'sortable', 'filterable', 'tone', 'monospace', 'badge', 'progress'], budget: 'table' },
      rows: {
        kind: ['array', 'expr', 'computed'], required: true, budget: 'table',
        arrayLimits: [{ max: SPEC_LIMITS.maxTableRows, code: 'table_rows_exceeded', severity: 'warning', unit: 'rows', truncated: true }],
      },
      rowKey: STRING,
      empty: STRING_OR_COMPUTED,
      loading: BOOL_OR_EXPR,
      dense: BOOL_OR_EXPR,
      title: STRING_OR_COMPUTED,
      sortable: BOOL_OR_EXPR,
      defaultSort: { kind: 'object', itemKeys: ['key', 'order'] },
      searchable: BOOL_OR_EXPR,
      searchKeys: { kind: 'array', itemKeys: [] },
      searchPlaceholder: STRING,
      filters: { kind: 'array', itemKeys: ['key', 'op', 'value'] },
      filter: { kind: 'object', itemKeys: ['field', 'value', 'allValue'] },
      onFilterChange: LOCAL_ACTION,
      selectable: BOOL_OR_EXPR,
      selectAllLabel: STRING,
      selectedKeys: EXPR,
      onSelectionChange: LOCAL_ACTION,
      batchActions: {
        kind: 'array', itemKeys: ['label', 'icon', 'variant', 'action', 'confirm', 'visible'], budget: 'table',
        arrayLimits: [{ max: SPEC_LIMITS.maxBatchActions, code: 'list_limit_exceeded', severity: 'error', unit: 'items' }],
      },
      rowActions: { kind: 'array', itemKeys: ['label', 'tone', 'icon', 'variant', 'action', 'confirm', 'visible'], budget: 'table' },
      pagination: { kind: ['boolean', 'object'], itemKeys: ['pageSize', 'pageSizeOptions', 'showTotal'] },
      summary: { kind: 'array', itemKeys: ['key', 'agg', 'label', 'format', 'decimals'], budget: 'table' },
      // #229/#250：`expandable.fields`（[{key,label?}] 字段列表）与 `expandable.children`（展示节点数组）
      // 意图分开；不支持 `render` 别名。`children` 计入统一节点预算且纯展示（动作属性即 error）。
      expandable: {
        kind: ['boolean', 'object'],
        itemKeys: ['fields', 'children'],
        nestedProps: {
          fields: {
            kind: ['array', 'expr'],
            itemKeys: ['key', 'label'],
            itemRequired: ['key'],
            itemProps: { key: STRING, label: STRING },
            arrayLimits: [{ max: SPEC_LIMITS.maxExpandFields, code: 'list_limit_exceeded', severity: 'error', unit: 'items' }],
          },
          children: { kind: 'array', childSubtree: 'displayOnly' },
        },
      },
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
    category: 'form', description: 'Single-line text / number input; passwords are declared with secret:true (inputType is text|number only).',
    props: {
      label: STRING_OR_EXPR, placeholder: STRING, value: EXPR, secret: { kind: 'boolean' }, bind: STRING,
      // `inputType` 而非 `type`：树状简写里 `type` 是组件名别名（normalize 剥离），不能复用为输入类型。
      // 闭集仅 text|number：密码输入统一用 secret:true（渲染为 password 样式且值不进 bind/通知/结果）；
      // `inputType:'password'` 不是合法值——若放行会按明文 text 渲染。
      inputType: { kind: 'string', enum: ['text', 'number'] },
      min: NUMBER_OR_EXPR, max: NUMBER_OR_EXPR, step: { kind: 'number', exclusiveMin: 0 }, unit: STRING, integer: { kind: 'boolean' },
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
    props: {
      schema: { kind: ['object', 'expr'], required: true, schemaFields: true },
      title: STRING, description: STRING, initialValues: EXPR, submitLabel: STRING, browseNodeId: STRING, action: ACTION, bind: STRING,
    },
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
    props: {
      tabs: {
        kind: ['array', 'expr'],
        itemKeys: ['id', 'label', 'title', 'children'],
        itemProps: { children: { kind: 'array', childSubtree: 'any' } },
        required: true,
      },
    },
    required: ['tabs'],
    children: 'none',
  },
  LineChart: {
    category: 'chart', description: 'Line chart.',
    props: { data: CHART_DATA_RULE, x: { kind: 'string', required: true }, series: SERIES_RULE, yMin: NUMBER_OR_COMPUTED, yMax: NUMBER_OR_COMPUTED, height: { kind: 'integer', min: 120, max: 320 }, showDots: BOOL_OR_EXPR, showArea: BOOL_OR_EXPR, format: { kind: 'string', enum: FORMAT_ENUM }, onSelect: ACTION, title: STRING_OR_COMPUTED },
    required: ['data', 'x'],
    children: 'none',
  },
  BarChart: {
    category: 'chart', description: 'Bar chart.',
    props: { data: CHART_DATA_RULE, x: { kind: 'string', required: true }, series: SERIES_RULE, layout: { kind: 'string', enum: ['auto', 'vertical', 'horizontal'] }, stacked: BOOL_OR_EXPR, yMax: NUMBER_OR_COMPUTED, height: { kind: 'integer', min: 120, max: 320 }, format: { kind: 'string', enum: FORMAT_ENUM }, onSelect: ACTION, title: STRING_OR_COMPUTED },
    required: ['data', 'x'],
    children: 'none',
  },
  DonutChart: {
    category: 'chart', description: 'Donut / pie chart.',
    props: { data: CHART_DATA_RULE, label: { kind: 'string', required: true }, value: { kind: 'string', required: true }, innerLabel: STRING_OR_COMPUTED, innerValue: SCALAR_OR_COMPUTED, size: { kind: 'integer', min: 96, max: 200 }, format: { kind: 'string', enum: FORMAT_ENUM }, onSelect: ACTION, title: STRING_OR_COMPUTED },
    required: ['data', 'label', 'value'],
    children: 'none',
  },
  Sparkline: {
    category: 'chart', description: 'Inline sparkline.',
    props: { data: CHART_DATA_RULE, value: STRING, tone: CHART_TONE, width: { kind: 'integer', min: 60, max: 200 }, height: { kind: 'integer', min: 20, max: 60 }, compare: NUMBER_OR_COMPUTED },
    required: ['data'],
    children: 'none',
  },
  Progress: {
    category: 'chart', description: 'Progress bar.',
    props: {
      value: { kind: ['number', 'expr', 'computed'], required: true },
      max: NUMBER_OR_COMPUTED,
      tone: CHART_TONE,
      label: STRING_OR_COMPUTED,
      showValue: BOOL_OR_EXPR,
      striped: BOOL_OR_EXPR,
      segments: {
        kind: ['array', 'expr', 'computed'],
        itemKeys: ['value', 'tone', 'label'],
        itemProps: { value: NUMBER_OR_COMPUTED, tone: CHART_TONE, label: STRING_OR_COMPUTED },
      },
    },
    required: ['value'],
    children: 'none',
  },
  Heatmap: {
    category: 'chart', description: 'Heatmap grid.',
    props: {
      data: {
        kind: ['array', 'expr', 'computed'], required: true, budget: 'chart',
        arrayLimits: [
          CHART_POINTS_LIMIT,
          { max: SPEC_LIMITS.maxHeatmapCells, code: 'heatmap_cells_exceeded', severity: 'warning', unit: 'cells', truncated: true },
        ],
      },
      x: { kind: 'string', required: true }, y: { kind: 'string', required: true }, value: { kind: 'string', required: true },
      colorScale: { kind: 'string', enum: ['sequential', 'diverging'] }, cellSize: { kind: 'integer', min: 10, max: 32 },
      format: { kind: 'string', enum: FORMAT_ENUM }, onSelect: ACTION, title: STRING_OR_COMPUTED,
    },
    required: ['data', 'x', 'y', 'value'],
    children: 'none',
  },
  Trend: {
    category: 'chart', description: 'Delta vs baseline.',
    props: { value: { kind: ['number', 'expr', 'computed'], required: true }, baseline: { kind: ['number', 'expr', 'computed'], required: true }, tone: { kind: 'string', enum: ['auto', 'accent', 'ok', 'warn', 'err'] }, invert: BOOL_OR_EXPR, decimals: { kind: 'integer', min: 0, max: 6 }, label: STRING_OR_COMPUTED, showDelta: BOOL_OR_EXPR },
    required: ['value', 'baseline'],
    children: 'none',
  },
})

export function lookupPropRule(component: string, key: string): PropRule | undefined {
  const contract = Object.hasOwn(SPEC_COMPONENTS, component) ? SPEC_COMPONENTS[component] : undefined
  if (contract && Object.hasOwn(contract.props, key)) return contract.props[key]
  return Object.hasOwn(COMMON_PROPS, key) ? COMMON_PROPS[key] : undefined
}

const ROOT_ONLY_KEYS: ReadonlySet<string> = new Set([...SPEC_ROOT_SCOPE_KEYS, ...SPEC_ROOT_REFRESH_KEYS])

/** A component's declared prop (such as chart data) takes precedence over the card-level key. */
export function isRootOnlyKey(component: string, key: string): boolean {
  return ROOT_ONLY_KEYS.has(key) && lookupPropRule(component, key) === undefined
}

export const SPEC_COMPONENT_NAMES: readonly string[] = Object.freeze(Object.keys(SPEC_COMPONENTS).sort())
export const isSpecComponentName = (name: string): boolean => Object.hasOwn(SPEC_COMPONENTS, name)

// ---------------------------------------------------------------------------
// 动作指令契约
// ---------------------------------------------------------------------------

export const SPEC_ACTION_TYPES = Object.freeze(['helmx:action', 'helmx:open', 'helmx:send', 'state:set', 'state:reset', 'data:export'] as const)
export type SpecActionType = (typeof SPEC_ACTION_TYPES)[number]
export const SPEC_EXPORT_FORMATS = EXPORT_FORMATS
export type SpecExportFormat = (typeof SPEC_EXPORT_FORMATS)[number]
export const SPEC_WHEN_BUSY = Object.freeze(['steer', 'followUp', 'reject'] as const)

// `secret` 在全部指令上透传（运行时据此脱敏与硬拒），但语义校验只允许出现在 helmx:action（见 checkAction）。
export const SPEC_ACTION_SPECS: Readonly<Record<string, { required: readonly string[]; allowed: readonly string[] }>> = Object.freeze({
  'helmx:action': { required: ['actionId'], allowed: ['type', 'pluginId', 'actionId', 'input', 'resultKey', 'secret'] },
  'helmx:open': { required: ['target'], allowed: ['type', 'target', 'split', 'secret'] },
  'helmx:send': { required: ['text'], allowed: ['type', 'target', 'text', 'whenBusy', 'secret'] },
  'state:set': { required: ['key', 'value'], allowed: ['type', 'key', 'value', 'secret'] },
  'state:reset': { required: [], allowed: ['type', 'key', 'secret'] },
  'data:export': { required: ['data', 'format'], allowed: ['type', 'data', 'format', 'filename', 'title', 'columns', 'secret'] },
})
const ACTION_SPECS = SPEC_ACTION_SPECS

export const SECRET_ACTION_MESSAGE = 'secret is only allowed on helmx:action (a secret value must never enter a message, state, result or file)'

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
  | 'action_not_read_only'
  /** 输入类型不受支持（如 `inputType:'password'`）：渲染期必须局部降级，绝不回退为明文输入框。 */
  | 'unsafe_input_type'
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
  /**
   * 真实 `ActionManifest.readOnly`（`pluginId:actionId` → readOnly），来自宿主 `/api/actions` 目录。
   * 仅用于根 `refresh` 的**静态前置提示**（非只读 → warning）：服务端 `intent:'query'` 门控才是权威，
   * Spec 本身没有也不接受模型自证的只读字段。
   */
  actionReadOnly?: ReadonlyMap<string, boolean>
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
  claim(path: string, depth: number, report: (issue: SpecIssue) => boolean): boolean {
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

// ---------------------------------------------------------------------------
// @data 表达式形态（结构校验；求值语义与上限由 data-expr.ts 在运行时执行）
// ---------------------------------------------------------------------------

const REF_RE = /^\$[A-Za-z_][\w$]*(?:[.\[].*)?$/

/** 条件对象：boolean | `$path`/`{$...}`/`/$...` 字符串 | {op,left,right?,not?} | {and|or:[...]} | {not}。 */
function checkConditionShape(value: unknown, depth = 0): boolean {
  if (depth > MAX_EXPR_DEPTH) return false
  if (typeof value === 'boolean') return true
  if (typeof value === 'string') return isExprLike(value) || REF_RE.test(value)
  const rec = asRecord(value)
  if (!rec) return false
  if (isRefObject(rec)) return true // 裸 { $ref } 作为真值条件（路径存在且非假值）
  if ('and' in rec || 'or' in rec) {
    const list = rec['and'] ?? rec['or']
    return Array.isArray(list) && list.length > 0 && Object.keys(rec).length === 1 && list.every((item) => checkConditionShape(item, depth + 1))
  }
  if ('not' in rec) return Object.keys(rec).length === 1 && checkConditionShape(rec['not'], depth + 1)
  if (isCompareOp(rec['op'])) {
    const allowed = new Set(['op', 'left', 'right', 'not'])
    if (Object.keys(rec).some((k) => !allowed.has(k))) return false
    if (rec['left'] === undefined) return false
    if (rec['not'] !== undefined && typeof rec['not'] !== 'boolean') return false
    const unary = rec['op'] === 'isEmpty' || rec['op'] === 'notEmpty'
    return isConditionOperand(rec['left']) && (unary || isConditionOperand(rec['right']))
  }
  return false
}

// 条件操作数：任意字面量（字符串可为字面量、$path 或 {$...} 表达式）、数组（in/notIn 右值）或裸 { $ref }。
const isConditionOperand = (v: unknown): boolean =>
  v === null || typeof v === 'number' || typeof v === 'boolean' || typeof v === 'string' || Array.isArray(v) || isRefObject(v)

const isRefObject = (v: unknown): boolean => {
  const rec = asRecord(v)
  return rec !== null && Object.keys(rec).length === 1 && typeof rec['$ref'] === 'string' && REF_RE.test(rec['$ref'])
}

const COMPUTED_KEYS: ReadonlySet<string> = new Set(['$ref', 'op', 'args', 'data', 'where', 'value', 'default'])
const looksComputed = (v: unknown): boolean => {
  const rec = asRecord(v)
  return rec !== null && Object.keys(rec).some((k) => COMPUTED_KEYS.has(k))
}

function checkArithArity(op: string, len: number): boolean {
  switch (op) {
    case 'abs': return len === 1
    case 'div': case 'mod': return len === 2
    case 'clamp': return len === 3
    case 'round': return len >= 1 && len <= 2
    case 'sub': return len >= 2
    default: return len >= 1
  }
}

const isComputedDataSource = (v: unknown): boolean => Array.isArray(v) || isRefObject(v)

/** 计算子操作数：标量字面量（string/number/boolean/null）或嵌套计算对象。 */
function checkComputedOperand(value: unknown, depth: number): boolean {
  if (depth > MAX_EXPR_DEPTH) return false
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return true
  return checkComputedShape(value, depth)
}

/** 顶层计算对象（严格对齐 data-expr.ts 运行时）：{$ref} | {value,default} | {op,args} | {data,op,field?,where?,empty?} | {data,where,select?,limit?}。 */
function checkComputedShape(value: unknown, depth = 0): boolean {
  if (depth > MAX_EXPR_DEPTH) return false
  const rec = asRecord(value)
  if (!rec) return false
  if (isRefObject(rec)) return true
  if ('value' in rec && 'default' in rec && Object.keys(rec).length === 2) {
    return checkComputedOperand(rec['value'], depth + 1) && checkComputedOperand(rec['default'], depth + 1)
  }
  if (isArithOp(rec['op'])) {
    const args = rec['args']
    return Array.isArray(args)
      && checkArithArity(rec['op'], args.length)
      && args.length <= MAX_EXPR_NODES
      && Object.keys(rec).every((k) => k === 'op' || k === 'args')
      && args.every((a) => checkComputedOperand(a, depth + 1))
  }
  if (isAggregateOp(rec['op']) && 'data' in rec) {
    if (!Object.keys(rec).every((k) => ['data', 'op', 'field', 'where', 'empty'].includes(k))) return false
    if (!isComputedDataSource(rec['data'])) return false
    if (rec['op'] !== 'count' && (typeof rec['field'] !== 'string' || rec['field'].trim() === '')) return false
    if (rec['where'] !== undefined && !checkConditionShape(rec['where'], depth + 1)) return false
    return true
  }
  if ('where' in rec && 'data' in rec) {
    if (!Object.keys(rec).every((k) => ['data', 'where', 'select', 'limit'].includes(k))) return false
    if (!isComputedDataSource(rec['data'])) return false
    if (!checkConditionShape(rec['where'], depth + 1)) return false
    if (rec['select'] !== undefined && (!Array.isArray(rec['select']) || !rec['select'].every((s) => typeof s === 'string'))) return false
    if (rec['limit'] !== undefined && (typeof rec['limit'] !== 'number' || !Number.isInteger(rec['limit']) || rec['limit'] < 0)) return false
    return true
  }
  return false
}

function checkArrayLimits(ctx: ValidationCtx, path: string, arr: readonly unknown[], rule: PropRule, component: string): boolean {
  if (ctx.budget.skip || rule.childSubtree !== undefined) return true
  if (rule.arrayLimits && rule.arrayLimits.length > 0) {
    let ok = true
    for (const lim of rule.arrayLimits) {
      if (arr.length <= lim.max) continue
      const suffix = lim.truncated ? `; excess ${lim.unit} are truncated` : ''
      const message = `${component} has ${arr.length} ${lim.unit} (max ${lim.max})${suffix}`
      if (lim.severity === 'warning') pushWarning(ctx, path, lim.code, message)
      else ok = ctx.report({ path, code: lim.code, message, severity: 'error' }) && ok
    }
    return ok
  }
  if (rule.budget === undefined && arr.length > SPEC_LIMITS.maxListItems) {
    return ctx.report({ path, code: 'list_limit_exceeded', message: `Array has ${arr.length} items (max ${SPEC_LIMITS.maxListItems})`, severity: 'error' })
  }
  return true
}

function checkChildEntries(
  ctx: ValidationCtx,
  basePath: string,
  arr: readonly unknown[],
  depth: number,
  component: string,
  opts: { displayOnly?: boolean; collect?: SpecNormalizedNode[]; childErrorMessage: string },
): boolean {
  if (opts.displayOnly && (arr.length === 0 || !asRecord(arr[0]) || typeof asRecord(arr[0])!['component'] !== 'string')) return true
  let ok = true
  arr.forEach((child, i) => {
    const childPath = joinPath(basePath, i)
    if (!opts.displayOnly && typeof child === 'string') {
      if (ctx.budget.claim(childPath, depth, ctx.report)) {
        opts.collect?.push({ component: 'Text', props: { variant: 'body', text: child }, children: [] })
      }
      return
    }
    const childRec = asRecord(child)
    if (!childRec) {
      if (!opts.displayOnly) ctx.report({ path: childPath, code: 'invalid_root', message: opts.childErrorMessage, severity: 'error' })
      return
    }
    if (!opts.displayOnly || !ctx.budget.skip) {
      const built = checkNode(ctx, childRec, childPath, depth)
      if (built) opts.collect?.push(built)
      else ok = false
    }
    if (opts.displayOnly) {
      for (const actionKey of ACTION_LIST_PROPS) {
        if (childRec[actionKey] !== undefined) {
          ok = ctx.report({ path: joinPath(childPath, actionKey), code: 'invalid_action', message: `${component} expand subtree is display-only; "${actionKey}" is not allowed inside expandable.children`, severity: 'error' }) && ok
        }
      }
    }
  })
  return ok
}

/** 校验单个属性值；返回 `true` 表示值合法（或为表达式，运行时再查）。 */
export function inspectSchemaFieldTree(schema: Record<string, unknown>): { path: string; message: string; limit?: true } | undefined {
  let remaining = SPEC_LIMITS.maxSchemaFields
  let choiceBudget = SPEC_LIMITS.maxListItems
  function walk(node: Record<string, unknown>, path: string, depth: number, countField: boolean): ReturnType<typeof inspectSchemaFieldTree> {
    if (depth > SPEC_LIMITS.maxSchemaDepth || (countField && --remaining < 0)) {
      return { path, message: 'SchemaForm exceeds its field count or nesting limit', limit: true }
    }
    if (asRecord(node['x-helmx'])?.['secret'] === true || node['writeOnly'] === true) {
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

function checkProp(ctx: ValidationCtx, path: string, rule: PropRule | undefined, value: unknown, component: string, depth = 1): boolean {
  if (rule === undefined) {
    if (value !== undefined) pushWarning(ctx, path, 'unknown_prop', `Component ${component} does not declare prop "${path.split('/').pop() ?? ''}"`)
    return true
  }
  // 任何绑定表达式（/{$x} / {$x.y} / 内嵌 {$...}）均放行，运行时求值后再按组件语义处理。
  if (isExprLike(value)) return true
  const kinds = Array.isArray(rule.kind) ? rule.kind : [rule.kind]
  if (kinds.includes('unknown')) return true
  if (value === undefined) return true
  // `expr` 只放行表达式字符串（上方已返回）；其余 kind 仍逐项校验字面量形状（如 ['array','expr'] 拒绝 42）。
  // 仅当契约只声明 `expr`（无其它 kind）时，运行时求值结果可为任意类型，字面量形状不再约束。
  const concrete = kinds.filter((k) => k !== 'expr')
  if (concrete.length === 0) return true

  const typeOf = (v: unknown): string => (Array.isArray(v) ? 'array' : v === null ? 'null' : typeof v)
  const actual = typeOf(value)
  const ok = concrete.some((k): boolean => {
    if (k === 'condition') return checkConditionShape(value)
    if (k === 'computed') return checkComputedShape(value)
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
    const expected = concrete.filter((k) => k !== 'condition').join('|') || 'any'
    return ctx.report({ path, code: 'invalid_prop_type', message: `Expected ${expected} but received ${actual}`, severity: 'error' })
  }
  if (rule.enum && actual === 'string' && !rule.enum.includes(value as string)) {
    // 输入类型不受支持（含 password）：用专用 code 使其在渲染期局部降级而非软性回退——
    // 否则未知类型可能被实现当作明文 text 渲染（AGENTS §3 反例）。密码统一 secret:true。
    if (component === 'TextInput' && (path.endsWith('/inputType') || path.endsWith('/type'))) {
      const hint = value === 'password'
        ? '; declare passwords with secret: true (the value never enters bind, notifications or results)'
        : ''
      return ctx.report({ path, code: 'unsafe_input_type', message: `Unsupported input type "${value}" (expected ${rule.enum.join('|')})${hint}`, severity: 'error' })
    }
    return ctx.report({ path, code: 'invalid_prop_value', message: `Value "${value}" is not one of ${rule.enum.join('|')}`, severity: 'error' })
  }
  if (actual === 'number') {
    const n = value as number
    if (rule.min !== undefined && n < rule.min) return ctx.report({ path, code: 'invalid_prop_value', message: `Value ${n} is below minimum ${rule.min}`, severity: 'error' })
    if (rule.max !== undefined && n > rule.max) return ctx.report({ path, code: 'invalid_prop_value', message: `Value ${n} is above maximum ${rule.max}`, severity: 'error' })
    if (rule.exclusiveMin !== undefined && n <= rule.exclusiveMin) return ctx.report({ path, code: 'invalid_prop_value', message: `Value ${n} must be greater than ${rule.exclusiveMin}`, severity: 'error' })
  }
  if (actual === 'object') {
    const rec = value as Record<string, unknown>
    if (rule.localActionOnly && rec['type'] !== 'state:set' && rec['type'] !== 'state:reset') {
      pushWarning(ctx, joinPath(path, 'type'), 'invalid_action', `${path.split('/').pop() ?? ''} only accepts local state:set / state:reset directives (never a host action or conversation send)`)
    }
    if (rule.itemKeys && rule.itemKeys.length > 0) {
      for (const subKey of Object.keys(rec)) {
        if (!rule.itemKeys.includes(subKey)) pushWarning(ctx, joinPath(path, subKey), 'unknown_prop', `"${subKey}" is not a recognized field (expected ${rule.itemKeys.join('|')})`)
      }
    }
    if (rule.schemaFields) {
      const issue = inspectSchemaFieldTree(rec)
      if (issue) return ctx.report({ path: `${path}${issue.path}`, code: issue.limit ? 'list_limit_exceeded' : 'dangerous_input', message: issue.message, severity: 'error' })
    }
    if (rule.nestedProps) {
      let nestedOk = true
      for (const [subKey, subRule] of Object.entries(rule.nestedProps)) {
        if (rec[subKey] !== undefined && !checkProp(ctx, joinPath(path, subKey), subRule, rec[subKey], component, depth)) nestedOk = false
      }
      if (!nestedOk) return false
    }
  }
  if (actual === 'array') {
    const arr = value as unknown[]
    if (!checkArrayLimits(ctx, path, arr, rule, component)) return false
    if (rule.childSubtree) {
      return checkChildEntries(ctx, path, arr, depth + 2, component, {
        displayOnly: rule.childSubtree === 'displayOnly',
        childErrorMessage: 'Tab child must be an object or a string',
      })
    }
    let itemsOk = true
    if (rule.itemKeys || rule.itemProps || rule.itemRequired) {
      for (let i = 0; i < arr.length; i++) {
        const rawItem = arr[i]
        if (rule.itemStringAllowed && typeof rawItem === 'string') continue
        const entry = asRecord(rawItem)
        const itemPath = joinPath(path, i)
        if (!entry) {
          if (rule.itemRequired) {
            itemsOk = ctx.report({ path: itemPath, code: 'invalid_prop_type', message: `Item requires non-empty ${rule.itemRequired.join(', ')}`, severity: 'error' }) && itemsOk
          }
          continue
        }
        if (rule.itemRequired) {
          let missingRequired = false
          for (const reqKey of rule.itemRequired) {
            if (typeof entry[reqKey] !== 'string' || entry[reqKey] === '') {
              itemsOk = ctx.report({ path: itemPath, code: 'invalid_prop_type', message: `Item requires a non-empty "${reqKey}" string`, severity: 'error' }) && itemsOk
              missingRequired = true
            }
          }
          if (missingRequired) continue
        }
        if (rule.itemKeys) {
          for (const key of Object.keys(entry)) {
            if (!rule.itemKeys.includes(key)) pushWarning(ctx, joinPath(itemPath, key), 'unknown_prop', `Item key "${key}" is not part of the ${component} contract`)
          }
        }
        if (rule.itemProps) {
          for (const [subKey, subRule] of Object.entries(rule.itemProps)) {
            if (entry[subKey] !== undefined) {
              if (!checkProp(ctx, joinPath(itemPath, subKey), subRule, entry[subKey], component, depth)) itemsOk = false
            }
          }
        }
      }
    }
    if (!itemsOk) return false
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
  if (type !== 'helmx:action' && action['secret'] === true) {
    ok = report({ path: joinPath(path, 'secret'), code: 'invalid_action', message: SECRET_ACTION_MESSAGE, severity: 'error' }) && ok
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
    if (format !== undefined && !isExportFormat(format)) {
      ok = report({ path: joinPath(path, 'format'), code: 'invalid_action', message: `format "${String(format)}" must be one of ${SPEC_EXPORT_FORMATS.join('|')}`, severity: 'error' }) && ok
    }
    // columns: (string | { key, label?, format?, decimals? })[]（@data serializeExport 契约）
    // data: 数组/对象字面量、表达式字符串，或 @data 计算对象（{$ref}/{value,default}/{op,args}/{data,op,...}/{data,where}）
    // 仅当“形似计算对象”（含 op/$ref/data/where/value 任一键）但形态非法时才报错；纯字面量数组/对象原样放行。
    const exportData = action['data']
    if (exportData !== undefined && exportData !== null && typeof exportData !== 'string' && looksComputed(exportData) && !checkComputedShape(exportData)) {
      ok = report({ path: joinPath(path, 'data'), code: 'invalid_action', message: 'data must be an array/object literal, a binding expression, {$ref}, {value,default}, arithmetic/aggregate or {data,where} object', severity: 'error' }) && ok
    }
    const columns = action['columns']
    if (columns !== undefined && !checkProp(ctx, joinPath(path, 'columns'), EXPORT_COLUMNS_RULE, columns, 'data:export')) ok = false
  }
  return ok
}

/** 承载动作（单个指令或 `[{label, action}]` 列表）的属性名；这些属性走 `checkActionList` 而非普通值校验。 */
const ACTION_LIST_PROPS: ReadonlySet<string> = new Set(['action', 'actions', 'onSelect', 'rowActions', 'batchActions'])

/** `rowActions` / `batchActions` / `actions` 是动作对象数组，逐项校验。 */
function checkActionList(ctx: ValidationCtx, path: string, raw: unknown, rule: PropRule | undefined, component: string): boolean {
  if (!Array.isArray(raw)) return checkAction(ctx, path, raw, (issue) => { ctx.issues.push(issue); return false })
  let ok = rule ? checkArrayLimits(ctx, path, raw, rule, component) : true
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

function checkNode(ctx: ValidationCtx, node: Record<string, unknown>, path: string, depth: number): SpecNormalizedNode | null {
  const component = typeof node['component'] === 'string' ? node['component'] : typeof node['type'] === 'string' ? node['type'] : ''
  const contract = Object.hasOwn(SPEC_COMPONENTS, component) ? SPEC_COMPONENTS[component] : undefined
  if (!contract) {
    ctx.report({ path: joinPath(path, 'component'), code: 'unknown_component', message: `Unregistered component: ${component || '(empty)'}`, severity: 'error' })
    return null
  }
  if (!ctx.budget.claim(path, depth, ctx.report)) return null
  ctx.budget.components.add(component)

  const props: Record<string, unknown> = {}
  let ok = true
  for (const [key, value] of Object.entries(node)) {
    if (key === 'component' || key === 'children') continue
    if (key === 'type') {
      // `type` 是组件名别名：当它与 `component` 同时出现且值不等时，不是别名而是误用
      // （如 `{component:'TextInput', type:'password'}`）。不能剥掉后让控件按默认明文渲染（AGENTS §3），
      // 对 TextInput 按 inputType 同规则诊断；`{type:'TextInput'}`（单独出现或值相等）仍是合法别名。
      const declared = typeof node['component'] === 'string' ? node['component'] : undefined
      const aliasValue = value
      if (declared !== undefined && aliasValue !== declared) {
        const hint = declared === 'TextInput'
          ? (aliasValue === 'password'
            ? '; passwords are declared with secret: true'
            : '; numeric/text inputs use "inputType": "number" | "text"')
          : ''
        ok = ctx.report({ path: joinPath(path, 'type'), code: 'unknown_prop', message: `"type" is the component-name alias and conflicts with component "${declared}"${hint}`, severity: 'error' }) && ok
      }
      continue
    }
    const propPath = joinPath(path, key)
    const rule = lookupPropRule(component, key)
    const valueOk = ACTION_LIST_PROPS.has(key)
      ? checkActionList(ctx, propPath, value, rule, component)
      : checkProp(ctx, propPath, rule, value, component, depth)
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

  // 跨字段合成预算：Table 实际列数 = 数据列 + rowActions/selectable/expandable 控制列，超限由实现截断并显式提示。
  if (!ctx.budget.skip && component === 'Table' && Array.isArray(props['rows'])) {
    const rows = props['rows'] as unknown[]
    const columns = Array.isArray(props['columns']) ? (props['columns'] as unknown[]).length : rows.length > 0 && asRecord(rows[0]) ? Object.keys(asRecord(rows[0])!).length : 0
    const extra = (Array.isArray(props['rowActions']) && (props['rowActions'] as unknown[]).length > 0 ? 1 : 0)
      + (props['selectable'] === true ? 1 : 0) + (props['expandable'] !== undefined && props['expandable'] !== false ? 1 : 0)
    if (columns + extra > SPEC_LIMITS.maxTableColumns) {
      pushWarning(ctx, joinPath(path, 'columns'), 'table_columns_exceeded', `Table has ${columns + extra} columns (max ${SPEC_LIMITS.maxTableColumns}); excess columns are truncated`)
    }
  }

  // bind 作用域诊断
  if (typeof props['bind'] === 'string' && !isValidBindKey(props['bind'])) {
    ok = ctx.report({ path: joinPath(path, 'bind'), code: 'invalid_bind_key', message: `bind "${props['bind']}" must match ${BIND_KEY_PATTERN.source}`, severity: 'error' }) && ok
  }

  const children: SpecNormalizedNode[] = []
  if (contract.children !== 'none' && Array.isArray(node['children'])) {
    if (!checkChildEntries(ctx, joinPath(path, 'children'), node['children'], depth + 1, component, { collect: children, childErrorMessage: 'Child must be an object or a string' })) {
      ok = false
    }
  }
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
  // 静态前置反馈（仅提示，不自证）：刷新在运行时以 intent:'query' 发起，服务端对非 readOnly 目标 403。
  // 这里只告诉作者"该动作当前目录里不是只读"，让模型在生成期就能换成只读动作；无法解析的引用如实说明。
  const pluginId = typeof rec['pluginId'] === 'string' && rec['pluginId'] !== '' ? rec['pluginId'] : undefined
  const catalog = ctx.opts.actionReadOnly
  if (catalog === undefined) return
  if (pluginId === undefined) {
    pushWarning(ctx, '/refresh/pluginId', 'path_not_found', 'refresh omits pluginId: the readOnly check needs an explicit pluginId:actionId reference to resolve against the live action catalog')
    return
  }
  const qualified = `${pluginId}:${String(rec['actionId'])}`
  if (!catalog.has(qualified)) {
    pushWarning(ctx, '/refresh/actionId', 'path_not_found', `refresh action "${qualified}" is not registered in the current runtime (readOnly cannot be verified)`)
    return
  }
  if (catalog.get(qualified) !== true) {
    pushWarning(ctx, '/refresh/actionId', 'action_not_read_only', `refresh action "${qualified}" is not declared readOnly; the runtime sends it with intent:'query' and the server will refuse it with 403 action_not_read_only — use a readOnly action`)
  }
}

/**
 * 诊断表达式引用的作用域根是否可用：`$data` / `$state` 需要卡片根声明 `data` / `state`（或运行时注入），`$result` 需要至少一个 `resultKey`。
 * `$row/$value/$form/$category/$series/$item` 由组件运行时注入，不在此诊断；未知 `$xxx` 根提示 `scope_not_declared`。
 */
function checkScopeReferences(ctx: ValidationCtx, root: Record<string, unknown>, declared: ReadonlySet<string>): void {
  const CARD_ROOT_SCOPES: ReadonlySet<string> = new Set(['$data', '$state', '$result'])
  const checkScopeName = (scope: string, path: string): void => {
    if (!isScopeRoot(scope)) {
      pushWarning(ctx, path, 'scope_not_declared', `Scope "${scope}" is not a known scope root (expected ${SPEC_SCOPE_ROOTS.join('|')})`)
    } else if (CARD_ROOT_SCOPES.has(scope) && !declared.has(scope)) {
      pushWarning(ctx, path, 'scope_not_declared', `Scope "${scope}" is referenced but the card declares no "${scope.slice(1)}" source`)
    }
  }
  const walk = (value: unknown, path: string): void => {
    if (typeof value === 'string') {
      const m = /^\s*(?:\/\$|\{\$)([A-Za-z_][\w$]*)/.exec(value)
      if (m?.[1]) checkScopeName(`$${m[1]}`, path)
      return
    }
    if (Array.isArray(value)) { value.forEach((v, i) => walk(v, joinPath(path, i))); return }
    const rec = asRecord(value)
    if (rec) {
      if (typeof rec['$ref'] === 'string') {
        const refMatch = /^\s*(\$[A-Za-z_][\w$]*)/.exec(rec['$ref'])
        if (refMatch?.[1]) checkScopeName(refMatch[1], joinPath(path, '$ref'))
      }
      for (const [k, v] of Object.entries(rec)) walk(v, joinPath(path, k))
    }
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
    const { root: rootId, elements } = spec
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
        let flatTypeError = false
        const flatProps = { ...(asRecord(elem['props']) ?? {}) }
        // 扁平形态里组件名在 element.type，`props.type` 是误用（不是受支持的输入类型拼写）：不迁移、
        // 不静默剥离，按同一规则显式 error 并指导 inputType / secret（#229；无论何组件都拒绝，避免遗留别名）。
        const flatComponent = typeof elem['component'] === 'string' ? elem['component'] : typeof elem['type'] === 'string' ? elem['type'] : ''
        if (flatProps['type'] !== undefined) {
          const hint = flatComponent === 'TextInput'
            ? (flatProps['type'] === 'password' ? '; passwords are declared with secret: true' : '; numeric/text inputs use "inputType": "number" | "text"')
            : '; move semantics to a declared prop'
          delete flatProps['type']
          ctx.report({ path: joinPath(path, 'props', 'type'), code: 'unknown_prop', message: `"type" is not a supported input prop${hint}`, severity: 'error' })
          flatTypeError = true
        }
        const node: Record<string, unknown> = { ...flatProps, component: elem['component'] ?? elem['type'] }
        const childIds = Array.isArray(elem['children']) ? elem['children'] : elem['children'] !== undefined ? [elem['children']] : []
        const built = flatTypeError ? null : checkNode(ctx, node, path, depth)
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
      const node: Record<string, unknown> = {}
      for (const [key, value] of Object.entries(record)) if (!isRootOnlyKey(component, key)) node[key] = value
      normalized = checkNode(ctx, node, '', 1)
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
export function isFlatSpec(spec: unknown): spec is { root: string; elements: Record<string, unknown> } {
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
