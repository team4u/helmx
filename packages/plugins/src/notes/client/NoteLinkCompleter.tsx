/**
 * `[[` pure standard Markdown link picker (`NoteLinkCompleter`).
 *
 * `[[` is ONLY a typing trigger: selecting a note returns the picked
 * `NoteLinkCompleterItem` via `onPick` so the editor inserts a pure standard
 * Markdown link (`[Title](relPath.md)` same-vault or
 * `[Title](screen:builtin:notes/library?vault=...&path=...)` cross-vault) —
 * NEVER `[[WikiLink]]` syntax.
 *
 * Built on `@helmx/ui` `<CompletionPopoverShell>`, `<PopoverHeader>`, `<PopoverItem>`,
 * and `useListKeyboardNav` so positioning compensates for `.notes-workspace`
 * `container-type: inline-size` and auto-flips near viewport edges while keeping
 * editor caret focus intact.
 *
 * Fast Refresh compliant: exports only React components and TS types.
 */
import { useEffect, useRef, type MouseEvent, type ReactNode } from 'react'
import {
  Badge,
  CompletionPopoverShell,
  EmptyState,
  Kbd,
  LoadingState,
  PopoverHeader,
  PopoverItem,
  isImeComposingEvent,
  resolveLocalizedText,
  useListKeyboardNav,
  useScreenTabHost,
  type CompletionPopoverMeasurable,
  type CompletionPopoverRectLike,
} from '@helmx/ui'
import type { HelmxLocale, LocalizedText } from '@helmx/protocol/browser'
import { isVisibleElement } from './shortcuts.ts'

export interface NoteLinkCompleterItem {
  vault: string
  vaultLabel?: string
  path: string
  title: string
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
  locale?: HelmxLocale
  /** Optional current vault ID used to highlight cross-vault targets with a badge. */
  currentVaultId?: string
  anchorRect?: NoteLinkCompleterAnchorRect | null
  /** Optional owner editor container so clicks inside the editor never dismiss the popover. */
  inputRef?: { current: HTMLElement | null }
  onPick: (item: NoteLinkCompleterItem) => void
  onClose: () => void
  className?: string
}

const COMPLETER_COPY = {
  title: { en: 'Link to note', 'zh-CN': '插入笔记链接' },
  navHint: { en: '↑↓ · ↵ · Esc', 'zh-CN': '↑↓ 选 · ↵ 确认 · Esc 关' },
  loading: { en: 'Searching notes...', 'zh-CN': '正在搜索笔记...' },
  emptyTitle: { en: 'No matching notes', 'zh-CN': '未找到匹配笔记' },
  listboxAria: { en: 'Matching notes', 'zh-CN': '匹配笔记列表' },
} as const satisfies Record<string, LocalizedText>

function preserveFocusOnMouseDown(event: MouseEvent<HTMLButtonElement>): void {
  event.preventDefault()
}

function toAnchorRectLike(rect: NoteLinkCompleterAnchorRect | null): CompletionPopoverRectLike {
  if (rect === null) {
    return { top: 0, left: 0, bottom: 20, right: 1, width: 1, height: 20 }
  }
  const width = rect.width ?? 1
  const height = rect.height ?? 20
  return {
    top: rect.top,
    left: rect.left,
    bottom: rect.bottom ?? rect.top + height,
    right: rect.right ?? rect.left + width,
    width,
    height,
  }
}

