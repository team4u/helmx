import { useMemo, useState, type ReactNode } from 'react'
import { HelmxIcon } from '../icons.js'
import { useUiTranslator } from '../ui-locale-context.js'
import { Button } from './Button.js'
import { Checkbox } from './ToggleControls.js'
import { useArrowItemNavigation } from './roving-nav.js'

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
  nodes: readonly TreeSelectNode<T>[]
  value: readonly T[]
  getId: (value: T) => string
  onChange: (value: T[]) => void
  multiple?: boolean
  /** Pass the current search term and the matching subtree. Hidden selections survive a group toggle. */
  filterKey?: string
}

interface Branch<T> {
  node: TreeSelectNode<T>
  enabled: T[]
  children?: Branch<T>[]
}

function collect<T>(nodes: readonly TreeSelectNode<T>[]): Branch<T>[] {
  return nodes.map(node => {
    if ('value' in node) return { node, enabled: node.disabledReason ? [] : [node.value] }
    const children = collect(node.children)
    return { node, children, enabled: children.flatMap(child => child.enabled) }
  })
}

/** Branches summarize selectable leaves. Keys stay stable across filtered or lazily loaded subtrees. */
export function TreeSelect<T>({ nodes, value, getId, onChange, multiple, filterKey, 'aria-label': label }: TreeSelectProps<T>) {
  const t = useUiTranslator()
  const tree = useMemo(() => collect(nodes), [nodes])
  const selected = new Map(value.map(item => [getId(item), item]))
  const [expanded, setExpanded] = useState(() => new Map<string, boolean>())
  const [filtered, setFiltered] = useState<{ key: string; expanded: Map<string, boolean> }>()
  const overrides = filterKey ? filtered?.key === filterKey ? filtered.expanded : undefined : expanded
  const nav = useArrowItemNavigation({ orientation: 'vertical', itemSelector: 'button', roving: true })
  const toggle = (items: T[], checked: boolean) => {
    if (!multiple) { onChange(checked ? items : []); return }
    const next = new Map(selected)
    for (const item of items) {
      if (checked) next.set(getId(item), item)
      else next.delete(getId(item))
    }
    onChange([...next.values()])
  }
  const render = ({ node, enabled, children }: Branch<T>, depth: number): ReactNode => {
    const { title, label, icon } = node
    const style = { paddingInlineStart: Math.min(depth * 16, 112) }
    if ('value' in node) {
      const id = getId(node.value)
      return <div key={`leaf:${id}`} className="helmx-tree-select-row" style={style}>
        <Checkbox checked={selected.has(id)} disabled={!!node.disabledReason} aria-label={title ? `${label} · ${title}` : label}
          title={title} onChange={checked => toggle(enabled, checked)} label={<>
            {icon && <HelmxIcon name={icon} size={13} className="shrink-0 text-muted" />}
            <span className="truncate">{label}</span>
            {node.detail && <span className="truncate text-muted helmx-tree-select-detail">{node.detail}</span>}
            {node.disabledReason && <span className="truncate text-muted">{node.disabledReason}</span>}
          </>} />
      </div>
    }
    const count = enabled.reduce((n, item) => n + Number(selected.has(getId(item))), 0)
    const checked = count > 0 && count === enabled.length
    const open = overrides?.get(node.id) ?? (!!filterKey || !!node.defaultExpanded)
    const expand = () => {
      const next = new Map(overrides).set(node.id, !open)
      if (filterKey) setFiltered({ key: filterKey, expanded: next })
      else setExpanded(next)
    }
    const name = title || label
    return <div key={`branch:${node.id}`} role="group" aria-label={label}>
      <div className="helmx-tree-select-row" style={style}>
        <Button variant="ghost" size="sm" className="helmx-tree-select-group" title={title} aria-expanded={open}
          aria-label={label} onClick={expand} icon={open ? 'chevron-down' : 'chevron-right'}>
          {icon && <HelmxIcon name={icon} size={13} />}<span className="truncate">{label}</span>
        </Button>
        <span className="tabular-nums text-muted">{count ? `${count}/` : ''}{enabled.length}</span>
        {multiple && <Checkbox aria-label={t({ en: `Select ${name}`, 'zh-CN': `选择「${name}」` })} checked={checked}
          indeterminate={count > 0 && !checked} disabled={!enabled.length} onChange={value => toggle(enabled, value)}
          title={filterKey ? t({ en: 'Select matching items in this group', 'zh-CN': '仅选择此组内的匹配项' }) : name} />}
      </div>
      {open && children?.map(child => render(child, depth + 1))}
    </div>
  }
  return <div role="group" aria-label={label} ref={nav.containerRef} onKeyDown={nav.onKeyDown} onFocusCapture={nav.onFocusCapture}>
    {tree.map(item => render(item, 0))}
  </div>
}
