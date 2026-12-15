/**
 * composerCompleter plugin-source popover ('@' '#': ':'):
 * - positioning reuses the existing .composer-box relative container plus the
 *   .composer-popover visual class (Radix Popover Anchor, honoring the
 *   WAI-ARIA combobox/listbox contract — not a bare div);
 * - two-level grouped navigation when 2+ sources register on a trigger:
 *   1) empty query opens an instant category directory (zero backend scans);
 *   2) picking a category locks to that single source with full scrollable cap
 *      and zero-conflict Backspace-to-back (only when query is empty);
 *   3) typing directly runs balanced cross-group search (top 3 per group +
 *      matched category jump rows + inline "View all (N)" drill-down);
 * - keyboard: ↑↓ cycles only within the visible options, Enter/Tab picks or
 *   drills in, Escape closes; IME composing and modifier keys pass through.
 * Component files export only components and TS types (Fast Refresh rule).
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { EmptyState, HelmxIcon, Kbd, LoadingState, PopoverHeader, PopoverItem } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { isImeComposing } from '../lib/ime.js'
import type {
  CompletionCategoryOption,
  CompletionGroup,
  MergedCompletionItem,
} from './composer-completion-model.js'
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
  /** Lock the popover to a single category (optionally clearing the query back to the trigger). */
  onSelectCategory?: (sourceKey: string, options?: { clearQuery?: boolean }) => void
  /** Unlock the active category and return to the category directory / cross-group view. */
  onClearCategory?: () => void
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

type NavigableEntry =
  | { kind: 'category'; navKey: string; category: CompletionCategoryOption; clearQuery: boolean }
  | { kind: 'item'; navKey: string; entry: MergedCompletionItem }

