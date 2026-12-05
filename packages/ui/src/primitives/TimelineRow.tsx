import { useId, type ReactNode } from 'react'
import { HelmxIcon } from '../icons.js'
import { Tooltip } from './Tooltip.js'

export interface TimelineRowDisclosure {
  open: boolean
  controls?: string
  label: string
  onToggle: () => void
}

export interface TimelineRowProps {
  title: string
  icon?: string
  spinning?: boolean
  error?: boolean
  summary?: string
  /** Badges next to the title, such as the kind of a board message. */
  badges?: ReactNode
  /** Optional context beside the title. It can yield space in narrow panes. */
  secondary?: ReactNode
  /** Result badges and status indicators. */
  status?: ReactNode
  /** Secondary right-aligned metadata, such as elapsed time. */
  trailing?: ReactNode
  /** Independent controls such as copy and open. Render named buttons here. */
  actions?: ReactNode
  disclosure?: TimelineRowDisclosure
  navigation?: { label: string; onClick: () => void }
  /** Supplementary explanation for the elapsed time or other metadata. */
  tooltip?: string
  'data-process-toggle'?: 'root'
}

export function TimelineRow({
  title, icon, spinning, error, summary, badges, secondary, status, trailing, actions,
  disclosure, navigation, tooltip, 'data-process-toggle': processToggle,
}: TimelineRowProps): ReactNode {
  const baseId = useId()
  const titleId = `${baseId}-title`
  const summaryId = `${baseId}-summary`
  const statusId = `${baseId}-status`
  const trailingId = `${baseId}-trailing`
  // 可访问名称引用真实节点（含 Badge / StatusLight 自身的 aria-label 与耗时），调用方无需重复拼字符串。
  const labelledBy = [
    titleId,
    summary ? summaryId : undefined,
    status != null ? statusId : undefined,
    trailing != null ? trailingId : undefined,
  ].filter(Boolean).join(' ')
  const split = disclosure !== undefined && navigation !== undefined
  const chevron = disclosure !== undefined ? (
    <HelmxIcon name={disclosure.open ? 'chevron-down' : 'chevron-right'} size={11} className="helmx-timeline-row-chevron" />
  ) : null
  const leading = (
    <>
      {chevron}
      {icon !== undefined ? (
        <span className="helmx-timeline-row-icon">
          <HelmxIcon name={icon} size={12} className={spinning ? 'spin-slow' : undefined} />
        </span>
      ) : null}
    </>
  )
  const body = (
    <>
      <span className="helmx-timeline-row-content">
        {!split ? leading : null}
        <span className="helmx-timeline-row-title" id={titleId} title={title}>{title}</span>
        {badges != null ? <span className="helmx-timeline-row-badges">{badges}</span> : null}
        {secondary != null ? <span className="helmx-timeline-row-secondary">{secondary}</span> : null}
        {summary ? <span className="helmx-timeline-row-summary" id={summaryId} title={summary}>{summary}</span> : null}
      </span>
      {status != null ? <span className="helmx-timeline-row-status" id={statusId}>{status}</span> : null}
      {trailing != null ? <span className="helmx-timeline-row-trailing tabular-nums" id={trailingId}>{trailing}</span> : null}
      {navigation !== undefined ? <HelmxIcon name="external-link" size={11} className="helmx-timeline-row-link" /> : null}
    </>
  )
  // 可访问名称 = 标题 + 摘要 + 状态 + 耗时（真实节点）；展开语义交给 aria-expanded，
  // 跳转由 external-link 固定提示。aria-describedby 留给调用方的 Tooltip，不再占用。
  const hoverTitle = disclosure !== undefined && navigation === undefined ? disclosure.label : undefined
  const main = navigation !== undefined || disclosure !== undefined ? (
    <button
      type="button"
      className="helmx-timeline-row-body"
      aria-labelledby={labelledBy}
      title={hoverTitle}
      aria-expanded={split ? undefined : disclosure?.open}
      aria-controls={split ? undefined : disclosure?.controls}
      data-process-toggle={split ? undefined : processToggle}
      onClick={navigation?.onClick ?? disclosure?.onToggle}
    >
      {body}
    </button>
  ) : <div className="helmx-timeline-row-body" aria-labelledby={labelledBy} role="group">{body}</div>

  return (
    <div className="helmx-timeline-row" data-error={error ? '' : undefined}>
      {split ? (
        <button
          type="button"
          className="helmx-timeline-row-disclosure"
          aria-expanded={disclosure.open}
          aria-controls={disclosure.controls}
          aria-labelledby={labelledBy}
          title={disclosure.label}
          data-process-toggle={processToggle}
          onClick={disclosure.onToggle}
        >
          {leading}
        </button>
      ) : null}
      {tooltip && (navigation !== undefined || disclosure !== undefined) ? (
        <Tooltip content={tooltip} className="helmx-timeline-row-tooltip">{main}</Tooltip>
      ) : main}
      {actions != null ? <div className="helmx-timeline-row-actions">{actions}</div> : null}
    </div>
  )
}
