import { useEffect, useId, useMemo, useRef, useState } from 'react'
// `UiPopoverItem` avoids colliding with the exported slash-menu `PopoverItem` data type below.
import { Badge, EmptyState, HelmxIcon, IconButton, Kbd, PopoverHeader, PopoverItem as UiPopoverItem } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { isImeComposing } from '../lib/ime.js'
import { ComposerPopoverShell } from './ComposerPopoverShell.js'
import {
  partitionSlashMenuItems,
  useComposerSlashPrefs,
  type SlashSectionKind,
  type UseComposerSlashPrefsResult,
} from './composer-slash-prefs.js'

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
  /** Optional listbox id linked to the owner combobox's `aria-controls`. */
  listboxId?: string
  /** Reports the active `[role="option"]` element id for the owner combobox's `aria-activedescendant`. */
  onActiveOptionIdChange?: (optionId: string | undefined) => void
  /** Optional shared slash preferences (favorites, recents, pinned) from ComposerInputShell. */
  slashPrefs?: UseComposerSlashPrefsResult
}

export function CommandPopover({
  query,
  slashItems,
  onPick,
  onClose,
  anchorRef,
  inputRef,
  listboxId,
  onActiveOptionIdChange,
  slashPrefs,
}: CommandPopoverProps) {
  const { t } = useWebLocale()
  const fallbackListboxId = useId()
  const effectiveListboxId = listboxId ?? fallbackListboxId
  const [active, setActive] = useState(0)
  const listRef = useRef<HTMLDivElement | null>(null)
  const internalPrefs = useComposerSlashPrefs()
  const prefs = slashPrefs ?? internalPrefs

  const allItems = useMemo<PopoverItem[]>(() => {
    if (slashItems !== undefined) {
      return [...slashItems]
    }
    return [
      { id: '/new', label: '/new', hint: t('composer.command.newHint'), apply: '/new' },
      { id: '/clear', label: '/clear', hint: t('composer.command.clearHint'), apply: '/clear' },
      { id: '/compact', label: '/compact', hint: t('composer.command.compactHint'), apply: '/compact' },
    ]
  }, [slashItems, t])

  const partitioned = useMemo(
    () => partitionSlashMenuItems(allItems, query, prefs),
    [allItems, query, prefs],
  )
  const items = partitioned.flat

  // Keyboard cycling is limited to the visible candidates, fixing the old bug
  // where the index could reach past the truncated list. Memoization keeps the
  // array identity stable so the keyboard effect does not re-bind listeners
  // while the item set is unchanged.
  const visible = useMemo(() => items.slice(0, SLASH_VISIBLE_LIMIT), [items])
  const visibleSections = useMemo(() => {
    const out: Array<{ kind: SlashSectionKind; items: Array<{ item: PopoverItem; index: number }> }> = []
    let remaining = SLASH_VISIBLE_LIMIT
    let index = 0
    for (const section of partitioned.sections) {
      if (remaining <= 0) break
      const slice = section.items.slice(0, remaining)
      if (slice.length === 0) continue
      out.push({
        kind: section.kind,
        items: slice.map((item) => ({ item, index: index++ })),
      })
      remaining -= slice.length
    }
    return out
  }, [partitioned.sections])
  const showSectionHeaders =
    visibleSections.length > 1 || (visibleSections.length === 1 && visibleSections[0]!.kind !== 'all')
  const favoriteSet = useMemo(() => new Set(prefs.favoriteIds), [prefs.favoriteIds])
  const pinnedSet = useMemo(() => new Set(prefs.pinnedIds), [prefs.pinnedIds])
  const visibleKeys = visible.map((item) => item.id).join('|')

  useEffect(() => {
    setActive(0)
  }, [query, visibleKeys])

  useEffect(() => {
    const activeEl = listRef.current?.querySelectorAll('[role="option"]')[active] as HTMLElement | undefined
    if (typeof activeEl?.scrollIntoView === 'function') {
      activeEl.scrollIntoView({ block: 'nearest' })
    }
  }, [active, visibleKeys])

  const commitItem = (item: PopoverItem | undefined): void => {
    if (item === undefined) return
    prefs.recordRecent(item.id)
    if (item.run !== undefined) {
      onClose()
      item.run()
    } else if (item.apply !== undefined) {
      onPick(item.apply)
    }
  }

  const anchor = anchorRef.current
  const activeOptionId =
    anchor !== null && visible.length > 0 && visible[active] !== undefined
      ? `${effectiveListboxId}-opt-${active}`
      : undefined

  useEffect(() => {
    onActiveOptionIdChange?.(activeOptionId)
    return () => {
      onActiveOptionIdChange?.(undefined)
    }
  }, [activeOptionId, onActiveOptionIdChange])

  useEffect(() => {
    if (anchor === null) return
    const onKey = (e: KeyboardEvent): void => {
      if (anchorRef.current === null) return
      // Never intercept while IME is composing (syllables may contain triggers;
      // Enter belongs to candidate confirmation) or when modifier keys are held.
      if (isImeComposing(e)) return
      if (e.altKey || e.shiftKey || e.ctrlKey || e.metaKey) return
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
      <div id={effectiveListboxId} className="composer-completion-state" role="status">
        <EmptyState compact title={t('composer.command.noMatches')} />
      </div>
    ) : (
      <>
        <PopoverHeader trailing={<Kbd size="sm" desktopOnly>{t('composer.kbd.navConfirmClose')}</Kbd>}>
          {t('composer.command.header')}
        </PopoverHeader>
        <div id={effectiveListboxId} ref={listRef} role="listbox" aria-label={t('composer.command.header')} className="composer-completion-list">
          {visibleSections.map((section) => {
            const sectionLabel =
              section.kind === 'favorites'
                ? t('composer.command.favoritesGroup')
                : section.kind === 'recent'
                  ? t('composer.command.recentGroup')
                  : t('composer.command.allGroup')
            return (
              <div key={section.kind} className="composer-command-section">
                {showSectionHeaders ? (
                  <div className="composer-completion-group-header" role="presentation">
                    {sectionLabel}
                  </div>
                ) : null}
                {section.items.map(({ item, index: idx }) => {
                  const isFav = favoriteSet.has(item.id)
                  const isPinned = pinnedSet.has(item.id)
                  return (
                    <div key={`${section.kind}:${item.id}`} className="composer-command-row">
                      <UiPopoverItem
                        id={`${effectiveListboxId}-opt-${idx}`}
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
                      <div className="composer-command-row-actions">
                        <IconButton
                          size="xs"
                          variant="ghost"
                          active={isFav}
                          icon="star"
                          label={t(isFav ? 'composer.command.favoriteRemove' : 'composer.command.favoriteAdd', { name: item.label })}
                          title={t(isFav ? 'composer.command.favoriteRemove' : 'composer.command.favoriteAdd', { name: item.label })}
                          className="composer-command-fav-btn"
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => prefs.toggleFavorite(item.id)}
                        />
                        <IconButton
                          size="xs"
                          variant="ghost"
                          active={isPinned}
                          icon="pin"
                          label={t(isPinned ? 'composer.command.pinRemove' : 'composer.command.pinAdd', { name: item.label })}
                          title={t(isPinned ? 'composer.command.pinRemove' : 'composer.command.pinAdd', { name: item.label })}
                          className="composer-command-pin-btn"
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => prefs.togglePinned(item.id)}
                        />
                      </div>
                    </div>
                  )
                })}
              </div>
            )
          })}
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
