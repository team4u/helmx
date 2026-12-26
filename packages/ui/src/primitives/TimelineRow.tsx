import { useId, useRef, type ReactNode } from 'react'
import { HelmxIcon } from '../icons.js'
import { IconButton } from './Button.js'
import { joinClass } from '../join-class.js'
import { shouldTriggerSurfaceClick } from './primitive-helpers.js'
import { Tooltip } from './Tooltip.js'
import { useDisclosureReveal } from './use-disclosure-reveal.js'

export interface TimelineRowDisclosure {
  open: boolean
  controls?: string
  label: string
  onToggle: () => void
}

export interface TimelineRowDetail {
  label: string
  onOpen: (trigger: HTMLButtonElement) => void
}

export interface TimelineRowNavigation {
  label: string
  onClick: () => void
}

export interface TimelineRowProps {
  title: string
  icon?: string
  spinning?: boolean
  /** 失败只用左侧 `--err` 红叉表达（`data-error`），不向徽标、摘要或状态灯传播。 */
  error?: boolean
  /** 红叉的 Tooltip 与读屏文案（经 `aria-labelledby` 并入可访问名称，图标本身对读屏隐藏）。 */
  errorLabel?: string
  summary?: string
  /** Short plain-text context inside the same disclosure target. */
  preview?: readonly string[]
  badges?: ReactNode
  secondary?: ReactNode
  status?: ReactNode
  statusLight?: ReactNode
  stacked?: boolean
  trailing?: ReactNode
  actions?: ReactNode
  disclosure?: TimelineRowDisclosure
  detail?: TimelineRowDetail
  navigation?: TimelineRowNavigation
  tooltip?: string
  'data-process-toggle'?: 'root' | 'shell'
}

export interface TimelineRowActionProps {
  children: ReactNode
  className?: string
}

export function TimelineRowAction({ children, className }: TimelineRowActionProps): ReactNode {
  return <span className={joinClass('helmx-timeline-row-action', className)}>{children}</span>
}

export function TimelineRow({
  title, icon, spinning, error, errorLabel, summary, badges, secondary, status, statusLight, stacked, trailing, actions, preview,
  disclosure, detail, navigation, tooltip, 'data-process-toggle': processToggle,
}: TimelineRowProps): ReactNode {
  const rowRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const baseId = useId()
  const titleId = `${baseId}-title`
  const errorId = `${baseId}-error`
  const summaryId = `${baseId}-summary`
  const statusId = `${baseId}-status`
  const lightId = `${baseId}-light`
  const trailingId = `${baseId}-trailing`
  const hasErrorLabel = error === true && errorLabel !== undefined && errorLabel !== ''
  const labelledBy = [titleId, hasErrorLabel ? errorId : undefined, summary ? summaryId : undefined, status != null ? statusId : undefined, statusLight != null ? lightId : undefined, trailing != null ? trailingId : undefined]
    .filter(Boolean)
    .join(' ')
  const handleDisclosureToggle = useDisclosureReveal(rowRef, disclosure)
  const hasPrimary = detail !== undefined || disclosure !== undefined
  const hasJump = hasPrimary && navigation !== undefined
  const primaryAction = detail !== undefined ? () => {
    const trigger = triggerRef.current
    if (!trigger) return
    trigger.focus({ preventScroll: true })
    detail.onOpen(trigger)
  } : disclosure !== undefined ? handleDisclosureToggle : navigation?.onClick
  const leading = (
    <span className="helmx-timeline-row-leading">
      {disclosure !== undefined ? <HelmxIcon name={disclosure.open ? 'chevron-down' : 'chevron-right'} size={11} className="helmx-timeline-row-chevron" /> : null}
      {icon !== undefined ? (
        <span className="helmx-timeline-row-icon" {...(hasErrorLabel ? { title: errorLabel, 'aria-hidden': 'true' } : {})}>
          <HelmxIcon name={icon} size={12} className={spinning ? 'spin-slow' : undefined} />
        </span>
      ) : null}
      {hasErrorLabel ? <span id={errorId} className="helmx-sr-only">{errorLabel}</span> : null}
    </span>
  )
  const content = (
    <span className="helmx-timeline-row-content">
      <span className="helmx-timeline-row-title" id={titleId}>{title}</span>
      {badges != null ? <span className="helmx-timeline-row-badges">{badges}</span> : null}
      {secondary != null ? <span className="helmx-timeline-row-secondary">{secondary}</span> : null}
      {summary ? <span className="helmx-timeline-row-summary" id={summaryId} title={summary}>{summary}</span> : null}
    </span>
  )
  const showPreview = disclosure && !disclosure.open && preview?.length
  const result = status != null || trailing != null ? (
    <span className="helmx-timeline-row-result">
      {trailing != null ? <span className="helmx-timeline-row-trailing tabular-nums" id={trailingId}>{trailing}</span> : null}
      {status != null ? <span className="helmx-timeline-row-status" id={statusId}>{status}</span> : null}
    </span>
  ) : null
  const main =
    primaryAction !== undefined ? (
      <button
        ref={triggerRef}
        type="button"
        className="helmx-timeline-row-body"
        aria-labelledby={labelledBy}
        title={detail?.label ?? disclosure?.label ?? navigation?.label}
        aria-haspopup={detail !== undefined ? 'dialog' : undefined}
        aria-describedby={showPreview ? `${baseId}-preview` : undefined}
        aria-expanded={disclosure?.open}
        aria-controls={disclosure?.controls}
        data-process-toggle={processToggle}
        onClick={primaryAction}
      >
        {leading}
        {content}
        {result}
        {showPreview ? (
          <span id={`${baseId}-preview`} className="helmx-timeline-row-preview">
            {preview.map((line, i) => <span key={i} className="truncate">{line}</span>)}
          </span>
        ) : null}
        {navigation !== undefined && !hasJump ? <HelmxIcon name="external-link" size={11} className="helmx-timeline-row-link" /> : null}
      </button>
    ) : (
      <div className="helmx-timeline-row-body" aria-labelledby={labelledBy} role="group">{leading}{content}{result}</div>
    )

  return (
    <div className="helmx-timeline-row-container">
      <div
        ref={rowRef}
        className="helmx-timeline-row"
        data-error={error ? '' : undefined}
        data-stacked={stacked ? '' : undefined}
        onClick={primaryAction !== undefined ? (e) => { if (shouldTriggerSurfaceClick(e)) primaryAction() } : undefined}
      >
        {tooltip && primaryAction !== undefined ? <Tooltip content={tooltip} className="helmx-timeline-row-tooltip">{main}</Tooltip> : main}
        {hasJump ? <IconButton className="helmx-timeline-row-navigation" icon={<HelmxIcon name="external-link" size={11} className="helmx-timeline-row-link" />} size="xs" label={navigation.label} onClick={navigation.onClick} /> : null}
        {actions != null ? <div className="helmx-timeline-row-actions" onClick={(e) => e.stopPropagation()}>{actions}</div> : null}
        {statusLight != null ? <span className="helmx-timeline-row-light" id={lightId}>{statusLight}</span> : null}
      </div>
    </div>
  )
}
