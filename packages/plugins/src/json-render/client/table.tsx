/**
 * builtin:json-render `Table` primitive (Fast Refresh compliant: exports components + types only).
 * Declarative data table: sort, instant search, column filters, external `filter` linkage, stable rowKey,
 * cross-page selection with batch actions, pagination, summary row, cell formatting/badge/progress,
 * export (copy CSV/JSON/Markdown), row expansion and narrow-screen stacking.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Badge, BatchBar, Button, Callout, Checkbox, ConfirmDialog, DropdownMenuContent, DropdownMenuItem, DropdownMenuRoot, DropdownMenuTrigger, EmptyState, HelmxIcon, IconButton, Input, KvGrid, LoadingState, SearchBox, Select, copyToClipboard,
  type BadgeTone, type ButtonVariant,
} from '@helmx/ui'
import { evaluateSpecValue, type EvalScope } from './evaluator.ts'
import { JR_COPY, jrCopy, jrTr } from './copy.ts'
import { InlineActionError, readOnlyTitle } from './control-feedback.tsx'
import { resolveDangerConfirm } from './control-model.ts'
import { normalizeSpec, type NormalizedSpecNode } from './spec-normalize.ts'
import { asPlainObject, bool, evalIn, ownProp, propStr, str, tr, type SpecRenderContext } from './primitive-context.ts'
import { formatSpecValue } from './data-format.ts'
import {
  DEFAULT_PAGE_SIZE, MAX_BATCH_ACTIONS, MAX_EXPAND_FIELDS, computeSummary, compareCellValues,
  enumValues, formatCellForSearch, inferBadgeTone, isExportFormat, matchesColumnFilter, matchesExternalFilter, matchesSearch,
  pageSlice, parseColumns, parseFilters, parsePagination, parseRows, pruneSelection, readRowPath, resolveRowKeys, serializeTableRows,
  toggleSelection, toNumber, toDateMs,
  type CellFormat, type ColumnFilter, type ColumnSpec, type ExportFormat, type SortOrder, type TableLimitsNotice,
} from './table-model.ts'
import './table.css'

interface PrimitiveProps { node: NormalizedSpecNode; ctx: SpecRenderContext }
type Row = Record<string, unknown>

const ROW_ACTION_VARIANTS: Readonly<Record<string, ButtonVariant>> = {
  primary: 'primary', secondary: 'secondary', danger: 'danger', err: 'danger', accent: 'primary', ghost: 'ghost',
}
const BATCH_VARIANTS: Readonly<Record<string, ButtonVariant>> = { primary: 'primary', secondary: 'secondary', danger: 'danger', ghost: 'ghost' }
const LOCAL_DIRECTIVE_TYPES = new Set(['state:set', 'state:reset'])

export const TABLE_COPY = {
  searchPlaceholder: { en: 'Search…', 'zh-CN': '搜索…' },
  filterLabel: { en: 'Filter', 'zh-CN': '筛选' },
  sortAscending: { en: 'Sorted ascending', 'zh-CN': '已升序' },
  sortDescending: { en: 'Sorted descending', 'zh-CN': '已降序' },
  sortBy: { en: 'Sort by', 'zh-CN': '排序' },
  selectAll: { en: 'Select all rows on this page', 'zh-CN': '全选本页' },
  invertSelection: { en: 'Invert selection', 'zh-CN': '反选本页' },
  clearSelection: { en: 'Clear selection', 'zh-CN': '清除选择' },
  selectedCount: { en: '{count} selected', 'zh-CN': '已选 {count} 项' },
  selectRow: { en: 'Select row', 'zh-CN': '选择该行' },
  expandRow: { en: 'Expand row', 'zh-CN': '展开行' },
  collapseRow: { en: 'Collapse row', 'zh-CN': '收起行' },
  actions: { en: 'Actions', 'zh-CN': '操作' },
  pageRange: { en: '{start}–{end} of {total}', 'zh-CN': '第 {start}–{end} / 共 {total} 条' },
  pageEmpty: { en: '0 of {total}', 'zh-CN': '0 / 共 {total} 条' },
  previousPage: { en: 'Previous page', 'zh-CN': '上一页' },
  nextPage: { en: 'Next page', 'zh-CN': '下一页' },
  pageLabel: { en: 'Page {page} of {count}', 'zh-CN': '第 {page} / {count} 页' },
  pageSize: { en: 'Rows per page', 'zh-CN': '每页条数' },
  export: { en: 'Export', 'zh-CN': '导出' },
  exportCsv: { en: 'Copy as CSV', 'zh-CN': '复制为 CSV' },
  exportJson: { en: 'Copy as JSON', 'zh-CN': '复制为 JSON' },
  exportMarkdown: { en: 'Copy as Markdown', 'zh-CN': '复制为 Markdown' },
  exportTooLarge: { en: 'Export is unavailable for this dataset: ', 'zh-CN': '当前数据集无法导出：' },
  filterClear: { en: 'Clear filter', 'zh-CN': '清除筛选' },
  filterApply: { en: 'Apply', 'zh-CN': '应用' },
  filterMin: { en: 'Min', 'zh-CN': '最小' },
  filterMax: { en: 'Max', 'zh-CN': '最大' },
  filterFrom: { en: 'From', 'zh-CN': '起' },
  filterTo: { en: 'To', 'zh-CN': '止' },
  filterNoOptions: { en: 'No values to filter', 'zh-CN': '无可筛选的值' },
  filterTooMany: { en: 'Showing the first 50 values', 'zh-CN': '仅显示前 50 个值' },
  filterInvalidNumber: { en: 'Enter a valid number', 'zh-CN': '请输入有效数字' },
  filterInvalidDate: { en: 'Enter a valid date (YYYY-MM-DD)', 'zh-CN': '请输入有效日期（YYYY-MM-DD）' },
  summaryLabel: { en: 'Summary', 'zh-CN': '汇总' },
  aggSum: { en: 'Sum', 'zh-CN': '合计' },
  aggAvg: { en: 'Average', 'zh-CN': '平均' },
  aggCount: { en: 'Count', 'zh-CN': '计数' },
  aggMin: { en: 'Min', 'zh-CN': '最小' },
  aggMax: { en: 'Max', 'zh-CN': '最大' },
  duplicateRowKey: { en: 'rowKey values are not unique; selection, expansion and action feedback are reset when data changes', 'zh-CN': 'rowKey 不唯一，数据变化时将重置选中、展开与动作反馈' },
  unstableRowKey: { en: 'no stable rowKey (id/key) found; selection, expansion and action feedback are reset when data changes', 'zh-CN': '未找到稳定行键（id/key），数据变化时将重置选中、展开与动作反馈' },
  noRowsAfterFilter: { en: 'No rows match the current filters', 'zh-CN': '没有符合当前筛选的行' },
  localOnlyDirective: { en: 'Table filter/selection callbacks only support local state:set / state:reset directives', 'zh-CN': '表格筛选/选中回调仅支持本地 state:set / state:reset 指令' },
  details: { en: 'Details', 'zh-CN': '详情' },
} as const

type TableCopyKey = keyof typeof TABLE_COPY
const tc = (ctx: SpecRenderContext, key: TableCopyKey): string => tr(ctx, TABLE_COPY[key])
const fill = (text: string, vars: Record<string, string | number>): string => {
  let out = text
  for (const [k, v] of Object.entries(vars)) out = out.replaceAll(`{${k}}`, String(v))
  return out
}

/**
 * Evaluate a prop once per (raw prop, scope) identity. `evaluateSpecValue` deep-clones arrays/objects,
 * so evaluating on every render would hand the table a fresh `rows` identity each time and make the
 * dataset-change effect loop; memoizing on the raw spec value keeps identity stable until the spec or scope changes.
 */
