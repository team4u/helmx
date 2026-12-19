/**
 * Standard Markdown note link picker shared by inline completion and the slash menu.
 * Fast Refresh compliant: exports only React components and TS types.
 */
import { useEffect, useRef, type MouseEvent, type ReactNode } from 'react'
import {
  Badge, CompletionPopoverShell, EmptyState, IconButton, Kbd, LoadingState, PopoverHeader, PopoverItem,
  isImeComposingEvent, resolveLocalizedText, useListKeyboardNav, useScreenTabHost,
  type CompletionPopoverMeasurable, type CompletionPopoverRectLike,
} from '@helmx/ui'
import type { HelmxLocale, LocalizedText } from '@helmx/protocol/browser'
import { NOTES_EDITOR_COPY } from './copy.ts'
import type { MarkdownHeadingItem } from './toc.ts'
import { isVisibleElement } from './shortcuts.ts'

export interface NoteLinkCompleterItem {
  vault: string
  vaultLabel?: string
  path: string
  title: string
  heading?: MarkdownHeadingItem
}

export interface NoteLinkCompleterAnchorRect {
  top: number
  left: number
  bottom?: number
  right?: number
  width?: number
  height?: number
}

export interface NoteLinkCompleterProps {
  open: boolean
  query: string
  items: readonly NoteLinkCompleterItem[]
  loading: boolean
  sectionNote?: NoteLinkCompleterItem
  chooseNoteFirst?: boolean
  failed?: boolean
  onChooseSection?: (note: NoteLinkCompleterItem) => void
  locale?: HelmxLocale
  currentVaultId?: string
  anchorRect?: NoteLinkCompleterAnchorRect | null
  inputRef?: { current: HTMLElement | null }
  onPick: (item: NoteLinkCompleterItem) => void
  onClose: () => void
  onSearchChange?: (query: string) => void
  onReturnFocus?: () => boolean
  className?: string
}

const COMPLETER_COPY = {
  chooseSection: { en: 'Choose section', 'zh-CN': '选择章节' },
  chooseNote: { en: 'Choose the note first', 'zh-CN': '先选择笔记' },
  wholeNote: { en: 'Link to whole note', 'zh-CN': '引用整篇' },
  noSections: { en: 'No matching sections', 'zh-CN': '未找到匹配章节' },
  failed: { en: 'Could not load link targets', 'zh-CN': '无法加载引用目标' },
  searchPlaceholder: { en: 'Search notes', 'zh-CN': '搜索笔记' },
  navHint: { en: '↑↓ · ↵ · Esc', 'zh-CN': '↑↓ 选 · ↵ 确认 · Esc 关' },
  loading: { en: 'Searching notes...', 'zh-CN': '正在搜索笔记...' },
  emptyTitle: { en: 'No matching notes', 'zh-CN': '未找到匹配笔记' },
  listboxAria: { en: 'Matching notes', 'zh-CN': '匹配笔记列表' },
} as const satisfies Record<string, LocalizedText>

const preserveFocusOnMouseDown = (event: MouseEvent<HTMLButtonElement>): void => event.preventDefault()

function toAnchorRectLike(rect: NoteLinkCompleterAnchorRect | null): CompletionPopoverRectLike {
  if (rect === null) return { top: 0, left: 0, bottom: 20, right: 1, width: 1, height: 20 }
  const width = rect.width ?? 1
  const height = rect.height ?? 20
  return { top: rect.top, left: rect.left, bottom: rect.bottom ?? rect.top + height, right: rect.right ?? rect.left + width, width, height }
}

