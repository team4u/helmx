/**
 * builtin:openui `Table` primitive (Fast Refresh compliant: exports components + types only).
 * Declarative data table: sort, instant search, column filters, external `filter` linkage, stable rowKey,
 * cross-page selection with batch actions, pagination, summary row, cell formatting/badge/progress,
 * export (copy CSV/JSON/Markdown), row expansion and narrow-screen stacking.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Badge, BatchBar, Button, Callout, Checkbox, DropdownMenuContent, DropdownMenuItem, DropdownMenuRoot, DropdownMenuTrigger, EmptyState, HelmxIcon, IconButton, Input, KvGrid, LoadingState, SearchBox, Select, copyToClipboard, isImeComposingEvent,
  type BadgeTone,
} from '@helmx/ui'
import type { EvalScope } from './primitive-context.ts'
import { CARD_COPY, cardCopy, cardTr } from './copy.ts'
import { ActionConfirmation, InlineActionError, readOnlyTitle } from './control-feedback.tsx'
import { resolveActionDescriptor } from './prop-resolver.ts'
import type { ActionPlan } from '@openuidev/lang-core'
import { asPlainObject, bool, propStr, str, tr, type SpecRenderContext } from './primitive-context.ts'
import { formatSpecValue } from './data-format.ts'
import {
  DEFAULT_PAGE_SIZE, MAX_BATCH_ACTIONS, MAX_EXPAND_FIELDS, computeSummary, compareCellValues,
  enumValues, formatCellForSearch, inferBadgeTone, isExportFormat, matchesColumnFilter, matchesExternalFilter, matchesSearch,
  pageSlice, parseColumns, parseFilters, parsePagination, parseRows, pruneSelection, readRowPath, resolveRowKeys, serializeTableRows,
  toggleSelection, toNumber, toDateMs, unkeyedRowIdentities,
  type CellFormat, type ColumnFilter, type ColumnSpec, type ExportFormat, type SortOrder, type TableLimitsNotice,
} from './table-model.ts'
import type { SpecImplProps } from './spec-primitives.tsx'
import './table.css'

type Row = Record<string, unknown>

const sameKeys = (a: string[], b: string[]) => a.length === b.length && a.every((key, i) => key === b[i])

const LOCAL_DIRECTIVE_TYPES = new Set(['set', 'reset'])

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
  duplicateRowKey: { en: 'rowKey values are not unique; selection and expansion are reset when data changes', 'zh-CN': 'rowKey 不唯一，数据变化时将重置选中与展开' },
  unstableRowKey: { en: 'no stable rowKey (id/key) found; selection and expansion are reset when data changes', 'zh-CN': '未找到稳定行键（id/key），数据变化时将重置选中与展开' },
  noRowsAfterFilter: { en: 'No rows match the current filters', 'zh-CN': '没有符合当前筛选的行' },
  localOnlyDirective: { en: 'Table filter/selection callbacks only support local @Set / @Reset directives', 'zh-CN': '表格筛选/选中回调仅支持本地 @Set / @Reset 指令' },
  details: { en: 'Details', 'zh-CN': '详情' },
} as const

type TableCopyKey = keyof typeof TABLE_COPY
const tc = (ctx: SpecRenderContext, key: TableCopyKey): string => tr(ctx, TABLE_COPY[key])
const fill = (text: string, vars: Record<string, string | number>): string => {
  let out = text
  for (const [k, v] of Object.entries(vars)) out = out.replaceAll(`{${k}}`, String(v))
  return out
}

function LimitNotices({ notices }: { notices: TableLimitsNotice[] }): ReactNode {
  if (notices.length === 0) return null
  return (
    <Callout tone="warn">
      {notices.map((n, i) => <div key={`${n.kind}-${i}`}>{n.message}</div>)}
    </Callout>
  )
}

/** Sortable / filterable column header button with `aria-sort` driven from the table context. */
function HeaderCell({ column, ctx, sort, onSort, filterActive, filterOpen, onOpenFilter }: {
  column: ColumnSpec; ctx: SpecRenderContext
  sort: { key: string; order: SortOrder } | null
  onSort: (() => void) | null
  filterActive: boolean
  filterOpen: boolean
  onOpenFilter: ((trigger: HTMLButtonElement) => void) | null
}): ReactNode {
  const { label } = column
  const order = sort?.key === column.key ? sort.order : null
  const icon = order === 'asc' ? 'chevron-up' : order === 'desc' ? 'chevron-down' : 'chevrons-up-down'
  const sortLabel = `${tc(ctx, 'sortBy')} ${label}`
  return (
    <th scope="col" aria-sort={order === 'asc' ? 'ascending' : order === 'desc' ? 'descending' : undefined} style={column.width ? { width: column.width } : undefined}>
      <span className={`openui-th-inner openui-align-${column.align}`}>
        {onSort ? (
          <Button size="sm" variant="ghost" className="openui-th-btn" onClick={onSort} aria-label={sortLabel} title={sortLabel}>
            <span>{label}</span>
            <HelmxIcon name={icon} size={13} className="openui-th-icon" />
          </Button>
        ) : <span>{label}</span>}
        {onOpenFilter && (
          <IconButton
            size="sm" icon="list-filter" className="openui-th-filter" active={filterActive}
            label={`${tc(ctx, 'filterLabel')} ${label}`} aria-expanded={filterOpen} onClick={(e) => onOpenFilter(e.currentTarget)}
          />
        )}
      </span>
    </th>
  )
}

