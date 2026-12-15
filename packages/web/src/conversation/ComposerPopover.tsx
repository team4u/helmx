/**
 * Unified composer popovers: CommandPopover (`/`), CompletionPopover (`@`/`#`/`:`),
 * and ComposerHistoryPopover, sharing listbox keyboard nav and Radix Popover shells.
 * Exports only components and TS types (Fast Refresh safe).
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type * as React from 'react'
import type { ContextReference } from '@helmx/protocol/browser'
import {
  Badge,
  CompletionPopoverShell,
  EmptyState,
  HelmxIcon,
  IconButton,
  Kbd,
  LoadingState,
  PopoverAnchor,
  PopoverContent,
  PopoverHeader,
  PopoverItem as UiPopoverItem,
  PopoverRoot,
  PopoverTrigger,
  SearchBox,
} from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { isImeComposing } from '../lib/ime.js'
import {
  COMPLETION_VISIBLE_LIMIT,
  type CompletionCategoryOption,
  type CompletionGroup,
  type MergedCompletionItem,
} from './composer-completion-model.js'
import {
  isCoarseTouchViewport,
  partitionSlashMenuItems,
  useComposerSlashPrefs,
  type InputHistoryItem,
  type SlashSectionKind,
  type UseComposerSlashPrefsResult,
} from './conversation-stores.js'
import type { CompletionSourceSnapshot } from './use-composer-completion.js'

const SLASH_VISIBLE_LIMIT = 100

function useListboxPopoverNav<T>(opts: {
  open: boolean
  anchor: HTMLElement | null
  anchorRef: { current: HTMLElement | null }
  items: ReadonlyArray<T>
  resetKey: string
  listboxId: string
  closeOnEmptyKey: boolean
  onPick: (item: T) => void
  onClose: () => void
  onActiveOptionIdChange?: (optionId: string | undefined) => void
}) {
  const { open, anchor, anchorRef, items, resetKey, listboxId, closeOnEmptyKey, onPick, onClose, onActiveOptionIdChange } = opts
  const [active, setActive] = useState(0)
  const listRef = useRef<HTMLDivElement | null>(null)
  const latestRef = useRef({ items, active, onPick, onClose })
  latestRef.current = { items, active, onPick, onClose }

  useEffect(() => { setActive(0) }, [resetKey])

  useEffect(() => {
    if (!open || items.length === 0) return
    const el = listRef.current?.querySelectorAll<HTMLElement>('[role="option"]')[active]
    el?.scrollIntoView?.({ block: 'nearest' })
  }, [open, active, resetKey, items.length])

  const activeOptionId = open && anchor !== null && items[active] !== undefined ? `${listboxId}-opt-${active}` : undefined
  useEffect(() => {
    onActiveOptionIdChange?.(activeOptionId)
    return () => { onActiveOptionIdChange?.(undefined) }
  }, [activeOptionId, onActiveOptionIdChange])

  useEffect(() => {
    if (!open || anchor === null) return
    const onKey = (e: KeyboardEvent): void => {
      if (anchorRef.current === null || isImeComposing(e) || e.altKey || e.shiftKey || e.ctrlKey || e.metaKey) return
      const { items: list, active: idx, onPick: pick, onClose: close } = latestRef.current
      const stop = () => { e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation() }
      if (e.key === 'Escape') { stop(); close(); return }
      if (list.length === 0) {
        if (e.key === 'Enter' || e.key === 'ArrowUp' || e.key === 'ArrowDown') {
          stop()
          if (closeOnEmptyKey) close()
        }
        return
      }
      if (e.key === 'ArrowDown') { stop(); setActive((i) => (i + 1) % list.length) }
      else if (e.key === 'ArrowUp') { stop(); setActive((i) => (i - 1 + list.length) % list.length) }
      else if (e.key === 'Enter' || e.key === 'Tab') {
        stop()
        const hit = list[idx]
        if (hit !== undefined) pick(hit)
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [open, anchor, anchorRef, closeOnEmptyKey])

  return { active, setActive, listRef }
}

// ============================================================================
// CommandPopover ('/')
// ============================================================================
export interface PopoverItem {
  id: string
  label: string
  hint?: string
  badge?: string
  icon?: string
  searchText?: string
  plainLabel?: boolean
  apply?: string
  run?: () => void
}

export interface CommandPopoverProps {
  query: string
  slashItems?: ReadonlyArray<PopoverItem>
  onPick: (apply: string, caretSuffix?: string) => void
  onClose: () => void
  anchorRef: { current: HTMLElement | null }
  inputRef?: { current: HTMLElement | null }
  listboxId?: string
  onActiveOptionIdChange?: (optionId: string | undefined) => void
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
  const fallbackId = useId()
  const effectiveListboxId = listboxId ?? fallbackId
  const internalPrefs = useComposerSlashPrefs()
  const prefs = slashPrefs ?? internalPrefs

  const allItems = useMemo<PopoverItem[]>(
    () =>
      slashItems !== undefined
        ? [...slashItems]
        : [
            { id: '/new', label: '/new', hint: t('composer.command.newHint'), apply: '/new' },
            { id: '/clear', label: '/clear', hint: t('composer.command.clearHint'), apply: '/clear' },
            { id: '/compact', label: '/compact', hint: t('composer.command.compactHint'), apply: '/compact' },
          ],
    [slashItems, t],
  )
  const partitioned = useMemo(() => partitionSlashMenuItems(allItems, query, prefs), [allItems, query, prefs])
  const items = partitioned.flat
  const visible = useMemo(() => items.slice(0, SLASH_VISIBLE_LIMIT), [items])
  const visibleSections = useMemo(() => {
    const out: Array<{ kind: SlashSectionKind; items: Array<{ item: PopoverItem; index: number }> }> = []
    let remaining = SLASH_VISIBLE_LIMIT
    let index = 0
    for (const s of partitioned.sections) {
      if (remaining <= 0) break
      const slice = s.items.slice(0, remaining)
      if (slice.length === 0) continue
      out.push({ kind: s.kind, items: slice.map((item) => ({ item, index: index++ })) })
      remaining -= slice.length
    }
    return out
  }, [partitioned.sections])
  const showHeaders = visibleSections.length > 1 || (visibleSections.length === 1 && visibleSections[0]!.kind !== 'all')
  const favoriteSet = useMemo(() => new Set(prefs.favoriteIds), [prefs.favoriteIds])
  const pinnedSet = useMemo(() => new Set(prefs.pinnedIds), [prefs.pinnedIds])
  const resetKey = `${query}\0${visible.map((i) => i.id).join('|')}`

  const commitItem = (item: PopoverItem): void => {
    prefs.recordRecent(item.id)
    if (item.run !== undefined) { onClose(); item.run() }
    else if (item.apply !== undefined) onPick(item.apply)
  }

  const anchor = anchorRef.current
  const { active, setActive, listRef } = useListboxPopoverNav({
    open: true,
    anchor,
    anchorRef,
    items: visible,
    resetKey,
    listboxId: effectiveListboxId,
    closeOnEmptyKey: true,
    onPick: commitItem,
    onClose,
    onActiveOptionIdChange,
  })
  if (anchor === null) return null

  return (
    <CompletionPopoverShell open anchor={anchor} inputRef={inputRef} side="top" align="start" sideOffset={8} className="composer-popover composer-completion-popover" ariaLabel={t('composer.command.header')} onClose={onClose}>
      {visible.length === 0 ? (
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
              const sectionLabel = t(
                section.kind === 'favorites' ? 'composer.command.favoritesGroup'
                  : section.kind === 'recent' ? 'composer.command.recentGroup'
                  : 'composer.command.allGroup',
              )
              return (
                <div key={section.kind} className="composer-command-section">
                  {showHeaders ? <div className="composer-completion-group-header" role="presentation">{sectionLabel}</div> : null}
                  {section.items.map(({ item, index: idx }) => {
                    const isFav = favoriteSet.has(item.id)
                    const isPinned = pinnedSet.has(item.id)
                    const favLabel = t(isFav ? 'composer.command.favoriteRemove' : 'composer.command.favoriteAdd', { name: item.label })
                    const pinLabel = t(isPinned ? 'composer.command.pinRemove' : 'composer.command.pinAdd', { name: item.label })
                    return (
                      <div key={`${section.kind}:${item.id}`} className="composer-command-row">
                        <UiPopoverItem
                          id={`${effectiveListboxId}-opt-${idx}`}
                          role="option"
                          aria-selected={idx === active}
                          active={idx === active}
                          onMouseEnter={() => setActive(idx)}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => commitItem(item)}
                        >
                          <span className="popover-item-leading">
                            {item.icon !== undefined ? <HelmxIcon name={item.icon} size={12} className="popover-item-icon" /> : null}
                            <span className={item.plainLabel ? 'popover-item-label' : 'mono'}>{item.label}</span>
                            {item.badge !== undefined ? <Badge tone="neutral" className="popover-item-badge">{item.badge}</Badge> : null}
                          </span>
                          {item.hint !== undefined ? <span className="popover-item-meta">{item.hint}</span> : null}
                        </UiPopoverItem>
                        <div className="composer-command-row-actions">
                          <IconButton size="xs" variant="ghost" active={isFav} icon="star" label={favLabel} title={favLabel} className="composer-command-fav-btn" onMouseDown={(e) => e.preventDefault()} onClick={() => prefs.toggleFavorite(item.id)} />
                          <IconButton size="xs" variant="ghost" active={isPinned} icon="pin" label={pinLabel} title={pinLabel} className="composer-command-pin-btn" onMouseDown={(e) => e.preventDefault()} onClick={() => prefs.togglePinned(item.id)} />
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
      )}
    </CompletionPopoverShell>
  )
}

// ============================================================================
// CompletionPopover ('@' | '#' | ':')
// ============================================================================
export interface CompletionPopoverProps {
  open: boolean
  trigger: '@' | '#' | ':'
  snapshot: CompletionSourceSnapshot
  onPick: (item: MergedCompletionItem) => void
  onSelectCategory?: (sourceKey: string, options?: { clearQuery?: boolean }) => void
  onClearCategory?: () => void
  onClose: () => void
  anchorRef: { current: HTMLElement | null }
  inputRef?: { current: HTMLElement | null }
  listboxId?: string
  onActiveOptionIdChange?: (optionId: string | undefined) => void
}

type CompletionNavEntry =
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
  const fallbackId = useId()
  const effectiveListboxId = listboxId ?? fallbackId
  const [activeIndex, setActiveIndex] = useState(0)
  const listRef = useRef<HTMLDivElement | null>(null)

  const mode = snapshot.mode ?? 'results'
  const categories = useMemo(() => snapshot.categories ?? [], [snapshot.categories])
  const lockedCategory = mode === 'locked' ? snapshot.lockedCategory : undefined
  const isLocked = lockedCategory !== undefined
  const isCategoryDirectory = mode === 'categories' && categories.length > 0 && onSelectCategory !== undefined
  const matchedCategories = useMemo(
    () => (mode === 'results' && onSelectCategory !== undefined ? (snapshot.matchedCategories ?? []) : []),
    [mode, onSelectCategory, snapshot.matchedCategories],
  )
  const queryIsEmpty = (snapshot.query ?? '') === ''

  const { visibleGroups, visibleItemCount, navEntries } = useMemo(() => {
    if (isCategoryDirectory) {
      const entries: CompletionNavEntry[] = categories.map((category) => ({
        kind: 'category',
        navKey: `cat:${category.key}`,
        category,
        clearQuery: false,
      }))
      return { visibleGroups: [] as CompletionGroup[], visibleItemCount: 0, navEntries: entries }
    }
    const groups: CompletionGroup[] =
      snapshot.groups !== undefined
        ? snapshot.groups.filter((g) => g.items.length > 0)
        : snapshot.items.length > 0
          ? [{ key: '__default__', pluginId: '', label: '', items: snapshot.items.slice(0, COMPLETION_VISIBLE_LIMIT), totalCount: snapshot.items.length }]
          : []
    const entries: CompletionNavEntry[] = matchedCategories.map((category) => ({
      kind: 'category',
      navKey: `jump:${category.key}`,
      category,
      clearQuery: true,
    }))
    let itemCount = 0
    for (const group of groups) {
      for (const entry of group.items) {
        entries.push({ kind: 'item', navKey: `item:${entry.key}`, entry })
        itemCount++
      }
    }
    return { visibleGroups: groups, visibleItemCount: itemCount, navEntries: entries }
  }, [isCategoryDirectory, categories, snapshot.groups, snapshot.items, matchedCategories])

  const showGroupHeaders = !isLocked && ((snapshot.sourceCount ?? visibleGroups.length) >= 2 || visibleGroups.some((g) => g.label !== ''))
  const defaultIcon = trigger === '@' ? 'at-sign' : 'hash'
  const navSignature = `${mode}:${lockedCategory?.key ?? ''}:${navEntries.map((e) => e.navKey).join('|')}`
  const triggerTitle = t(trigger === '@' ? 'composer.completion.triggerMentions' : 'composer.completion.triggerCompletion')
  const kbdHint = isCategoryDirectory
    ? t('composer.kbd.navOpenClose')
    : isLocked && queryIsEmpty && onClearCategory !== undefined
      ? t('composer.kbd.navBackClose')
      : t('composer.kbd.navConfirmClose')

  const commitEntry = useCallback((entry: CompletionNavEntry | undefined) => {
    if (entry === undefined) return
    if (entry.kind === 'category') { onSelectCategory?.(entry.category.key, { clearQuery: entry.clearQuery }); return }
    onPick(entry.entry)
  }, [onPick, onSelectCategory])

  useEffect(() => { setActiveIndex(0) }, [navSignature])

  const safeActiveIndex = navEntries.length > 0 ? Math.min(activeIndex, navEntries.length - 1) : 0

  useEffect(() => {
    if (!open || navEntries.length === 0) return
    const activeEl = listRef.current?.querySelectorAll<HTMLElement>('[role="option"]')[safeActiveIndex]
    activeEl?.scrollIntoView?.({ block: 'nearest' })
  }, [open, safeActiveIndex, navEntries.length])

  const activeOptionId = open && navEntries.length > 0 && navEntries[safeActiveIndex] !== undefined ? `${effectiveListboxId}-opt-${safeActiveIndex}` : undefined
  useEffect(() => {
    onActiveOptionIdChange?.(activeOptionId)
    return () => { onActiveOptionIdChange?.(undefined) }
  }, [activeOptionId, onActiveOptionIdChange])

  useEffect(() => {
    if (!open) return
    const onKey = (event: KeyboardEvent): void => {
      if (isImeComposing(event) || event.altKey || event.shiftKey || event.ctrlKey || event.metaKey) return
      if (event.key === 'Escape') {
        event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation()
        onClose(); return
      }
      if (event.key === 'Backspace' && isLocked && queryIsEmpty && onClearCategory !== undefined) {
        const inputEl = inputRef?.current
        const hasSelection = inputEl !== null && inputEl !== undefined && 'selectionStart' in inputEl && 'selectionEnd' in inputEl &&
          (inputEl as HTMLTextAreaElement).selectionStart !== (inputEl as HTMLTextAreaElement).selectionEnd
        if (!hasSelection) {
          event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation()
          onClearCategory(); return
        }
      }
      if (navEntries.length === 0) {
        if (event.key === 'Enter' || event.key === 'ArrowUp' || event.key === 'ArrowDown') {
          event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation()
        }
        return
      }
      if (event.key === 'ArrowDown') {
        event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation()
        setActiveIndex((i) => (i + 1) % navEntries.length)
      } else if (event.key === 'ArrowUp') {
        event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation()
        setActiveIndex((i) => (i - 1 + navEntries.length) % navEntries.length)
      } else if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation()
        commitEntry(navEntries[safeActiveIndex])
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [open, navEntries, safeActiveIndex, isLocked, queryIsEmpty, inputRef, commitEntry, onClearCategory, onClose])

  const anchor = anchorRef.current
  if (!open || anchor === null) return null

  const showFooterTruncation = !isCategoryDirectory && (isLocked || visibleGroups.length <= 1 ? snapshot.total > visibleItemCount : snapshot.truncated)

  let flatCursor = 0
  return (
    <CompletionPopoverShell open={open} anchor={anchor} inputRef={inputRef} side="top" align="start" sideOffset={8} className="composer-popover composer-completion-popover" ariaLabel={t('composer.completion.candidatesAria', { title: lockedCategory?.label ?? triggerTitle })} onClose={onClose}>
      {isLocked ? (
        <PopoverHeader trailing={<Kbd size="sm" desktopOnly>{kbdHint}</Kbd>}>
          <div className="composer-completion-locked-bar">
            {onClearCategory !== undefined ? (
              <button type="button" className="composer-completion-back" aria-label={t('composer.completion.backToAllAria')} onMouseDown={(e) => e.preventDefault()} onClick={onClearCategory}>
                <HelmxIcon name="chevron-left" size={12} />
                <span>{t('composer.completion.backToAll')}</span>
              </button>
            ) : null}
            <span className="composer-completion-locked-title">
              <HelmxIcon name={lockedCategory.icon ?? defaultIcon} size={12} className="popover-item-icon" />
              <span className="truncate">{lockedCategory.label}</span>
            </span>
          </div>
        </PopoverHeader>
      ) : (
        <PopoverHeader trailing={<Kbd size="sm" desktopOnly>{kbdHint}</Kbd>}>
          {isCategoryDirectory ? t('composer.completion.chooseCategory') : triggerTitle}
        </PopoverHeader>
      )}
      <div id={effectiveListboxId} ref={listRef} role="listbox" aria-label={t('composer.completion.listAria', { title: lockedCategory?.label ?? triggerTitle })} className="composer-completion-list">
        {isCategoryDirectory ? (
          categories.map((category, index) => (
            <UiPopoverItem key={category.key} id={`${effectiveListboxId}-opt-${index}`} role="option" aria-selected={index === safeActiveIndex} active={index === safeActiveIndex} data-completion-category={category.key} onMouseEnter={() => setActiveIndex(index)} onMouseDown={(e) => e.preventDefault()} onClick={() => onSelectCategory?.(category.key, { clearQuery: false })}>
              <span className="popover-item-leading">
                <HelmxIcon name={category.icon ?? defaultIcon} size={13} className="popover-item-icon" />
                <span className="popover-item-label">{category.label}</span>
              </span>
              <HelmxIcon name="chevron-right" size={13} className="composer-completion-chevron" />
            </UiPopoverItem>
          ))
        ) : (
          <>
            {matchedCategories.length > 0 ? (
              <div className="composer-completion-group" role="group" aria-label={t('composer.completion.groupsSection')}>
                <div className="composer-completion-group-header">
                  <span className="composer-completion-group-title"><span className="truncate">{t('composer.completion.groupsSection')}</span></span>
                </div>
                {matchedCategories.map((category) => {
                  const idx = flatCursor++
                  return (
                    <UiPopoverItem key={`jump:${category.key}`} id={`${effectiveListboxId}-opt-${idx}`} role="option" aria-selected={idx === safeActiveIndex} active={idx === safeActiveIndex} data-completion-category={category.key} onMouseEnter={() => setActiveIndex(idx)} onMouseDown={(e) => e.preventDefault()} onClick={() => onSelectCategory?.(category.key, { clearQuery: true })}>
                      <span className="popover-item-leading">
                        <HelmxIcon name={category.icon ?? defaultIcon} size={13} className="popover-item-icon" />
                        <span className="popover-item-label">{category.label}</span>
                      </span>
                      <span className="composer-completion-category-trailing">
                        <span className="popover-item-meta">{t('composer.completion.enterGroupHint')}</span>
                        <HelmxIcon name="chevron-right" size={13} className="composer-completion-chevron" />
                      </span>
                    </UiPopoverItem>
                  )
                })}
              </div>
            ) : null}
            {visibleGroups.map((group) => {
              const totalCount = group.totalCount ?? group.items.length
              const canExpandGroup = !isLocked && onSelectCategory !== undefined && totalCount > group.items.length
              return (
                <div key={group.key} className="composer-completion-group" role={showGroupHeaders && group.label !== '' ? 'group' : undefined} aria-label={showGroupHeaders && group.label !== '' ? group.label : undefined}>
                  {showGroupHeaders && group.label !== '' ? (
                    <div className="composer-completion-group-header">
                      <span className="composer-completion-group-title">
                        {group.icon !== undefined ? <HelmxIcon name={group.icon} size={11} className="composer-completion-group-icon" /> : null}
                        <span className="truncate">{group.label}</span>
                      </span>
                      {canExpandGroup ? (
                        <button type="button" className="composer-completion-group-more" onMouseDown={(e) => e.preventDefault()} onClick={() => onSelectCategory(group.key, { clearQuery: false })}>
                          <span className="tabular-nums">{t('composer.completion.viewAllGroup', { count: totalCount })}</span>
                          <HelmxIcon name="chevron-right" size={11} />
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                  {group.items.map((entry) => {
                    const idx = flatCursor++
                    return (
                      <UiPopoverItem key={entry.key} id={`${effectiveListboxId}-opt-${idx}`} role="option" aria-selected={idx === safeActiveIndex} active={idx === safeActiveIndex} onMouseEnter={() => setActiveIndex(idx)} onMouseDown={(e) => e.preventDefault()} onClick={() => onPick(entry)}>
                        <span className="popover-item-leading">
                          <HelmxIcon name={entry.item.icon ?? defaultIcon} size={13} className="popover-item-icon" />
                          <span className="popover-item-label mono">{entry.item.label}</span>
                        </span>
                        {entry.item.hint !== undefined ? <span className="popover-item-meta">{entry.item.hint}</span> : null}
                      </UiPopoverItem>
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
                    <span key={`${err.source}:${err.message}`} title={`${err.source}: ${err.message}`}>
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
        )}
      </div>
      {showFooterTruncation ? (
        <div className="popover-item composer-completion-state" role="status" title={t('composer.completion.tooManyTitle', { limit: COMPLETION_VISIBLE_LIMIT })}>
          {snapshot.truncated
            ? t('composer.completion.tooManyTotal', { limit: COMPLETION_VISIBLE_LIMIT, total: snapshot.total })
            : t('composer.completion.tooMany', { limit: COMPLETION_VISIBLE_LIMIT })}
        </div>
      ) : null}
    </CompletionPopoverShell>
  )
}

// ============================================================================
// ComposerHistoryPopover
// ============================================================================
export interface ComposerHistorySlotProps {
  items: ReadonlyArray<InputHistoryItem>
  disabled?: boolean
  onSelect: (text: string, references: ReadonlyArray<ContextReference> | undefined, mode: 'replace' | 'append') => void
}

interface ComposerHistoryPopoverProps extends ComposerHistorySlotProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  anchorRef?: React.RefObject<HTMLElement | null>
  onReturnFocus: () => boolean
}

export function ComposerHistoryPopover({ items, disabled = false, open, onOpenChange, anchorRef, onReturnFocus, onSelect }: ComposerHistoryPopoverProps) {
  const { t } = useWebLocale()
  const [query, setQuery] = useState('')
  const contentRef = useRef<HTMLDivElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const interactedOutsideRef = useRef(false)
  const selectedRef = useRef(false)

  const filtered = useMemo(() => {
    const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
    return tokens.length === 0 ? items : items.filter((item) => { const hay = item.text.toLowerCase(); return tokens.every((tok) => hay.includes(tok)) })
  }, [items, query])

  const setOpen = (next: boolean): void => { if (!next) setQuery(''); onOpenChange(next) }

  return (
    <PopoverRoot open={open} onOpenChange={setOpen}>
      {anchorRef === undefined ? (
        <PopoverTrigger asChild>
          <IconButton size="md" variant="ghost" icon="history" disabled={disabled} active={open} label={t('composer.history.buttonTitle')} title={t('composer.history.buttonTitle')} className="composer-history-trigger" />
        </PopoverTrigger>
      ) : (
        <PopoverAnchor virtualRef={anchorRef} />
      )}
      <PopoverContent
        ref={contentRef}
        tabIndex={-1}
        portalled
        side="top"
        align="start"
        sideOffset={8}
        collisionPadding={12}
        className="composer-popover composer-history-popover"
        aria-label={t('composer.history.header')}
        onOpenAutoFocus={(event) => {
          selectedRef.current = false
          interactedOutsideRef.current = false
          event.preventDefault()
          if (!isCoarseTouchViewport() && items.length > 0) searchInputRef.current?.focus({ preventScroll: true })
          else contentRef.current?.focus({ preventScroll: true })
        }}
        onInteractOutside={() => { interactedOutsideRef.current = true }}
        onCloseAutoFocus={(event) => {
          if (interactedOutsideRef.current) { interactedOutsideRef.current = false; return }
          if (selectedRef.current) { selectedRef.current = false; event.preventDefault(); return }
          if (anchorRef !== undefined && onReturnFocus()) { event.preventDefault(); return }
          const active = typeof document !== 'undefined' ? document.activeElement : null
          if (active !== null && active !== document.body && active !== document.documentElement) event.preventDefault()
        }}
        onEscapeKeyDown={(event) => {
          event.stopPropagation()
          if (isImeComposing(event)) { event.preventDefault(); return }
          if (query !== '') { event.preventDefault(); setQuery(''); searchInputRef.current?.focus({ preventScroll: true }) }
        }}
      >
        <PopoverHeader>{t('composer.history.header')}</PopoverHeader>
        {items.length > 0 ? (
          <div className="composer-history-search">
            <SearchBox inputRef={searchInputRef} value={query} onChange={setQuery} clearOnEscape={query !== ''} onCleared={() => searchInputRef.current?.focus({ preventScroll: true })} placeholder={t('composer.history.searchPlaceholder')} aria-label={t('composer.history.searchPlaceholder')} size="sm" />
          </div>
        ) : null}
        {items.length === 0 || filtered.length === 0 ? (
          <div className="composer-completion-state">
            <EmptyState compact title={t(items.length === 0 ? 'composer.history.empty' : 'composer.history.noMatches')} />
          </div>
        ) : (
          <div className="composer-history-list" role="list" aria-label={t('composer.history.header')}>
            {filtered.map((item) => {
              const refCount = item.references?.length ?? 0
              const singleLine = item.text.replace(/\s+/g, ' ').trim()
              const preview = singleLine.length > 120 ? `${singleLine.slice(0, 120)}…` : singleLine
              const pick = (mode: 'replace' | 'append') => { selectedRef.current = true; onSelect(item.text, item.references, mode); setOpen(false) }
              return (
                <div key={item.id} className="composer-history-row" role="listitem">
                  <UiPopoverItem className="composer-history-item" title={item.text} onClick={() => pick('replace')}>
                    <span className="composer-history-preview">{preview}</span>
                    {refCount > 0 ? <Badge tone="neutral" className="popover-item-badge">{t('composer.queue.referencesCount', { count: refCount })}</Badge> : null}
                  </UiPopoverItem>
                  <IconButton size="xs" variant="ghost" icon="plus" label={t('composer.history.appendEntry')} title={t('composer.history.appendEntry')} className="composer-history-append-btn" onClick={() => pick('append')} />
                </div>
              )
            })}
          </div>
        )}
      </PopoverContent>
    </PopoverRoot>
  )
}
