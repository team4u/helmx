import { useRef, useState, type ReactNode } from 'react'
import {
  HelmxIcon,
  IconButton,
  PopoverContent,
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
  portalled?: boolean
}

/**
 * Compact icon-only appearance preferences trigger backed by Radix Popover:
 * offers theme, workspace density (Comfortable / Standard / Compact), and
 * reading font size (Small / Default / Large) right alongside LocaleMenuButton.
 */
export function AppearanceMenuButton({
  className = 'sidebar-appearance-toggle',
  iconSize = 16,
  tooltipSide = 'right',
  menuSide = 'right',
  menuAlign = 'end',
  portalled = true,
}: AppearanceMenuButtonProps): ReactNode {
  const { t } = useWebLocale()
  const { preferences } = useAppearancePreferences()
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement | null>(null)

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

  return (
    <PopoverRoot open={open} onOpenChange={setOpen}>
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
      <PopoverContent
        portalled={portalled}
        side={menuSide}
        align={menuAlign}
        sideOffset={6}
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          triggerRef.current?.focus({ preventScroll: true })
        }}
      >
        <AppearancePreferencesPanel />
      </PopoverContent>
    </PopoverRoot>
  )
}
