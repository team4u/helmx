/**
 * Shared SplitButton primitive (SSR safe, Fast Refresh compliant):
 * - Composes a primary action button, a 1px hairline divider, and an attached
 *   Radix `<DropdownMenu>` trigger for secondary dispatch strategies (e.g.
 *   Conversation Composer Steer/Queue or Terminal SendBox Send/Insert).
 * - Aligns orthogonally with `Button` (`variant`: `'secondary' | 'primary' | 'contrast'`,
 *   `size`: `'sm' | 'md'`, `pill`, `pending`, `disabled`) and supports both
 *   labeled (`icon` + `label`) and refined icon-only (`label` omitted) layouts.
 * - Supports `preventFocusOnPress` + `onCloseAutoFocus` so adjacent inputs
 *   (such as mobile soft keyboards) never lose focus on tap.
 */
import * as React from 'react'
import { HelmxIcon } from '../icons.js'
import { joinClass } from '../join-class.js'
import {
  DropdownMenuContent,
  DropdownMenuRoot,
  DropdownMenuTrigger,
} from './DropdownMenu.js'

export type SplitButtonVariant = 'secondary' | 'primary' | 'contrast'
export type SplitButtonSize = 'sm' | 'md'

export interface SplitButtonProps {
  /** Visual surface variant (`'secondary'` default bordered, `'primary'` accent, `'contrast'` high-contrast `--fg` submit surface). */
  variant?: SplitButtonVariant
  /** Locked control height tier (`'md'` = 32px, `'sm'` = 28px). */
  size?: SplitButtonSize
  /** Render pill-shaped corners (`var(--radius-pill)`). */
  pill?: boolean
  /** Primary action leading icon (HelmxIcon name or custom ReactNode). */
  icon?: string | React.ReactNode
  /** Optional visible text label on the primary action button; omit for compact icon-only split buttons. */
  label?: React.ReactNode
  /** Accessible name (`aria-label`) for the primary action button. */
  mainLabel: string
  /** Optional tooltip (`title`) for the primary action button (defaults to `mainLabel`). */
  mainTitle?: string
  /** Accessible name (`aria-label`) for the dropdown menu trigger button. */
  triggerLabel: string
  /** Optional tooltip (`title`) for the dropdown menu trigger button (defaults to `triggerLabel`). */
  triggerTitle?: string
  /** Handler invoked when the primary action button is clicked. */
  onAction: () => void
  /** Disable both primary action and dropdown menu trigger. */
  disabled?: boolean
  /** Async in-flight state: disables interaction, sets `aria-busy`, and renders a spinning loader icon. */
  pending?: boolean
  /** Prevent pointer/mouse press from stealing focus from an adjacent text input (e.g. mobile soft keyboard). */
  preventFocusOnPress?: boolean
  /** Dropdown menu alignment relative to the trigger (default `'end'`). */
  menuAlign?: 'start' | 'center' | 'end'
  /** Dropdown menu placement side (default `'top'`). */
  menuSide?: 'top' | 'bottom'
  /** Dropdown menu offset in pixels (default `6`). */
  menuSideOffset?: number
  /** Optional class applied to `<DropdownMenuContent>`. */
  menuClassName?: string
  /** Optional `data-testid` applied to `<DropdownMenuContent>`. */
  menuTestId?: string
  /** Optional focus hand-off handler when the dropdown closes. */
  onCloseAutoFocus?: React.ComponentPropsWithoutRef<typeof DropdownMenuContent>['onCloseAutoFocus']
  /** Optional class applied to the outer split wrapper. */
  className?: string
  /** Optional class applied to the primary action button. */
  mainClassName?: string
  /** Optional class applied to the dropdown trigger button. */
  triggerClassName?: string
  /** Optional `data-testid` applied to the outer split wrapper. */
  testId?: string
  /** Optional `data-testid` applied to the primary action button. */
  mainTestId?: string
  /** Optional `data-testid` applied to the dropdown trigger button. */
  triggerTestId?: string
  /** Menu items rendered inside `<DropdownMenuContent>`. */
  children?: React.ReactNode
}

