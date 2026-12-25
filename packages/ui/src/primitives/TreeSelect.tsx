import { useId, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { HelmxIcon } from '../icons.js'
import { useUiTranslator } from '../ui-locale-context.js'
import { useIsomorphicLayoutEffect } from '../use-isomorphic-layout-effect.js'
import { Button } from './Button.js'
import { isImeComposingEvent } from './primitive-helpers.js'
import { findEdgeEnabledIndex, findSteppedEnabledIndex } from './roving-nav.js'
import { Checkbox } from './ToggleControls.js'

export type TreeSelectNode<T> = {
  label: string
  title?: string
  icon?: string
} & (
  | { id: string; children: readonly TreeSelectNode<T>[]; defaultExpanded?: boolean }
  | { value: T; detail?: string; disabledReason?: string }
)

export interface TreeSelectProps<T> {
  'aria-label': string
  /** Branch ids and leaf ids must each be unique within the tree. */
  nodes: readonly TreeSelectNode<T>[]
  value: readonly T[]
  getId: (value: T) => string
  onChange: (value: T[]) => void
  multiple?: boolean
  /** Pass the current search term and the matching subtree. Hidden selections survive a group toggle. */
  filterKey?: string
}

interface Row<T> {
  node: TreeSelectNode<T>
  id: string
  depth: number
  position: number
  size: number
  start: number
  end: number
  after: number
  disabled: boolean
}

// Preorder gives each branch one contiguous range of enabled leaves, even when collapsed.
// Keep the traversal and DOM flat so a deep tree costs neither recursion nor per-ancestor copies.
function indexTree<T>(nodes: readonly TreeSelectNode<T>[], getId: (value: T) => string) {
  const rows: Row<T>[] = []
  const leaves: { id: string; value: T }[] = []
  const stack: { nodes: readonly TreeSelectNode<T>[]; next: number; parent?: Row<T> }[] = [{ nodes, next: 0 }]
  while (stack.length) {
    const level = stack.at(-1)!
    const node = level.nodes[level.next++]
    if (!node) {
      if (level.parent) {
        level.parent.end = leaves.length
        level.parent.after = rows.length
      }
      stack.pop()
      continue
    }
    const row = {
      node, id: 'value' in node ? getId(node.value) : node.id,
      depth: stack.length - 1, position: level.next, size: level.nodes.length,
      start: leaves.length, end: leaves.length, after: rows.length + 1,
      disabled: 'value' in node ? !!node.disabledReason : !node.children.length,
    }
    rows.push(row)
    if ('children' in node) stack.push({ nodes: node.children, next: 0, parent: row })
    else if (!row.disabled) row.end = leaves.push({ id: row.id, value: node.value })
  }
  return { rows, leaves }
}

function visibleRows<T>(rows: Row<T>[], expanded: ReadonlyMap<string, boolean> | undefined, filtering: boolean) {
  const visible = []
  const ancestors: number[] = []
  for (let i = 0; i < rows.length;) {
    const row = rows[i]!
    const { node, id, depth } = row
    const open = 'children' in node && !row.disabled ? expanded?.get(id) ?? (filtering || !!node.defaultExpanded) : undefined
    visible.push({ row, open, parent: ancestors[depth - 1] })
    ancestors[depth] = visible.length - 1
    i = open ? i + 1 : row.after
  }
  return visible
}

function untabCheckbox(button: HTMLButtonElement | null) {
  if (button) button.tabIndex = -1
}

/** One Tab stop per tree. Enter operates the disclosure, Space toggles the enabled subtree. */
export function TreeSelect<T>({ nodes, value, getId, onChange, multiple = false, filterKey, 'aria-label': label }: TreeSelectProps<T>) {
  const t = useUiTranslator()
  const prefix = useId()
  const { rows, leaves } = useMemo(() => indexTree(nodes, getId), [nodes, getId])
  const selected = useMemo(() => new Map(value.map(item => [getId(item), item])), [value, getId])
  const counts = useMemo(() => {
    const sums = [0]
    for (const leaf of leaves) sums.push(sums.at(-1)! + Number(selected.has(leaf.id)))
    return sums
  }, [leaves, selected])

  const query = filterKey?.trim() ?? ''
  const [browse, setBrowse] = useState(() => new Map<string, boolean>())
  const [search, setSearch] = useState<{ query: string; expanded: Map<string, boolean> }>()
  if (search && search.query !== query) setSearch(undefined)
  const expanded = query ? search?.expanded : browse
  const visible = useMemo(() => visibleRows(rows, expanded, !!query), [rows, expanded, query])
  const selectionState = ({ node, id, start, end }: Row<T>) => {
    const count = counts[end]! - counts[start]!
    const checked = 'value' in node ? selected.has(id) : count > 0 && count === end - start
    return { count, checked, mixed: count > 0 && !checked }
  }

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
  const disabled = (index: number) => visible[index]!.row.disabled
  useIsomorphicLayoutEffect(() => {
    if (stop.current && tree.current?.contains(stop.current) && !stop.current.hasAttribute('aria-disabled')) return
    const firstChecked = visible.findIndex(({ row }) => !row.disabled && 'value' in row.node && selected.has(row.id))
    const first = firstChecked < 0 ? findEdgeEnabledIndex(visible.length, false, disabled) : firstChecked
    const moveFocus = stop.current && stop.current === stop.current.ownerDocument.activeElement
    const next = first < 0 ? null : itemAt(first)
    setStop(next)
    if (moveFocus) next?.focus()
  })

  const toggle = ({ start, end }: Row<T>, checked: boolean) => {
    if (start === end) return
    if (!multiple) { onChange(checked ? [leaves[start]!.value] : []); return }
    const next = new Map(selected)
    for (let i = start; i < end; i++) {
      const { id, value } = leaves[i]!
      if (checked) next.set(id, value)
      else next.delete(id)
    }
    onChange([...next.values()])
  }
  const expand = (id: string, open: boolean) => {
    const next = new Map(expanded).set(id, !open)
    if (query) setSearch({ query, expanded: next })
    else setBrowse(next)
  }
  const navigate = (event: KeyboardEvent<HTMLDivElement>, index: number) => {
    if (event.defaultPrevented || isImeComposingEvent(event) || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const { row, open, parent } = visible[index]!
    if (row.disabled) return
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
      if (open !== undefined && (key === 'Enter' || !multiple)) expand(row.id, open)
      else toggle(row, !selectionState(row).checked)
    } else return
    event.preventDefault()
    if (target !== undefined && target >= 0) itemAt(target)?.focus()
  }

  const instructions = query
    ? t({ en: 'Space toggles matching items in the group.', 'zh-CN': '空格键切换组内匹配项的选中状态。' })
    : t({ en: 'Space toggles selectable items in the group.', 'zh-CN': '空格键切换组内可选项的选中状态。' })
  return <div className="helmx-tree-select" role="tree" ref={tree} aria-label={label} aria-multiselectable={multiple}>
    {visible.map(({ row, open }, index) => {
      const { node, id, depth, start, end } = row
      const { title, label, icon } = node
      const leaf = 'value' in node
      const name = leaf && title ? `${label} · ${title}` : label
      const group = title || label
      const { count, checked, mixed } = selectionState(row)
      const description = `${prefix}-${index}-description`
      const detail = leaf ? [node.disabledReason, node.detail].filter(Boolean).join(' · ') : undefined
      const describedBy = !leaf || detail ? description : undefined
      return <div key={`${leaf ? 'leaf' : 'branch'}:${id}`} className="helmx-tree-select-row" role="treeitem" tabIndex={-1}
        aria-label={name} aria-describedby={describedBy} aria-level={depth + 1} aria-posinset={row.position} aria-setsize={row.size}
        aria-expanded={open} aria-disabled={row.disabled || undefined} aria-selected={!multiple && leaf ? checked : undefined}
        aria-checked={multiple && (leaf || end > start) ? mixed ? 'mixed' : checked : undefined}
        style={{ paddingInlineStart: `min(${depth * 16}px, 25%, 112px)` }}
        onFocus={event => {
          if (row.disabled) return
          setStop(event.currentTarget)
          if (event.target !== event.currentTarget) event.currentTarget.focus({ preventScroll: true })
        }}
        onKeyDown={event => navigate(event, index)}>
        {leaf ? <Checkbox ref={untabCheckbox} checked={checked} disabled={row.disabled} aria-label={name} aria-describedby={describedBy}
          title={title ?? label} onChange={value => toggle(row, value)} label={<>
            {icon && <HelmxIcon name={icon} size={13} className="shrink-0 text-muted" />}
            <span className="truncate">{label}</span>
            {detail && <span id={description} className="truncate text-muted helmx-tree-select-detail" title={detail}>{detail}</span>}
          </>} /> : <>
          <Button variant="ghost" size="sm" className="helmx-tree-select-group" title={group} tabIndex={-1} disabled={row.disabled}
            aria-expanded={open} aria-label={label} onClick={() => open !== undefined && expand(id, open)} icon={open ? 'chevron-down' : 'chevron-right'}>
            {icon && <HelmxIcon name={icon} size={13} />}<span className="truncate">{label}</span>
          </Button>
          <span id={description} className="tabular-nums text-muted">
            {count ? `${count}/` : ''}{end - start}
            {multiple && end > start && <span className="sr-only"> {instructions}</span>}
          </span>
          {multiple && <Checkbox ref={untabCheckbox} id={`${prefix}-${index}`} aria-label={t({ en: `Select ${group}`, 'zh-CN': `选择「${group}」` })}
            checked={checked} indeterminate={mixed} disabled={start === end} onChange={value => toggle(row, value)}
            title={query ? t({ en: 'Select matching items in this group', 'zh-CN': '仅选择此组内的匹配项' }) : group} />}
        </>}
      </div>
    })}
  </div>
}
