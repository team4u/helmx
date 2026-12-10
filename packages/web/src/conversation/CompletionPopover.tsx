/**
 * composerCompleter plugin-source popover ('@' '#': ':'):
 * - positioning reuses the existing .composer-box relative container plus the
 *   .composer-popover visual class (Radix Popover Anchor, honoring the
 *   WAI-ARIA combobox/listbox contract — not a bare div);
 * - keyboard: ↑↓ cycles only within the visible candidates (fixing the old
 *   12-visible/full-index mismatch), Enter picks, Escape closes; all events
 *   are consumed inside the popover while textarea keeps focus (IME composing
 *   never submits by accident);
 * - distinguishable states: loading (skeleton row) / empty / per-source
 *   errors; truncation states the candidate cap explicitly;
 * - header and candidate rows are the shared `@helmx/ui` `PopoverHeader` / `PopoverItem`
 *   primitives (business classes `.composer-completion-*`, `.popover-item-*` stay local).
 * Component files export only components and TS types (Fast Refresh rule).
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { EmptyState, HelmxIcon, Kbd, LoadingState, PopoverHeader, PopoverItem } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { isImeComposing } from '../lib/ime.js'
import type { CompletionGroup, MergedCompletionItem } from './composer-completion-model.js'
import { COMPLETION_VISIBLE_LIMIT } from './composer-completion-model.js'
import { ComposerPopoverShell } from './ComposerPopoverShell.js'
import type { CompletionSourceSnapshot } from './use-composer-completion.js'

export interface CompletionPopoverProps {
  open: boolean
  /** Trigger symbol (title display and aria-label). */
  trigger: '@' | '#' | ':'
  snapshot: CompletionSourceSnapshot
  /** Picked candidate (replaces only the pre-caret trigger token with insertText). */
  onPick: (item: MergedCompletionItem) => void
  onClose: () => void
  /** Host anchor (.composer-box; Anchor stays mounted, open toggles visibility). */
  anchorRef: { current: HTMLElement | null }
  /** Owner composer input (<textarea>): interactions/focus returning to it never dismiss the popover. */
  inputRef?: { current: HTMLElement | null }
  /** Optional listbox id linked to the owner combobox's `aria-controls`. */
  listboxId?: string
  /** Reports the active `[role="option"]` element id for the owner combobox's `aria-activedescendant`. */
  onActiveOptionIdChange?: (optionId: string | undefined) => void
}

