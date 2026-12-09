/**
 * Timeline small-card row primitive shared by the host Web timeline and plugin
 * `toolView` / `timelineRenderer` cards.
 *
 * Four-zone single-line layout language — Leading / Content / Result / Actions — is owned by
 * this component and its CSS; slots only supply semantic content and can never
 * decide outer geometry. The row stays on a single line across desktop and narrow
 * containers: title, status and elapsed time stay complete while summary yields with
 * an ellipsis (secondary metadata hides in <= 450px containers to preserve one line).
 * Info-dense cards opt in with `stacked` (`data-stacked`): in `<= 450px` containers they keep
 * `secondary` and stack title line → `secondary` line → summary line instead (title, `secondary`
 * and summary share one left edge; the status light and the open ↗ stay pinned to the first line);
 * desktop stays single-line either way.
 *
 * Right rhythm (CSS): result (`trailing` + `status` badges) → `navigation` ↗ → `actions` icons →
 * rightmost `statusLight` are spaced edge-to-edge (`--timeline-row-trailing-gap`, 8px desktop /
 * 10px touch), so `actions` must stay icon-only 12px buttons and every row's status light stays
 * pinned on one vertical rail; the ↗ affordance shares the ghost action icon color.
 */
import { useId, type MouseEvent, type ReactNode } from 'react'
import { HelmxIcon } from '../icons.js'
import { joinClass } from '../join-class.js'
import { shouldTriggerSurfaceClick } from './primitive-helpers.js'
import { Tooltip } from './Tooltip.js'

export interface TimelineRowDisclosure {
  open: boolean
  controls?: string
  label: string
  onToggle: () => void
}

export interface TimelineRowNavigation {
  /** Accessible hint for the jump target; becomes the hover title of the navigation button. */
  label: string
  onClick: () => void
}

export interface TimelineRowProps {
  /** Primary identifier (tool / card name). Single-line and non-shrinking. */
  title: string
  icon?: string
  spinning?: boolean
  error?: boolean
  /** One-line detail (command, path, digest). The ellipsis zone that yields space on the same line. */
  summary?: string
  /** Result badges next to the title (outcome, kind, counts). */
  badges?: ReactNode
  /** Secondary metadata beside the title (IDs, profiles). Hidden in <= 450px panes to keep a single line. */
  secondary?: ReactNode
  /** Result badges or diff stats (outcome, counts, `-3 +12`). Always complete; stays left of `navigation` / `actions`. */
  status?: ReactNode
  /** Rightmost 6px `<StatusLight>` indicator, pinned after `actions` on one shared vertical rail. */
  statusLight?: ReactNode
  /**
   * Info-dense rows (model / branch / conversation IDs plus a message preview): in `<= 450px`
   * panes keep `secondary` and give it and the summary their own full-width lines under the
   * title line, instead of hiding `secondary` and squeezing the summary. Desktop stays single-line.
   */
  stacked?: boolean
  /** Fact metadata such as elapsed time. Never clipped or hidden. */
  trailing?: ReactNode
  /** Independent named controls (copy, open, `PluginSlot`). Each must be wrapped in `TimelineRowAction`. */
  actions?: ReactNode
  disclosure?: TimelineRowDisclosure
  navigation?: TimelineRowNavigation
  /** Supplementary explanation for the elapsed time or other metadata. */
  tooltip?: string
  'data-process-toggle'?: 'root'
}

/**
 * Shared action wrapper: locks the row action size, touch hit area, focus ring and
 * hover look. Any `button` / `a` child inherits the geometry, so `IconButton`,
 * `CopyButton` and slot-injected buttons share one visual tier inside the row
 * regardless of the size they would pick on their own.
 */
export interface TimelineRowActionProps {
  children: ReactNode
  className?: string
}

export function TimelineRowAction({ children, className }: TimelineRowActionProps): ReactNode {
  return <span className={joinClass('helmx-timeline-row-action', className)}>{children}</span>
}