function useStableProp<T = unknown>(node: NormalizedSpecNode, ctx: SpecRenderContext, key: string): T {
  const raw = node.props[key]
  const scope = ctx.scope
  const cache = useRef<{ raw: unknown; scope: EvalScope; value: unknown }>({ raw: undefined, scope: undefined as unknown as EvalScope, value: undefined })
  if (cache.current.raw !== raw || cache.current.scope !== scope) {
    cache.current = { raw, scope, value: evaluateSpecValue<T>(raw, scope) }
  }
  return cache.current.value as T
}

/* --------------------------------------------------------------------------- */
/* Small building blocks (each a component so hook counts stay stable)          */
/* --------------------------------------------------------------------------- */

function LimitNotices({ notices }: { notices: TableLimitsNotice[] }): ReactNode {
  if (notices.length === 0) return null
  return (
    <Callout tone="warn">
      {notices.map((n, i) => <div key={`${n.kind}-${i}`}>{n.message}</div>)}
    </Callout>
  )
}

/** Sortable / filterable column header button with `aria-sort` driven from the table context. */
function HeaderCell({ column, label, sort, onSort, filterActive, onOpenFilter, align, filterLabel }: {
  column: ColumnSpec; label: string; filterLabel: string
  sort: { key: string; order: SortOrder } | null
  onSort: (() => void) | null
  filterActive: boolean
  onOpenFilter: (() => void) | null
  align: ColumnSpec['align']
}): ReactNode {
  const sorted = sort !== null && sort.key === column.key
  const icon = sorted ? (sort!.order === 'asc' ? 'chevron-up' : 'chevron-down') : 'chevrons-up-down'
  return (
    <th scope="col" aria-sort={sorted ? (sort!.order === 'asc' ? 'ascending' : 'descending') : undefined} style={column.width ? { width: column.width } : undefined}>
      <span className={`jr-th-inner jr-align-${align}`}>
        {onSort ? (
          <button type="button" className="jr-th-btn" onClick={onSort} title={sorted ? undefined : undefined}>
            <span>{label}</span>
            <HelmxIcon name={icon} size={11} className={sorted ? 'jr-th-icon jr-th-icon-active' : 'jr-th-icon'} />
          </button>
        ) : <span>{label}</span>}
        {onOpenFilter && (
          <IconButton
            size="xs" variant="ghost" icon="list-filter" className={filterActive ? 'jr-th-filter jr-th-filter-active' : 'jr-th-filter'}
            label={`${filterLabel} ${label}`} aria-pressed={filterActive} onClick={onOpenFilter}
          />
        )}
      </span>
    </th>
  )
}