/** Inline column filter: enum checklist, numeric range or date range (local draft applied on confirm). */
function FilterPanel({ column, rows, initial, locale, onApply }: {
  column: ColumnSpec; rows: Row[]; initial: ColumnFilter | undefined; locale: 'en' | 'zh-CN'
  onApply: (filter: ColumnFilter | null) => void
}): ReactNode {
  const copyCtx = { locale } as SpecRenderContext
  // The inline panel may be many wrapped header lines away from its trigger.
  const panel = useRef<HTMLDivElement>(null)
  useEffect(() => { panel.current?.focus() }, [])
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
    <div ref={panel} tabIndex={-1} className="openui-filter-panel" role="group" aria-label={`${tc(copyCtx, 'filterLabel')} ${column.label}`}>
      <span className="openui-filter-title">{tc(copyCtx, 'filterLabel')} · {column.label}</span>
      {!numeric && !date && (
        enumInfo.values.length === 0 ? <div className="openui-table-muted">{tc(copyCtx, 'filterNoOptions')}</div> : (
          <div className="openui-filter-options">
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
        <div className="openui-filter-range">
          <Input size="sm" type="number" aria-label={tc(copyCtx, 'filterMin')} placeholder={tc(copyCtx, 'filterMin')} value={minRaw} onChange={(e) => setMinRaw(e.target.value)} />
          <span className="openui-table-muted">–</span>
          <Input size="sm" type="number" aria-label={tc(copyCtx, 'filterMax')} placeholder={tc(copyCtx, 'filterMax')} value={maxRaw} onChange={(e) => setMaxRaw(e.target.value)} />
        </div>
      )}
      {date && (
        <div className="openui-filter-range openui-filter-dates">
          <label>{tc(copyCtx, 'filterFrom')}<Input size="sm" type="date" value={fromRaw} onChange={(e) => setFromRaw(e.target.value)} /></label>
          <label>{tc(copyCtx, 'filterTo')}<Input size="sm" type="date" value={toRaw} onChange={(e) => setToRaw(e.target.value)} /></label>
        </div>
      )}
      {enumInfo.truncated && <div className="openui-table-muted openui-filter-hint">{tc(copyCtx, 'filterTooMany')}</div>}
      {invalidNumber && <div className="openui-filter-error" role="alert">{tc(copyCtx, 'filterInvalidNumber')}</div>}
      {invalidDate && <div className="openui-filter-error" role="alert">{tc(copyCtx, 'filterInvalidDate')}</div>}
      <div className="openui-filter-actions">
        <Button size="sm" variant="ghost" onClick={() => onApply(null)}>{tc(copyCtx, 'filterClear')}</Button>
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
      <span className="openui-cell-progress" role="img" aria-label={`${pct}%`}>
        <span className="openui-progress-track"><span className="openui-progress-fill" style={{ width: `${ratio * 100}%` }} /></span>
        <span className="openui-progress-value tabular-nums">{pct}%</span>
      </span>
    )
  }
  const text = value === undefined || value === null ? '—' : formatCellForSearch(value, column.format, locale, column.decimals)
  return column.mono ? <span className="mono">{text}</span> : <>{text}</>
}

