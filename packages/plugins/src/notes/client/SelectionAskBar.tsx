/**
 * Compact `28px` (`sm` tier) floating reading-selection action toolbar
 * (`SelectionAskBar`) offering `[问 AI]` (`icon="sparkles"`) and `[复制引用]`
 * (`icon="copy"`).
 *
 * Preserves browser text selection on button mousedown so reading selections
 * stay intact until the action executes.
 *
 * Fast Refresh compliant: exports only React components and TS types.
 */
import { useEffect, type CSSProperties, type MouseEvent, type ReactNode } from 'react'
import { Button, resolveLocalizedText } from '@helmx/ui'
import type { HelmxLocale, LocalizedText } from '@helmx/protocol/browser'

export interface SelectionAnchorRect {
  top: number
  left: number
  width?: number
  height?: number
}

export interface SelectionAskBarProps {
  open: boolean
  selectionText: string
  /** Optional viewport coordinates for floating placement near the active selection. */
  anchorRect?: SelectionAnchorRect | null
  locale: HelmxLocale
  onAskSelection: (selectionText: string) => void
  onCopyQuote: (selectionText: string) => void
  onDismiss?: () => void
  className?: string
}

const SELECTION_ASK_COPY = {
  toolbarAria: { en: 'Selection actions', 'zh-CN': '选区操作' },
  askAi: { en: 'Ask AI', 'zh-CN': '问 AI' },
  copyQuote: { en: 'Copy quote', 'zh-CN': '复制引用' },
} as const satisfies Record<string, LocalizedText>

function preserveSelectionOnMouseDown(event: MouseEvent<HTMLButtonElement>): void {
  event.preventDefault()
}

export function SelectionAskBar({
  open,
  selectionText,
  anchorRect = null,
  locale,
  onAskSelection,
  onCopyQuote,
  onDismiss,
  className,
}: SelectionAskBarProps): ReactNode {
  const trimmed = selectionText.trim()
  const visible = open && trimmed !== ''

  useEffect(() => {
    if (!visible || onDismiss === undefined || typeof document === 'undefined') return
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onDismiss()
      }
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [visible, onDismiss])

  if (!visible) {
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
    'notes-selection-ask-bar',
    anchorRect === null ? 'notes-selection-ask-bar--inline' : undefined,
    className,
  ]
    .filter((token): token is string => token !== undefined && token !== '')
    .join(' ')

  return (
    <div
      role="toolbar"
      aria-label={t(SELECTION_ASK_COPY.toolbarAria)}
      className={rootClass}
      style={positionStyle}
      data-notes-selection-bar="true"
    >
      <Button
        variant="primary"
        size="sm"
        icon="sparkles"
        onMouseDown={preserveSelectionOnMouseDown}
        onClick={() => onAskSelection(trimmed)}
      >
        {t(SELECTION_ASK_COPY.askAi)}
      </Button>
      <Button
        variant="secondary"
        size="sm"
        icon="copy"
        onMouseDown={preserveSelectionOnMouseDown}
        onClick={() => onCopyQuote(trimmed)}
      >
        {t(SELECTION_ASK_COPY.copyQuote)}
      </Button>
    </div>
  )
}