export function TimelineRow({
  title, icon, spinning, error, summary, badges, secondary, status, statusLight, stacked, trailing, actions,
  disclosure, navigation, tooltip, 'data-process-toggle': processToggle,
}: TimelineRowProps): ReactNode {
  const baseId = useId()
  const titleId = `${baseId}-title`
  const summaryId = `${baseId}-summary`
  const statusId = `${baseId}-status`
  const lightId = `${baseId}-light`
  const trailingId = `${baseId}-trailing`
  // 可访问名称引用真实节点（含 Badge / StatusLight 自身的 aria-label 与耗时），调用方无需重复拼字符串。
  const labelledBy = [
    titleId,
    summary ? summaryId : undefined,
    status != null ? statusId : undefined,
    statusLight != null ? lightId : undefined,
    trailing != null ? trailingId : undefined,
  ].filter(Boolean).join(' ')
  const split = disclosure !== undefined && navigation !== undefined
  const primaryAction = navigation?.onClick ?? disclosure?.onToggle
  const handleRowSurfaceClick = (event: MouseEvent<HTMLDivElement>): void => {
    if (primaryAction === undefined) return
    if (!shouldTriggerSurfaceClick(event)) return
    primaryAction()
  }
  const chevron = disclosure !== undefined ? (
    <HelmxIcon name={disclosure.open ? 'chevron-down' : 'chevron-right'} size={11} className="helmx-timeline-row-chevron" />
  ) : null
  const leading = (
    <span className="helmx-timeline-row-leading">
      {chevron}
      {icon !== undefined ? (
        <span className="helmx-timeline-row-icon">
          <HelmxIcon name={icon} size={12} className={spinning ? 'spin-slow' : undefined} />
        </span>
      ) : null}
    </span>
  )
  const content = (
    <>
      <span className="helmx-timeline-row-title" id={titleId}>{title}</span>
      {badges != null ? <span className="helmx-timeline-row-badges">{badges}</span> : null}
      {secondary != null ? <span className="helmx-timeline-row-secondary">{secondary}</span> : null}
      {summary ? <span className="helmx-timeline-row-summary" id={summaryId} title={summary}>{summary}</span> : null}
    </>
  )
  const result = status != null || trailing != null ? (
    <span className="helmx-timeline-row-result">
      {trailing != null ? <span className="helmx-timeline-row-trailing tabular-nums" id={trailingId}>{trailing}</span> : null}
      {status != null ? <span className="helmx-timeline-row-status" id={statusId}>{status}</span> : null}
    </span>
  ) : null
  const link = navigation !== undefined ? (
    <HelmxIcon name="external-link" size={11} className="helmx-timeline-row-link" />
  ) : null
  // 可访问名称 = 标题 + 摘要 + 状态 + 耗时（真实节点）；展开语义交给 aria-expanded。
  // 两个兄弟按钮各自说明自己的动作：disclosure 用 disclosure.label，导航 body 用 navigation.label
  // （external-link 只暗示"跳转"，悬停提示说明"去哪"）。aria-describedby 留给调用方的 Tooltip。
  const hoverTitle = navigation !== undefined ? navigation.label : disclosure?.label
  const main =
    navigation !== undefined || disclosure !== undefined ? (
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
        {split ? null : leading}
        <span className="helmx-timeline-row-content">{content}</span>
        {result}
        {link}
      </button>
    ) : (
      <div className="helmx-timeline-row-body" aria-labelledby={labelledBy} role="group">
        {leading}
        <span className="helmx-timeline-row-content">{content}</span>
        {result}
      </div>
    )

  // 公共 wrapper 是容器查询边界：行自身不能做自己的容器（容器不是自己的后代），
  // 所以由组件统一输出 wrapper，让所有入口（宿主、插件、Portal 抽屉、嵌套步骤组）
  // 都按自身可用宽度触发窄栏双层布局，而不依赖宿主恰好提供 container-type 祖先。
  return (
    <div className="helmx-timeline-row-container">
      <div
        className="helmx-timeline-row"
        data-error={error ? '' : undefined}
        data-split={split ? '' : undefined}
        data-stacked={stacked ? '' : undefined}
        onClick={primaryAction !== undefined ? handleRowSurfaceClick : undefined}
      >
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
        {actions != null ? (
          <div
            className="helmx-timeline-row-actions"
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => event.stopPropagation()}
          >
            {actions}
          </div>
        ) : null}
        {statusLight != null ? (
          <span className="helmx-timeline-row-light" id={lightId}>
            {statusLight}
          </span>
        ) : null}
      </div>
    </div>
  )
}
