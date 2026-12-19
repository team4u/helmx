import { useId, useRef, type ReactNode } from 'react'
import { hasRenderable } from '../has-renderable.js'
import { HelmxIcon } from '../icons.js'
import { joinClass } from '../join-class.js'
import { shouldTriggerSurfaceClick } from './primitive-helpers.js'
import type { TimelineRowDisclosure } from './TimelineRow.js'
import { useDisclosureReveal } from './use-disclosure-reveal.js'

export type ExecutionCardTone = 'default' | 'warn' | 'error'

export interface ExecutionCardProps {
  tone?: ExecutionCardTone
  containerHeader?: boolean
  nested?: boolean
  disclosure?: TimelineRowDisclosure
  navigation?: { label: string; onClick: () => void }
  status: ReactNode
  title: string
  idTag?: string
  badges?: ReactNode
  timing?: ReactNode
  actions?: ReactNode
  meta?: ReactNode
  live?: ReactNode
  liveError?: boolean
  children?: ReactNode
  className?: string
}

export function ExecutionCard({
  tone = 'default', containerHeader = false, nested = false, disclosure, navigation, status, title,
  idTag, badges, timing, actions, meta, live, liveError = false, children, className,
}: ExecutionCardProps): ReactNode {
  const headerRef = useRef<HTMLDivElement>(null)
  const baseId = useId()
  const titleId = `${baseId}-title`
  const statusId = `${baseId}-status`
  const timingId = `${baseId}-timing`

  const hasTiming = hasRenderable(timing)
  const hasMeta = hasRenderable(meta)
  const hasLive = hasRenderable(live)
  const hasChildren = hasRenderable(children)
  const handleDisclosureToggle = useDisclosureReveal(headerRef, disclosure)
  const split = disclosure !== undefined && navigation !== undefined
  const primaryAction = navigation?.onClick ?? (disclosure !== undefined ? handleDisclosureToggle : undefined)
  const labelledBy = [titleId, statusId, hasTiming ? timingId : undefined].filter(Boolean).join(' ')
  const chevron = disclosure ? <HelmxIcon name={disclosure.open ? 'chevron-down' : 'chevron-right'} size={12} className="helmx-exec-card-chevron" /> : null

  const headerCore = (
    <>
      {!split ? chevron : null}
      <span className="helmx-exec-card-title" id={titleId} title={title}>{title}</span>
      {idTag ? <span className="helmx-exec-card-id-inline mono tabular-nums" title={idTag}>{idTag}</span> : null}
      {hasRenderable(badges) ? <span className="helmx-exec-card-badges">{badges}</span> : null}
      {(hasTiming || navigation !== undefined) ? (
        <span className="helmx-exec-card-trail">
          {hasTiming ? <span className="helmx-exec-card-timing-inline tabular-nums" id={timingId}>{timing}</span> : null}
          {navigation !== undefined ? <HelmxIcon name="external-link" size={11} className="helmx-exec-card-link" /> : null}
        </span>
      ) : null}
    </>
  )

  const showMetaShell = hasMeta || Boolean(idTag) || hasTiming

  return (
    <article
      className={joinClass('helmx-exec-card', containerHeader ? 'helmx-exec-card-container' : undefined, nested ? 'helmx-exec-card-nested' : undefined, className)}
      data-tone={tone !== 'default' ? tone : undefined}
      data-open={disclosure !== undefined ? (disclosure.open ? 'true' : 'false') : undefined}
    >
      <div
        ref={headerRef}
        className="helmx-exec-card-header"
        onClick={primaryAction !== undefined ? (e) => { if (shouldTriggerSurfaceClick(e)) primaryAction() } : undefined}
      >
        {split ? (
          <button
            type="button"
            className="helmx-exec-card-disclosure"
            aria-expanded={disclosure.open}
            aria-controls={disclosure.controls}
            aria-label={disclosure.label}
            title={disclosure.label}
            onClick={handleDisclosureToggle}
          >
            {chevron}
          </button>
        ) : null}
        {navigation !== undefined || disclosure !== undefined ? (
          <button
            type="button"
            className="helmx-exec-card-main"
            aria-labelledby={labelledBy}
            aria-label={navigation !== undefined ? `${title} — ${navigation.label}` : undefined}
            title={navigation !== undefined ? navigation.label : disclosure?.label}
            aria-expanded={split ? undefined : disclosure?.open}
            aria-controls={split ? undefined : disclosure?.controls}
            onClick={primaryAction}
          >
            {headerCore}
          </button>
        ) : (
          <div className="helmx-exec-card-main" aria-labelledby={labelledBy} role="group">{headerCore}</div>
        )}
        {hasRenderable(actions) ? <div className="helmx-exec-card-actions" onClick={(e) => e.stopPropagation()}>{actions}</div> : null}
        <span className="helmx-exec-card-status" id={statusId}>{status}</span>
      </div>
      {(showMetaShell || hasLive || hasChildren) ? (
        <div className={joinClass('helmx-exec-card-body', !hasMeta && !hasLive && !hasChildren ? 'helmx-exec-card-body-narrow-only' : undefined)}>
          {showMetaShell ? (
            <div className={joinClass('helmx-exec-card-meta', !hasMeta ? 'helmx-exec-card-meta-narrow-only' : undefined)}>
              {(hasMeta || Boolean(idTag)) ? (
                <div className="helmx-exec-card-meta-items">
                  {idTag ? <span className="helmx-exec-card-id-mobile mono tabular-nums" title={idTag}>{idTag}</span> : null}
                  {meta}
                </div>
              ) : null}
              {hasTiming ? <span className="helmx-exec-card-timing-mobile tabular-nums">{timing}</span> : null}
            </div>
          ) : null}
          {hasLive ? <div className={joinClass('helmx-exec-card-live', liveError ? 'helmx-exec-card-live-error' : undefined)}>{live}</div> : null}
          {hasChildren ? <div className="helmx-exec-card-children">{children}</div> : null}
        </div>
      ) : null}
    </article>
  )
}