export function CompletionPopover({
  open,
  trigger,
  snapshot,
  onPick,
  onSelectCategory,
  onClearCategory,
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

  const mode = snapshot.mode ?? 'results'
  const categories = useMemo(() => snapshot.categories ?? [], [snapshot.categories])
  const lockedCategory = mode === 'locked' ? snapshot.lockedCategory : undefined
  const isLocked = lockedCategory !== undefined
  const isCategoryDirectory =
    mode === 'categories' && categories.length > 0 && onSelectCategory !== undefined
  const matchedCategories = useMemo(
    () => (mode === 'results' && onSelectCategory !== undefined ? (snapshot.matchedCategories ?? []) : []),
    [mode, onSelectCategory, snapshot.matchedCategories],
  )
  const queryIsEmpty = (snapshot.query ?? '') === ''

  const { visibleGroups, visibleItemCount, navEntries } = useMemo(() => {
    if (isCategoryDirectory) {
      const entries: NavigableEntry[] = categories.map((category) => ({
        kind: 'category',
        navKey: `cat:${category.key}`,
        category,
        clearQuery: false,
      }))
      return { visibleGroups: [] as CompletionGroup[], visibleItemCount: 0, navEntries: entries }
    }

    const groups: CompletionGroup[] =
      snapshot.groups !== undefined
        ? snapshot.groups.filter((group) => group.items.length > 0)
        : snapshot.items.length > 0
          ? [{
              key: '__default__',
              pluginId: '',
              label: '',
              items: snapshot.items.slice(0, COMPLETION_VISIBLE_LIMIT),
              totalCount: snapshot.items.length,
            }]
          : []

    const entries: NavigableEntry[] = []
    for (const category of matchedCategories) {
      entries.push({
        kind: 'category',
        navKey: `jump:${category.key}`,
        category,
        clearQuery: true,
      })
    }
    let itemCount = 0
    for (const group of groups) {
      for (const entry of group.items) {
        entries.push({ kind: 'item', navKey: `item:${entry.key}`, entry })
        itemCount++
      }
    }
    return { visibleGroups: groups, visibleItemCount: itemCount, navEntries: entries }
  }, [isCategoryDirectory, categories, snapshot.groups, snapshot.items, matchedCategories])

  const showGroupHeaders =
    !isLocked &&
    ((snapshot.sourceCount ?? visibleGroups.length) >= 2 ||
      visibleGroups.some((group) => group.label !== ''))
  const defaultIcon = trigger === '@' ? 'at-sign' : 'hash'
  const navSignature = `${mode}:${lockedCategory?.key ?? ''}:${navEntries.map((entry) => entry.navKey).join('|')}`

  const triggerTitle = trigger === '@'
    ? t('composer.completion.triggerMentions')
    : t('composer.completion.triggerCompletion')
  const kbdHint = isCategoryDirectory
    ? t('composer.kbd.navOpenClose')
    : isLocked && queryIsEmpty && onClearCategory !== undefined
      ? t('composer.kbd.navBackClose')
      : t('composer.kbd.navConfirmClose')

  const commitEntry = useCallback(
    (entry: NavigableEntry | undefined): void => {
      if (entry === undefined) return
      if (entry.kind === 'category') {
        onSelectCategory?.(entry.category.key, { clearQuery: entry.clearQuery })
        return
      }
      onPick(entry.entry)
    },
    [onPick, onSelectCategory],
  )

  // Reset the highlight to the first option whenever mode/category/option set changes.
  useEffect(() => {
    setActiveIndex(0)
  }, [navSignature])

  const safeActiveIndex = navEntries.length > 0 ? Math.min(activeIndex, navEntries.length - 1) : 0

  // Keep keyboard-selected option scrolled into view inside the bounded list.
  useEffect(() => {
    if (!open || navEntries.length === 0) return
    const list = listRef.current
    if (list === null) return
    const options = list.querySelectorAll<HTMLElement>('[role="option"]')
    const activeEl = options[safeActiveIndex]
    if (activeEl !== undefined && typeof activeEl.scrollIntoView === 'function') {
      activeEl.scrollIntoView({ block: 'nearest' })
    }
  }, [open, safeActiveIndex, navEntries.length])

  const activeOptionId =
    open && navEntries.length > 0 && navEntries[safeActiveIndex] !== undefined
      ? `${effectiveListboxId}-opt-${safeActiveIndex}`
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
      if (
        event.key === 'Backspace' &&
        isLocked &&
        queryIsEmpty &&
        onClearCategory !== undefined
      ) {
        const inputEl = inputRef?.current
        const hasSelection =
          inputEl !== null &&
          inputEl !== undefined &&
          'selectionStart' in inputEl &&
          'selectionEnd' in inputEl &&
          (inputEl as HTMLTextAreaElement).selectionStart !== (inputEl as HTMLTextAreaElement).selectionEnd
        if (!hasSelection) {
          event.preventDefault()
          event.stopPropagation()
          event.stopImmediatePropagation()
          onClearCategory()
          return
        }
      }
      if (navEntries.length === 0) {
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
        setActiveIndex((i) => (i + 1) % navEntries.length)
      } else if (event.key === 'ArrowUp') {
        event.preventDefault()
        event.stopPropagation()
        event.stopImmediatePropagation()
        setActiveIndex((i) => (i - 1 + navEntries.length) % navEntries.length)
      } else if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault()
        event.stopPropagation()
        event.stopImmediatePropagation()
        commitEntry(navEntries[safeActiveIndex])
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [open, navEntries, safeActiveIndex, isLocked, queryIsEmpty, inputRef, commitEntry, onClearCategory, onClose])

  if (!open) return null

  const anchor = anchorRef.current
  if (anchor === null) return null

  const showFooterTruncation =
    !isCategoryDirectory &&
    (isLocked || visibleGroups.length <= 1
      ? snapshot.total > visibleItemCount
      : snapshot.truncated)

  return (
    <ComposerPopoverShell
      open={open}
      anchor={anchor}
      inputRef={inputRef}
      ariaLabel={t('composer.completion.candidatesAria', { title: lockedCategory?.label ?? triggerTitle })}
      onClose={onClose}
    >
      {isLocked ? (
        <PopoverHeader trailing={<Kbd size="sm" desktopOnly>{kbdHint}</Kbd>}>
          <div className="composer-completion-locked-bar">
            {onClearCategory !== undefined ? (
              <button
                type="button"
                className="composer-completion-back"
                aria-label={t('composer.completion.backToAllAria')}
                onMouseDown={(event) => event.preventDefault()}
                onClick={onClearCategory}
              >
                <HelmxIcon name="chevron-left" size={12} />
                <span>{t('composer.completion.backToAll')}</span>
              </button>
            ) : null}
            <span className="composer-completion-locked-title">
              <HelmxIcon
                name={lockedCategory.icon ?? defaultIcon}
                size={12}
                className="popover-item-icon"
              />
              <span className="truncate">{lockedCategory.label}</span>
            </span>
          </div>
        </PopoverHeader>
      ) : (
        <PopoverHeader trailing={<Kbd size="sm" desktopOnly>{kbdHint}</Kbd>}>
          {isCategoryDirectory ? t('composer.completion.chooseCategory') : triggerTitle}
        </PopoverHeader>
      )}
      <div
        id={effectiveListboxId}
        ref={listRef}
        role="listbox"
        aria-label={t('composer.completion.listAria', { title: lockedCategory?.label ?? triggerTitle })}
        className="composer-completion-list"
      >
        {isCategoryDirectory ? (
          categories.map((category, index) => (
            <PopoverItem
              key={category.key}
              id={`${effectiveListboxId}-opt-${index}`}
              role="option"
              aria-selected={index === safeActiveIndex}
              active={index === safeActiveIndex}
              data-completion-category={category.key}
              onMouseEnter={() => setActiveIndex(index)}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onSelectCategory?.(category.key, { clearQuery: false })}
            >
              <span className="popover-item-leading">
                <HelmxIcon
                  name={category.icon ?? defaultIcon}
                  size={13}
                  className="popover-item-icon"
                />
                <span className="popover-item-label">{category.label}</span>
              </span>
              <HelmxIcon name="chevron-right" size={13} className="composer-completion-chevron" />
            </PopoverItem>
          ))
        ) : (
          (() => {
            let flatCursor = 0
            return (
              <>
                {matchedCategories.length > 0 ? (
                  <div
                    className="composer-completion-group"
                    role="group"
                    aria-label={t('composer.completion.groupsSection')}
                  >
                    <div className="composer-completion-group-header">
                      <span className="composer-completion-group-title">
                        <span className="truncate">{t('composer.completion.groupsSection')}</span>
                      </span>
                    </div>
                    {matchedCategories.map((category) => {
                      const index = flatCursor++
                      return (
                        <PopoverItem
                          key={`jump:${category.key}`}
                          id={`${effectiveListboxId}-opt-${index}`}
                          role="option"
                          aria-selected={index === safeActiveIndex}
                          active={index === safeActiveIndex}
                          data-completion-category={category.key}
                          onMouseEnter={() => setActiveIndex(index)}
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => onSelectCategory?.(category.key, { clearQuery: true })}
                        >
                          <span className="popover-item-leading">
                            <HelmxIcon
                              name={category.icon ?? defaultIcon}
                              size={13}
                              className="popover-item-icon"
                            />
                            <span className="popover-item-label">{category.label}</span>
                          </span>
                          <span className="composer-completion-category-trailing">
                            <span className="popover-item-meta">
                              {t('composer.completion.enterGroupHint')}
                            </span>
                            <HelmxIcon
                              name="chevron-right"
                              size={13}
                              className="composer-completion-chevron"
                            />
                          </span>
                        </PopoverItem>
                      )
                    })}
                  </div>
                ) : null}
                {visibleGroups.map((group) => {
                  const totalCount = group.totalCount ?? group.items.length
                  const canExpandGroup =
                    !isLocked && onSelectCategory !== undefined && totalCount > group.items.length
                  return (
                    <div
                      key={group.key}
                      className="composer-completion-group"
                      role={showGroupHeaders && group.label !== '' ? 'group' : undefined}
                      aria-label={showGroupHeaders && group.label !== '' ? group.label : undefined}
                    >
                      {showGroupHeaders && group.label !== '' ? (
                        <div className="composer-completion-group-header">
                          <span className="composer-completion-group-title">
                            {group.icon !== undefined ? (
                              <HelmxIcon
                                name={group.icon}
                                size={11}
                                className="composer-completion-group-icon"
                              />
                            ) : null}
                            <span className="truncate">{group.label}</span>
                          </span>
                          {canExpandGroup ? (
                            <button
                              type="button"
                              className="composer-completion-group-more"
                              onMouseDown={(event) => event.preventDefault()}
                              onClick={() => onSelectCategory(group.key, { clearQuery: false })}
                            >
                              <span className="tabular-nums">
                                {t('composer.completion.viewAllGroup', { count: totalCount })}
                              </span>
                              <HelmxIcon name="chevron-right" size={11} />
                            </button>
                          ) : null}
                        </div>
                      ) : null}
                      {group.items.map((entry) => {
                        const index = flatCursor++
                        return (
                          <PopoverItem
                            key={entry.key}
                            id={`${effectiveListboxId}-opt-${index}`}
                            role="option"
                            aria-selected={index === safeActiveIndex}
                            active={index === safeActiveIndex}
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
                  )
                })}
                {visibleItemCount === 0 ? (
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
                  ) : matchedCategories.length === 0 ? (
                    <div className="composer-completion-state" role="status">
                      <EmptyState compact title={t('composer.completion.noMatches')} />
                    </div>
                  ) : null
                ) : null}
              </>
            )
          })()
        )}
      </div>
      {showFooterTruncation ? (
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
