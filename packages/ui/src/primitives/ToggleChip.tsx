/**
 * Shared ToggleChip and ToggleChipGroup primitives (SSR safe, Fast Refresh compliant):
 * - Minimal Quiet Surface toggle/selection chip buttons with 32/28/22px height parity;
 * - Selection is expressed purely via accent highlight (border / background / color / font-weight),
 *   never rendering redundant checkmarks or plus icons;
 * - Semantic leading `icon` (e.g. `folder`, `message-square`, macro icon) is preserved unchanged
 *   in both unselected and selected states;
 * - WAI-ARIA role-aware state binding: defaults to `aria-pressed={selected}`; when the caller
 *   supplies `role="checkbox" | "radio" | "switch"`, automatically binds `aria-checked={selected}`
 *   instead of `aria-pressed` so attributes never conflict.
 */
import * as React from 'react'
import { HelmxIcon, type HelmxIconName } from '../icons.js'
import { joinClass } from '../join-class.js'

export type ToggleChipSize = 'xs' | 'sm' | 'md'
export type ToggleChipGroupGap = 'xs' | 'sm'

export interface ToggleChipProps extends React.ComponentPropsWithoutRef<'button'> {
  /** Selected / active highlight state (defaults to `false`; never renders a checkmark). */
  selected?: boolean
  /** Control height tier matching Quiet Surface scale (default `'sm'`: 28px / `'xs'`: 22px / `'md'`: 32px). */
  size?: ToggleChipSize
  /** Apply monospace typography (`--font-mono`) for keys, paths, IDs, or model identifiers. */
  mono?: boolean
  /** Optional leading semantic icon (`HelmxIconName` or custom `ReactNode`); preserved unchanged when selected. */
  icon?: HelmxIconName | React.ReactNode
}

export interface ToggleChipGroupProps extends React.ComponentPropsWithoutRef<'div'> {
  /** Spacing between chips (`'xs'`: 4px default / `'sm'`: 8px). */
  gap?: ToggleChipGroupGap
  /** Accessible group label (wired to `aria-label` when `aria-label` is omitted). */
  label?: string
}

const SIZE_CLASS: Record<ToggleChipSize, string> = {
  xs: 'helmx-toggle-chip--xs',
  sm: 'helmx-toggle-chip--sm',
  md: 'helmx-toggle-chip--md',
}

const ICON_PX: Record<ToggleChipSize, number> = {
  xs: 11,
  sm: 12,
  md: 13,
}

const GROUP_GAP_CLASS: Record<ToggleChipGroupGap, string> = {
  xs: 'helmx-toggle-chip-group--gap-xs',
  sm: 'helmx-toggle-chip-group--gap-sm',
}

function renderChipIcon(
  icon: HelmxIconName | React.ReactNode | undefined,
  size: ToggleChipSize,
): React.ReactNode {
  if (icon === undefined || icon === null || icon === false) return null
  if (typeof icon === 'string') {
    return <HelmxIcon name={icon} size={ICON_PX[size]} />
  }
  return icon
}

function renderChipChildren(children: React.ReactNode): React.ReactNode {
  if (children === undefined || children === null || typeof children === 'boolean') return null
  const items = React.Children.toArray(children)
  if (items.length === 0) return null
  const allPrimitiveText = items.every((item) => typeof item === 'string' || typeof item === 'number')
  if (allPrimitiveText) {
    if (!items.some((item) => String(item) !== '')) return null
    return <span className="helmx-toggle-chip-label">{children}</span>
  }
  return children
}

/** Toggleable/selectable Quiet Surface chip button expressing selection purely via accent highlight. */
export const ToggleChip = React.forwardRef<HTMLButtonElement, ToggleChipProps>(function ToggleChip(
  {
    selected = false,
    size = 'sm',
    mono = false,
    icon,
    type = 'button',
    role,
    'aria-checked': ariaChecked,
    'aria-pressed': ariaPressed,
    className,
    children,
    ...rest
  },
  ref,
) {
  const usesAriaChecked = role === 'checkbox' || role === 'radio' || role === 'switch'
  const resolvedAriaChecked = usesAriaChecked ? (ariaChecked ?? selected) : ariaChecked
  const resolvedAriaPressed = usesAriaChecked ? ariaPressed : (ariaPressed ?? selected)

  const resolvedClass = joinClass(
    'helmx-toggle-chip',
    SIZE_CLASS[size],
    mono ? 'helmx-toggle-chip--mono' : undefined,
    selected ? 'helmx-toggle-chip--selected' : undefined,
    className,
  )

  return (
    <button
      ref={ref}
      type={type}
      role={role}
      className={resolvedClass}
      data-selected={selected ? 'true' : undefined}
      {...rest}
      aria-checked={resolvedAriaChecked}
      aria-pressed={resolvedAriaPressed}
    >
      {renderChipIcon(icon, size)}
      {renderChipChildren(children)}
    </button>
  )
})

/** Wrapping flex group container for `ToggleChip` clusters (`role="group"` by default). */
export const ToggleChipGroup = React.forwardRef<HTMLDivElement, ToggleChipGroupProps>(
  function ToggleChipGroup(
    {
      gap = 'xs',
      label,
      role = 'group',
      'aria-label': ariaLabel,
      className,
      children,
      ...rest
    },
    ref,
  ) {
    return (
      <div
        ref={ref}
        role={role}
        aria-label={ariaLabel ?? label}
        className={joinClass('helmx-toggle-chip-group', GROUP_GAP_CLASS[gap], className)}
        {...rest}
      >
        {children}
      </div>
    )
  },
)
