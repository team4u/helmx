import { useId, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { HelmxIcon } from '../icons.js'
import { useUiTranslator } from '../ui-locale-context.js'
import { useIsomorphicLayoutEffect } from '../use-isomorphic-layout-effect.js'
import { Button } from './Button.js'
import { isImeComposingEvent } from './primitive-helpers.js'
import { findEdgeEnabledIndex, findSteppedEnabledIndex } from './roving-nav.js'
import { Checkbox } from './ToggleControls.js'

interface TreeSelectLabel {
  label: string
  title?: string
  icon?: string
  disabledReason?: string
  /** A selected ancestor outside the rendered tree covers this node in nodes mode. */
  included?: boolean
}

interface Branch<T> extends TreeSelectLabel {
  id: string
  children: readonly TreeSelectNode<T>[]
  defaultExpanded?: boolean
  value?: T
}

interface Leaf<T> extends TreeSelectLabel {
  value: T
  detail?: string
}

export type TreeSelectNode<T> = Branch<T> | Leaf<T>

export interface TreeSelectProps<T> {
  'aria-label': string
  /** Branch ids and selectable value ids must each be unique within the tree. */
  nodes: readonly TreeSelectNode<T>[]
  value: readonly T[]
  getId: (value: T) => string
  onChange: (value: T[]) => void
  multiple?: boolean
  /** In nodes mode a branch value replaces its descendants. Omit it for disclosure-only groups. */
  selectionMode?: 'leaves' | 'nodes'
  /** Pass the search term and matching subtree. In nodes mode omit branch values to hide their checkboxes. */
  filterKey?: string
}

type Option<T> = { id: string; value: T }

interface Row<T> {
  option?: Option<T>
  node: TreeSelectNode<T>
  id: string
  depth: number
  position: number
  size: number
  start: number
  end: number
  after: number
}

interface VisibleRow<T> {
  row: Row<T>
  open?: boolean
  parent?: number
  covered: boolean
  count: number
  checked: boolean
  mixed: boolean
  hasCheckbox: boolean
  canToggle: boolean
  disabled: boolean
}

// Preorder gives each branch one contiguous range of values, even when collapsed.
// Keep the traversal and DOM flat so a deep tree costs neither recursion nor per-ancestor copies.
function indexTree<T>(nodes: readonly TreeSelectNode<T>[], getId: (value: T) => string, nodesMode: boolean) {
  const rows: Row<T>[] = []
  const options: Option<T>[] = []
  const optionFor = (value: T): Option<T> => ({ id: getId(value), value })
  const stack: { nodes: readonly TreeSelectNode<T>[]; next: number; parent?: Row<T> }[] = [{ nodes, next: 0 }]
  while (stack.length) {
    const level = stack.at(-1)!
    const node = level.nodes[level.next++]
    if (!node) {
      if (level.parent) {
        level.parent.end = options.length
        level.parent.after = rows.length
      }
      stack.pop()
      continue
    }
    const branch = 'children' in node
    const option = !branch ? optionFor(node.value)
      : nodesMode && node.value !== undefined ? optionFor(node.value) : undefined
    const start = options.length
    // A node selection replaces even disabled descendants. Leaf batches leave them untouched.
    if (option && (nodesMode || !node.disabledReason)) options.push(option)
    const row = {
      node, option, id: branch ? node.id : option!.id,
      depth: stack.length - 1, position: level.next, size: level.nodes.length,
      start, end: options.length, after: rows.length + 1,
    }
    rows.push(row)
    if (branch) stack.push({ nodes: node.children, next: 0, parent: row })
  }
  return { rows, options }
}

function untabCheckbox(button: HTMLButtonElement | null) {
  if (button) button.tabIndex = -1
}

/** One Tab stop per tree. Enter operates the disclosure, Space toggles the selection. */
export function TreeSelect<T>({ nodes, value, getId, onChange, multiple = false, selectionMode = 'leaves', filterKey, 'aria-label': label }: TreeSelectProps<T>) {
  const t = useUiTranslator()
  const prefix = useId()
  const nodesMode = selectionMode === 'nodes'
  const { rows, options } = useMemo(() => indexTree(nodes, getId, nodesMode), [nodes, getId, nodesMode])
  const selected = useMemo(() => new Map(value.map(item => [getId(item), item])), [value, getId])
  const counts = useMemo(() => {
    const sums = [0]
    for (const option of options) sums.push(sums.at(-1)! + Number(selected.has(option.id)))
    return sums
  }, [options, selected])

  const query = filterKey?.trim() ?? ''
  const [browse, setBrowse] = useState(() => new Map<string, boolean>())
  const [search, setSearch] = useState<{ query: string; expanded: Map<string, boolean> }>()
  if (search && search.query !== query) setSearch(undefined)
  const expanded = query ? search?.expanded : browse
  const visible = useMemo(() => {
    const items: VisibleRow<T>[] = []
    const ancestors: number[] = []
    let coveredUntil = 0
    for (let i = 0; i < rows.length;) {
      const row = rows[i]!
      const { node, id, depth, option, start, end } = row
      const open = 'children' in node && node.children.length ? expanded?.get(id) ?? (!!query || !!node.defaultExpanded) : undefined
      const covered = i < coveredUntil || (nodesMode && !!node.included)
      const count = counts[end]! - counts[start]!
      const checked = option ? covered || selected.has(option.id) : !nodesMode && count > 0 && count === end - start
      const hasCheckbox = !!option || (!nodesMode && multiple)
      const mixed = hasCheckbox && count > 0 && !checked
      const canToggle = hasCheckbox && !covered && !node.disabledReason && end > start
      // A locked branch can still be expanded to inspect its descendants.
      const disabled = open === undefined && !canToggle
      if (nodesMode && (checked || covered)) coveredUntil = Math.max(coveredUntil, row.after)
      items.push({ row, open, parent: ancestors[depth - 1], covered, count, checked, mixed, hasCheckbox, canToggle, disabled })
      ancestors[depth] = items.length - 1
      i = open ? i + 1 : row.after
    }
    return items
  }, [rows, expanded, query, selected, counts, nodesMode, multiple])

  const tree = useRef<HTMLDivElement>(null)
  const stop = useRef<HTMLElement | null>(null)
  const itemAt = (index: number) => tree.current!.children.item(index) as HTMLElement | null
  // Move the Tab stop directly so arrow keys don't re-render the entire tree.
  const setStop = (item: HTMLElement | null) => {
    if (stop.current === item) return
    if (stop.current) stop.current.tabIndex = -1
    if (item) item.tabIndex = 0
    stop.current = item
  }
  const disabled = (index: number) => visible[index]!.disabled
  useIsomorphicLayoutEffect(() => {
    if (stop.current && tree.current?.contains(stop.current) && !stop.current.hasAttribute('aria-disabled')) return
    const firstChecked = visible.findIndex(({ row, disabled, covered, checked }) => !disabled && !covered && !!row.option && checked)
    const first = firstChecked < 0 ? findEdgeEnabledIndex(visible.length, false, disabled) : firstChecked
    const moveFocus = stop.current && stop.current === stop.current.ownerDocument.activeElement
    const next = first < 0 ? null : itemAt(first)
    setStop(next)
    if (moveFocus) next?.focus()
  })

  const toggle = ({ row, canToggle }: VisibleRow<T>, checked: boolean) => {
    if (!canToggle) return
    const { option, start, end } = row
    if (option && !multiple) { onChange(checked ? [option.value] : []); return }
    const next = new Map(selected)
    for (let i = start; i < end; i++) {
      const { id, value } = options[i]!
      if (checked && !nodesMode) next.set(id, value)
      else next.delete(id)
    }
    if (nodesMode && checked && option) next.set(option.id, option.value)
    onChange([...next.values()])
  }
  const expand = (id: string, open: boolean) => {
    const next = new Map(expanded).set(id, !open)
    if (query) setSearch({ query, expanded: next })
    else setBrowse(next)
  }
  const navigate = (event: KeyboardEvent<HTMLDivElement>, index: number) => {
    if (event.defaultPrevented || isImeComposingEvent(event) || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const item = visible[index]!
    const { row, open, parent } = item
    if (item.disabled) return
    const { key } = event
    let target: number | undefined
    if (key === 'Home' || key === 'End') target = findEdgeEnabledIndex(visible.length, key === 'End', disabled)
    else if (key === 'ArrowUp' || key === 'ArrowDown') {
      target = findSteppedEnabledIndex(visible.length, index, key === 'ArrowUp' ? -1 : 1, false, disabled)
    } else if (key === 'ArrowLeft') {
      if (open) expand(row.id, open)
      else target = parent
    } else if (key === 'ArrowRight') {
      if (open === false) expand(row.id, open)
      else if (open) {
        const next = findSteppedEnabledIndex(visible.length, index, 1, false, disabled)
        if (visible[next]?.parent === index) target = next
      }
    } else if (key === 'Enter' || key === ' ') {
      if (open !== undefined && (key === 'Enter' || !item.hasCheckbox)) expand(row.id, open)
      else toggle(item, !item.checked)
    } else return
    event.preventDefault()
    if (target !== undefined && target >= 0) itemAt(target)?.focus()
  }

  const instructions = nodesMode
    ? t({ en: 'Space toggles this group. Enter expands or collapses it.', 'zh-CN': '空格键切换此组的选中状态，回车键展开或收起此组。' })
    : query
      ? t({ en: 'Space toggles matching items in the group.', 'zh-CN': '空格键切换组内匹配项的选中状态。' })
      : t({ en: 'Space toggles selectable items in the group.', 'zh-CN': '空格键切换组内可选项的选中状态。' })
  const included = t({ en: 'Included', 'zh-CN': '已包含' })
  return <div className="helmx-tree-select" role="tree" ref={tree} aria-label={label} aria-multiselectable={multiple}>
    {visible.map((item, index) => {
      const { row, open, count, checked, mixed, covered, hasCheckbox, canToggle, disabled } = item
      const { node, id, depth, start, end, option } = row
      const { title, label, icon } = node
      const branch = 'children' in node
      const name = !branch && title ? `${label} · ${title}` : label
      const group = title || label
      const selectLabel = branch ? t({ en: `Select ${group}`, 'zh-CN': `选择「${group}」` }) : name
      const description = `${prefix}-${index}-description`
      const detail = [covered && included, node.disabledReason, !branch && node.detail].filter(Boolean).join(' · ')
      const batch = branch && !nodesMode
      const describeToggle = branch && open !== undefined && canToggle
      const describeMixed = !multiple && mixed
      const describedBy = batch || detail || describeToggle || describeMixed ? description : undefined
      const descriptionText = describedBy && <span id={description} title={detail || undefined}
        className={detail ? 'truncate text-muted helmx-tree-select-detail' : batch ? 'tabular-nums text-muted' : 'sr-only'}>
        {batch && `${count ? `${count}/` : ''}${end - start}`}
        {batch && detail && ' · '}{detail}
        {describeMixed && <span className="sr-only">{t({ en: 'Contains the selected item.', 'zh-CN': '此组内有已选项。' })}</span>}
        {describeToggle && <span className="sr-only"> {instructions}</span>}
      </span>
      return <div key={`${branch ? 'branch' : 'leaf'}:${id}`} className="helmx-tree-select-row" role="treeitem" tabIndex={-1}
        aria-label={name} aria-describedby={describedBy} aria-level={depth + 1} aria-posinset={row.position} aria-setsize={row.size}
        data-covered={covered || undefined} aria-expanded={open} aria-disabled={disabled || undefined}
        aria-selected={!multiple && option ? checked && !covered : undefined}
        aria-checked={multiple && (option || (batch && end > start)) ? mixed ? 'mixed' : checked : undefined}
        style={{ paddingInlineStart: `min(${depth * 16}px, 25%, 112px)` }}
        onFocus={event => {
          if (disabled) return
          setStop(event.currentTarget)
          if (event.target !== event.currentTarget) event.currentTarget.focus({ preventScroll: true })
        }}
        onKeyDown={event => navigate(event, index)}>
        {option && open === undefined ? <Checkbox ref={untabCheckbox} checked={checked} disabled={!canToggle} aria-label={selectLabel} aria-describedby={describedBy}
          title={title ?? label} onChange={value => toggle(item, value)} label={<>
            {icon && <HelmxIcon name={icon} size={13} className="shrink-0 text-muted" />}
            <span className="truncate">{label}</span>
            {descriptionText}
          </>} /> : <>
          <Button variant="ghost" size="sm" className="helmx-tree-select-group" title={group} tabIndex={-1} disabled={disabled}
            aria-expanded={open} aria-label={label} onClick={() => open !== undefined && expand(id, open)} icon={open ? 'chevron-down' : 'chevron-right'}>
            {icon && <HelmxIcon name={icon} size={13} />}<span className="truncate">{label}</span>
          </Button>
          {descriptionText}
          {hasCheckbox && <Checkbox ref={untabCheckbox} id={`${prefix}-${index}`} aria-label={selectLabel} aria-describedby={describedBy}
            checked={checked} indeterminate={mixed} disabled={!canToggle} onChange={value => toggle(item, value)}
            title={batch && query ? t({ en: 'Select matching items in this group', 'zh-CN': '仅选择此组内的匹配项' }) : group} />}
        </>}
      </div>
    })}
  </div>
}
