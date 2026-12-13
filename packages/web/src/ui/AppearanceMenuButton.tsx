import { useRef, useState, type ReactNode, type RefObject } from 'react'
import {
  HelmxIcon,
  IconButton,
  PopoverAnchor,
  PopoverContent,
  PopoverPortal,
  PopoverRoot,
  PopoverTrigger,
  Tooltip,
} from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { AppearancePreferencesPanel } from './AppearancePreferencesPanel.js'
import { useAppearancePreferences } from './appearance-preferences.js'

export interface AppearanceMenuButtonProps {
  className?: string
  iconSize?: number
  tooltipSide?: 'top' | 'right' | 'bottom' | 'left'
  menuSide?: 'top' | 'right' | 'bottom' | 'left'
  menuAlign?: 'start' | 'center' | 'end'
  sideOffset?: number
  collisionPadding?: number
  portalled?: boolean
  portalContainer?: HTMLElement | null
  popoverClassName?: string
  open?: boolean
  onOpenChange?: (open: boolean) => void
  anchorRef?: RefObject<HTMLElement | null>
  returnFocusRef?: RefObject<HTMLElement | null>
  hideTrigger?: boolean
  onCloseAutoFocus?: (event: Event) => void
}

const INTERACTIVE_OUTSIDE_SELECTOR =
  'button, a, input, select, textarea, [tabindex]:not([tabindex="-1"]), [role="menuitem"], [role="option"]'

/**
 * Compact preferences trigger (or controlled/anchored popover host) backed by Radix Popover:
 * opens the unified Preferences panel (theme, density, reading text size,
 * interface language, and background notifications) with viewport collision bounds
 * and reliable focus return.
 */
export function AppearanceMenuButton({
  className = 'sidebar-appearance-toggle',
  iconSize = 16,
  tooltipSide = 'right',
  menuSide = 'right',
  menuAlign = 'end',
  sideOffset = 6,
  collisionPadding = 8,
  portalled = true,
  portalContainer,
  popoverClassName,
  open: openProp,
  onOpenChange: onOpenChangeProp,
  anchorRef,
  returnFocusRef,
  hideTrigger = false,
  onCloseAutoFocus,
}: AppearanceMenuButtonProps): ReactNode {
  const { t } = useWebLocale()
  const { preferences } = useAppearancePreferences()
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const outsideInteractiveClickRef = useRef(false)

  const open = openProp ?? uncontrolledOpen
  const handleOpenChange = (next: boolean): void => {
    if (next) {
      outsideInteractiveClickRef.current = false
    }
    if (openProp === undefined) {
      setUncontrolledOpen(next)
    }
    onOpenChangeProp?.(next)
  }

  const triggerLabel = t('ui.appearance.label')
  const densityText =
    preferences.density === 'comfortable'
      ? t('ui.appearance.density.comfortable')
      : preferences.density === 'compact'
        ? t('ui.appearance.density.compact')
        : t('ui.appearance.density.standard')
  const fontSizeText =
    preferences.fontSize === 'sm'
      ? t('ui.appearance.fontSize.sm')
      : preferences.fontSize === 'lg'
        ? t('ui.appearance.fontSize.lg')
        : t('ui.appearance.fontSize.md')
  const summary = t('ui.appearance.summary', {
    density: densityText,
    fontSize: fontSizeText,
  })
  const tooltipText = `${triggerLabel} (${summary})`

  const popoverContent = (
    <PopoverContent
      portalled={false}
      side={menuSide}
      align={menuAlign}
      sideOffset={sideOffset}
      collisionPadding={collisionPadding}
      avoidCollisions
      sticky="partial"
      data-swipe-ignore="true"
      className={
        popoverClassName
          ? `appearance-preferences-popover ${popoverClassName}`
          : 'appearance-preferences-popover'
      }
      onPointerDownOutside={(event) => {
        const target = event.target
        outsideInteractiveClickRef.current =
          target instanceof Element && target.closest(INTERACTIVE_OUTSIDE_SELECTOR) !== null
      }}
      onCloseAutoFocus={(event) => {
        onCloseAutoFocus?.(event)
        if (event.defaultPrevented) return
        if (outsideInteractiveClickRef.current) {
          outsideInteractiveClickRef.current = false
          return
        }
        event.preventDefault()
        const focusTarget = returnFocusRef?.current ?? anchorRef?.current ?? triggerRef.current
        focusTarget?.focus({ preventScroll: true })
      }}
    >
      <AppearancePreferencesPanel />
    </PopoverContent>
  )

  return (
    <PopoverRoot open={open} onOpenChange={handleOpenChange}>
      {anchorRef !== undefined ? <PopoverAnchor virtualRef={anchorRef} /> : null}
      {!hideTrigger ? (
        <Tooltip content={tooltipText} side={tooltipSide}>
          <PopoverTrigger asChild>
            <IconButton
              ref={triggerRef}
              variant="ghost"
              size="sm"
              className={className}
              icon={<HelmxIcon name="sliders" size={iconSize} />}
              aria-label={triggerLabel}
              aria-expanded={open}
            />
          </PopoverTrigger>
        </Tooltip>
      ) : null}
      {portalled ? (
        <PopoverPortal container={portalContainer ?? undefined}>{popoverContent}</PopoverPortal>
      ) : (
        popoverContent
      )}
    </PopoverRoot>
  )
}