/** Expanded row content: display-only spec children rendered with `$row` scope, else the declared/remaining row fields as a KvGrid. */
function RowDetails({ row, expandNode, detailFields, ctx }: { row: Row; expandNode: unknown; detailFields: Array<{ key: string; label: string }>; ctx: SpecRenderContext }): ReactNode {
  if (expandNode) {
    return <div className="openui-row-details-body">{ctx.renderChildren(expandNode, { $row: row })}</div>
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

export function TableImpl({ node, ctx, resolved }: SpecImplProps): ReactNode {
  const reactId = useId()
  const tableId = ctx.controlId ?? reactId
  const locale: 'en' | 'zh-CN' = ctx.locale === 'zh-CN' ? 'zh-CN' : 'en'
  const readOnly = ctx.readOnly === true
  const copyCtx = useMemo<SpecRenderContext>(() => ({ ...ctx, locale }), [ctx, locale])

  // Data props have already been evaluated by OpenUI.
  const rawRows = resolved['rows']
  const rowKeyProp = str(resolved['rowKey'])
  const { rows, total, notices: rowNotices } = useMemo(() => parseRows(rawRows, locale), [rawRows, locale])
  const columnsRaw = resolved['columns']
  const { columns, notices: colNotices } = useMemo(() => parseColumns(columnsRaw, rows[0], locale), [columnsRaw, rows[0], locale])
  const tableSortable = bool(resolved['sortable'])
  const defaultSortRaw = asPlainObject(resolved['defaultSort'])
  const searchable = bool(resolved['searchable'])
  const searchKeysRaw = resolved['searchKeys']
  const searchKeys = Array.isArray(searchKeysRaw) ? searchKeysRaw.map((k) => str(k)).filter((k) => k !== '') : []
  const selectable = bool(resolved['selectable'])
  const paginationRaw = resolved['pagination']
  const pagination = useMemo(() => parsePagination(paginationRaw), [paginationRaw])
  const rawSummary = resolved['summary']
  // Row and batch gestures resolve @Event only after the user chooses a target.
  const rawBatchActions = node.props['batchActions']
  const batchActions = (Array.isArray(rawBatchActions) ? rawBatchActions.map(asPlainObject).filter((a): a is Record<string, unknown> => a !== null) : []).slice(0, MAX_BATCH_ACTIONS)
  const expandableProp = node.props['expandable']
  const expandable = expandableProp !== undefined && expandableProp !== false && expandableProp !== null
  const exportRaw = resolved['exportable']
  const exportFormats: ExportFormat[] = exportRaw === true ? ['csv', 'json', 'markdown'] : Array.isArray(exportRaw) ? exportRaw.filter(isExportFormat) : []
  const dense = bool(resolved['dense'])
  const loading = bool(resolved['loading'])
  const empty = propStr(node, ctx, 'empty')
  const externalFilterRaw = asPlainObject(resolved['filter'])
  const externalFilter = externalFilterRaw
    ? { field: str(externalFilterRaw['field']), value: externalFilterRaw['value'], allValue: externalFilterRaw['allValue'] ?? 'all' }
    : null
  const onFilterChangeRaw = node.props['onFilterChange']
  const onSelectionChangeRaw = node.props['onSelectionChange']
  const rawRowActions = node.props['rowActions']
  const rowActions = Array.isArray(rawRowActions) ? rawRowActions.map(asPlainObject).filter((ra): ra is Record<string, unknown> => ra !== null) : []
  const rowActionsExpanded = bool(resolved['rowActionsExpanded'])
  const selectedBindRaw = resolved['selectedKeys']
  const filtersRaw = resolved['filters']
  const initialFilters = useMemo(() => parseFilters(filtersRaw, columns), [filtersRaw, columns])

  // ---- expansion spec: `expandable: true | { fields?: [{key,label?}] } | { children?: display nodes[] }`
  // (final contract: both forms distinct; `children` is display-only, action props rejected before render;
  // bare `true` shows the row's non-column fields).
  const expandSpec = useMemo(() => {
    if (!expandable) return { fields: [] as Array<{ key: string; label: string }>, node: null as unknown }
    const expandObj = asPlainObject(expandableProp)
    const fieldsRaw = Array.isArray(expandableProp) ? expandableProp : expandObj?.['fields']
    if (Array.isArray(fieldsRaw)) {
      const fields = fieldsRaw.map(asPlainObject).filter((f): f is Record<string, unknown> => f !== null && str(f['key']) !== '')
        .slice(0, MAX_EXPAND_FIELDS).map((f) => ({ key: str(f['key']), label: str(f['label'], str(f['key'])) }))
      return { fields, node: null as unknown }
    }
    if (expandObj && Array.isArray(expandObj['children']) && expandObj['children'].length > 0) {
      return { fields: [] as Array<{ key: string; label: string }>, node: expandObj['children'] }
    }
    return { fields: [] as Array<{ key: string; label: string }>, node: null as unknown }
  }, [expandable, expandableProp, locale])

  // ---- row keys ----
  const { keys, stable: stableKeys, duplicate } = useMemo(() => resolveRowKeys(rows, rowKeyProp), [rows, rowKeyProp])

  // Index keys remain public for selection. Action feedback follows the row even if its index changes.
  const identities = useMemo(() => stableKeys ? keys.map(key => `row-${key}`)
    : unkeyedRowIdentities(rows).map(id => `record-${id}`), [rows, keys, stableKeys])
  const rowByKey = useMemo(() => new Map(keys.map((key, i) => [key, {
    key, row: rows[i]!, identity: identities[i]!,
  }])), [keys, rows, identities])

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
  const remoteKeys = useMemo(() => Array.isArray(selectedBindRaw) ? [...new Set(selectedBindRaw.map(String))] : null, [selectedBindRaw])
  const [localSelection, setSelected] = useState<ReadonlySet<string>>(() => pruneSelection(new Set(remoteKeys), rowByKey))
  const selected = pruneSelection(localSelection, rowByKey)
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set())
  const filterTrigger = useRef<HTMLButtonElement>(null)
  const [filterColumnKey, setFilterColumnKey] = useState<string | null>(null)

  // Compare the input keys before pruning so even an all-invalid external edit clears local selection.
  const datasetRef = useRef({ identities, stableKeys, remoteKeys })
  useEffect(() => {
    const prev = datasetRef.current
    datasetRef.current = { identities, stableKeys, remoteKeys }
    const reset = (!prev.stableKeys || !stableKeys) && !sameKeys(prev.identities, identities)
    if (remoteKeys && (!prev.remoteKeys || !sameKeys(prev.remoteKeys, remoteKeys))) {
      setSelected(pruneSelection(new Set(remoteKeys), rowByKey))
    } else {
      setSelected(s => reset ? new Set() : pruneSelection(s, rowByKey))
    }
    setExpanded(s => reset ? new Set() : pruneSelection(s, rowByKey))
    setPage(p => Math.min(p, Math.max(1, Math.ceil(rows.length / pageSize))))
  }, [identities, stableKeys, remoteKeys, rowByKey, rows.length, pageSize])

  // A confirmation is only valid for the original row or the exact batch the user saw.
  const selectedIds = [...selected].map(key => rowByKey.get(key)!.identity)
  const [confirmState, setConfirmState] = useState<{
    title: string; description?: string; target: string | string[]; run: () => void
  } | null>(null)
  const gateDanger = (confirm: { title: string; description?: string } | undefined, target: string | string[], run: () => void): void => {
    if (readOnly) return
    if (confirm === undefined) { run(); return }
    setConfirmState({ ...confirm, target, run })
  }
  const canConfirm = !readOnly && confirmState !== null && (typeof confirmState.target === 'string'
    ? identities.includes(confirmState.target) : sameKeys(confirmState.target, selectedIds))
  useEffect(() => { if (!canConfirm) setConfirmState(null) }, [canConfirm])

  // ---- dispatch helpers (user interaction only) ----
  const dispatchLocal = useCallback((rawAction: unknown, extra: Record<string, unknown>, pendingKey: string) => {
    const directive = (rawAction as ActionPlan | null)?.steps?.[0]
    if (!directive || !LOCAL_DIRECTIVE_TYPES.has(str(directive['type']))) {
      ctx.notify?.(cardTr(locale, 'Table filter/selection callbacks only support local @Set / @Reset directives', '表格筛选/选中回调仅支持本地 @Set / @Reset 指令'), 'warning')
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

  const filteredEntries = useMemo(() => {
    let out = [...rowByKey.values()].filter(({ row }) => matchesExternalFilter(row, externalFilter))
    if (search.trim() !== '') out = out.filter(({ row }) => matchesSearch(row, search, searchableColumns))
    if (columnFilters.size > 0) {
      out = out.filter(({ row }) => {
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
        out = [...out].sort((a, b) => compareCellValues(readRowPath(a.row, key), readRowPath(b.row, key), column.format, locale) * (order === 'desc' ? -1 : 1))
      }
    }
    return out
  }, [rowByKey, externalFilter, search, searchableColumns, columnFilters, columns, sort, locale])

  const filtered = useMemo(() => filteredEntries.map(entry => entry.row), [filteredEntries])
  const paged = pagination ? pageSlice(filteredEntries, page, pageSize) : null
  const visible = paged ? paged.slice : filteredEntries
  const visibleKeys = visible.map(entry => entry.key)

  // ---- summary over filtered (not paged) rows ----
  const summary = useMemo(() => computeSummary(filtered, columns, rawSummary), [filtered, columns, rawSummary])

  // ---- selection helpers ----
  const selectedCount = selected.size
  const allVisibleSelected = visibleKeys.length > 0 && visibleKeys.every((k) => selected.has(k))
  const someVisibleSelected = visibleKeys.some((k) => selected.has(k))
  const selectionScope = useCallback((selection: ReadonlySet<string>) => {
    const valid = [...pruneSelection(selection, rowByKey)]
    const selectedRows = valid.map(key => rowByKey.get(key)!.row)
    return { $selection: { keys: valid, rows: selectedRows }, $rows: selectedRows }
  }, [rowByKey])
  const batchScope = batchActions.length && selectedCount ? { ...ctx.scope, ...selectionScope(selected) } : ctx.scope
  const emitSelection = useCallback((next: ReadonlySet<string>) => {
    if (onSelectionChangeRaw === undefined) return
    dispatchLocal(onSelectionChangeRaw, selectionScope(next), `${tableId}-selection`)
  }, [onSelectionChangeRaw, selectionScope, dispatchLocal, tableId])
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
  const filterColumn = readOnly ? undefined : columns.find((c) => c.key === filterColumnKey && c.filterable)
  const closeFilter = (): void => {
    setFilterColumnKey(null)
    filterTrigger.current?.focus()
  }
  const applyColumnFilter = (key: string, filter: ColumnFilter | null): void => {
    const next = new Map(columnFilters)
    if (filter) next.set(key, filter); else next.delete(key)
    setColumnFilters(next)
    setPage(1)
    closeFilter()
    emitFilterChange(search, next)
  }

  const toggleSort = (key: string): void => {
    setSort((prev) => prev === null || prev.key !== key ? { key, order: 'asc' } : prev.order === 'asc' ? { key, order: 'desc' } : null)
    setPage(1)
  }

  // ---- export ----
  const exportColumns = columns.map((c) => ({ key: c.key, label: c.label, format: c.format, decimals: c.decimals }))
  const filename = str(resolved['exportFilename']) || 'table'
  // Export serialization is deferred to the click (CopyButton options are only labels here): never pre-build
  // large outputs during render. Errors are surfaced inline after the user invokes export.
  const [exportErrorText, setExportErrorText] = useState<string | null>(null)
  const exportInFlight = useRef(false)
  const [exportPending, setExportPending] = useState(false)
  const copyExport = useCallback(async (format: ExportFormat): Promise<void> => {
    if (exportInFlight.current) return
    let text: string
    try {
      text = serializeTableRows(filtered, exportColumns, format, locale)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      setExportErrorText(`${tc(copyCtx, 'exportTooLarge')}${message}`)
      return
    }
    exportInFlight.current = true
    setExportPending(true)
    setExportErrorText(null)
    try {
      if (await copyToClipboard(text)) ctx.notify?.(cardTr(locale, 'Table data copied', '已复制表格数据'), 'success')
      else setExportErrorText(cardTr(locale, 'Copy failed', '复制失败'))
    } finally {
      exportInFlight.current = false
      setExportPending(false)
    }
  }, [filtered, exportColumns, locale, ctx, copyCtx])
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
  // Read-only previews keep the rows visible and suppress interactions.
  const exportLabel = tc(copyCtx, 'export')
  const showToolbar = searchable || (exportFormats.length > 0 && !readOnly)
  const activeFilterCount = columnFilters.size + (externalFilter && externalFilter.value !== externalFilter.allValue && externalFilter.value !== null && externalFilter.value !== undefined && !(typeof externalFilter.value === 'string' && (externalFilter.value === '*' || externalFilter.value.toLowerCase() === 'all')) ? 1 : 0)
  const summaryLabelCell = columns[0]?.key
  const summaryByColumn = new Map(summary.cells.filter((c) => columns.some((col) => col.key === c.key)).map((c) => [c.key, c]))

  return (
    <div className={dense ? 'openui-table-wrap openui-table-dense' : 'openui-table-wrap'} data-table-id={tableId}>
      <LimitNotices notices={[...rowNotices, ...colNotices]} />
      {(duplicate || !stableKeys) && (
        <div className="openui-table-muted openui-table-hint" role="status">{tc(copyCtx, duplicate ? 'duplicateRowKey' : 'unstableRowKey')}</div>
      )}
      {showToolbar && (
        <div className="openui-table-toolbar" role="toolbar" aria-label={tableLabel ?? 'Table'}>
          {searchable && (
            <SearchBox size="sm" value={search} onChange={onSearchChange} disabled={readOnly} placeholder={str(resolved['searchPlaceholder']) || tc(copyCtx, 'searchPlaceholder')} ariaLabel={tc(copyCtx, 'searchPlaceholder')} />
          )}
          {columns.some((c) => c.filterable) && (
            <span className="openui-toolbar-meta">
              {activeFilterCount > 0 && <Badge tone="accent">{tc(copyCtx, 'filterLabel')} · {activeFilterCount}</Badge>}
            </span>
          )}
          {exportErrorText !== null && !readOnly && (
            <span className="openui-export-error" role="status">
              <HelmxIcon name="alert-triangle" size={12} />
              <span className="selectable">{exportErrorText}</span>
            </span>
          )}
          {exportOptions.length > 0 && !readOnly && (
            <span className="openui-toolbar-actions">
              {exportOptions.length === 1 ? (
                <Button size="sm" variant="secondary" icon="download" aria-label={exportLabel} title={exportLabel} pending={exportPending} onClick={() => void copyExport(exportOptions[0]!.format)}>
                  <span className="pane-action-label">{exportLabel}</span>
                </Button>
              ) : (
                <DropdownMenuRoot>
                  <DropdownMenuTrigger asChild>
                    <Button size="sm" variant="secondary" icon="download" aria-label={exportLabel} title={exportLabel} pending={exportPending}>
                      <span className="pane-action-label">{exportLabel}</span>
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" portalled>
                    {exportOptions.map((o) => (
                      <DropdownMenuItem key={o.id} icon="download" onSelect={() => void copyExport(o.format)}>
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
        <div className="helmx-table-wrap openui-table-scroll">
          <table className="helmx-table openui-table" aria-label={tableLabel} aria-busy={loading || undefined}>
            <thead>
              <tr className="openui-head-row">
                {selectable && (
                  <th scope="col" className="openui-table-select-col">
                    <Checkbox
                      checked={allVisibleSelected} indeterminate={!allVisibleSelected && someVisibleSelected} disabled={readOnly || visibleKeys.length === 0}
                      label={tc(copyCtx, 'selectAll')} onChange={toggleAllVisible}
                    />
                  </th>
                )}
                {columns.map((column) => (
                  <HeaderCell
                    key={column.key} column={column} ctx={copyCtx}
                    sort={sort} onSort={readOnly || !(column.sortable || tableSortable) ? null : () => toggleSort(column.key)}
                    filterActive={columnFilters.has(column.key)} filterOpen={filterColumn === column}
                    onOpenFilter={readOnly || !column.filterable ? null : (trigger) => {
                      filterTrigger.current = trigger
                      setFilterColumnKey((k) => (k === column.key ? null : column.key))
                    }}
                  />
                ))}
                {expandable && <th scope="col" className="openui-table-expand-col"><span className="helmx-sr-only">{tc(copyCtx, 'details')}</span></th>}
                {rowActions.length > 0 && <th scope="col" className="openui-table-actions-col">{tc(copyCtx, 'actions')}</th>}
              </tr>
              {filterColumn && (
                <tr className="openui-filter-row" onKeyDown={(e) => {
                  if (e.key !== 'Escape' || e.defaultPrevented || isImeComposingEvent(e)) return
                  e.preventDefault()
                  closeFilter()
                }}>
                  <th scope="col" colSpan={colSpan}>
                    <FilterPanel
                      key={filterColumn.key} column={filterColumn} rows={rows} locale={locale}
                      initial={columnFilters.get(filterColumn.key)} onApply={(f) => applyColumnFilter(filterColumn.key, f)}
                    />
                  </th>
                </tr>
              )}
            </thead>
            <tbody>
              {visible.length === 0 && (
                <tr><td colSpan={colSpan} className="openui-table-empty">
                  <EmptyState compact title={empty || (search || columnFilters.size > 0 ? tc(copyCtx, 'noRowsAfterFilter') : tr(copyCtx, CARD_COPY.tableEmpty))} />
                </td></tr>
              )}
              {visible.map(({ row, key, identity }) => {
                const rowScope: EvalScope = { ...ctx.scope, $row: row }
                const isExpanded = expanded.has(key)
                const detailFields = expandSpec.fields.length > 0
                  ? expandSpec.fields
                  : Object.keys(row).filter((k) => !columns.some((c) => c.key === k)).slice(0, MAX_EXPAND_FIELDS).map((k) => ({ key: k, label: k }))
                const rowCtx: SpecRenderContext = ctx
                const expandNodeForRow = expandSpec.node
                return (
                  <RowGroup key={key}>
                    <tr className={isExpanded ? 'openui-row openui-row-expanded' : selected.has(key) ? 'openui-row openui-row-selected' : 'openui-row'} data-row-key={key}>
                      {selectable && (
                        <td className="openui-table-select-col">
                          <Checkbox checked={selected.has(key)} disabled={readOnly} aria-label={`${tc(copyCtx, 'selectRow')} ${key}`} onChange={() => toggleRow(key)} />
                        </td>
                      )}
                      {columns.map((column) => (
                        <td key={column.key} className={`openui-align-${column.align}`} data-label={column.label}>
                          <TableCell column={column} row={row} locale={locale} />
                        </td>
                      ))}
                      {expandable && (
                        <td className="openui-table-expand-col">
                          <IconButton
                            size="sm" variant="ghost" icon={isExpanded ? 'chevron-down' : 'chevron-right'} disabled={readOnly}
                            label={isExpanded ? tc(copyCtx, 'collapseRow') : tc(copyCtx, 'expandRow')} aria-expanded={isExpanded}
                            onClick={() => setExpanded((prev) => toggleSelection(prev, key))}
                          />
                        </td>
                      )}
                      {rowActions.length > 0 && (
                        <td className="openui-table-actions-cell">
                          <div className="openui-row-actions">
                            {rowActions.slice(0, rowActionsExpanded ? rowActions.length : 3).map((ra, k) => {
                              const pendingKey = `${tableId}-${identity}-${k}`
                              const desc = resolveActionDescriptor(ra, rowScope, {
                                fallbackLabel: tr(copyCtx, CARD_COPY.actionFallback),
                                confirmFallbackTitle: cardCopy('confirmTitle', locale),
                                allowToneAlias: true,
                              })
                              if (!desc.visible) return null
                              const error = ctx.actionError?.(pendingKey)
                              const run = () => gateDanger(desc.confirm, identity, () => ctx.runAction(desc.action, rowScope, pendingKey, 'inline'))
                              return (
                                <span key={k} className="openui-row-action">
                                  <Button
                                    size="xs" disabled={readOnly} pending={ctx.isPending(pendingKey)} icon={ctx.isSucceeded?.(pendingKey) === true ? 'check' : desc.icon}
                                    variant={desc.variant}
                                    onClick={run}
                                    title={desc.label}
                                  >
                                    {desc.label}
                                  </Button>
                                  {error !== undefined && (
                                    <InlineActionError message={error} ctx={copyCtx} pending={ctx.isPending(pendingKey)} onRetry={readOnly || desc.confirm ? undefined : run} />
                                  )}
                                </span>
                              )
                            })}
                          </div>
                        </td>
                      )}
                    </tr>
                    {expandable && isExpanded && (
                      <tr className="openui-row-details" data-row-key={`${key}::details`}>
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
                <tr className="openui-table-summary">
                  {selectable && <td />}
                  {columns.map((column) => {
                    const cell = summaryByColumn.get(column.key)
                    const aggLabel = tc(copyCtx, cell?.kind === 'avg' ? 'aggAvg' : cell?.kind === 'count' ? 'aggCount' : cell?.kind === 'min' ? 'aggMin' : cell?.kind === 'max' ? 'aggMax' : 'aggSum')
                    return (
                      <td key={column.key} className={`openui-align-${column.align}`} data-label={cell ? column.label : undefined}>
                        {cell ? (
                          <span className="openui-summary-cell">
                            <span className="openui-table-muted openui-summary-label">{cell.label || aggLabel}</span>
                            <span className="tabular-nums">{cell.value === undefined ? '—' : formatSpecValue(cell.value, { format: cell.kind === 'count' ? 'integer' : column.format, locale, ...(cell.kind === 'count' ? { decimals: 0 } : column.decimals !== undefined ? { decimals: column.decimals } : {}) })}</span>
                          </span>
                        ) : column.key === summaryLabelCell ? <span className="openui-table-muted openui-summary-label">{tc(copyCtx, 'summaryLabel')}</span> : null}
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
          className="openui-table-batch" selectedCount={selectedCount}
          selectedLabel={fill(tc(copyCtx, 'selectedCount'), { count: selectedCount })}
          exitLabel={tc(copyCtx, 'clearSelection')} exitDisabled={readOnly} onExit={readOnly ? undefined : () => { const next = new Set<string>(); setSelected(next); emitSelection(next) }}
          actions={
            <>
              {batchActions.map((a, i) => {
                const pendingKey = `${tableId}-batch-${i}`
                const desc = resolveActionDescriptor(a, batchScope, {
                  fallbackLabel: tr(copyCtx, CARD_COPY.actionFallback),
                  confirmFallbackTitle: cardCopy('confirmTitle', locale),
                })
                if (!desc.visible) return null
                return (
                  <Button
                    key={i} size="sm" disabled={readOnly} pending={ctx.isPending(pendingKey)} icon={ctx.isSucceeded?.(pendingKey) === true ? 'check' : desc.icon}
                    variant={desc.variant}
                    onClick={() => gateDanger(desc.confirm, selectedIds, () => ctx.runAction(desc.action, batchScope, pendingKey))}
                  >
                    {desc.label}
                  </Button>
                )
              })}
              <Button size="sm" variant="ghost" disabled={readOnly || visibleKeys.length === 0} onClick={invertVisible}>{tc(copyCtx, 'invertSelection')}</Button>
            </>
          }
        />
      )}
      <ActionConfirmation locale={locale} open={canConfirm} confirm={confirmState ?? undefined}
        onOpenChange={(open) => { if (!open) setConfirmState(null) }}
        onConfirm={() => { setConfirmState(null); if (canConfirm) confirmState.run() }}
        onCancel={() => setConfirmState(null)}
      />
      {pagination && (
        <div className="openui-table-pagination" role="group" aria-label={tc(copyCtx, 'pageSize')}>
          <span className="openui-table-muted tabular-nums">
            {filtered.length === 0 ? fill(tc(copyCtx, 'pageEmpty'), { total: total }) : fill(tc(copyCtx, 'pageRange'), { start: (paged!.start + 1), end: paged!.end, total: filtered.length })}
          </span>
          <Select
            size="sm" aria-label={tc(copyCtx, 'pageSize')} value={String(pageSize)}
            options={pagination.pageSizeOptions.map((n) => ({ label: String(n), value: String(n) }))}
            onChange={(e) => { const n = Number(e.target.value); if (Number.isFinite(n)) { setPageSize(n); setPage(1) } }}
          />
          <span className="openui-page-controls">
            <IconButton size="sm" variant="ghost" icon="chevron-left" label={tc(copyCtx, 'previousPage')} title={readOnly ? readOnlyTitle(ctx) : undefined} disabled={readOnly || paged!.page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))} />
            <span className="tabular-nums" aria-live="polite">{fill(tc(copyCtx, 'pageLabel'), { page: paged!.page, count: paged!.pageCount })}</span>
            <IconButton size="sm" variant="ghost" icon="chevron-right" label={tc(copyCtx, 'nextPage')} title={readOnly ? readOnlyTitle(ctx) : undefined} disabled={readOnly || paged!.page >= paged!.pageCount} onClick={() => setPage((p) => Math.min(paged!.pageCount, p + 1))} />
          </span>
        </div>
      )}
    </div>
  )
}

/** Fragment alias so React keys stay on a single wrapper for row + details pairs. */
function RowGroup({ children }: { children: ReactNode }): ReactNode {
  return <>{children}</>
}
