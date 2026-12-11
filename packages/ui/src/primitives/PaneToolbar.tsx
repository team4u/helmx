/**
 * Shared PaneToolbar primitive (SSR safe, Fast Refresh compliant, pure CSS @container):
 * - Unified compact secondary / reader / modal / workbench toolbar over `@container (max-width: 680px)`.
 * - Priority slots:
 *   - `start` (P0): mode switches (`SegmentedControl`), outline trigger, file pickers (`flex-shrink: 0`).
 *   - `actions` (P1): action buttons & `PluginSlot` (`margin-left: auto; flex-shrink: 0`); buttons with
 *     `.pane-action-label` (or `<CopyButton responsiveLabel />`) auto-collapse to `28×28` icons at `<= 680px`.
 *   - `meta` (P2/P3): path (`.helmx-pane-toolbar-title`), size/status badges & read-only stats; drops
 *     cleanly onto Row 2 at `<= 680px` when `start` is also present, or stays on Row 1 left when `start`
 *     is absent. Omitting `meta` renders zero Row 2 markup.
 * - Integrates zero-chrome inside `<ModalDialog toolbar={<PaneToolbar ... />} />` without double borders.
 */
import * as React from 'react'
import { hasRenderable } from '../has-renderable.js'
import { joinClass } from '../join-class.js'

export type PaneToolbarSurface = 'subtle' | 'elevated' | 'transparent'
export type PaneToolbarBorder = 'bottom' | 'all' | 'none'
export type PaneToolbarDensity = 'default' | 'compact'

export interface PaneToolbarProps extends Omit<React.ComponentPropsWithoutRef<'div'>, 'children'> {
  /** P0 primary controls (mode switch, outline popover, file pickers); protected from flex crushing. */
  start?: React.ReactNode
  /** P2/P3 secondary context (truncated path, badges, line count); drops to Row 2 on compact when `start` is present. */
  meta?: React.ReactNode
  /** P1 action buttons & plugin slots; pinned right and auto-collapsed via `.pane-action-label` at `<= 680px`. */
  actions?: React.ReactNode
  /** Background surface tone (default `'subtle'`). */
  surface?: PaneToolbarSurface
  /** Border treatment (default `'bottom'`). */
  border?: PaneToolbarBorder
  /** Vertical density tier (`'default'` 36px / `'compact'` 34px min-height). */
  density?: PaneToolbarDensity
  /** Accessible toolbar name shorthand (alias for `aria-label`; explicit `aria-label` takes precedence). */
  label?: string
}

const SURFACE_CLASS: Record<PaneToolbarSurface, string> = {
  subtle: 'helmx-pane-toolbar--surface-subtle',
  elevated: 'helmx-pane-toolbar--surface-elevated',
  transparent: 'helmx-pane-toolbar--surface-transparent',
}

const BORDER_CLASS: Record<PaneToolbarBorder, string> = {
  bottom: 'helmx-pane-toolbar--border-bottom',
  all: 'helmx-pane-toolbar--border-all',
  none: 'helmx-pane-toolbar--border-none',
}

const DENSITY_CLASS: Record<PaneToolbarDensity, string> = {
  default: 'helmx-pane-toolbar--density-default',
  compact: 'helmx-pane-toolbar--density-compact',
}

/** Multi-device compact toolbar with pure CSS `@container (max-width: 680px)` responsive degradation. */
export const PaneToolbar = React.forwardRef<HTMLDivElement, PaneToolbarProps>(function PaneToolbar(
  {
    start,
    meta,
    actions,
    surface = 'subtle',
    border = 'bottom',
    density = 'default',
    label,
    role = 'toolbar',
    'aria-label': ariaLabel,
    className,
    ...rest
  },
  ref,
) {
  const hasStart = hasRenderable(start)
  const hasMeta = hasRenderable(meta)
  const hasActions = hasRenderable(actions)

  return (
    <div
      ref={ref}
      role={role}
      aria-label={ariaLabel ?? label}
      data-surface={surface}
      data-border={border}
      data-density={density}
      data-has-start={hasStart ? 'true' : undefined}
      data-has-meta={hasMeta ? 'true' : undefined}
      data-has-actions={hasActions ? 'true' : undefined}
      className={joinClass(
        'helmx-pane-toolbar',
        SURFACE_CLASS[surface],
        BORDER_CLASS[border],
        DENSITY_CLASS[density],
        className,
      )}
      {...rest}
    >
      <div className="helmx-pane-toolbar-inner">
        {hasStart ? <div className="helmx-pane-toolbar-start">{start}</div> : null}
        {hasMeta ? <div className="helmx-pane-toolbar-meta">{meta}</div> : null}
        {hasActions ? <div className="helmx-pane-toolbar-actions">{actions}</div> : null}
      </div>
    </div>
  )
})
