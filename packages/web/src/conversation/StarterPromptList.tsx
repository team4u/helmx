/**
 * Shared prompt-template quick-chip strip rendered in the standby hero
 * (below the heading, above the profile/environment bar) and empty timelines.
 * Exports only the component and TS types (Fast Refresh compliant).
 */
import type * as React from 'react'
import type { ProfileStarterPrompt } from '@helmx/protocol/browser'
import { HelmxIcon } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import {
  presetOfTemplate,
  templateActionIcon,
  type PromptTemplateModelPreset,
} from './prompt-templates-model.js'
import { parsePromptTemplate } from './template-slots-model.js'

export interface StarterPromptListProps {
  starters: ReadonlyArray<ProfileStarterPrompt>
  disabled?: boolean
  className?: string
  onSelect: (
    prompt: string,
    preset?: PromptTemplateModelPreset,
    options?: { autoSend?: boolean },
  ) => void
}

export function StarterPromptList({
  starters,
  disabled = false,
  className,
  onSelect,
}: StarterPromptListProps): React.JSX.Element {
  const { t } = useWebLocale()
  const rootClassName = className !== undefined && className !== ''
    ? `timeline-starters ${className}`
    : 'timeline-starters'

  return (
    <div className={rootClassName}>
      {starters.map((starter, index) => {
        const parsed = parsePromptTemplate(starter.prompt)
        const isAutoSend = !parsed.hasSlots && starter.autoSend === true
        const title = parsed.hasSlots
          ? `${t('composer.starter.slotsCount', { count: parsed.slots.length })} · ${starter.prompt}`
          : starter.prompt
        return (
          <button
            key={`starter-${index}-${starter.label}`}
            type="button"
            className={`timeline-starter-btn${parsed.hasSlots ? ' timeline-starter-btn-template' : ''}`}
            title={title}
            disabled={disabled}
            data-template-slots={parsed.hasSlots ? parsed.slots.length : undefined}
            data-template-auto-send={isAutoSend ? 'true' : undefined}
            onClick={() =>
              onSelect(
                starter.prompt,
                presetOfTemplate(starter),
                isAutoSend ? { autoSend: true } : undefined,
              )
            }
          >
            <HelmxIcon
              name={templateActionIcon(parsed.hasSlots, starter.autoSend)}
              size={13}
              className="timeline-starter-icon"
            />
            <span className="timeline-starter-label">{starter.label}</span>
          </button>
        )
      })}
    </div>
  )
}
