/**
 * `[[` pure standard Markdown link picker (`NoteLinkCompleter`).
 *
 * `[[` is ONLY a typing trigger: selecting a note returns the picked
 * `NoteLinkCompleterItem` via `onPick` so the editor inserts a pure standard
 * Markdown link (`[Title](relPath.md)` same-vault or
 * `[Title](screen:builtin:notes/library?vault=...&path=...)` cross-vault) —
 * NEVER `[[WikiLink]]` syntax.
 *
 * Uses `@helmx/ui` canonical `.helmx-popover-content` surface,
 * `<PopoverHeader>`, `<PopoverItem>`, and `useListKeyboardNav` with full
 * `ArrowUp` / `ArrowDown` / `Home` / `End` / `Enter` / `Escape` support and
 * IME composition guards.
 *
 * Fast Refresh compliant: exports only React components and TS types.
 */
import { useEffect, useRef, type CSSProperties, type MouseEvent, type ReactNode } from 'react'
import {
  Badge,
  EmptyState,
  LoadingState,
  PopoverHeader,
  PopoverItem,
  isElementVisibleInDocument,
  isImeComposingEvent,
  resolveLocalizedText,
  useListKeyboardNav,
  useScreenTabHost,
} from '@helmx/ui'
import type { HelmxLocale, LocalizedText } from '@helmx/protocol/browser'

export interface NoteLinkCompleterItem {
  vault: string
  vaultLabel?: string
  path: string
  title: string
}

export interface NoteLinkCompleterAnchorRect {
  top: number
  left: number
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
  onPick: (item: NoteLinkCompleterItem) => void
  onClose: () => void
  className?: string
}

const COMPLETER_COPY = {
  title: { en: 'Link to note', 'zh-CN': '插入笔记链接' },
  subtitle: { en: 'Standard Markdown link', 'zh-CN': '标准 Markdown 链接' },
  loading: { en: 'Searching notes...', 'zh-CN': '正在搜索笔记...' },
  emptyTitle: { en: 'No matching notes', 'zh-CN': '未找到匹配笔记' },
  listboxAria: { en: 'Matching notes', 'zh-CN': '匹配笔记列表' },
} as const satisfies Record<string, LocalizedText>

function preserveFocusOnMouseDown(event: MouseEvent<HTMLButtonElement>): void {
  event.preventDefault()
}

export function NoteLinkCompleter({
  open,
  query,
  items,
  loading,
  locale = 'zh-CN',
  currentVaultId,
  anchorRect = null,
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

  const nav = useListKeyboardNav({
    count: items.length,
    initialIndex: items.length > 0 ? 0 : -1,
    enabled: open && !loading && items.length > 0,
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
    if (open && !loading && items.length > 0) {
      setActiveIndex(0)
    }
  }, [open, loading, query, items.length, setActiveIndex])

  // Listen on document while open so editor focus can remain in the text caret
  // while ArrowUp / ArrowDown / Enter / Escape drive the completer (with IME guard).
  const navKeyDownRef = useRef(nav.onKeyDown)
  navKeyDownRef.current = nav.onKeyDown

  useEffect(() => {
    if (!open || !screenActive || typeof document === 'undefined') return
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (isImeComposingEvent(event)) {
        return
      }
      if (
        !isElementVisibleInDocument(rootRef.current, {
          checkInert: true,
          checkAriaHidden: true,
          checkVisibilityStyle: true,
        })
      ) {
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
  }, [open, screenActive])

  if (!open) {
    return null
  }

  const t = (text: LocalizedText): string => resolveLocalizedText(text, locale)

  const positionStyle: CSSProperties | undefined =
    anchorRect !== null
      ? {
          top: Math.max(8, Math.round(anchorRect.top)),
          left: Math.max(8, Math.round(anchorRect.left)),
        }
      : undefined

  const rootClass = [
    'helmx-popover-content',
    'notes-link-completer',
    'flex-col',
    anchorRect === null ? 'notes-link-completer--inline' : undefined,
    className,
  ]
    .filter((token): token is string => token !== undefined && token !== '')
    .join(' ')

  return (
    <div
      ref={rootRef}
      className={rootClass}
      style={positionStyle}
      role="dialog"
      aria-label={t(COMPLETER_COPY.title)}
      data-notes-link-completer="true"
    >
      <PopoverHeader
        title={t(COMPLETER_COPY.title)}
        subtitle={query.trim() !== '' ? `[[${query}` : t(COMPLETER_COPY.subtitle)}
        divider
      />

      {loading ? (
        <div className="notes-link-completer-empty">
          <LoadingState label={t(COMPLETER_COPY.loading)} />
        </div>
      ) : items.length === 0 ? (
        <div className="notes-link-completer-empty">
          <EmptyState compact title={t(COMPLETER_COPY.emptyTitle)} />
        </div>
      ) : (
        <div
          className="notes-link-completer-list flex-col"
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
                {item.title || item.path}
              </PopoverItem>
            )
          })}
        </div>
      )}
    </div>
  )
}
