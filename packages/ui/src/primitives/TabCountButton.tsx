/** Browser / Obsidian-style compact `<TabCountButton>` primitive (`@helmx/ui`). */
import * as React from 'react'
import { joinClass } from '../join-class.js'
import { uiCopy } from '../ui-copy.js'
import { useUiTranslator } from '../ui-locale-context.js'
import { StatusLight } from './StatusLight.js'
import type { StatusLightTone } from './status-light-model.js'

export interface TabCountButtonProps extends Omit<React.ComponentPropsWithoutRef<'button'>, 'children'> {
  count: number
  statusTone?: StatusLightTone
  statusLabel?: string
  active?: boolean
  label?: string
  ariaLabel?: string
}

const formatTabCount = (count: number): { text: string; overflow: boolean } =>
  !Number.isFinite(count) || count <= 0
    ? { text: '0', overflow: false }
    : Math.floor(count) > 99
      ? { text: '99+', overflow: true }
      : { text: String(Math.floor(count)), overflow: false }

const nonBlank = (v: string | undefined): string | undefined => v?.trim() || undefined

export const TabCountButton = React.forwardRef<HTMLButtonElement, TabCountButtonProps>(function TabCountButton(
  { count, statusTone, statusLabel, active, label, ariaLabel: camelAriaLabel, title, type = 'button', 'aria-label': ariaLabel, 'aria-pressed': ariaPressed, className, ...rest },
  ref,
) {
  const t = useUiTranslator()
  const { text, overflow } = formatTabCount(count)
  const resolvedLabel = nonBlank(label)
  const fallbackName = `${t(uiCopy.openTabs)} (${text})`

  return (
    <button
      ref={ref}
      type={type}
      className={joinClass('helmx-tab-count-btn', active === true ? 'is-active' : undefined, className)}
      data-count={text}
      data-overflow={overflow ? 'true' : undefined}
      aria-label={nonBlank(ariaLabel) ?? nonBlank(camelAriaLabel) ?? resolvedLabel ?? fallbackName}
      aria-pressed={ariaPressed ?? active}
      title={title ?? resolvedLabel ?? fallbackName}
      {...rest}
    >
      <span className={joinClass('helmx-tab-count-frame', overflow ? 'is-overflow' : undefined)} aria-hidden="true">
        {text}
      </span>
      {statusTone !== undefined && (
        <StatusLight tone={statusTone} size="sm" decorative title={statusLabel} className="helmx-tab-count-status" />
      )}
    </button>
  )
})