/** Column filter popover body: enum checklist, numeric range or date range (local draft applied on confirm). */
function FilterPanel({ column, rows, initial, locale, onApply, onClear }: {
  column: ColumnSpec; rows: Row[]; initial: ColumnFilter | undefined; locale: 'en' | 'zh-CN'
  onApply: (filter: ColumnFilter | null) => void; onClear: () => void
}): ReactNode {
  const copyCtx = { locale } as SpecRenderContext
  const numeric = column.format !== 'text' && column.format !== 'date'
  const date = column.format === 'date'
  const enumInfo = useMemo(() => (!numeric && !date ? enumValues(rows, column.key, column.format) : { values: [], truncated: false }), [rows, column, numeric, date])
  const [checked, setChecked] = useState<Set<string>>(() => new Set(initial?.value instanceof Set ? initial.value : initial?.value !== undefined ? [String(initial.value)] : []))
  const [minRaw, setMinRaw] = useState(() => (numeric && initial?.value !== undefined && !Array.isArray(initial.value) ? String((initial.value as { min?: unknown })?.min ?? '') : ''))
  const [maxRaw, setMaxRaw] = useState(() => (numeric && initial?.value !== undefined && !Array.isArray(initial.value) ? String((initial.value as { max?: unknown })?.max ?? '') : ''))
  const [fromRaw, setFromRaw] = useState(() => (date && initial?.value !== undefined && !Array.isArray(initial.value) ? String((initial.value as { from?: unknown })?.from ?? '') : ''))
  const [toRaw, setToRaw] = useState(() => (date && initial?.value !== undefined && !Array.isArray(initial.value) ? String((initial.value as { to?: unknown })?.to ?? '') : ''))

  const invalidNumber = numeric && ((minRaw.trim() !== '' && Number.isNaN(toNumber(minRaw))) || (maxRaw.trim() !== '' && Number.isNaN(toNumber(maxRaw))))
  const invalidDate = date && ((fromRaw.trim() !== '' && Number.isNaN(toDateMs(fromRaw))) || (toRaw.trim() !== '' && Number.isNaN(toDateMs(toRaw))))
  const empty = checked.size === 0 && minRaw.trim() === '' && maxRaw.trim() === '' && fromRaw.trim() === '' && toRaw.trim() === ''
  const apply = (): void => {
    if (invalidNumber || invalidDate || empty) return
    if (!numeric && !date) onApply({ op: 'eq', value: new Set(checked) })
    else if (numeric) onApply({ op: 'eq', value: { min: minRaw.trim() === '' ? undefined : toNumber(minRaw), max: maxRaw.trim() === '' ? undefined : toNumber(maxRaw) } })
    else onApply({ op: 'eq', value: { from: fromRaw.trim() === '' ? undefined : fromRaw.trim(), to: toRaw.trim() === '' ? undefined : toRaw.trim() } })
  }
  return (
    <div className="jr-filter-panel" role="group" aria-label={`${tc(copyCtx, 'filterLabel')} ${column.label}`}>
      {!numeric && !date && (
        enumInfo.values.length === 0 ? <div className="jr-muted">{tc(copyCtx, 'filterNoOptions')}</div> : (
          <div className="jr-filter-options">
            {enumInfo.values.map((value) => (
              <Checkbox
                key={value} checked={checked.has(value)} label={value}
                onChange={(next) => setChecked((prev) => { const n = new Set(prev); if (next) n.add(value); else n.delete(value); return n })}
              />
            ))}
          </div>
        )
      )}
      {numeric && (
        <div className="jr-filter-range">
          <Input size="sm" type="number" aria-label={tc(copyCtx, 'filterMin')} placeholder={tc(copyCtx, 'filterMin')} value={minRaw} onChange={(e) => setMinRaw(e.target.value)} />
          <span className="jr-muted">–</span>
          <Input size="sm" type="number" aria-label={tc(copyCtx, 'filterMax')} placeholder={tc(copyCtx, 'filterMax')} value={maxRaw} onChange={(e) => setMaxRaw(e.target.value)} />
        </div>
      )}
      {date && (
        <div className="jr-filter-range">
          <Input size="sm" type="date" aria-label={tc(copyCtx, 'filterFrom')} value={fromRaw} onChange={(e) => setFromRaw(e.target.value)} />
          <span className="jr-muted">–</span>
          <Input size="sm" type="date" aria-label={tc(copyCtx, 'filterTo')} value={toRaw} onChange={(e) => setToRaw(e.target.value)} />
        </div>
      )}
      {enumInfo.truncated && <div className="jr-muted jr-filter-hint">{tc(copyCtx, 'filterTooMany')}</div>}
      {invalidNumber && <div className="jr-filter-error" role="alert">{tc(copyCtx, 'filterInvalidNumber')}</div>}
      {invalidDate && <div className="jr-filter-error" role="alert">{tc(copyCtx, 'filterInvalidDate')}</div>}
      <div className="jr-filter-actions">
        <Button size="sm" variant="ghost" onClick={() => { setChecked(new Set()); setMinRaw(''); setMaxRaw(''); setFromRaw(''); setToRaw(''); onClear() }}>{tc(copyCtx, 'filterClear')}</Button>
        <Button size="sm" variant="secondary" disabled={invalidNumber || invalidDate || empty} onClick={apply}>{tc(copyCtx, 'filterApply')}</Button>
      </div>
    </div>
  )
}

const matchesRange = (row: Row, column: ColumnSpec, range: { min?: number; max?: number }): boolean => {
  const v = readRowPath(row, column.key)
  if (column.format === 'date') {
    const ms = toDateMs(v)
    if (Number.isNaN(ms)) return false
    const from = range.min !== undefined ? range.min : Number.NEGATIVE_INFINITY
    const to = range.max !== undefined ? range.max : Number.POSITIVE_INFINITY
    return ms >= from && ms <= to
  }
  const n = toNumber(v)
  if (Number.isNaN(n)) return false
  return (range.min === undefined || n >= range.min) && (range.max === undefined || n <= range.max)
}

/** Cell renderer: formatted text, mono, badge and inline progress bar. */
function TableCell({ column, row, locale }: { column: ColumnSpec; row: Row; locale: 'en' | 'zh-CN' }): ReactNode {
  const value = readRowPath(row, column.key)
  if (column.badge) {
    const text = value === undefined || value === null ? '—' : formatCellForSearch(value, column.format === 'text' ? 'text' : column.format, locale, column.decimals)
    const tone = column.badge.toneMap.get(String(value)) ?? inferBadgeTone(value)
    return <Badge tone={tone as BadgeTone}>{text}</Badge>
  }
  if (column.progress) {
    const n = toNumber(value)
    const max = column.progress.max ?? 1
    const ratio = Number.isNaN(n) || max === 0 ? 0 : Math.max(0, Math.min(1, max === 1 && Math.abs(n) > 1 ? n / 100 : n / max))
    const pct = Math.round(ratio * 1000) / 10
    return (
      <span className="jr-cell-progress" role="img" aria-label={`${pct}%`}>
        <span className="jr-progress-track"><span className="jr-progress-fill" style={{ width: `${ratio * 100}%` }} /></span>
        <span className="jr-progress-value tabular-nums">{pct}%</span>
      </span>
    )
  }
  const text = value === undefined || value === null ? '—' : formatCellForSearch(value, column.format, locale, column.decimals)
  return column.mono ? <span className="mono">{text}</span> : <>{text}</>
}

/** Pre-evaluate a display-only subtree against the row scope so `{$row.x}` bindings resolve even though `renderChildren` uses the card scope. */
/** Props that dispatch actions; expanded-row subtrees are display-only, so these are stripped (controls render disabled). */
const ACTION_LIKE_PROPS = new Set(['action', 'actions', 'rowActions', 'onSelect', 'onClick', 'onChange', 'submitAction'])

/** Pre-evaluate a display-only subtree against the row scope (`{$row.x}` resolves although `renderChildren` uses the card scope) and drop action props. */
function evalDisplayTree(node: NormalizedSpecNode, scope: EvalScope): NormalizedSpecNode {
  const props: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(node.props)) if (!ACTION_LIKE_PROPS.has(k)) props[k] = evaluateSpecValue(v, scope)
  return { component: node.component, props, children: node.children.map((child) => evalDisplayTree(child, scope)) }
}

/** Expanded row content: display-only spec children rendered with `$row` scope, else the declared/remaining row fields as a KvGrid. */
function RowDetails({ row, expandNode, detailFields, ctx }: { row: Row; expandNode: NormalizedSpecNode | null; detailFields: Array<{ key: string; label: string }>; ctx: SpecRenderContext }): ReactNode {
  if (expandNode) {
    return <div className="jr-row-details-body">{ctx.renderChildren([expandNode])}</div>
  }
  const items = detailFields.map(({ key, label }) => {
    const v = readRowPath(row, key)
    const value = v === undefined || v === null ? '—' : typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : JSON.stringify(v) ?? String(v)
    return { key: label || key, value }
  })
  return <KvGrid items={items} />
}

