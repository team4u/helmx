import React from 'react'
import type { PluginDoctorReport } from '@helmx/protocol/browser'
import { HelmxIcon, Input, Stack } from '@helmx/ui'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { isImeComposing } from '../lib/ime.js'
import { buildDoctorCheckItems, detectPluginSourceKind, isInstallSourceSubmittable } from './plugin-package-model.js'

export interface PluginDoctorChecksProps {
  report: PluginDoctorReport
}

export function PluginDoctorChecks({ report }: PluginDoctorChecksProps): React.JSX.Element {
  return (
    <Stack direction="vertical" gap="sm" className="plugin-install-doctor" data-doctor-ok={report.ok}>
      {buildDoctorCheckItems(report).map((item) => (
        <div key={item.id} className={`plugin-doctor-check flex-row-md items-start${item.ok ? '' : ' is-failed'}`}>
          <span className="plugin-doctor-check-mark shrink-0">
            <HelmxIcon name={item.ok ? 'check' : 'x'} size={11} />
          </span>
          <span className="plugin-doctor-check-body flex-col">
            <span className="plugin-doctor-check-label text-sm">{item.label}</span>
            {!item.ok && <span className="plugin-doctor-check-error text-xs text-err mono selectable">{item.errorText}</span>}
          </span>
        </div>
      ))}
    </Stack>
  )
}

export interface PluginSourceInputProps {
  value: string
  onChange: (next: string) => void
  onSubmit: () => void
  disabled?: boolean
  placeholder: string
  ariaLabel?: string
  inputRef?: React.Ref<HTMLInputElement>
  t: WebMessageTranslator
}

export function PluginSourceInput({
  value,
  onChange,
  onSubmit,
  disabled = false,
  placeholder,
  ariaLabel,
  inputRef,
  t,
}: PluginSourceInputProps): React.JSX.Element {
  const trimmed = value.trim()
  const hint = detectPluginSourceKind(trimmed, t)
  const submittable = !disabled && trimmed !== '' && isInstallSourceSubmittable(trimmed)
  return (
    <>
      <Input
        ref={inputRef}
        mono
        type="text"
        placeholder={placeholder}
        aria-label={ariaLabel}
        value={value}
        invalid={trimmed !== '' && hint.kind === 'unknown'}
        spellCheck={false}
        autoComplete="off"
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !isImeComposing(e) && submittable) {
            e.preventDefault()
            onSubmit()
          }
        }}
      />
      {trimmed !== '' && (
        <span className={`plugin-source-hint${hint.kind === 'unknown' ? ' is-unknown' : ''}`} data-source-kind={hint.kind}>
          {hint.label}
        </span>
      )}
    </>
  )
}
