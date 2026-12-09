/**
 * Shared workbench execution card primitive (`ExecutionCard`, SSR safe, Fast Refresh compliant).
 *
 * Unifies all agent, swarm worker, workflow run, and workflow child node cards onto one
 * 4-layer layout skeleton (Header / Meta / Live / Body), strict sibling-button accessibility
 * (disclosure + navigation never nest buttons), and desktop/mobile responsive ergonomics:
 * - Single-execution cards (subagent, swarm worker, workflow node) share the exact same
 *   compact white hairline surface;
 * - Container cards (multi-step workflow runs) add `containerHeader` for clear parent-child hierarchy;
 * - Narrow containers (`<= 420px`) keep the title uncramped by flowing `idTag` and `timing` into
 *   the Meta row; touch pointers (`pointer: coarse`) enlarge buttons to 32px real hit targets;
 * - Header right rhythm (`ExecutionCard.css`): `timing` → `navigation` ↗ → `actions` icons →
 *   rightmost `status` light are spaced edge-to-edge (`--exec-card-trailing-gap`), so `actions`
 *   must stay icon-only 12px buttons and every card's status light stays pinned on one vertical rail;
 * - Meta / live text lines start at the title's left edge (indented past the chevron when the card
 *   has one), so a card never shows two left edges; the model badge in Meta is plain metadata text.
 */
import { useId, type MouseEvent, type ReactNode } from 'react'
import { hasRenderable } from '../has-renderable.js'
import { HelmxIcon } from '../icons.js'
import { joinClass } from '../join-class.js'
import { shouldTriggerSurfaceClick } from './primitive-helpers.js'
import type { TimelineRowDisclosure } from './TimelineRow.js'

export type ExecutionCardTone = 'default' | 'warn' | 'error'

export interface ExecutionCardProps {
  /** Semantic border emphasis (`'default' | 'warn' | 'error'`). */
  tone?: ExecutionCardTone
  /** Renders a subtle tinted header strip with bottom divider (for container cards holding child items). */
  containerHeader?: boolean
  /** Indented compact styling when nested inside a parent ExecutionCard. */
  nested?: boolean
  /** Optional single left-edge collapse/expand control (identical contract to TimelineRowDisclosure). */
  disclosure?: TimelineRowDisclosure
  /** Optional primary click navigation target (e.g. open child conversation drawer). */
  navigation?: { label: string; onClick: () => void }
  /** Required right-aligned status indicator (typically `<StatusLight>`). */
  status: ReactNode
  /** Primary execution title. */
  title: string
  /** Optional compact identifier (e.g. `#42` or `executionId`); flows to Meta row on narrow panes. */
  idTag?: string
  /** Compact badges beside the title (progress `2/4`, Saved, access, archived, worktree icon). */
  badges?: ReactNode
  /** Elapsed / stopwatch indicator; sits on the right on desktop and flows to Meta row on narrow panes. */
  timing?: ReactNode
  /** Right-aligned non-destructive icon actions (`xs 22px` desktop / `32px` touch); never place Abort here. */
  actions?: ReactNode
  /** Second-line meta strip (`<ModelBadge>`, worktree summary, cache/retry/gate/stats). */
  meta?: ReactNode
  /** Third-line single-line live activity snippet or error summary. */
  live?: ReactNode
  /** Tints the live snippet in error semantic color. */
  liveError?: boolean
  /** Optional fourth-line collapsible body or nested children. */
  children?: ReactNode
  className?: string
}

