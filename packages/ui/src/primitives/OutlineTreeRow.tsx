import type { ComponentPropsWithRef, CSSProperties, KeyboardEvent, ReactNode } from 'react'
import { joinClass } from '../join-class.js'
import { resolveLocalizedText, useUiLocale, type HelmxLocale } from '../ui-locale-context.js'
import { IconButton } from './Button.js'
import type { OutlineTreeItem } from './outline-tree.js'

export interface OutlineTreeRowProps extends ComponentPropsWithRef<'button'> {
  item: OutlineTreeItem
  label: string
  selected?: boolean
  current?: boolean
  keyboardTarget?: boolean
  onToggleBranch?: (id: string) => void
  trailing?: ReactNode
  locale?: HelmxLocale
}

export function OutlineTreeRow({
  item, label, selected = false, current = false, keyboardTarget = false, onToggleBranch, trailing, locale, className, children, onFocus, ...buttonProps
}: OutlineTreeRowProps) {
  const fallbackLocale = useUiLocale()
  const { node, depth, expanded, parentId, firstChildId } = item
  const collapsible = expanded !== undefined && onToggleBranch !== undefined
  const toggle = onToggleBranch === undefined ? undefined : () => onToggleBranch(node.id)
  const collapseLabel = resolveLocalizedText(expanded
    ? { en: 'Collapse', 'zh-CN': '折叠' }
    : { en: 'Expand', 'zh-CN': '展开' }, locale ?? fallbackLocale)

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey) return
    const left = event.key === 'ArrowLeft'
    if (!left && event.key !== 'ArrowRight') return
    if (collapsible && (left ? expanded : !expanded)) {
      event.preventDefault()
      toggle?.()
      return
    }
    const targetId = left ? parentId : firstChildId
    if (targetId === undefined) return
    const list = event.currentTarget.closest('.helmx-outline-tree')
    const target = [...(list?.querySelectorAll<HTMLButtonElement>('[data-outline-node]') ?? [])]
      .find((button) => button.dataset.outlineNode === targetId)
    if (target === undefined) return
    event.preventDefault()
    target.focus({ preventScroll: true })
  }

  return (
    <div
      role="treeitem"
      tabIndex={-1}
      aria-label={label}
      aria-level={depth + 1}
      aria-selected={selected}
      aria-expanded={expanded}
      className="helmx-outline-row"
      style={{ '--outline-depth': depth } as CSSProperties}
      onFocus={(event) => {
        if (event.target === event.currentTarget) {
          event.currentTarget.querySelector<HTMLButtonElement>('[data-outline-node]')?.focus({ preventScroll: true })
        }
      }}
      onKeyDown={onKeyDown}
    >
      {collapsible ? (
        <IconButton
          size="xs"
          className="helmx-outline-disclosure"
          data-outline-toggle="true"
          aria-expanded={expanded}
          icon={expanded ? 'chevron-down' : 'chevron-right'}
          label={`${collapseLabel} ${label}`}
          tabIndex={-1}
          onClick={(event) => {
            event.currentTarget.parentElement?.querySelector<HTMLButtonElement>('[data-outline-node]')?.focus({ preventScroll: true })
            toggle?.()
          }}
        />
      ) : null}
      <button
        type="button"
        tabIndex={selected ? 0 : -1}
        aria-current={current ? 'location' : undefined}
        data-outline-node={node.id}
        data-keyboard-target={keyboardTarget || undefined}
        className={joinClass('helmx-outline-entry', className, current && 'is-current')}
        onFocus={onFocus}
        {...buttonProps}
      >
        {children}
      </button>
      {trailing}
    </div>
  )
}
