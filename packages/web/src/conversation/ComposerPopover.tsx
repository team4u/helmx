/**
 * Unified composer popovers: CommandPopover (`/`), CompletionPopover (`@`/`#`/`:`),
 * ComposerHistoryPopover and the `+` menu's searchable ComposerTemplatePicker, all built on
 * `@helmx/ui` `<CompletionPopoverShell>`. Exports only components and TS types (Fast Refresh safe).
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
  PopoverHeader,
  PopoverItem as UiPopoverItem,
  scrollListItemIntoView,
  useListHoverGuard,
  useListKeyboardNav,
  type ListHoverPointerEvent,
} from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import type { SlashMenuItem } from '../lib/commands-model.js'
import { isImeComposing } from '../lib/ime.js'
import {
  COMPLETION_VISIBLE_LIMIT,
  type CompletionCategoryOption,
  type CompletionGroup,
  type MergedCompletionItem,
} from './composer-completion-model.js'
import {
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
  const skipNextScrollRef = useRef(false)
  const hoverGuard = useListHoverGuard()
  const latestRef = useRef({ items, active, onPick, onClose })
  latestRef.current = { items, active, onPick, onClose }

  useEffect(() => {
    skipNextScrollRef.current = false
    hoverGuard.unlock()
    setActive(0)
  }, [resetKey, hoverGuard])
  useEffect(() => { if (!open) hoverGuard.unlock() }, [open, hoverGuard])

  useEffect(() => {
    if (!open || items.length === 0) return
    if (skipNextScrollRef.current) { skipNextScrollRef.current = false; return }
    const el = listRef.current?.querySelectorAll<HTMLElement>('[role="option"]')[active]
    scrollListItemIntoView(el, listRef.current)
  }, [open, active, resetKey, items.length])

  const hoverItem = useCallback((idx: number, event?: ListHoverPointerEvent): void => {
    if (!hoverGuard.allowHover(event)) return
    skipNextScrollRef.current = true
    setActive(idx)
  }, [hoverGuard])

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
      const lockHover = () => {
        hoverGuard.lock((target) => {
          if (!(target instanceof Node) || listRef.current === null) return
          const options = listRef.current.querySelectorAll<HTMLElement>('[role="option"]')
          for (let i = 0; i < options.length; i += 1) {
            if (options[i]!.contains(target)) { skipNextScrollRef.current = true; setActive(i); return }
          }
        })
      }
      if (e.key === 'ArrowDown') { stop(); skipNextScrollRef.current = false; lockHover(); setActive((i) => (i + 1) % list.length) }
      else if (e.key === 'ArrowUp') { stop(); skipNextScrollRef.current = false; lockHover(); setActive((i) => (i - 1 + list.length) % list.length) }
      else if (e.key === 'Enter' || e.key === 'Tab') {
        stop()
        const hit = list[idx]
        if (hit !== undefined) pick(hit)
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [open, anchor, anchorRef, closeOnEmptyKey, hoverGuard])

  return { active, hoverItem, listRef }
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
  const { active, hoverItem, listRef } = useListboxPopoverNav({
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
          <div id={effectiveListboxId} ref={listRef} role="listbox" aria-label={t('composer.command.header')} className="helmx-completion-list">
            {visibleSections.map((section) => {
              const sectionLabel = t(
                section.kind === 'favorites' ? 'composer.command.favoritesGroup'
                  : section.kind === 'recent' ? 'composer.command.recentGroup'
                  : 'composer.command.allGroup',
              )
              return (
                <div key={section.kind} className="helmx-completion-group">
                  {showHeaders ? <div className="composer-completion-group-header" role="presentation">{sectionLabel}</div> : null}
                  {section.items.map(({ item, index: idx }) => {
                    const isFav = favoriteSet.has(item.id)
                    const isPinned = pinnedSet.has(item.id)
                    const favLabel = t(isFav ? 'composer.command.favoriteRemove' : 'composer.command.favoriteAdd', { name: item.label })
                    const pinLabel = t(isPinned ? 'composer.command.pinRemove' : 'composer.command.pinAdd', { name: item.label })
                    return (
                      <div key={`${section.kind}:${item.id}`} className="helmx-completion-row">
                        <UiPopoverItem
                          id={`${effectiveListboxId}-opt-${idx}`}
                          role="option"
                          aria-selected={idx === active}
                          active={idx === active}
                          icon={item.icon !== undefined ? <HelmxIcon name={item.icon} size={12} /> : undefined}
                          badge={item.badge !== undefined ? <Badge tone="neutral">{item.badge}</Badge> : undefined}
                          trailing={item.hint !== undefined ? <span className="popover-item-meta">{item.hint}</span> : undefined}
                          onMouseEnter={(e) => hoverItem(idx, e)}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => commitItem(item)}
                        >
                          <span className={item.plainLabel ? 'popover-item-label' : 'popover-item-label mono'}>{item.label}</span>
                        </UiPopoverItem>
                        <div className="helmx-completion-row-actions">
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
  const skipNextScrollRef = useRef(false)
  const hoverGuard = useListHoverGuard()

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

  useEffect(() => {
    skipNextScrollRef.current = false
    hoverGuard.unlock()
    setActiveIndex(0)
  }, [navSignature, hoverGuard])
  useEffect(() => { if (!open) hoverGuard.unlock() }, [open, hoverGuard])

  const safeActiveIndex = navEntries.length > 0 ? Math.min(activeIndex, navEntries.length - 1) : 0

  useEffect(() => {
    if (!open || navEntries.length === 0) return
    if (skipNextScrollRef.current) { skipNextScrollRef.current = false; return }
    const activeEl = listRef.current?.querySelectorAll<HTMLElement>('[role="option"]')[safeActiveIndex]
    scrollListItemIntoView(activeEl, listRef.current)
  }, [open, safeActiveIndex, navEntries.length])

  const hoverEntry = useCallback((idx: number, event?: ListHoverPointerEvent): void => {
    if (!hoverGuard.allowHover(event)) return
    skipNextScrollRef.current = true
    setActiveIndex(idx)
  }, [hoverGuard])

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
      const lockHover = (): void => {
        hoverGuard.lock((target) => {
          if (!(target instanceof Node) || listRef.current === null) return
          const options = listRef.current.querySelectorAll<HTMLElement>('[role="option"]')
          for (let i = 0; i < options.length; i += 1) {
            if (options[i]!.contains(target)) { skipNextScrollRef.current = true; setActiveIndex(i); return }
          }
        })
      }
      if (event.key === 'ArrowDown') {
        event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation()
        skipNextScrollRef.current = false
        lockHover()
        setActiveIndex((i) => (i + 1) % navEntries.length)
      } else if (event.key === 'ArrowUp') {
        event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation()
        skipNextScrollRef.current = false
        lockHover()
        setActiveIndex((i) => (i - 1 + navEntries.length) % navEntries.length)
      } else if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation()
        commitEntry(navEntries[safeActiveIndex])
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [open, navEntries, safeActiveIndex, isLocked, queryIsEmpty, inputRef, commitEntry, onClearCategory, onClose, hoverGuard])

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
      <div id={effectiveListboxId} ref={listRef} role="listbox" aria-label={t('composer.completion.listAria', { title: lockedCategory?.label ?? triggerTitle })} className="helmx-completion-list">
        {isCategoryDirectory ? (
          categories.map((category, index) => (
            <UiPopoverItem
              key={category.key}
              id={`${effectiveListboxId}-opt-${index}`}
              role="option"
              aria-selected={index === safeActiveIndex}
              active={index === safeActiveIndex}
              data-completion-category={category.key}
              icon={category.icon ?? defaultIcon}
              trailing={<HelmxIcon name="chevron-right" size={13} className="composer-completion-chevron" />}
              onMouseEnter={(e) => hoverEntry(index, e)}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => onSelectCategory?.(category.key, { clearQuery: false })}
            >
              <span className="popover-item-label">{category.label}</span>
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
                    <UiPopoverItem
                      key={`jump:${category.key}`}
                      id={`${effectiveListboxId}-opt-${idx}`}
                      role="option"
                      aria-selected={idx === safeActiveIndex}
                      active={idx === safeActiveIndex}
                      data-completion-category={category.key}
                      icon={category.icon ?? defaultIcon}
                      trailing={
                        <span className="composer-completion-category-trailing">
                          <span className="popover-item-meta">{t('composer.completion.enterGroupHint')}</span>
                          <HelmxIcon name="chevron-right" size={13} className="composer-completion-chevron" />
                        </span>
                      }
                      onMouseEnter={(e) => hoverEntry(idx, e)}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => onSelectCategory?.(category.key, { clearQuery: true })}
                    >
                      <span className="popover-item-label">{category.label}</span>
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
                      <UiPopoverItem
                        key={entry.key}
                        id={`${effectiveListboxId}-opt-${idx}`}
                        role="option"
                        aria-selected={idx === safeActiveIndex}
                        active={idx === safeActiveIndex}
                        icon={entry.item.icon ?? defaultIcon}
                        trailing={entry.item.hint !== undefined ? <span className="popover-item-meta">{entry.item.hint}</span> : undefined}
                        onMouseEnter={(e) => hoverEntry(idx, e)}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => onPick(entry)}
                      >
                        <span className="popover-item-label mono">{entry.item.label}</span>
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
  anchorRef: React.RefObject<HTMLElement | null>
  triggerRef?: React.RefObject<HTMLElement | null>
  onReturnFocus: () => boolean
}

export function ComposerHistoryPopover({
  items,
  open,
  onOpenChange,
  anchorRef,
  triggerRef,
  onReturnFocus,
  onSelect,
}: ComposerHistoryPopoverProps) {
  const { t } = useWebLocale()
  const listboxId = useId()
  const [query, setQuery] = useState('')

  const filtered = useMemo(() => {
    const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
    return tokens.length === 0 ? items : items.filter((item) => { const hay = item.text.toLowerCase(); return tokens.every((tok) => hay.includes(tok)) })
  }, [items, query])

  const close = useCallback((): void => {
    setQuery('')
    onOpenChange(false)
  }, [onOpenChange])

  const pick = useCallback((item: InputHistoryItem, mode: 'replace' | 'append'): void => {
    onSelect(item.text, item.references, mode)
    close()
  }, [close, onSelect])

  const nav = useListKeyboardNav({
    count: filtered.length,
    initialIndex: 0,
    enabled: open && filtered.length > 0,
    onSelect: (index) => {
      const hit = filtered[index]
      if (hit !== undefined) pick(hit, 'replace')
    },
  })

  useEffect(() => {
    if (open) nav.setActiveIndex(filtered.length > 0 ? 0 : -1)
    // Reset active option to the top match whenever the popover opens or search query changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, query, filtered.length])

  const activeOptionId = open && filtered.length > 0 && nav.activeIndex >= 0 && nav.activeIndex < filtered.length
    ? `${listboxId}-opt-${nav.activeIndex}`
    : undefined

  const handleContainerKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (event.target instanceof Element && event.target.closest('input, textarea, button') !== null) return
    nav.onKeyDown(event)
  }, [nav])

  return (
    <CompletionPopoverShell
      open={open}
      anchor={anchorRef.current}
      triggerRef={triggerRef}
      side="top"
      align="start"
      sideOffset={8}
      collisionPadding={12}
      preserveFocus={false}
      className="composer-popover composer-completion-popover composer-history-popover"
      ariaLabel={t('composer.history.header')}
      header={
        <PopoverHeader trailing={<Kbd size="sm" desktopOnly>{t('composer.kbd.navConfirmClose')}</Kbd>}>
          {t('composer.history.header')}
        </PopoverHeader>
      }
      search={
        items.length > 0
          ? {
              value: query,
              onChange: setQuery,
              placeholder: t('composer.history.searchPlaceholder'),
              ariaLabel: t('composer.history.searchPlaceholder'),
              onKeyDown: nav.onKeyDown,
              inputRole: 'combobox',
              ariaAutocomplete: 'list',
              ariaControls: listboxId,
              ariaExpanded: open,
              ariaActiveDescendant: activeOptionId,
            }
          : undefined
      }
      contentProps={{ onKeyDown: handleContainerKeyDown }}
      onReturnFocus={onReturnFocus}
      onClose={close}
    >
      {items.length === 0 || filtered.length === 0 ? (
        <div id={listboxId} className="helmx-completion-state composer-completion-state" role="status">
          <EmptyState compact title={t(items.length === 0 ? 'composer.history.empty' : 'composer.history.noMatches')} />
        </div>
      ) : (
        <div id={listboxId} className="helmx-completion-list" role="listbox" aria-label={t('composer.history.header')}>
          {filtered.map((item, idx) => {
            const refCount = item.references?.length ?? 0
            const singleLine = item.text.replace(/\s+/g, ' ').trim()
            const preview = singleLine.length > 120 ? `${singleLine.slice(0, 120)}…` : singleLine
            const isActive = idx === nav.activeIndex
            return (
              <div key={item.id} className="helmx-completion-row">
                <UiPopoverItem
                  ref={nav.getItemRef(idx)}
                  id={`${listboxId}-opt-${idx}`}
                  role="option"
                  tabIndex={-1}
                  aria-selected={isActive}
                  active={isActive}
                  className="composer-history-item"
                  title={item.text}
                  trailing={refCount > 0 ? <Badge tone="neutral">{t('composer.queue.referencesCount', { count: refCount })}</Badge> : undefined}
                  onMouseEnter={(e) => nav.hoverIndex(idx, e)}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => pick(item, 'replace')}
                >
                  <span className="popover-item-label">{preview}</span>
                </UiPopoverItem>
                <div className="helmx-completion-row-actions">
                  <IconButton
                    size="xs"
                    variant="ghost"
                    icon="plus"
                    tabIndex={isActive ? 0 : -1}
                    label={t('composer.history.appendEntry')}
                    title={t('composer.history.appendEntry')}
                    className="composer-history-append-btn"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => pick(item, 'append')}
                  />
                </div>
              </div>
            )
          })}
        </div>
      )}
    </CompletionPopoverShell>
  )
}

// ============================================================================
// ComposerTemplatePicker ("Prompt templates" entry of the `+` menu)
// ============================================================================
export interface ComposerTemplatePickerProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Template items of the shared slash menu (`kind: 'template'`), role starters first, then global templates. */
  items: ReadonlyArray<SlashMenuItem>
  onSelect: (item: SlashMenuItem) => void
  anchorRef: React.RefObject<HTMLElement | null>
  triggerRef?: React.RefObject<HTMLElement | null>
  onReturnFocus: () => boolean
}