export function ExecutionCard({
  tone = 'default',
  containerHeader = false,
  nested = false,
  disclosure,
  navigation,
  status,
  title,
  idTag,
  badges,
  timing,
  actions,
  meta,
  live,
  liveError = false,
  children,
  className,
}: ExecutionCardProps): ReactNode {
  const baseId = useId()
  const titleId = `${baseId}-title`
  const statusId = `${baseId}-status`
  const timingId = `${baseId}-timing`

  const hasBadges = hasRenderable(badges)
  const hasTiming = hasRenderable(timing)
  const hasActions = hasRenderable(actions)
  const hasMeta = hasRenderable(meta)
  const hasLive = hasRenderable(live)
  const hasChildren = hasRenderable(children)

  const split = disclosure !== undefined && navigation !== undefined
  const primaryAction = navigation?.onClick ?? disclosure?.onToggle
  const labelledBy = [titleId, statusId, hasTiming ? timingId : undefined].filter(Boolean).join(' ')

  const handleHeaderSurfaceClick = (event: MouseEvent<HTMLDivElement>): void => {
    if (primaryAction === undefined) return
    if (!shouldTriggerSurfaceClick(event)) return
    primaryAction()
  }

  const chevron =
    disclosure !== undefined ? (
      <HelmxIcon
        name={disclosure.open ? 'chevron-down' : 'chevron-right'}
        size={12}
        className="helmx-exec-card-chevron"
      />
    ) : null

  const hasTrail = hasTiming || navigation !== undefined
  const headerCore = (
    <>
      {!split ? chevron : null}
      <span className="helmx-exec-card-title" id={titleId} title={title}>
        {title}
      </span>
      {idTag ? (
        <span className="helmx-exec-card-id-inline mono tabular-nums" title={idTag}>
          {idTag}
        </span>
      ) : null}
      {hasBadges ? <span className="helmx-exec-card-badges">{badges}</span> : null}
      {hasTrail ? (
        <span className="helmx-exec-card-trail">
          {hasTiming ? (
            <span className="helmx-exec-card-timing-inline tabular-nums" id={timingId}>
              {timing}
            </span>
          ) : null}
          {navigation !== undefined ? (
            <HelmxIcon name="external-link" size={11} className="helmx-exec-card-link" />
          ) : null}
        </span>
      ) : null}
    </>
  )

  const mainTrigger =
    navigation !== undefined || disclosure !== undefined ? (
      <button
        type="button"
        className="helmx-exec-card-main"
        aria-labelledby={labelledBy}
        aria-label={navigation !== undefined ? `${title} — ${navigation.label}` : undefined}
        title={navigation !== undefined ? navigation.label : disclosure?.label}
        aria-expanded={split ? undefined : disclosure?.open}
        aria-controls={split ? undefined : disclosure?.controls}
        onClick={navigation?.onClick ?? disclosure?.onToggle}
      >
        {headerCore}
      </button>
    ) : (
      <div className="helmx-exec-card-main" aria-labelledby={labelledBy} role="group">
        {headerCore}
      </div>
    )

  const showMetaShell = hasMeta || Boolean(idTag) || hasTiming
  const hasBodySection = showMetaShell || hasLive || hasChildren

  return (
    <article
      className={joinClass(
        'helmx-exec-card',
        containerHeader ? 'helmx-exec-card-container' : undefined,
        nested ? 'helmx-exec-card-nested' : undefined,
        className,
      )}
      data-tone={tone !== 'default' ? tone : undefined}
      data-open={disclosure !== undefined ? (disclosure.open ? 'true' : 'false') : undefined}
    >
      <div
        className="helmx-exec-card-header"
        onClick={primaryAction !== undefined ? handleHeaderSurfaceClick : undefined}
      >
        {split ? (
          <button
            type="button"
            className="helmx-exec-card-disclosure"
            aria-expanded={disclosure.open}
            aria-controls={disclosure.controls}
            aria-label={disclosure.label}
            title={disclosure.label}
            onClick={disclosure.onToggle}
          >
            {chevron}
          </button>
        ) : null}

        {mainTrigger}

        {hasActions ? (
          <div
            className="helmx-exec-card-actions"
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => event.stopPropagation()}
          >
            {actions}
          </div>
        ) : null}

        <span className="helmx-exec-card-status" id={statusId}>
          {status}
        </span>
      </div>

      {hasBodySection ? (
        <div
          className={joinClass(
            'helmx-exec-card-body',
            !hasMeta && !hasLive && !hasChildren ? 'helmx-exec-card-body-narrow-only' : undefined,
          )}
        >
          {showMetaShell ? (
            <div
              className={joinClass(
                'helmx-exec-card-meta',
                !hasMeta ? 'helmx-exec-card-meta-narrow-only' : undefined,
              )}
            >
              {hasMeta || Boolean(idTag) ? (
                <div className="helmx-exec-card-meta-items">
                  {idTag ? (
                    <span className="helmx-exec-card-id-mobile mono tabular-nums" title={idTag}>
                      {idTag}
                    </span>
                  ) : null}
                  {meta}
                </div>
              ) : null}
              {hasTiming ? (
                <span className="helmx-exec-card-timing-mobile tabular-nums">{timing}</span>
              ) : null}
            </div>
          ) : null}

          {hasLive ? (
            <div className={joinClass('helmx-exec-card-live', liveError ? 'helmx-exec-card-live-error' : undefined)}>
              {live}
            </div>
          ) : null}

          {hasChildren ? <div className="helmx-exec-card-children">{children}</div> : null}
        </div>
      ) : null}
    </article>
  )
}
