import { useEffect, useMemo, useRef, useState } from 'react'
// `UiPopoverItem` avoids colliding with the exported slash-menu `PopoverItem` data type below.
import { Badge, EmptyState, HelmxIcon, Kbd, PopoverHeader, PopoverItem as UiPopoverItem } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { filterSlashMenuItems } from '../lib/commands-model.js'
import { isImeComposing } from '../lib/ime.js'
import { ComposerPopoverShell } from './ComposerPopoverShell.js'

// ---------------------------------------------------------------------------
// Slash command popover (Radix Popover over .composer-box anchor with WAI-ARIA
// listbox semantics; renders null and installs no key listener without an anchor).
// Header and rows are the shared @helmx/ui PopoverHeader / PopoverItem primitives.
// ---------------------------------------------------------------------------

export interface PopoverItem {
  id: string
  label: string
  hint?: string
  badge?: string
  icon?: string
  searchText?: string
  plainLabel?: boolean
  /** Trigger word written back into the draft (plugin commands & templates run instead). */
  apply?: string
  /** Plugin command or prompt template: picked items execute immediately (no dead-text write-back). */
  run?: () => void
}
/** Keyboard-visible candidate cap: ↑↓ cycling stays inside this list. */
const SLASH_VISIBLE_LIMIT = 100

export interface CommandPopoverProps {
  query: string
  /** Pre-merged slash menu items (incl. plugin commands); omitted falls back to host builtin items. */
  slashItems?: ReadonlyArray<PopoverItem>
  onPick: (apply: string, caretSuffix?: string) => void
  onClose: () => void
  /** Host anchor (.composer-box); required for Radix Popover anchoring. */
  anchorRef: { current: HTMLElement | null }
  /** Owner composer input (<textarea>): interactions/focus returning to it never dismiss the popover. */
  inputRef?: { current: HTMLElement | null }
}

export function CommandPopover({
  query,
  slashItems,
  onPick,
  onClose,
  anchorRef,
  inputRef,
}: CommandPopoverProps) {
  const { t } = useWebLocale()
  const [active, setActive] = useState(0)
  const listRef = useRef<HTMLDivElement | null>(null)

  const items = useMemo<PopoverItem[]>(() => {
    if (slashItems !== undefined) {
      return filterSlashMenuItems(slashItems, query)
    }
    const builtin: PopoverItem[] = [
      { id: '/new', label: '/new', hint: t('composer.command.newHint'), apply: '/new' },
      { id: '/clear', label: '/clear', hint: t('composer.command.clearHint'), apply: '/clear' },
      { id: '/compact', label: '/compact', hint: t('composer.command.compactHint'), apply: '/compact' },
    ]
    return filterSlashMenuItems(builtin, query)
  }, [query, slashItems, t])

  // Keyboard cycling is limited to the visible candidates, fixing the old bug
  // where the index could reach past the truncated list. Memoization keeps the
  // array identity stable so the keyboard effect does not re-bind listeners
  // while the item set is unchanged.
  const visible = useMemo(() => items.slice(0, SLASH_VISIBLE_LIMIT), [items])
  const visibleKeys = visible.map((item) => item.id).join('|')

  useEffect(() => {
    setActive(0)
  }, [query, visibleKeys])

  useEffect(() => {
    const activeEl = listRef.current?.children[active] as HTMLElement | undefined
    if (typeof activeEl?.scrollIntoView === 'function') {
      activeEl.scrollIntoView({ block: 'nearest' })
    }
  }, [active, visibleKeys])

  const commitItem = (item: PopoverItem | undefined): void => {
    if (item === undefined) return
    if (item.run !== undefined) {
      onClose()
      item.run()
    } else if (item.apply !== undefined) {
      onPick(item.apply)
    }
  }

  const anchor = anchorRef.current

  useEffect(() => {
    if (anchor === null) return
    const onKey = (e: KeyboardEvent): void => {
      if (anchorRef.current === null) return
      // Never intercept while IME is composing (syllables may contain triggers;
      // Enter belongs to candidate confirmation).
      if (isImeComposing(e)) return
      if (visible.length === 0) {
        if (e.key === 'Enter' || e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          e.stopImmediatePropagation()
          onClose()
        }
        return
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        e.stopPropagation()
        e.stopImmediatePropagation()
        setActive((i) => (i + 1) % visible.length)
      } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        e.stopPropagation()
        e.stopImmediatePropagation()
        setActive((i) => (i - 1 + visible.length) % visible.length)
      } else if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault()
        e.stopPropagation()
        e.stopImmediatePropagation()
        commitItem(visible[active])
      } else if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        e.stopImmediatePropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [anchor, anchorRef, visible, active, onPick, onClose])

  const body =
    visible.length === 0 ? (
      <div className="composer-completion-state" role="status">
        <EmptyState compact title={t('composer.command.noMatches')} />
      </div>
    ) : (
      <>
        <PopoverHeader trailing={<Kbd size="sm" desktopOnly>{t('composer.kbd.navConfirmClose')}</Kbd>}>
          {t('composer.command.header')}
        </PopoverHeader>
        <div ref={listRef} role="listbox" aria-label={t('composer.command.header')} className="composer-completion-list">
          {visible.map((item, idx) => (
            <UiPopoverItem
              key={item.id}
              role="option"
              aria-selected={idx === active}
              active={idx === active}
              onMouseEnter={() => setActive(idx)}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => commitItem(item)}
            >
              <span className="popover-item-leading">
                {item.icon !== undefined ? (
                  <HelmxIcon name={item.icon} size={12} className="popover-item-icon" />
                ) : null}
                <span className={item.plainLabel ? 'popover-item-label' : 'mono'}>{item.label}</span>
                {item.badge !== undefined ? (
                  <Badge tone="neutral" className="popover-item-badge">
                    {item.badge}
                  </Badge>
                ) : null}
              </span>
              {item.hint !== undefined ? <span className="popover-item-meta">{item.hint}</span> : null}
            </UiPopoverItem>
          ))}
        </div>
        {items.length > visible.length ? (
          <div className="popover-item composer-completion-state" role="status">
            {t('composer.completion.tooManyTitle', { limit: SLASH_VISIBLE_LIMIT })}
          </div>
        ) : null}
      </>
    )

  if (anchor === null) return null

  return (
    <ComposerPopoverShell
      open
      anchor={anchor}
      inputRef={inputRef}
      ariaLabel={t('composer.command.header')}
      onClose={onClose}
    >
      {body}
    </ComposerPopoverShell>
  )
}
