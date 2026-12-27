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
  Button,
  CompletionPopoverShell,
  EmptyState,
  HelmxIcon,
  IconButton,
  Kbd,
  LoadingState,
  PopoverHeader,
  PopoverItem as UiPopoverItem,
  useListKeyboardNav,
} from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import type { SlashMenuItem } from '../lib/commands-model.js'
import { isImeComposing } from '../lib/ime.js'
import { useStableCallback } from '../lib/use-stable-callback.js'
import {
  COMPLETION_VISIBLE_LIMIT,
  type CompletionGroup,
  type MergedCompletionItem,
} from './composer-completion-model.js'
import { partitionSlashMenuItems, useComposerSlashPrefs, type UseComposerSlashPrefsResult } from './composer-slash-prefs.js'
import { type InputHistoryItem } from './composer-persistence.js'
import type { CompletionSourceSnapshot } from './use-composer-completion.js'

const SLASH_VISIBLE_LIMIT = 100

function useListboxPopoverNav<T>({ interactive, open, items, resetKey, listboxId, closeOnEmptyKey, onPick, onClose, onBack, onActiveOptionIdChange, anchorRef, inputRef }: {
  interactive?: boolean
  open: boolean
  items: ReadonlyArray<T>
  resetKey: string
  listboxId: string
  closeOnEmptyKey?: boolean
  onPick: (item: T) => void
  onClose: () => void
  onBack?: () => void
  onActiveOptionIdChange?: (optionId: string | undefined) => void
  anchorRef?: React.RefObject<HTMLElement | null>
  inputRef?: React.RefObject<HTMLElement | null>
}) {
  const listRef = useRef<HTMLDivElement | null>(null)
  const pick = (index: number): void => {
    const item = items[index]
    if (item !== undefined) onPick(item)
  }
  const nav = useListKeyboardNav({ count: items.length, initialIndex: 0, enabled: open, resetKey, scrollContainerRef: listRef, onSelect: pick })
  const activeOptionId = open && nav.activeIndex >= 0 ? `${listboxId}-opt-${nav.activeIndex}` : undefined
  useEffect(() => {
    onActiveOptionIdChange?.(activeOptionId)
    return () => { onActiveOptionIdChange?.(undefined) }
  }, [activeOptionId, onActiveOptionIdChange])

  const onKeyDown = useStableCallback((event: KeyboardEvent): void => {
    if (anchorRef?.current === null || isImeComposing(event) || event.altKey || event.shiftKey || event.ctrlKey || event.metaKey) return
    const consume = () => {
      event.preventDefault()
      event.stopPropagation()
      event.stopImmediatePropagation()
    }
    const { key } = event
    if (key === 'Escape') { consume(); onClose(); return }
    if (key === 'Backspace' && onBack !== undefined) {
      const input = inputRef?.current
      const hasSelection = input != null && 'selectionStart' in input && 'selectionEnd' in input && input.selectionStart !== input.selectionEnd
      if (!hasSelection) { consume(); onBack(); return }
    }

    const listKey = key === 'Enter' || key === 'ArrowUp' || key === 'ArrowDown'
    if (items.length === 0) {
      if (listKey) {
        consume()
        if (closeOnEmptyKey) onClose()
      }
    } else if (listKey || key === 'Tab') {
      nav.onKeyDown({ key: key === 'Tab' ? 'Enter' : key, preventDefault: consume })
    }
  })
  useEffect(() => {
    if (!open || interactive) return
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [open, onKeyDown, interactive])

  return { nav, activeOptionId, optionProps: (index: number) => listOption(nav, listboxId, index), listRef }
}

function listOption(nav: ReturnType<typeof useListKeyboardNav>, listboxId: string, index: number) {
  return {
    id: `${listboxId}-opt-${index}`,
    ref: nav.getItemRef(index),
    role: 'option',
    'aria-selected': index === nav.activeIndex,
    active: index === nav.activeIndex,
    onMouseEnter: (event: React.MouseEvent<HTMLButtonElement>) => nav.hoverIndex(index, event),
    onMouseDown: (event: React.MouseEvent<HTMLButtonElement>) => event.preventDefault(),
  }
}

// ============================================================================
// CommandPopover ('/')
// ============================================================================
export type PopoverItem = SlashMenuItem

function commandDecorations(item: PopoverItem) {
  return {
    icon: item.icon !== undefined ? <HelmxIcon name={item.icon} size={12} /> : undefined,
    badge: item.badge !== undefined ? <Badge tone="neutral">{item.badge}</Badge> : undefined,
    trailing: item.hint !== undefined ? <span className="popover-item-meta">{item.hint}</span> : undefined,
  }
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
  picker?: Pick<PickerControls, 'triggerRef' | 'onReturnFocus'> & { run: (item: SlashMenuItem) => void }
  slashPrefs?: UseComposerSlashPrefsResult
}

export function CommandPopover({
  query: tokenQuery,
  picker,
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
  const [search, setSearch] = useState('')
  const query = picker ? search : tokenQuery
  const internalPrefs = useComposerSlashPrefs()
  const prefs = slashPrefs ?? internalPrefs

  const allItems = useMemo<readonly PopoverItem[]>(() => slashItems ?? [
    { id: '/new', label: '/new', hint: t('composer.command.newHint'), apply: '/new' },
    { id: '/clear', label: '/clear', hint: t('conv.context.reset'), apply: '/clear' },
    { id: '/compact', label: '/compact', hint: t('conv.context.compact'), apply: '/compact' },
  ], [slashItems, t])
  const partitioned = useMemo(() => partitionSlashMenuItems(allItems, query, prefs), [allItems, query, prefs])
  const items = partitioned.flat
  const visible = useMemo(() => items.slice(0, SLASH_VISIBLE_LIMIT), [items])
  const visibleSections = useMemo(() => {
    let offset = 0
    return partitioned.sections.flatMap(({ kind, items }) => {
      const start = offset
      offset += items.length
      return start < visible.length && items.length ? [{ kind, start, items: visible.slice(start, offset) }] : []
    })
  }, [partitioned.sections, visible])
  const showHeaders = visibleSections.length > 1 || visibleSections[0]?.kind !== 'all'
  const favoriteSet = useMemo(() => new Set(prefs.favoriteIds), [prefs.favoriteIds])
  const pinnedSet = useMemo(() => new Set(prefs.pinnedIds), [prefs.pinnedIds])
  const resetKey = `${query}\0${visible.map((i) => i.id).join('|')}`

  const commitItem = (item: PopoverItem): void => {
    prefs.recordRecent(item.id)
    if (picker) { onClose(); picker.run(item); return }
    if (item.run) { onClose(); item.run() }
    else if (item.apply !== undefined) onPick(item.apply)
  }

  const anchor = anchorRef.current
  const { nav, activeOptionId, optionProps, listRef } = useListboxPopoverNav({
    interactive: !!picker,
    open: anchor !== null,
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
    <CompletionPopoverShell open anchor={anchor} inputRef={inputRef} side="top" align="start" sideOffset={8} className="composer-popover composer-completion-popover" ariaLabel={t('composer.command.header')} onClose={onClose}
      triggerRef={picker?.triggerRef} onReturnFocus={picker?.onReturnFocus}
      search={picker && {
        value: search, onChange: setSearch, placeholder: t('composer.command.search'), onKeyDown: nav.onKeyDown,
        inputRole: 'combobox', ariaAutocomplete: 'list', ariaExpanded: true, ariaControls: effectiveListboxId, ariaActiveDescendant: activeOptionId,
      }}
      header={<PopoverHeader trailing={<Kbd size="sm" desktopOnly>{t('composer.kbd.navConfirmClose')}</Kbd>}>{t('composer.command.header')}</PopoverHeader>}
    >
      {visible.length === 0 ? (
        <div id={effectiveListboxId} className="composer-completion-state" role="status">
          <EmptyState compact title={t('composer.command.noMatches')} />
        </div>
      ) : (
        <>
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
                  {section.items.map((item, index) => {
                    const isFav = favoriteSet.has(item.id)
                    const isPinned = pinnedSet.has(item.id)
                    const favLabel = t(isFav ? 'composer.command.favoriteRemove' : 'composer.command.favoriteAdd', { name: item.label })
                    const pinLabel = t(isPinned ? 'composer.command.pinRemove' : 'composer.command.pinAdd', { name: item.label })
                    return (
                      <div key={`${section.kind}:${item.id}`} className="helmx-completion-row">
                        <UiPopoverItem
                          {...optionProps(section.start + index)}
                          tabIndex={-1}
                          {...commandDecorations(item)}
                          onClick={() => commitItem(item)}
                        >
                          <span className={item.plainLabel ? 'popover-item-label' : 'popover-item-label mono'}>{item.label}</span>
                        </UiPopoverItem>
                        <div className="helmx-completion-row-actions">
                          <IconButton tabIndex={nav.activeIndex === section.start + index ? 0 : -1} size="xs" variant="ghost" active={isFav} icon="star" label={favLabel} title={favLabel} className="composer-command-fav-btn" onMouseDown={(e) => e.preventDefault()} onClick={() => prefs.toggleFavorite(item.id)} />
                          <IconButton tabIndex={nav.activeIndex === section.start + index ? 0 : -1} size="xs" variant="ghost" active={isPinned} icon="pin" label={pinLabel} title={pinLabel} className="composer-command-pin-btn" onMouseDown={(e) => e.preventDefault()} onClick={() => prefs.togglePinned(item.id)} />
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

  const mode = snapshot.mode ?? 'results'
  const lockedCategory = mode === 'locked' ? snapshot.lockedCategory : undefined
  const isLocked = lockedCategory !== undefined
  const directory = snapshot.categories ?? []
  const isCategoryDirectory = mode === 'categories' && directory.length > 0 && onSelectCategory !== undefined
  const queryIsEmpty = (snapshot.query ?? '') === ''
  const categories = isCategoryDirectory ? directory
    : mode === 'results' && onSelectCategory ? snapshot.matchedCategories ?? [] : []
  const visibleGroups: CompletionGroup[] = isCategoryDirectory ? [] : snapshot.groups?.filter((g) => g.items.length > 0) ?? (
    snapshot.items.length === 0 ? [] : [{
      key: '__default__', pluginId: '', label: '', items: snapshot.items.slice(0, COMPLETION_VISIBLE_LIMIT), totalCount: snapshot.items.length,
    }]
  )
  const entries = visibleGroups.flatMap((group) => group.items)
  const visibleItemCount = entries.length
  const navEntries = [...categories, ...entries]
  const showGroupHeaders = !isLocked && ((snapshot.sourceCount ?? visibleGroups.length) >= 2 || visibleGroups.some((g) => g.label !== ''))
  const defaultIcon = trigger === '@' ? 'at-sign' : 'hash'
  const categoryPrefix = isCategoryDirectory ? 'cat' : 'jump'
  const navKeys = navEntries.map(entry => `${'item' in entry ? 'item' : categoryPrefix}:${entry.key}`)
  const navSignature = `${mode}:${lockedCategory?.key ?? ''}:${navKeys.join('|')}`
  const triggerTitle = t(trigger === '@' ? 'composer.completion.triggerMentions' : 'composer.completion.triggerCompletion')
  const kbdHint = isCategoryDirectory
    ? t('composer.kbd.navOpenClose')
    : isLocked && queryIsEmpty && onClearCategory !== undefined
      ? t('composer.kbd.navBackClose')
      : t('composer.kbd.navConfirmClose')

  const { optionProps, listRef } = useListboxPopoverNav({
    open,
    items: navEntries,
    resetKey: navSignature,
    listboxId: effectiveListboxId,
    onPick: (entry) => {
      if ('item' in entry) onPick(entry)
      else onSelectCategory?.(entry.key, { clearQuery: !isCategoryDirectory })
    },
    onClose,
    onBack: isLocked && queryIsEmpty ? onClearCategory : undefined,
    inputRef,
    onActiveOptionIdChange,
  })

  const anchor = anchorRef.current
  if (!open || anchor === null) return null

  const showFooterTruncation = !isCategoryDirectory && (isLocked || visibleGroups.length <= 1 ? snapshot.total > visibleItemCount : snapshot.truncated)

  const chevron = <HelmxIcon name="chevron-right" size={13} className="composer-completion-chevron" />
  const categoryRows = categories.map((category, index) => (
    <UiPopoverItem
      key={isCategoryDirectory ? category.key : `jump:${category.key}`}
      {...optionProps(index)}
      data-completion-category={category.key}
      icon={category.icon ?? defaultIcon}
      trailing={isCategoryDirectory ? chevron : (
        <span className="composer-completion-category-trailing">
          <span className="popover-item-meta">{t('composer.completion.enterGroupHint')}</span>
          {chevron}
        </span>
      )}
      onClick={() => onSelectCategory?.(category.key, { clearQuery: !isCategoryDirectory })}
    >
      <span className="popover-item-label">{category.label}</span>
    </UiPopoverItem>
  ))
  let flatCursor = categories.length
  return (
    <CompletionPopoverShell open={open} anchor={anchor} inputRef={inputRef} side="top" align="start" sideOffset={8} className="composer-popover composer-completion-popover" ariaLabel={t('composer.completion.candidatesAria', { title: lockedCategory?.label ?? triggerTitle })} onClose={onClose}>
      {isLocked ? (
        <PopoverHeader trailing={<Kbd size="sm" desktopOnly>{kbdHint}</Kbd>}>
          <div className="composer-completion-locked-bar">
            {onClearCategory !== undefined ? (
              <button type="button" className="composer-completion-back" aria-label={t('composer.completion.backToAllAria')} onMouseDown={(e) => e.preventDefault()} onClick={onClearCategory}>
                <HelmxIcon name="chevron-left" size={12} />
                <span>{t('common.all')}</span>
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
        {isCategoryDirectory ? categoryRows : (
          <>
            {categories.length > 0 ? (
              <div className="composer-completion-group" role="group" aria-label={t('composer.completion.groupsSection')}>
                <div className="composer-completion-group-header">
                  <span className="composer-completion-group-title"><span className="truncate">{t('composer.completion.groupsSection')}</span></span>
                </div>
                {categoryRows}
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
                        {...optionProps(idx)}
                        icon={entry.item.icon ?? defaultIcon}
                        trailing={entry.item.hint !== undefined ? <span className="popover-item-meta">{entry.item.hint}</span> : undefined}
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
              ) : categories.length === 0 ? (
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

interface PickerControls {
  open: boolean
  onOpenChange: (open: boolean) => void
  anchorRef: React.RefObject<HTMLElement | null>
  triggerRef?: React.RefObject<HTMLElement | null>
  onReturnFocus: () => boolean
}

function SearchablePicker<T>({
  open, onOpenChange, anchorRef, triggerRef, onReturnFocus,
  items, searchText, header, placeholder, empty, variant, onSelect, renderRow, onManage,
}: PickerControls & {
  items: readonly T[]
  searchText: (item: T) => string
  header: string
  onManage?: () => void
  placeholder: string
  empty: string
  variant: 'history' | 'template'
  onSelect: (item: T, append: boolean) => void
  renderRow: (item: T, option: ReturnType<typeof listOption>, pick: (append?: boolean) => void) => React.ReactNode
}) {
  const { t } = useWebLocale()
  const listboxId = useId()
  const [query, setQuery] = useState('')
  const filtered = useMemo(() => {
    const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
    return tokens.length === 0 ? items : items.filter((item) => {
      const hay = searchText(item).toLowerCase()
      return tokens.every((token) => hay.includes(token))
    })
  }, [items, query, searchText])
  const close = useCallback(() => {
    setQuery('')
    onOpenChange(false)
  }, [onOpenChange])
  const pick = (item: T, append = false) => {
    onSelect(item, append)
    close()
    // Give the editor or first slot priority. On rejection, fall back to the trigger on touch to avoid the soft keyboard.
    if (variant !== 'template') return
    if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') return
    window.requestAnimationFrame(() => {
      const active = document.activeElement
      const unclaimed = active === null || active === document.body || active === document.documentElement
      if (!unclaimed || onReturnFocus()) return
      triggerRef?.current?.focus({ preventScroll: true })
    })
  }
  const nav = useListKeyboardNav({
    count: filtered.length,
    initialIndex: 0,
    enabled: open && filtered.length > 0,
    resetKey: `${filtered.length}:${query}`,
    onSelect: (index) => {
      const hit = filtered[index]
      if (hit !== undefined) pick(hit)
    },
  })

  const activeOptionId = open && filtered.length > 0 && nav.activeIndex >= 0 && nav.activeIndex < filtered.length
    ? `${listboxId}-opt-${nav.activeIndex}`
    : undefined

  const handleContainerKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (event.target instanceof Element && event.target.closest('input, textarea, button') !== null) return
    nav.onKeyDown(event)
  }, [nav])

  if (variant === 'template' && (!open || anchorRef.current === null)) return null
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
      className={`composer-popover composer-completion-popover composer-${variant}-popover`}
      ariaLabel={header}
      header={
        <PopoverHeader trailing={onManage ? (
          <Button size="xs" variant="ghost" icon="sliders" title={t('composer.plusMenu.manageTemplatesTitle')}
            onClick={() => { close(); onManage() }}>{t('composer.plusMenu.manageTemplatesItem')}</Button>
        ) : <Kbd size="sm" desktopOnly>{t('composer.kbd.navConfirmClose')}</Kbd>}>
          {header}
        </PopoverHeader>
      }
      search={
        items.length > 0
          ? {
              value: query,
              onChange: setQuery,
              placeholder: placeholder,
              ariaLabel: placeholder,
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
          <EmptyState compact title={empty} />
        </div>
      ) : (
        <div id={listboxId} className="helmx-completion-list" role="listbox" aria-label={header}>
          {filtered.map((item, index) => renderRow(item, listOption(nav, listboxId, index), (append) => pick(item, append)))}
        </div>
      )}
    </CompletionPopoverShell>
  )
}

const historyText = (item: InputHistoryItem) => item.text
const templateText = (item: SlashMenuItem) => `${item.label} ${item.searchText ?? ''} ${item.hint ?? ''}`

export function ComposerHistoryPopover({ items, onSelect, ...controls }: ComposerHistorySlotProps & PickerControls) {
  const { t } = useWebLocale()
  return (
    <SearchablePicker
      {...controls}
      variant="history"
      items={items}
      searchText={historyText}
      header={t('composer.history.header')}
      placeholder={t('composer.history.searchPlaceholder')}
      empty={t(items.length === 0 ? 'composer.history.empty' : 'composer.history.noMatches')}
      onSelect={(item, append) => onSelect(item.text, item.references, append ? 'append' : 'replace')}
      renderRow={(item, option, pick) => {
        const refCount = item.references?.length ?? 0
        const singleLine = item.text.replace(/\s+/g, ' ').trim()
        const preview = singleLine.length > 120 ? `${singleLine.slice(0, 120)}…` : singleLine
        return (
          <div key={item.id} className="helmx-completion-row">
            <UiPopoverItem
              {...option}
              tabIndex={-1}
              className="composer-history-item"
              title={item.text}
              trailing={refCount > 0 ? <Badge tone="neutral">{t('composer.queue.referencesCount', { count: refCount })}</Badge> : undefined}
              onClick={() => pick()}
            >
              <span className="popover-item-label">{preview}</span>
            </UiPopoverItem>
            <div className="helmx-completion-row-actions">
              <IconButton
                size="xs"
                variant="ghost"
                icon="plus"
                tabIndex={option.active ? 0 : -1}
                label={t('composer.history.appendEntry')}
                title={t('composer.history.appendEntry')}
                className="composer-history-append-btn"
                onMouseDown={option.onMouseDown}
                onClick={() => pick(true)}
              />
            </div>
          </div>
        )
      }}
    />
  )
}

export interface ComposerTemplatePickerProps extends PickerControls {
  onManage?: () => void
  /** Template items of the shared slash menu, role starters first, then global templates. */
  items: ReadonlyArray<SlashMenuItem>
  onSelect: (item: SlashMenuItem) => void
}

/** The caller applies the pick to the selection captured when the `+` menu opened. */
export function ComposerTemplatePicker({ items, onSelect, ...controls }: ComposerTemplatePickerProps): React.JSX.Element | null {
  const { t } = useWebLocale()
  return (
    <SearchablePicker
      {...controls}
      variant="template"
      items={items}
      searchText={templateText}
      header={t('composer.command.templatesHeader')}
      placeholder={t('composer.command.templatesSearchPlaceholder')}
      empty={t(items.length ? 'composer.command.templatesNoMatches' : 'composer.command.templatesEmpty')}
      onSelect={(item) => onSelect(item)}
      renderRow={(item, option, select) => (
        <UiPopoverItem
          key={item.id}
          {...option}
          {...commandDecorations(item)}
          tabIndex={-1}
          className="composer-template-item"
          title={item.hint}
          onClick={() => select()}
        >
          <span className="popover-item-label">{item.label}</span>
        </UiPopoverItem>
      )}
    />
  )
}
