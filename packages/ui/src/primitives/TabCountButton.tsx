/**
 * Browser / Obsidian-style compact `<TabCountButton>` primitive (`@helmx/ui`).
 *
 * Designed for `sm (28px)` parity inside `.pane-topbar` action clusters:
 * - Quiet Surface rounded-square outlined frame (`1.5px solid currentColor`,
 *   `tabular-nums`, displays `0..99` or `99+`) visually distinct from solid
 *   `<Badge>` pills so it never collides with `[Workbench 2]` indicators;
 * - Optional top-right `<StatusLight>` dot (`statusTone`) surfacing background
 *   or blocked tab activity at a glance;
 * - `React.forwardRef` for clean composition inside Radix `asChild` triggers;
 * - SSR `renderToString` safe and Fast Refresh compliant.
 */
import * as React from 'react'
import { joinClass } from '../join-class.js'
import { useUiTranslator } from '../ui-locale-context.js'
import { uiCopy } from '../ui-copy.js'
import { StatusLight } from './StatusLight.js'
import type { StatusLightTone } from './status-light-model.js'

export interface TabCountButtonProps
  extends Omit<React.ComponentPropsWithoutRef<'button'>, 'children'> {
  /** Number of open tabs; values above 99 render as `99+`. */
  count: number
  /** Optional status indicator dot pinned to the top-right corner. */
  statusTone?: StatusLightTone
  /** Optional tooltip for the corner status indicator dot. */
  statusLabel?: string
  /** Toggle/active state (wires `aria-pressed` unless overridden and attaches `.is-active`). */
  active?: boolean
  /** Accessible name used as `aria-label` (and default `title` when omitted). */
  label?: string
  /** Optional camelCase alias for `aria-label` (mirrors `SearchBoxProps.ariaLabel`). */
  ariaLabel?: string
}

function formatTabCount(count: number): { text: string; overflow: boolean } {
  if (!Number.isFinite(count) || count <= 0) {
    return { text: '0', overflow: false }
  }
  const normalized = Math.floor(count)
  if (normalized > 99) {
    return { text: '99+', overflow: true }
  }
  return { text: String(normalized), overflow: false }
}

function nonBlankString(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

export const TabCountButton = React.forwardRef<HTMLButtonElement, TabCountButtonProps>(
  function TabCountButton(
    {
      count,
      statusTone,
      statusLabel,
      active,
      label,
      ariaLabel: camelAriaLabel,
      title,
      type = 'button',
      'aria-label': ariaLabel,
      'aria-pressed': ariaPressed,
      className,
      ...rest
    },
    ref,
  ) {
    const t = useUiTranslator()
    const { text, overflow } = formatTabCount(count)
    const resolvedAriaLabel = nonBlankString(ariaLabel) ?? nonBlankString(camelAriaLabel)
    const resolvedLabel = nonBlankString(label)
    const fallbackName = `${t(uiCopy.openTabs)} (${text})`
    const accessibleName = resolvedAriaLabel ?? resolvedLabel ?? fallbackName

    return (
      <button
        ref={ref}
        type={type}
        className={joinClass(
          'helmx-tab-count-btn',
          active === true ? 'is-active' : undefined,
          className,
        )}
        data-count={text}
        data-overflow={overflow ? 'true' : undefined}
        aria-label={accessibleName}
        aria-pressed={ariaPressed ?? active}
        title={title ?? resolvedLabel ?? fallbackName}
        {...rest}
      >
        <span
          className={joinClass(
            'helmx-tab-count-frame',
            overflow ? 'is-overflow' : undefined,
          )}
          aria-hidden="true"
        >
          {text}
        </span>
        {statusTone !== undefined && (
          <StatusLight
            tone={statusTone}
            size="sm"
            decorative
            title={statusLabel}
            className="helmx-tab-count-status"
          />
        )}
      </button>
    )
  },
)