/**
 * Searchable template picker over the same template items as the `/` menu. It never edits the draft:
 * the pick is applied by the caller against the draft selection that was current when the picker opened.
 */
export function ComposerTemplatePicker({
  open,
  onOpenChange,
  items,
  onSelect,
  anchorRef,
  triggerRef,
  onReturnFocus,
}: ComposerTemplatePickerProps): React.JSX.Element | null {
  const { t } = useWebLocale()
  const listboxId = useId()
  const headerLabel = t('composer.command.templatesHeader')
  const [query, setQuery] = useState('')

  const filtered = useMemo(() => {
    const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
    return tokens.length === 0 ? items : items.filter((item) => {
      const hay = `${item.label} ${item.searchText ?? ''} ${item.hint ?? ''}`.toLowerCase()
      return tokens.every((tok) => hay.includes(tok))
    })
  }, [items, query])

  const close = useCallback((): void => {
    setQuery('')
    onOpenChange(false)
  }, [onOpenChange])

  // After a pick, the apply logic owns focus (editor caret or the first template slot). When nothing claimed it —
  // a pick the draft guard rejected — focus goes back the way the caller wants, or to the surviving trigger on touch
  // (never the editor, which would open the soft keyboard).
  const pick = useCallback((item: SlashMenuItem): void => {
    onSelect(item)
    close()
    if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') return
    window.requestAnimationFrame(() => {
      const active = document.activeElement
      const unclaimed = active === null || active === document.body || active === document.documentElement
      if (!unclaimed || onReturnFocus()) return
      triggerRef?.current?.focus({ preventScroll: true })
    })
  }, [close, onReturnFocus, onSelect, triggerRef])

  const nav = useListKeyboardNav({
    count: filtered.length,
    initialIndex: 0,
    enabled: open && filtered.length > 0,
    onSelect: (index) => {
      const hit = filtered[index]
      if (hit !== undefined) pick(hit)
    },
  })
  useEffect(() => {
    if (open) nav.setActiveIndex(filtered.length > 0 ? 0 : -1)
    // Reset active option to the top match whenever the picker opens or the search query changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, query, filtered.length])

  const activeOptionId = open && filtered.length > 0 && nav.activeIndex >= 0 && nav.activeIndex < filtered.length
    ? `${listboxId}-opt-${nav.activeIndex}`
    : undefined

  const handleContainerKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (event.target instanceof Element && event.target.closest('input, textarea, button') !== null) return
    nav.onKeyDown(event)
  }, [nav])

  if (!open || anchorRef.current === null) return null

  return (
    <CompletionPopoverShell
      open={open}
      anchor={anchorRef.current}
      triggerRef={triggerRef}
      side="top"
      align="start"
      sideOffset={8}
      collisionPadding={12}
      preserveFocus={false}
      className="composer-popover composer-completion-popover composer-template-popover"
      ariaLabel={headerLabel}
      header={
        <PopoverHeader trailing={<Kbd size="sm" desktopOnly>{t('composer.kbd.navConfirmClose')}</Kbd>}>
          {headerLabel}
        </PopoverHeader>
      }
      search={
        items.length > 0
          ? {
              value: query,
              onChange: setQuery,
              placeholder: t('composer.command.templatesSearchPlaceholder'),
              ariaLabel: t('composer.command.templatesSearchPlaceholder'),
              onKeyDown: nav.onKeyDown,
              inputRole: 'combobox',
              ariaAutocomplete: 'list',
              ariaControls: listboxId,
              ariaExpanded: open,
              ariaActiveDescendant: activeOptionId,
            }
          : undefined
      }
      contentProps={{ onKeyDown: handleContainerKeyDown }}
      onReturnFocus={onReturnFocus}
      onClose={close}
    >
      {filtered.length === 0 ? (
        <div id={listboxId} className="helmx-completion-state composer-completion-state" role="status">
          <EmptyState compact title={t('composer.command.templatesNoMatches')} />
        </div>
      ) : (
        <div id={listboxId} className="helmx-completion-list" role="listbox" aria-label={headerLabel}>
          {filtered.map((item, idx) => {
            const isActive = idx === nav.activeIndex
            return (
              <UiPopoverItem
                key={item.id}
                ref={nav.getItemRef(idx)}
                id={`${listboxId}-opt-${idx}`}
                role="option"
                tabIndex={-1}
                aria-selected={isActive}
                active={isActive}
                className="composer-template-item"
                title={item.hint}
                icon={item.icon !== undefined ? <HelmxIcon name={item.icon} size={12} /> : undefined}
                badge={item.badge !== undefined ? <Badge tone="neutral">{item.badge}</Badge> : undefined}
                trailing={item.hint !== undefined ? <span className="popover-item-meta">{item.hint}</span> : undefined}
                onMouseEnter={(e) => nav.hoverIndex(idx, e)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => pick(item)}
              >
                <span className="popover-item-label">{item.label}</span>
              </UiPopoverItem>
            )
          })}
        </div>
      )}
    </CompletionPopoverShell>
  )
}