const VARIANT_CLASS: Record<SplitButtonVariant, string> = {
  secondary: 'helmx-split-btn--secondary',
  primary: 'helmx-split-btn--primary',
  contrast: 'helmx-split-btn--contrast',
}

const SIZE_CLASS: Record<SplitButtonSize, string> = {
  sm: 'helmx-split-btn--sm',
  md: 'helmx-split-btn--md',
}

const CHEVRON_PX: Record<SplitButtonSize, number> = {
  sm: 11,
  md: 12,
}

const preventEventDefault = (e: React.SyntheticEvent): void => {
  e.preventDefault()
}

function renderMainIcon(
  icon: string | React.ReactNode | undefined,
  pending: boolean,
): React.ReactNode {
  if (pending) {
    return <HelmxIcon name="loader" size={14} className="spin-slow" />
  }
  if (icon === undefined || icon === null || icon === false) return null
  if (typeof icon === 'string') {
    return <HelmxIcon name={icon} size={14} />
  }
  return icon
}

/** Primary action button with an attached Radix dropdown trigger for alternate dispatch modes. */
export const SplitButton = React.forwardRef<HTMLDivElement, SplitButtonProps>(function SplitButton(
  {
    variant = 'secondary',
    size = 'md',
    pill = false,
    icon,
    label,
    mainLabel,
    mainTitle,
    triggerLabel,
    triggerTitle,
    onAction,
    disabled = false,
    pending = false,
    preventFocusOnPress = false,
    menuAlign = 'end',
    menuSide = 'top',
    menuSideOffset = 6,
    menuClassName,
    menuTestId,
    onCloseAutoFocus,
    className,
    mainClassName,
    triggerClassName,
    testId,
    mainTestId,
    triggerTestId,
    children,
  },
  ref,
) {
  const effectiveDisabled = disabled || pending
  const isIconOnly = label === undefined || label === null || label === false || label === ''
  const rootClass = joinClass(
    'helmx-split-btn',
    VARIANT_CLASS[variant],
    SIZE_CLASS[size],
    pill ? 'helmx-split-btn--pill' : undefined,
    isIconOnly ? 'helmx-split-btn--icon-only' : undefined,
    className,
  )

  return (
    <DropdownMenuRoot>
      <div
        ref={ref}
        className={rootClass}
        data-disabled={effectiveDisabled ? '' : undefined}
        data-testid={testId}
      >
        <button
          type="button"
          className={joinClass('helmx-split-btn-main', mainClassName)}
          disabled={effectiveDisabled}
          aria-busy={pending ? true : undefined}
          aria-label={mainLabel}
          title={mainTitle ?? mainLabel}
          data-testid={mainTestId}
          onPointerDown={preventFocusOnPress ? preventEventDefault : undefined}
          onMouseDown={preventFocusOnPress ? preventEventDefault : undefined}
          onClick={onAction}
        >
          {renderMainIcon(icon, pending)}
          {!isIconOnly ? label : null}
        </button>
        <div className="helmx-split-btn-divider" aria-hidden="true" />
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            className={joinClass('helmx-split-btn-trigger', triggerClassName)}
            disabled={effectiveDisabled}
            aria-label={triggerLabel}
            title={triggerTitle ?? triggerLabel}
            data-testid={triggerTestId}
            onMouseDown={preventFocusOnPress ? preventEventDefault : undefined}
          >
            <HelmxIcon name="chevron-down" size={CHEVRON_PX[size]} />
          </button>
        </DropdownMenuTrigger>
      </div>
      <DropdownMenuContent
        portalled
        align={menuAlign}
        side={menuSide}
        sideOffset={menuSideOffset}
        className={joinClass('helmx-split-btn-menu', menuClassName)}
        data-testid={menuTestId}
        onCloseAutoFocus={onCloseAutoFocus}
      >
        {children}
      </DropdownMenuContent>
    </DropdownMenuRoot>
  )
})
