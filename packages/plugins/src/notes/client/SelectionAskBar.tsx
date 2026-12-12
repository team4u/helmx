/**
 * Compact `28px` (`sm` tier) reading-selection action toolbar (`SelectionAskBar`)
 * offering `[问 AI]` (`icon="sparkles"`) and (in `'bottom-dock'` touch/narrow-viewport
 * mode) a compact `×` dismiss `<IconButton>`.
 *
 * Uses `onPointerDown` `preventDefault()` so desktop mouse clicks and iOS/Android
 * touch taps preserve browser text selection until `onClick` executes.
 *
 * Fast Refresh compliant: exports only React components and TS types.
 */
import {
  useEffect,
  useRef,
  type CSSProperties,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
} from 'react'
import {
  Button,
  IconButton,
  isElementVisibleInDocument,
  isImeComposingEvent,
  resolveLocalizedText,
  useScreenTabHost,
} from '@helmx/ui'
import type { HelmxLocale, LocalizedText } from '@helmx/protocol/browser'

export type SelectionAskBarPlacement = 'floating' | 'bottom-dock'

export interface SelectionAnchorRect {
  top: number
  bottom?: number
  left: number
  width?: number
  height?: number
}

export interface SelectionAskBarProps {
  open: boolean
  selectionText: string
  /** Explicit placement mode: desktop floating near selection, or mobile/touch bottom dock. */
  placement?: SelectionAskBarPlacement
  /** Optional raw viewport coordinates of the active selection (used in `'floating'` mode). */
  anchorRect?: SelectionAnchorRect | null
  locale: HelmxLocale
  onAskSelection: (selectionText: string) => void
  onDismiss?: () => void
  className?: string
}

const SELECTION_ASK_COPY = {
  toolbarAria: { en: 'Selection actions', 'zh-CN': '选区操作' },
  askAi: { en: 'Ask AI', 'zh-CN': '问 AI' },
  dismiss: { en: 'Dismiss selection toolbar', 'zh-CN': '关闭选区操作栏' },
} as const satisfies Record<string, LocalizedText>

const VIEWPORT_MARGIN = 8
const FLIP_BELOW_THRESHOLD_TOP = 52
const FLOATING_OFFSET_ABOVE = 44
const FLOATING_OFFSET_BELOW = 8
const ESTIMATED_FLOATING_BAR_WIDTH = 104
const ESTIMATED_FLOATING_BAR_HEIGHT = 40

function preserveSelectionOnPointerDown(event: PointerEvent<HTMLButtonElement>): void {
  event.preventDefault()
}

function preserveSelectionOnMouseDown(event: MouseEvent<HTMLButtonElement>): void {
  event.preventDefault()
}

function computeFloatingCssVars(anchorRect: SelectionAnchorRect): CSSProperties {
  const viewportWidth =
    typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : undefined
  const viewportHeight =
    typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : undefined

  const selectionBottom =
    anchorRect.bottom ??
    (anchorRect.height !== undefined ? anchorRect.top + anchorRect.height : anchorRect.top + 20)

  const rawTop =
    anchorRect.top < FLIP_BELOW_THRESHOLD_TOP
      ? selectionBottom + FLOATING_OFFSET_BELOW
      : anchorRect.top - FLOATING_OFFSET_ABOVE

  const maxTop =
    viewportHeight !== undefined
      ? Math.max(VIEWPORT_MARGIN, viewportHeight - ESTIMATED_FLOATING_BAR_HEIGHT - VIEWPORT_MARGIN)
      : undefined
  const clampedTop = Math.round(
    maxTop !== undefined
      ? Math.min(Math.max(VIEWPORT_MARGIN, rawTop), maxTop)
      : Math.max(VIEWPORT_MARGIN, rawTop),
  )

  const maxLeft =
    viewportWidth !== undefined
      ? Math.max(VIEWPORT_MARGIN, viewportWidth - ESTIMATED_FLOATING_BAR_WIDTH - VIEWPORT_MARGIN)
      : undefined
  const clampedLeft = Math.round(
    maxLeft !== undefined
      ? Math.min(Math.max(VIEWPORT_MARGIN, anchorRect.left), maxLeft)
      : Math.max(VIEWPORT_MARGIN, anchorRect.left),
  )

  return {
    ['--notes-sel-top' as string]: `${clampedTop}px`,
    ['--notes-sel-left' as string]: `${clampedLeft}px`,
  }
}

export function SelectionAskBar({
  open,
  selectionText,
  placement = 'floating',
  anchorRect = null,
  locale,
  onAskSelection,
  onDismiss,
  className,
}: SelectionAskBarProps): ReactNode {
  const { active: screenActive } = useScreenTabHost()
  const barRef = useRef<HTMLDivElement | null>(null)
  const trimmed = selectionText.trim()
  const visible = open && trimmed !== ''

  useEffect(() => {
    if (!visible || !screenActive || onDismiss === undefined || typeof document === 'undefined') return
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || isImeComposingEvent(event)) return
      if (
        !isElementVisibleInDocument(barRef.current, {
          checkInert: true,
          checkAriaHidden: true,
          checkVisibilityStyle: true,
        })
      ) {
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        onDismiss()
      }
    }
    // helmx-hygiene-allow(no-raw-global-keydown-in-plugin): dismiss floating reading-selection bar on Esc while prose selection owns focus (gated by visible/screenActive/visibility/IME)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [visible, screenActive, onDismiss])

  if (!visible) {
    return null
  }

  const t = (text: LocalizedText): string => resolveLocalizedText(text, locale)

  const isBottomDock = placement === 'bottom-dock'
  const isFloating = !isBottomDock && anchorRect !== null
  const effectivePlacement = isBottomDock ? 'bottom-dock' : isFloating ? 'floating' : 'inline'

  const positionStyle: CSSProperties | undefined = isFloating
    ? computeFloatingCssVars(anchorRect)
    : undefined

  const rootClass = [
    'notes-selection-ask-bar',
    isBottomDock
      ? 'notes-selection-ask-bar--bottom-dock'
      : isFloating
        ? 'notes-selection-ask-bar--floating'
        : 'notes-selection-ask-bar--inline',
    className,
  ]
    .filter((token): token is string => token !== undefined && token !== '')
    .join(' ')

  return (
    <div
      ref={barRef}
      role="toolbar"
      aria-label={t(SELECTION_ASK_COPY.toolbarAria)}
      className={rootClass}
      style={positionStyle}
      data-notes-selection-bar="true"
      data-placement={effectivePlacement}
    >
      <Button
        variant="primary"
        size="sm"
        icon="sparkles"
        title={`${t(SELECTION_ASK_COPY.askAi)} (A)`}
        onPointerDown={preserveSelectionOnPointerDown}
        onMouseDown={preserveSelectionOnMouseDown}
        onClick={() => onAskSelection(trimmed)}
      >
        {t(SELECTION_ASK_COPY.askAi)}
      </Button>
      {isBottomDock && onDismiss !== undefined ? (
        <IconButton
          variant="ghost"
          size="sm"
          icon="x"
          label={t(SELECTION_ASK_COPY.dismiss)}
          onPointerDown={preserveSelectionOnPointerDown}
          onMouseDown={preserveSelectionOnMouseDown}
          onClick={onDismiss}
        />
      ) : null}
    </div>
  )
}