/* --------------------------------------------------------------------------- */
/* Main Table                                                                   */
/* --------------------------------------------------------------------------- */

export function TableImpl({ node, ctx }: PrimitiveProps): ReactNode {
  const tableId = useId()
  const locale: 'en' | 'zh-CN' = ctx.locale === 'zh-CN' ? 'zh-CN' : 'en'
  const readOnly = ctx.readOnly === true
  const copyCtx = useMemo<SpecRenderContext>(() => ({ ...ctx, locale }), [ctx, locale])

  // ---- props (evaluated so bindings like {$data.items} work) ----
  const rawRows = useStableProp<unknown>(node, ctx, 'rows')
  const rowKeyProp = propStr(node, ctx, 'rowKey')
  const { rows, total, notices: rowNotices } = useMemo(() => parseRows(rawRows, locale), [rawRows, locale])
  const columnsRaw = useStableProp<unknown>(node, ctx, 'columns')
  const { columns, notices: colNotices } = useMemo(() => parseColumns(columnsRaw, rows[0], locale), [columnsRaw, rows[0], locale])
  const tableSortable = bool(useStableProp(node, ctx, 'sortable'))
  const defaultSortRaw = asPlainObject(useStableProp(node, ctx, 'defaultSort'))
  const searchable = bool(useStableProp(node, ctx, 'searchable'))
  const searchKeysRaw = useStableProp<unknown>(node, ctx, 'searchKeys')
  const searchKeys = Array.isArray(searchKeysRaw) ? searchKeysRaw.map((k) => str(k)).filter((k) => k !== '') : []
  const selectable = bool(useStableProp(node, ctx, 'selectable'))
  const paginationRaw = useStableProp<unknown>(node, ctx, 'pagination')
  const pagination = useMemo(() => parsePagination(paginationRaw), [paginationRaw])
  const rawSummary = useStableProp<unknown>(node, ctx, 'summary')
  // Action descriptors keep their raw JSON: their `{$selection.*}` / `{$row.*}` templates only resolve at dispatch time.
  const rawBatchActions = node.props['batchActions']
  const batchActions = (Array.isArray(rawBatchActions) ? rawBatchActions.map(asPlainObject).filter((a): a is Record<string, unknown> => a !== null) : []).slice(0, MAX_BATCH_ACTIONS)
  const expandablePropRaw = node.props['expandable']
  const expandableProp = asPlainObject(expandablePropRaw) ?? expandablePropRaw
  const expandable = expandableProp !== undefined && expandableProp !== false && expandableProp !== null
  const exportRaw = useStableProp<unknown>(node, ctx, 'exportable')
  const exportFormats: ExportFormat[] = exportRaw === true ? ['csv', 'json', 'markdown'] : Array.isArray(exportRaw) ? exportRaw.filter(isExportFormat) : exportRaw === false || exportRaw === undefined ? [] : []
  const dense = bool(useStableProp(node, ctx, 'dense'))
  const loading = bool(useStableProp(node, ctx, 'loading'))
  const empty = propStr(node, ctx, 'empty')
  const externalFilterRaw = asPlainObject(useStableProp(node, ctx, 'filter'))
  const externalFilter = externalFilterRaw
    ? { field: str(externalFilterRaw['field']), value: externalFilterRaw['value'], allValue: externalFilterRaw['allValue'] ?? 'all' }
    : null
  const onFilterChangeRaw = node.props['onFilterChange']
  const onSelectionChangeRaw = node.props['onSelectionChange']
  const rawRowActions = node.props['rowActions']
  const rowActions = Array.isArray(rawRowActions) ? rawRowActions.map(asPlainObject).filter((ra): ra is Record<string, unknown> => ra !== null) : []
  const rowActionsExpanded = bool(useStableProp(node, ctx, 'rowActionsExpanded'))
  const selectedBindRaw = useStableProp<unknown>(node, ctx, 'selectedKeys')
  const filtersRaw = useStableProp<unknown>(node, ctx, 'filters')
  const initialFilters = useMemo(() => parseFilters(filtersRaw, columns), [filtersRaw, columns])

  // ---- expansion spec: `expandable: true | { fields?: [{key,label?}] } | { children?: display nodes[] }`
  // (final contract: both forms distinct; `children` is display-only, action props stripped before render;
  // bare `true` shows the row's non-column fields).
  const expandSpec = useMemo(() => {
    if (!expandable) return { fields: [] as Array<{ key: string; label: string }>, node: null as NormalizedSpecNode | null }
    const expandObj = asPlainObject(expandableProp)
    if (expandObj && Array.isArray(expandObj['fields'])) {
      const fields = expandObj['fields'].map(asPlainObject).filter((f): f is Record<string, unknown> => f !== null && str(f['key']) !== '')
        .slice(0, MAX_EXPAND_FIELDS).map((f) => ({ key: str(f['key']), label: str(f['label'], str(f['key'])) }))
      return { fields, node: null as NormalizedSpecNode | null }
    }
    if (expandObj && Array.isArray(expandObj['children']) && expandObj['children'].length > 0) {
      const normalized = normalizeSpec({ component: 'Stack', gap: 'xs', children: expandObj['children'] }, locale)
      return { fields: [] as Array<{ key: string; label: string }>, node: normalized.degraded ? null : normalized.root }
    }
    if (Array.isArray(expandableProp)) {
      const fields = expandableProp.map(asPlainObject).filter((f): f is Record<string, unknown> => f !== null && str(f['key']) !== '')
        .slice(0, MAX_EXPAND_FIELDS).map((f) => ({ key: str(f['key']), label: str(f['label'], str(f['key'])) }))
      return { fields, node: null as NormalizedSpecNode | null }
    }
    return { fields: [] as Array<{ key: string; label: string }>, node: null as NormalizedSpecNode | null }
  }, [expandable, expandableProp, locale])

  // ---- row keys ----
  const { keys, stable: stableKeys, duplicate } = useMemo(() => resolveRowKeys(rows, rowKeyProp), [rows, rowKeyProp])

  // ---- local UI state ----
  const [search, setSearch] = useState('')
  const [sort, setSort] = useState<{ key: string; order: SortOrder } | null>(() => {
    const key = str(defaultSortRaw?.['key'])
    if (!key || !columns.some((c) => c.key === key)) return null
    const order = str(defaultSortRaw?.['order']) === 'desc' ? 'desc' : 'asc'
    return { key, order }
  })
  const [columnFilters, setColumnFilters] = useState<Map<string, ColumnFilter>>(() => new Map(initialFilters))
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(pagination?.pageSize ?? DEFAULT_PAGE_SIZE)
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => {
    const remote = selectedBindRaw
    if (Array.isArray(remote)) return new Set(remote.map((v) => String(v)))
    return new Set()
  })
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set())
  const [filterColumnKey, setFilterColumnKey] = useState<string | null>(null)
  const [feedbackEpoch, setFeedbackEpoch] = useState(0)
  // Danger gating for row/batch actions reuses the controls' `resolveDangerConfirm` model and ConfirmDialog copy,
  // so Table and Button/ActionBar agree on `variant: "danger"` / `action.confirm` semantics.
  // The table contract ALSO allows `confirm` on the action descriptor itself (`rowActions[].confirm` /
  // `batchActions[].confirm`, spec-contract.ts), which the shared model does not read — so the descriptor-level
  // value is normalised onto the action before delegating (descriptor wins: it is the more explicit position).
  const [confirmState, setConfirmState] = useState<{ title: string; description?: string; run: () => void } | null>(null)
  const gateDanger = (input: { variant?: unknown; action?: unknown; label?: string; confirm?: unknown }, fallbackTitle: string, run: () => void): void => {
    if (readOnly) return
    let action = input.action
    if (input.confirm !== undefined) {
      // Only attach when the directive is an object; a non-object action is rejected downstream by resolveSpecAction.
      if (action !== null && typeof action === 'object' && !Array.isArray(action)) action = { ...(action as Record<string, unknown>), confirm: input.confirm }
    }
    const confirm = resolveDangerConfirm({ variant: input.variant, action, label: input.label }, fallbackTitle)
    if (confirm === undefined) { run(); return }
    setConfirmState({ title: confirm.title, description: confirm.description, run })
  }

  // Reset transient per-dataset state when rows identity changes (no stable keys → drop everything index-bound).
  const datasetRef = useRef<{ rows: unknown; keys: string; stable: boolean }>({ rows: rawRows, keys: keys.join('\u0000'), stable: stableKeys })
  useEffect(() => {
    const prev = datasetRef.current
    const keysSig = keys.join('\u0000')
    if (prev.rows !== rawRows) {
      if (!prev.stable || !stableKeys) {
        // Index-derived keys would silently point at a different row after a refresh: drop everything row-bound.
        setSelected(new Set())
        setExpanded(new Set())
        // Bump the feedback epoch so stale per-row pending/error/success keys (index-based) never resolve again.
        setFeedbackEpoch((n) => n + 1)
      } else {
        const valid = new Set(keys)
        setSelected((s) => pruneSelection(s, valid))
        setExpanded((s) => pruneSelection(s, valid))
      }
      setPage((p) => (p === 1 ? p : Math.min(p, Math.max(1, Math.ceil(rows.length / pageSize)))))
      datasetRef.current = { rows: rawRows, keys: keysSig, stable: stableKeys }
    }
  }, [rawRows, keys, stableKeys, rows.length, pageSize])

  // Controlled selection echo: an external `$state.selected` change (user-driven elsewhere) re-syncs without dispatching.
  const selectedRemoteKey = Array.isArray(selectedBindRaw) ? JSON.stringify([...new Set(selectedBindRaw.map((v) => String(v)))].sort()) : null
  useEffect(() => {
    if (selectedRemoteKey === null) return
    const next = new Set(JSON.parse(selectedRemoteKey) as string[])
    setSelected((prev) => (prev.size === next.size && [...prev].every((k) => next.has(k)) ? prev : next))
  }, [selectedRemoteKey])

  // ---- dispatch helpers (user interaction only) ----
  const dispatchLocal = useCallback((rawAction: unknown, extra: Record<string, unknown>, pendingKey: string) => {
    const directive = asPlainObject(rawAction)
    if (!directive || !LOCAL_DIRECTIVE_TYPES.has(str(directive['type']))) {
      ctx.notify?.(jrTr(locale, 'Table filter/selection callbacks only support local state:set / state:reset directives', '表格筛选/选中回调仅支持本地 state:set / state:reset 指令'), 'warning')
      return
    }
    void ctx.runAction(rawAction, { ...ctx.scope, ...extra }, pendingKey)
  }, [ctx, locale])

  // ---- derived: filter → sort → paginate ----
  const searchableColumns = useMemo(() => {
    const all = columns.map((c) => ({ key: c.key, format: c.format }))
    if (searchKeys.length === 0) return all
    return searchKeys.map((k) => all.find((c) => c.key === k)).filter((c): c is { key: string; format: CellFormat } => c !== undefined)
  }, [columns, searchKeys])

  const filtered = useMemo(() => {
    let out = rows.filter((row) => matchesExternalFilter(row, externalFilter))
    if (search.trim() !== '') out = out.filter((row) => matchesSearch(row, search, searchableColumns))
    if (columnFilters.size > 0) {
      out = out.filter((row) => {
        for (const [key, filter] of columnFilters) {
          const column = columns.find((c) => c.key === key)
          if (!column) continue
          const isRange = filter.value !== null && typeof filter.value === 'object' && !Array.isArray(filter.value) && !(filter.value instanceof Set)
          if (isRange) {
            const r = filter.value as { min?: unknown; max?: unknown; from?: unknown; to?: unknown }
            const range = column.format === 'date'
              ? { min: r.from !== undefined && r.from !== null && r.from !== '' ? toDateMs(r.from) : undefined, max: r.to !== undefined && r.to !== null && r.to !== '' ? toDateMs(`${String(r.to)}T23:59:59`) : undefined }
              : { min: r.min === undefined || r.min === null || r.min === '' ? undefined : toNumber(r.min), max: r.max === undefined || r.max === null || r.max === '' ? undefined : toNumber(r.max) }
            if (!matchesRange(row, column, range)) return false
          } else if (!matchesColumnFilter(row, key, column.format, filter)) {
            return false
          }
        }
        return true
      })
    }
    if (sort) {
      const column = columns.find((c) => c.key === sort.key)
      if (column) {
        const { key, order } = sort
        out = [...out].sort((a, b) => compareCellValues(readRowPath(a, key), readRowPath(b, key), column.format, locale) * (order === 'desc' ? -1 : 1))
      }
    }
    return out
  }, [rows, externalFilter, search, searchableColumns, columnFilters, columns, sort, locale])

  const paged = pagination ? pageSlice(filtered, page, pageSize) : null
  const visible = paged ? paged.slice : filtered
  const keyForVisibleRow = useCallback((row: Row) => { const idx = rows.indexOf(row); return idx >= 0 ? keys[idx]! : '' }, [rows, keys])
  const visibleKeys = useMemo(() => visible.map((row) => keyForVisibleRow(row)), [visible, keyForVisibleRow])

  // ---- summary over filtered (not paged) rows ----
  const summary = useMemo(() => computeSummary(filtered, columns, rawSummary), [filtered, columns, rawSummary])

  // ---- selection helpers ----
  const selectedCount = selected.size
  const allVisibleSelected = visibleKeys.length > 0 && visibleKeys.every((k) => selected.has(k))
  const someVisibleSelected = visibleKeys.some((k) => selected.has(k))
  const emitSelection = useCallback((next: ReadonlySet<string>) => {
    if (onSelectionChangeRaw === undefined) return
    const selectedRows = rows.filter((_, i) => next.has(keys[i]!))
    dispatchLocal(onSelectionChangeRaw, { $selection: { keys: [...next], rows: selectedRows }, $rows: selectedRows }, `${tableId}-selection`)
  }, [onSelectionChangeRaw, rows, keys, dispatchLocal, tableId])
  const toggleAllVisible = (): void => {
    const next = new Set(selected)
    if (allVisibleSelected) for (const k of visibleKeys) next.delete(k)
    else for (const k of visibleKeys) next.add(k)
    setSelected(next)
    emitSelection(next)
  }
  const invertVisible = (): void => {
    const next = new Set(selected)
    for (const k of visibleKeys) { if (next.has(k)) next.delete(k); else next.add(k) }
    setSelected(next)
    emitSelection(next)
  }
  const toggleRow = (key: string): void => {
    const next = toggleSelection(selected, key)
    setSelected(next)
    emitSelection(next)
  }

  const onFilterChangeRef = useRef(onFilterChangeRaw)
  onFilterChangeRef.current = onFilterChangeRaw
  const emitFilterChange = useCallback((nextSearch: string, nextFilters: Map<string, ColumnFilter>) => {
    const raw = onFilterChangeRef.current
    if (raw === undefined) return
    dispatchLocal(raw, { $filter: { search: nextSearch, column: Object.fromEntries(nextFilters), external: externalFilter } }, `${tableId}-filter`)
  }, [dispatchLocal, externalFilter, tableId])

  const onSearchChange = (value: string): void => { setSearch(value); setPage(1); emitFilterChange(value, columnFilters) }
  const applyColumnFilter = (key: string, filter: ColumnFilter | null): void => {
    setColumnFilters((prev) => { const n = new Map(prev); if (filter) n.set(key, filter); else n.delete(key); return n })
    setPage(1)
    setFilterColumnKey(null)
    const next = new Map(columnFilters)
    if (filter) next.set(key, filter); else next.delete(key)
    emitFilterChange(search, next)
  }

  const toggleSort = (key: string): void => {
    setSort((prev) => prev === null || prev.key !== key ? { key, order: 'asc' } : prev.order === 'asc' ? { key, order: 'desc' } : null)
    setPage(1)
  }

  // ---- export ----
  const exportColumns = columns.map((c) => ({ key: c.key, label: c.label, format: c.format, decimals: c.decimals }))
  const filename = propStr(node, ctx, 'exportFilename') || 'table'
  // Export serialization is deferred to the click (CopyButton options are only labels here): never pre-build
  // large outputs during render. Errors are surfaced inline after the user invokes export.
  const [exportErrorText, setExportErrorText] = useState<string | null>(null)
  const copyExport = useCallback((format: ExportFormat): void => {
    let text: string
    try {
      text = serializeTableRows(filtered, exportColumns, format, locale)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      setExportErrorText(message)
      return
    }
    setExportErrorText(null)
    void copyToClipboard(text).then((ok) => {
      if (!ok) ctx.notify?.(jrTr(locale, 'Copy failed', '复制失败'), 'error')
    })
  }, [filtered, exportColumns, locale, ctx])
  const exportOptions = exportFormats.map((format) => ({
    id: `export-${format}`,
    format,
    label: format === 'csv' ? tc(copyCtx, 'exportCsv') : format === 'json' ? tc(copyCtx, 'exportJson') : tc(copyCtx, 'exportMarkdown'),
    icon: 'download' as const,
    description: filename,
  }))

  // ---- render ----
  const colSpan = Math.max(1, columns.length + (selectable ? 1 : 0) + (expandable ? 1 : 0) + (rowActions.length > 0 ? 1 : 0))
  const tableLabel = propStr(node, ctx, 'title') || undefined
  // Read-only preview: the table stays fully browsable (sort/paginate/expansion of already-rendered rows are not
  // mutations) but every control that dispatches, exports or edits selection is disabled or hidden.
  const showToolbar = searchable || (exportFormats.length > 0 && !readOnly)
  const activeFilterCount = columnFilters.size + (externalFilter && externalFilter.value !== externalFilter.allValue && externalFilter.value !== null && externalFilter.value !== undefined && !(typeof externalFilter.value === 'string' && (externalFilter.value === '*' || externalFilter.value.toLowerCase() === 'all')) ? 1 : 0)
  const summaryLabelCell = columns[0]?.key
  const summaryByColumn = new Map(summary.cells.filter((c) => columns.some((col) => col.key === c.key)).map((c) => [c.key, c]))

  return (
    <div className={dense ? 'jr-table-wrap jr-table-dense' : 'jr-table-wrap'} data-table-id={tableId}>
      <LimitNotices notices={[...rowNotices, ...colNotices]} />
      {(duplicate || !stableKeys) && (
        <div className="jr-muted jr-table-hint" role="status">{tc(copyCtx, duplicate ? 'duplicateRowKey' : 'unstableRowKey')}</div>
      )}
      {showToolbar && (
        <div className="jr-table-toolbar" role="toolbar" aria-label={tableLabel ?? 'Table'}>
          {searchable && (
            <SearchBox size="sm" value={search} onChange={onSearchChange} disabled={readOnly} placeholder={propStr(node, ctx, 'searchPlaceholder') || tc(copyCtx, 'searchPlaceholder')} ariaLabel={tc(copyCtx, 'searchPlaceholder')} />
          )}
          {columns.some((c) => c.filterable) && (
            <span className="jr-toolbar-meta">
              {activeFilterCount > 0 && <Badge tone="accent">{tc(copyCtx, 'filterLabel')} · {activeFilterCount}</Badge>}
            </span>
          )}
          {exportErrorText !== null && !readOnly && (
            <span className="jr-export-error" role="status">
              <HelmxIcon name="alert-triangle" size={12} />
              <span className="selectable">{tc(copyCtx, 'exportTooLarge')}{exportErrorText}</span>
            </span>
          )}
          {exportOptions.length > 0 && !readOnly && (
            <span className="jr-toolbar-actions">
              {exportOptions.length === 1 ? (
                <Button size="sm" variant="secondary" icon="download" onClick={() => copyExport(exportOptions[0]!.format)}>
                  <span className="pane-action-label">{tc(copyCtx, 'export')}</span>
                </Button>
              ) : (
                <DropdownMenuRoot>
                  <DropdownMenuTrigger asChild>
                    <Button size="sm" variant="secondary" icon="download">
                      <span className="pane-action-label">{tc(copyCtx, 'export')}</span>
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" portalled>
                    {exportOptions.map((o) => (
                      <DropdownMenuItem key={o.id} icon="download" onSelect={() => copyExport(o.format)}>
                        {o.label}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenuRoot>
              )}
            </span>
          )}
        </div>
      )}
      {loading ? <LoadingState /> : (
        <div className="helmx-table-wrap jr-table-scroll">
          <table className="helmx-table jr-table" aria-label={tableLabel} aria-busy={loading || undefined}>
            <thead>
              <tr>
                {selectable && (
                  <th scope="col" className="jr-table-select-col">
                    <Checkbox
                      checked={allVisibleSelected} indeterminate={!allVisibleSelected && someVisibleSelected} disabled={readOnly || visibleKeys.length === 0}
                      aria-label={tc(copyCtx, 'selectAll')} onChange={toggleAllVisible}
                    />
                  </th>
                )}
                {columns.map((column) => (
                  <HeaderCell
                    key={column.key} column={column} label={column.label} align={column.align} filterLabel={tc(copyCtx, 'filterLabel')}
                    sort={sort} onSort={readOnly || !(column.sortable || tableSortable) ? null : () => toggleSort(column.key)}
                    filterActive={columnFilters.has(column.key)} onOpenFilter={readOnly || !column.filterable ? null : () => setFilterColumnKey((k) => (k === column.key ? null : column.key))}
                  />
                ))}
                {expandable && <th scope="col" className="jr-table-expand-col"><span className="helmx-sr-only">{tc(copyCtx, 'details')}</span></th>}
                {rowActions.length > 0 && <th scope="col" className="jr-table-actions-col">{tc(copyCtx, 'actions')}</th>}
              </tr>
              {filterColumnKey !== null && columns.some((c) => c.key === filterColumnKey) && (
                <tr className="jr-filter-row">
                  <th scope="col" colSpan={colSpan}>
                    <FilterPanel
                      key={filterColumnKey}
                      column={columns.find((c) => c.key === filterColumnKey)!} rows={rows} locale={locale}
                      initial={columnFilters.get(filterColumnKey)}
                      onApply={(f) => applyColumnFilter(filterColumnKey, f)} onClear={() => applyColumnFilter(filterColumnKey, null)}
                    />
                  </th>
                </tr>
              )}
            </thead>
            <tbody>
              {visible.length === 0 && (
                <tr><td colSpan={colSpan} className="jr-table-empty">
                  <EmptyState compact title={empty || (search || columnFilters.size > 0 ? tc(copyCtx, 'noRowsAfterFilter') : tr(copyCtx, JR_COPY.tableEmpty))} />
                </td></tr>
              )}
              {visible.map((row) => {
                const key = keyForVisibleRow(row)
                const rowScope: EvalScope = { ...ctx.scope, $row: row }
                const isExpanded = expanded.has(key)
                const detailFields = expandSpec.fields.length > 0
                  ? expandSpec.fields
                  : Object.keys(row).filter((k) => !columns.some((c) => c.key === k)).slice(0, MAX_EXPAND_FIELDS).map((k) => ({ key: k, label: k }))
                const rowCtx: SpecRenderContext = ctx
                const expandNodeForRow = expandSpec.node ? evalDisplayTree(expandSpec.node, rowScope) : null
                return (
                  <RowGroup key={key}>
                    <tr className={isExpanded ? 'jr-row jr-row-expanded' : selected.has(key) ? 'jr-row jr-row-selected' : 'jr-row'} data-row-key={key}>
                      {selectable && (
                        <td className="jr-table-select-col">
                          <Checkbox checked={selected.has(key)} disabled={readOnly} aria-label={`${tc(copyCtx, 'selectRow')} ${key}`} onChange={() => toggleRow(key)} />
                        </td>
                      )}
                      {columns.map((column) => (
                        <td key={column.key} className={`jr-align-${column.align}`} data-label={column.label}>
                          <TableCell column={column} row={row} locale={locale} />
                        </td>
                      ))}
                      {expandable && (
                        <td className="jr-table-expand-col">
                          <IconButton
                            size="xs" variant="ghost" icon={isExpanded ? 'chevron-down' : 'chevron-right'} disabled={readOnly}
                            label={isExpanded ? tc(copyCtx, 'collapseRow') : tc(copyCtx, 'expandRow')} aria-expanded={isExpanded}
                            onClick={() => setExpanded((prev) => toggleSelection(prev, key))}
                          />
                        </td>
                      )}
                      {rowActions.length > 0 && (
                        <td className="jr-table-actions-cell">
                          <div className="jr-row-actions">
                            {rowActions.slice(0, rowActionsExpanded ? rowActions.length : 3).map((ra, k) => {
                              const pendingKey = `${tableId}-e${feedbackEpoch}-row-${key}-${k}`
                              const label = str(evalIn(ra['label'], rowScope), tr(copyCtx, JR_COPY.actionFallback))
                              const error = ctx.actionError?.(pendingKey)
                              return (
                                <span key={k} className="jr-row-action">
                                  <Button
                                    size="xs" disabled={readOnly} pending={ctx.isPending(pendingKey)} icon={ctx.isSucceeded?.(pendingKey) === true ? 'check' : undefined}
                                    variant={ownProp(ROW_ACTION_VARIANTS, str(evalIn(ra['tone'], rowScope))) ?? 'secondary'}
                                    onClick={() => gateDanger({ variant: ra['variant'] ?? ra['tone'], action: ra['action'], label, confirm: ra['confirm'] ?? ra['dangerConfirm'] }, jrCopy('confirmTitle', locale), () => ctx.runAction(ra['action'], rowScope, pendingKey))}
                                    title={label}
                                  >
                                    {label}
                                  </Button>
                                  {error !== undefined && (
                                    <InlineActionError message={error} ctx={copyCtx} pending={ctx.isPending(pendingKey)} onRetry={readOnly || ctx.retryAction === undefined ? undefined : () => ctx.retryAction?.(pendingKey)} />
                                  )}
                                </span>
                              )
                            })}
                          </div>
                        </td>
                      )}
                    </tr>
                    {expandable && isExpanded && (
                      <tr className="jr-row-details" data-row-key={`${key}::details`}>
                        <td colSpan={colSpan}>
                          <RowDetails row={row} expandNode={expandNodeForRow} detailFields={detailFields} ctx={rowCtx} />
                        </td>
                      </tr>
                    )}
                  </RowGroup>
                )
              })}
            </tbody>
            {summary.cells.length > 0 && (
              <tfoot>
                <tr className="jr-table-summary">
                  {selectable && <td />}
                  {columns.map((column) => {
                    const cell = summaryByColumn.get(column.key)
                    const aggLabel = tc(copyCtx, cell?.kind === 'avg' ? 'aggAvg' : cell?.kind === 'count' ? 'aggCount' : cell?.kind === 'min' ? 'aggMin' : cell?.kind === 'max' ? 'aggMax' : 'aggSum')
                    return (
                      <td key={column.key} className={`jr-align-${column.align}`}>
                        {cell ? (
                          <span className="jr-summary-cell">
                            <span className="jr-muted jr-summary-label">{cell.label || aggLabel}</span>
                            <span className="tabular-nums">{cell.value === undefined ? '—' : formatSpecValue(cell.value, { format: cell.kind === 'count' ? 'integer' : column.format, locale, ...(cell.kind === 'count' ? { decimals: 0 } : column.decimals !== undefined ? { decimals: column.decimals } : {}) })}</span>
                          </span>
                        ) : column.key === summaryLabelCell ? <span className="jr-muted jr-summary-label">{tc(copyCtx, 'summaryLabel')}</span> : null}
                    </td>
                    )
                  })}
                  {expandable && <td />}
                  {rowActions.length > 0 && <td />}
                </tr>
                {summary.notices.length > 0 && <tr><td colSpan={colSpan}><LimitNotices notices={summary.notices} /></td></tr>}
              </tfoot>
            )}
          </table>
        </div>
      )}
      {selectable && selectedCount > 0 && batchActions.length > 0 && (
        <BatchBar
          className="jr-table-batch" selectedCount={selectedCount}
          selectedLabel={fill(tc(copyCtx, 'selectedCount'), { count: selectedCount })}
          exitLabel={tc(copyCtx, 'clearSelection')} exitDisabled={readOnly} onExit={readOnly ? undefined : () => { const next = new Set<string>(); setSelected(next); emitSelection(next) }}
          actions={
            <>
              {batchActions.map((a, i) => {
                const pendingKey = `${tableId}-batch-${i}`
                const selectedRows = rows.filter((_, idx) => selected.has(keys[idx]!))
                const scope: EvalScope = { ...ctx.scope, $selection: { keys: [...selected], rows: selectedRows }, $rows: selectedRows }
                const label = str(evalIn(a['label'], scope), tr(copyCtx, JR_COPY.actionFallback))
                return (
                  <Button
                    key={i} size="sm" disabled={readOnly} pending={ctx.isPending(pendingKey)} icon={ctx.isSucceeded?.(pendingKey) === true ? 'check' : str(evalIn(a['icon'], scope)) || undefined}
                    variant={ownProp(BATCH_VARIANTS, str(evalIn(a['variant'], scope))) ?? 'secondary'}
                    onClick={() => gateDanger({ variant: a['variant'], action: a['action'], label, confirm: a['confirm'] ?? a['dangerConfirm'] }, jrCopy('confirmTitle', locale), () => ctx.runAction(a['action'], scope, pendingKey))}
                  >
                    {label}
                  </Button>
                )
              })}
              <Button size="sm" variant="ghost" disabled={readOnly || visibleKeys.length === 0} onClick={invertVisible}>{tc(copyCtx, 'invertSelection')}</Button>
            </>
          }
        />
      )}
      <ConfirmDialog
        open={confirmState !== null}
        onOpenChange={(open) => { if (!open) setConfirmState(null) }}
        title={confirmState?.title ?? jrCopy('confirmTitle', locale)}
        description={confirmState?.description}
        danger
        confirmText={jrCopy('confirmOk', locale)}
        cancelText={jrCopy('confirmCancel', locale)}
        onConfirm={() => { const run = confirmState?.run; setConfirmState(null); run?.() }}
        onCancel={() => setConfirmState(null)}
      />
      {pagination && (
        <div className="jr-table-pagination" role="group" aria-label={tc(copyCtx, 'pageSize')}>
          <span className="jr-muted tabular-nums">
            {filtered.length === 0 ? fill(tc(copyCtx, 'pageEmpty'), { total: total }) : fill(tc(copyCtx, 'pageRange'), { start: (paged!.start + 1), end: paged!.end, total: filtered.length })}
          </span>
          <Select
            size="sm" aria-label={tc(copyCtx, 'pageSize')} value={String(pageSize)}
            options={pagination.pageSizeOptions.map((n) => ({ label: String(n), value: String(n) }))}
            onChange={(e) => { const n = Number(e.target.value); if (Number.isFinite(n)) { setPageSize(n); setPage(1) } }}
          />
          <IconButton size="sm" variant="ghost" icon="chevron-left" label={tc(copyCtx, 'previousPage')} title={readOnly ? readOnlyTitle(ctx) : undefined} disabled={readOnly || paged!.page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))} />
          <span className="tabular-nums" aria-live="polite">{fill(tc(copyCtx, 'pageLabel'), { page: paged!.page, count: paged!.pageCount })}</span>
          <IconButton size="sm" variant="ghost" icon="chevron-right" label={tc(copyCtx, 'nextPage')} title={readOnly ? readOnlyTitle(ctx) : undefined} disabled={readOnly || paged!.page >= paged!.pageCount} onClick={() => setPage((p) => Math.min(paged!.pageCount, p + 1))} />
        </div>
      )}
    </div>
  )
}

/** Fragment alias so React keys stay on a single wrapper for row + details pairs. */
function RowGroup({ children }: { children: ReactNode }): ReactNode {
  return <>{children}</>
}
