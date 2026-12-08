/**
 * Consolidated feedback primitives (SSR safe, Fast Refresh compliant):
 * `EmptyState`, `LoadingState`, and `ViewBoundary`.
 */
import { Component, type CSSProperties, type ReactNode } from 'react'
import type { LocaleTranslator } from '@helmx/protocol/browser'
import { HelmxIcon } from '../icons.js'
import { useUiTranslator } from '../ui-locale-context.js'
import { uiCopy } from '../ui-copy.js'
import { joinClass } from '../join-class.js'
import { hasRenderable } from '../has-renderable.js'

export interface EmptyStateProps {
  /** Primary line (entity-level "no data yet" copy). */
  title?: ReactNode
  /** Secondary explanation line (.empty-state-hint). */
  hint?: ReactNode
  /** De-emphasize the hint line further with .text-subtle. */
  hintSubtle?: boolean
  /** Optional leading icon: HelmxIcon name string or custom ReactNode (.empty-state-icon). */
  icon?: string | ReactNode
  /** Icon pixel size when `icon` is a HelmxIcon name string (defaults to 28 when `prominent`, 16 when `compact`, else 20). */
  iconSize?: number
  /** Optional action cluster below the hint (e.g. a reset or create Button; wrapped in .empty-state-action). */
  action?: ReactNode
  /** Compact density for tray / panel-sized surfaces (.empty-state-compact). */
  compact?: boolean
  /** Stage-level prominent density with circular 48px icon badge and 60px vertical rhythm (.empty-state-prominent). */
  prominent?: boolean
  className?: string
  /** Extra content below title/hint/action (fallback body for plain one-liners). */
  children?: ReactNode
}

/** Centered empty / placeholder block over the host .empty-state common classes. */
export function EmptyState(props: EmptyStateProps): ReactNode {
  const {
    title,
    hint,
    hintSubtle = false,
    icon,
    iconSize,
    action,
    compact = false,
    prominent = false,
    className,
    children,
  } = props
  const densityClass = compact
    ? 'empty-state-compact'
    : prominent
      ? 'empty-state-prominent'
      : undefined
  const resolvedIconSize = iconSize ?? (prominent ? 28 : compact ? 16 : 20)
  const renderedIcon =
    typeof icon === 'string'
      ? icon !== ''
        ? <HelmxIcon name={icon} size={resolvedIconSize} />
        : null
      : hasRenderable(icon)
        ? icon
        : null

  return (
    <div className={joinClass('empty-state', densityClass, className)}>
      {renderedIcon !== null && <div className="empty-state-icon">{renderedIcon}</div>}
      {hasRenderable(title) && <p className="empty-state-title">{title}</p>}
      {hasRenderable(hint) && (
        <p className={joinClass('empty-state-hint', hintSubtle ? 'text-subtle' : undefined)}>{hint}</p>
      )}
      {hasRenderable(action) && <div className="empty-state-action">{action}</div>}
      {children}
    </div>
  )
}

export interface LoadingStateProps {
  /** Loading message (defaults to the shared UI locale "Loading…"). */
  label?: ReactNode
  /** Spinner icon size in px (defaults to 12). */
  iconSize?: number
  /** Extra classes appended to .loading-state. */
  className?: string
  style?: CSSProperties
}

export function LoadingState(props: LoadingStateProps): ReactNode {
  const t = useUiTranslator()
  const {
    label = t(uiCopy.loading),
    iconSize = 12,
    className,
    style,
  } = props
  return (
    <div className={joinClass('loading-state', className)} role="status" style={style}>
      <HelmxIcon name="loader" size={iconSize} className="spin-slow" />
      <span>{label}</span>
    </div>
  )
}

export interface ViewBoundaryProps {
  children: ReactNode
  label?: string
}

/** A render failure stays inside its extension view and can be retried. */
class RenderBoundary extends Component<ViewBoundaryProps & { translate: LocaleTranslator }, { hasError: boolean; message: string }> {
  state: { hasError: boolean; message: string } = { hasError: false, message: '' }
  static getDerivedStateFromError(error: unknown) {
    return {
      hasError: true,
      message: error instanceof Error ? error.message : String(error),
    }
  }
  render() {
    if (!this.state.hasError) return this.props.children
    const t = this.props.translate
    const label = this.props.label ?? t(uiCopy.view)
    const detail = this.state.message.trim() === '' ? t(uiCopy.unknownRenderError) : this.state.message
    return <div className="callout callout-error" role="alert">
      <HelmxIcon name="alert-triangle" />
      <div>
        <strong>{t({ en: `${label} failed to render`, 'zh-CN': `${label}渲染失败` })}</strong>
        <p className="selectable">{detail}</p>
        <button className="btn btn-sm" onClick={() => this.setState({ hasError: false, message: '' })}>{t(uiCopy.renderAgain)}</button>
      </div>
    </div>
  }
}

/** Keep the error state intact when the shared UI locale changes. */
export function ViewBoundary(props: ViewBoundaryProps): ReactNode {
  const translate = useUiTranslator()
  return <RenderBoundary {...props} translate={translate} />
}