export function NoteLinkCompleter({
  open, query, items, loading, sectionNote, chooseNoteFirst, failed, onChooseSection, locale = 'zh-CN', currentVaultId, anchorRect = null, inputRef, onPick, onClose, onSearchChange, onReturnFocus, className,
}: NoteLinkCompleterProps): ReactNode {
  const { active: screenActive } = useScreenTabHost()
  const rootRef = useRef<HTMLDivElement | null>(null)
  const latestRef = useRef({ onPick, onClose, items, anchorRect })
  latestRef.current = { onPick, onClose, items, anchorRect }

  const virtualAnchorRef = useRef<CompletionPopoverMeasurable | null>(null)
  virtualAnchorRef.current ??= { getBoundingClientRect: () => toAnchorRectLike(latestRef.current.anchorRect) }
  if (inputRef?.current) virtualAnchorRef.current.contextElement = inputRef.current
  else delete virtualAnchorRef.current.contextElement

  const effectiveOpen = open && screenActive
  const searchable = onSearchChange !== undefined
  const nav = useListKeyboardNav({
    count: items.length,
    initialIndex: items.length > 0 ? 0 : -1,
    enabled: effectiveOpen && !loading && items.length > 0,
    onSelect: (index) => { const picked = latestRef.current.items[index]; if (picked) latestRef.current.onPick(picked) },
  })

  const setActiveIndex = nav.setActiveIndex
  useEffect(() => {
    if (effectiveOpen && !loading && items.length > 0) setActiveIndex(0)
  }, [effectiveOpen, loading, query, items.length, setActiveIndex])

  const navKeyDownRef = useRef(nav.onKeyDown)
  navKeyDownRef.current = nav.onKeyDown

  useEffect(() => {
    if (!effectiveOpen || searchable || typeof document === 'undefined') return
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (isImeComposingEvent(event) || !isVisibleElement(rootRef.current, { checkInert: true, checkVisibilityStyle: true })) return
      if (event.key === 'Escape') {
        event.preventDefault(); event.stopPropagation(); latestRef.current.onClose()
        return
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End' || event.key === 'Enter') {
        navKeyDownRef.current(event)
      }
    }
    // helmx-hygiene-allow(no-raw-global-keydown-in-plugin): capture-phase [[ link completer navigation while caret stays in editor (gated by open/screenActive/visibility/IME)
    document.addEventListener('keydown', handleKeyDown, true)
    return () => document.removeEventListener('keydown', handleKeyDown, true)
  }, [effectiveOpen, searchable])

  if (!effectiveOpen) return null

  const t = (text: LocalizedText): string => resolveLocalizedText(text, locale)
  const trimmedQuery = query.trim()
  const shellClass = className ? `notes-link-completer ${className}` : 'notes-link-completer'

  const title = t(NOTES_EDITOR_COPY.insertNoteLink)

  return (
    <CompletionPopoverShell
      open={effectiveOpen} anchor={virtualAnchorRef.current} inputRef={inputRef}
      side="bottom" align="start" sideOffset={6} escapeBehavior={searchable ? 'stop' : 'prevent'}
      ariaLabel={title} className={shellClass} contentRef={rootRef}
      contentProps={{
        role: 'dialog', 'data-notes-link-completer': 'true',
        onKeyDown: searchable ? (event) => {
          if (!sectionNote && !loading && onChooseSection && event.key === 'ArrowRight' && !isImeComposingEvent(event)
            && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
            const target = event.target
            const atEnd = !(target instanceof HTMLInputElement) || (target.selectionStart === target.value.length && target.selectionStart === target.selectionEnd)
            const note = items[nav.activeIndex]
            if (atEnd && note !== undefined) { event.preventDefault(); onChooseSection(note); return }
          }
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || (event.key === 'Enter' && !(event.target instanceof HTMLButtonElement))) {
            nav.onKeyDown(event)
          }
        } : undefined,
      }}
      header={(
        <PopoverHeader trailing={<Kbd size="sm" desktopOnly>{t(COMPLETER_COPY.navHint)}</Kbd>}>
          <span className="helmx-completion-header-title">
            <span className="truncate">{sectionNote?.title ?? (chooseNoteFirst ? t(COMPLETER_COPY.chooseNote) : title)}</span>
            {!searchable && trimmedQuery !== '' ? <span className="helmx-completion-query mono">[[{trimmedQuery}</span> : null}
          </span>
        </PopoverHeader>
      )}
      search={onSearchChange === undefined ? undefined : { value: query, onChange: onSearchChange, placeholder: t(COMPLETER_COPY.searchPlaceholder) }}
      onReturnFocus={onReturnFocus} onClose={onClose}
    >
      {loading ? (
        <div className="helmx-completion-state"><LoadingState label={t(COMPLETER_COPY.loading)} /></div>
      ) : items.length === 0 ? (
        <div className="helmx-completion-state"><EmptyState compact title={t(failed ? COMPLETER_COPY.failed : sectionNote ? COMPLETER_COPY.noSections : COMPLETER_COPY.emptyTitle)} /></div>
      ) : (
        <div className="helmx-completion-list" role="listbox" aria-label={t(COMPLETER_COPY.listboxAria)}>
          {items.map((item, index) => {
            const isActive = index === nav.activeIndex
            const showVaultBadge = currentVaultId !== undefined ? item.vault !== currentVaultId : item.vault !== 'default' || item.vaultLabel !== undefined
            const option = (
              <PopoverItem
                key={`${item.vault}:${item.path}:${item.heading?.id ?? ''}`} ref={nav.getItemRef(index)} role="option"
                aria-selected={isActive} active={isActive} selected={isActive} icon={item.heading ? 'outline' : 'file-text'}
                meta={<span className="mono">{item.heading ? `H${item.heading.level} · L${item.heading.line}` : item.path}</span>}
                trailing={showVaultBadge ? <Badge tone="neutral">{item.vaultLabel ?? item.vault}</Badge> : undefined}
                onMouseEnter={(e) => nav.hoverIndex(index, e)}
                onMouseDown={preserveFocusOnMouseDown}
                onClick={() => onPick(item)}
              >
                <span className="popover-item-label">{sectionNote && !item.heading ? t(COMPLETER_COPY.wholeNote) : item.title || item.path}</span>
              </PopoverItem>
            )
            if (sectionNote || !onChooseSection || chooseNoteFirst) return option
            return (
              <div key={`${item.vault}:${item.path}`} className="helmx-completion-row">
                {option}
                <span className="helmx-completion-row-actions">
                  <IconButton size="xs" icon="chevron-right" label={`${t(COMPLETER_COPY.chooseSection)} · ${item.title || item.path}`} tabIndex={isActive ? 0 : -1}
                    onMouseEnter={(e) => nav.hoverIndex(index, e)} onMouseDown={preserveFocusOnMouseDown} onClick={() => onChooseSection(item)} />
                </span>
              </div>
            )
          })}
        </div>
      )}
    </CompletionPopoverShell>
  )
}