export function CompletionPopover({
  open,
  trigger,
  snapshot,
  onPick,
  onClose,
  anchorRef,
  inputRef,
  listboxId,
  onActiveOptionIdChange,
}: CompletionPopoverProps) {
  const { t } = useWebLocale()
  const fallbackListboxId = useId()
  const effectiveListboxId = listboxId ?? fallbackListboxId
  const [activeIndex, setActiveIndex] = useState(0)
  const listRef = useRef<HTMLDivElement | null>(null)

  const { visibleGroups, visible } = useMemo(() => {
    if (snapshot.groups !== undefined) {
      const groups: CompletionGroup[] = []
      const flat: MergedCompletionItem[] = []
      for (const group of snapshot.groups) {
        const remaining = COMPLETION_VISIBLE_LIMIT - flat.length
        if (remaining <= 0) break
        if (group.items.length === 0) continue
        const slice = group.items.slice(0, remaining)
        groups.push({ ...group, items: slice })
        flat.push(...slice)
      }
      return { visibleGroups: groups, visible: flat }
    }
    const flat = snapshot.items.slice(0, COMPLETION_VISIBLE_LIMIT)
    return {
      visibleGroups: flat.length > 0
        ? [{ key: '__default__', pluginId: '', label: '', items: flat }]
        : [],
      visible: flat,
    }
  }, [snapshot.groups, snapshot.items])

  const showGroupHeaders =
    (snapshot.sourceCount ?? visibleGroups.length) >= 2 ||
    visibleGroups.some((group) => group.label !== '')
  const defaultIcon = trigger === '@' ? 'at-sign' : 'hash'
  const itemKeys = visible.map((entry) => entry.key).join('|')

  const triggerTitle = trigger === '@'
    ? t('composer.completion.triggerMentions')
    : t('composer.completion.triggerCompletion')

  // Reset the highlight to the first item whenever the candidate set changes
  // (query/source updates).
  useEffect(() => {
    setActiveIndex(0)
  }, [itemKeys])

  // Keep keyboard-selected item scrolled into view inside the bounded list.
  useEffect(() => {
    if (!open || visible.length === 0) return
    const list = listRef.current
    if (list === null) return
    const options = list.querySelectorAll<HTMLElement>('[role="option"]')
    const activeEl = options[activeIndex]
    if (activeEl !== undefined && typeof activeEl.scrollIntoView === 'function') {
      activeEl.scrollIntoView({ block: 'nearest' })
    }
  }, [open, activeIndex, visible.length])

  const activeOptionId =
    open && visible.length > 0 && visible[activeIndex] !== undefined
      ? `${effectiveListboxId}-opt-${activeIndex}`
      : undefined

  useEffect(() => {
    onActiveOptionIdChange?.(activeOptionId)
    return () => {
      onActiveOptionIdChange?.(undefined)
    }
  }, [activeOptionId, onActiveOptionIdChange])

  // Keyboard navigation: capture-phase global listener (same mechanism as the
  // existing slash popover); never intercept while composing or when modifier
  // keys are held (Alt+↑/↓, Shift+Enter, Shift+Tab, etc.).
  useEffect(() => {
    if (!open) return
    const onKey = (event: KeyboardEvent): void => {
      // Do not intercept any key during IME composition (syllables may contain
      // trigger symbols; Enter confirms the composition candidate).
      if (isImeComposing(event)) return
      if (event.altKey || event.shiftKey || event.ctrlKey || event.metaKey) return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        event.stopImmediatePropagation()
        onClose()
        return
      }
      if (visible.length === 0) {
        if (event.key === 'Enter' || event.key === 'ArrowUp' || event.key === 'ArrowDown') {
          event.preventDefault()
          event.stopPropagation()
          event.stopImmediatePropagation()
        }
        return
      }
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        event.stopPropagation()
        event.stopImmediatePropagation()
        setActiveIndex((i) => (i + 1) % visible.length)
      } else if (event.key === 'ArrowUp') {
        event.preventDefault()
        event.stopPropagation()
        event.stopImmediatePropagation()
        setActiveIndex((i) => (i - 1 + visible.length) % visible.length)
      } else if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault()
        event.stopPropagation()
        event.stopImmediatePropagation()
        const item = visible[activeIndex]
        if (item !== undefined) onPick(item)
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [open, visible, activeIndex, onPick, onClose])

  if (!open) return null

  const anchor = anchorRef.current
  if (anchor === null) return null

  return (
    <ComposerPopoverShell
      open={open}
      anchor={anchor}
      inputRef={inputRef}
      ariaLabel={t('composer.completion.candidatesAria', { title: triggerTitle })}
      onClose={onClose}
    >
      <PopoverHeader trailing={<Kbd size="sm" desktopOnly>{t('composer.kbd.navConfirmClose')}</Kbd>}>
        {triggerTitle}
      </PopoverHeader>
      <div
        id={effectiveListboxId}
        ref={listRef}
        role="listbox"
        aria-label={t('composer.completion.listAria', { title: triggerTitle })}
        className="composer-completion-list"
      >
        {(() => {
          let flatCursor = 0
          return visibleGroups.map((group) => (
            <div
              key={group.key}
              className="composer-completion-group"
              role={showGroupHeaders && group.label !== '' ? 'group' : undefined}
              aria-label={showGroupHeaders && group.label !== '' ? group.label : undefined}
            >
              {showGroupHeaders && group.label !== '' ? (
                <div className="composer-completion-group-header">{group.label}</div>
              ) : null}
              {group.items.map((entry) => {
                const index = flatCursor++
                return (
                  <PopoverItem
                    key={entry.key}
                    id={`${effectiveListboxId}-opt-${index}`}
                    role="option"
                    aria-selected={index === activeIndex}
                    active={index === activeIndex}
                    onMouseEnter={() => setActiveIndex(index)}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => onPick(entry)}
                  >
                    <span className="popover-item-leading">
                      <HelmxIcon
                        name={entry.item.icon ?? defaultIcon}
                        size={13}
                        className="popover-item-icon"
                      />
                      <span className="popover-item-label mono">{entry.item.label}</span>
                    </span>
                    {entry.item.hint !== undefined ? (
                      <span className="popover-item-meta">{entry.item.hint}</span>
                    ) : null}
                  </PopoverItem>
                )
              })}
            </div>
          ))
        })()}
        {visible.length === 0 ? (
          snapshot.loading ? (
            <LoadingState className="composer-completion-state" label={t('composer.completion.querying')} />
          ) : snapshot.errors.length > 0 ? (
            <div className="popover-item composer-completion-state composer-completion-error" role="alert">
              {snapshot.errors.map((err) => (
                <span
                  key={`${err.source}:${err.message}`}
                  title={`${err.source}: ${err.message}`}
                >
                  {t('composer.completion.sourceError', { source: err.source, message: err.message })}
                </span>
              ))}
            </div>
          ) : (
            <div className="composer-completion-state" role="status">
              <EmptyState compact title={t('composer.completion.noMatches')} />
            </div>
          )
        ) : null}
      </div>
      {snapshot.total > visible.length ? (
        <div
          className="popover-item composer-completion-state"
          role="status"
          title={t('composer.completion.tooManyTitle', { limit: COMPLETION_VISIBLE_LIMIT })}
        >
          {snapshot.truncated
            ? t('composer.completion.tooManyTotal', { limit: COMPLETION_VISIBLE_LIMIT, total: snapshot.total })
            : t('composer.completion.tooMany', { limit: COMPLETION_VISIBLE_LIMIT })}
        </div>
      ) : null}
    </ComposerPopoverShell>
  )
}