export function NoteLinkCompleter({
  open,
  query,
  items,
  loading,
  locale = 'zh-CN',
  currentVaultId,
  anchorRect = null,
  inputRef,
  onPick,
  onClose,
  className,
}: NoteLinkCompleterProps): ReactNode {
  const { active: screenActive } = useScreenTabHost()
  const rootRef = useRef<HTMLDivElement | null>(null)
  const onPickRef = useRef(onPick)
  onPickRef.current = onPick
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const itemsRef = useRef(items)
  itemsRef.current = items
  const anchorRectRef = useRef<NoteLinkCompleterAnchorRect | null>(anchorRect)
  anchorRectRef.current = anchorRect

  const virtualAnchorRef = useRef<CompletionPopoverMeasurable | null>(null)
  if (virtualAnchorRef.current === null) {
    virtualAnchorRef.current = {
      getBoundingClientRect: () => toAnchorRectLike(anchorRectRef.current),
    }
  }
  if (inputRef?.current !== null && inputRef?.current !== undefined) {
    virtualAnchorRef.current.contextElement = inputRef.current
  } else {
    delete virtualAnchorRef.current.contextElement
  }

  const effectiveOpen = open && screenActive

  const nav = useListKeyboardNav({
    count: items.length,
    initialIndex: items.length > 0 ? 0 : -1,
    enabled: effectiveOpen && !loading && items.length > 0,
    onSelect: (index) => {
      const picked = itemsRef.current[index]
      if (picked !== undefined) {
        onPickRef.current(picked)
      }
    },
  })

  // Reset highlight to the first result whenever the query changes while open.
  const setActiveIndex = nav.setActiveIndex
  useEffect(() => {
    if (effectiveOpen && !loading && items.length > 0) {
      setActiveIndex(0)
    }
  }, [effectiveOpen, loading, query, items.length, setActiveIndex])

  // Listen on document while open so editor focus can remain in the text caret
  // while ArrowUp / ArrowDown / Enter / Escape drive the completer (with IME guard).
  const navKeyDownRef = useRef(nav.onKeyDown)
  navKeyDownRef.current = nav.onKeyDown

  useEffect(() => {
    if (!effectiveOpen || typeof document === 'undefined') return
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (isImeComposingEvent(event)) {
        return
      }
      if (!isVisibleElement(rootRef.current, { checkInert: true, checkVisibilityStyle: true })) {
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onCloseRef.current()
        return
      }
      if (
        event.key === 'ArrowDown' ||
        event.key === 'ArrowUp' ||
        event.key === 'Home' ||
        event.key === 'End' ||
        event.key === 'Enter'
      ) {
        navKeyDownRef.current(event)
      }
    }
    // helmx-hygiene-allow(no-raw-global-keydown-in-plugin): capture-phase [[ link completer navigation while caret stays in editor (gated by open/screenActive/visibility/IME)
    document.addEventListener('keydown', handleKeyDown, true)
    return () => {
      document.removeEventListener('keydown', handleKeyDown, true)
    }
  }, [effectiveOpen])

  if (!effectiveOpen) {
    return null
  }

  const t = (text: LocalizedText): string => resolveLocalizedText(text, locale)
  const trimmedQuery = query.trim()

  const shellClass = ['notes-link-completer', className]
    .filter((token): token is string => token !== undefined && token !== '')
    .join(' ')

  return (
    <CompletionPopoverShell
      open={effectiveOpen}
      anchor={virtualAnchorRef.current}
      inputRef={inputRef}
      side="bottom"
      align="start"
      sideOffset={6}
      escapeBehavior="prevent"
      ariaLabel={t(COMPLETER_COPY.title)}
      className={shellClass}
      contentRef={rootRef}
      contentProps={{
        role: 'dialog',
        'data-notes-link-completer': 'true',
      }}
      onClose={onClose}
    >
      <PopoverHeader trailing={<Kbd size="sm" desktopOnly>{t(COMPLETER_COPY.navHint)}</Kbd>}>
        <span className="helmx-completion-header-title">
          <span>{t(COMPLETER_COPY.title)}</span>
          {trimmedQuery !== '' ? <span className="helmx-completion-query mono">[[{trimmedQuery}</span> : null}
        </span>
      </PopoverHeader>

      {loading ? (
        <div className="helmx-completion-state">
          <LoadingState label={t(COMPLETER_COPY.loading)} />
        </div>
      ) : items.length === 0 ? (
        <div className="helmx-completion-state">
          <EmptyState compact title={t(COMPLETER_COPY.emptyTitle)} />
        </div>
      ) : (
        <div
          className="helmx-completion-list"
          role="listbox"
          aria-label={t(COMPLETER_COPY.listboxAria)}
        >
          {items.map((item, index) => {
            const isActive = index === nav.activeIndex
            const showVaultBadge =
              currentVaultId !== undefined
                ? item.vault !== currentVaultId
                : item.vault !== 'default' || item.vaultLabel !== undefined
            const badgeText = item.vaultLabel ?? item.vault

            return (
              <PopoverItem
                key={`${item.vault}:${item.path}`}
                ref={nav.getItemRef(index)}
                role="option"
                aria-selected={isActive}
                active={isActive}
                selected={isActive}
                icon="file-text"
                meta={<span className="mono">{item.path}</span>}
                trailing={showVaultBadge ? <Badge tone="neutral">{badgeText}</Badge> : undefined}
                onMouseEnter={() => nav.setActiveIndex(index)}
                onMouseDown={preserveFocusOnMouseDown}
                onClick={() => onPick(item)}
              >
                <span className="popover-item-label">{item.title || item.path}</span>
              </PopoverItem>
            )
          })}
        </div>
      )}
    </CompletionPopoverShell>
  )
}
