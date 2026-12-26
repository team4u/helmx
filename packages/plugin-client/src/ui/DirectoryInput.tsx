/**
 * Shared working directory / file form control (`DirectoryInput`).
 * Exports only the component and its props type (Fast Refresh compliant).
 */
import { useContext, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import type { HelmxLocale } from '@helmx/protocol/browser'
import { Button, Input } from '@helmx/ui'
import { PluginClientHostContext, type PluginClientNodesPort } from '../host-port.js'
import { usePluginLocale } from '../i18n.js'
import { useResolvedCopy } from '../internal/hooks.js'
import { DirectoryPicker } from './DirectoryPickerModal.js'
import {
  DIRECTORY_PICKER_COPY, resolveBrowseNodeTarget, resolveBrowseNodeTooltip,
  type DirectoryPickerCopy, type DirectoryPickerMode,
} from './directory-picker-model.js'
import { useOptionalHostNodes } from './use-optional-host-slice.js'

export interface DirectoryInputProps {
  value: string
  onChange: (next: string) => void
  nodeId?: string
  mode?: DirectoryPickerMode
  id?: string
  name?: string
  ariaLabel?: string
  placeholder?: string
  size?: 'sm' | 'md'
  invalid?: boolean
  disabled?: boolean
  readOnly?: boolean
  inline?: boolean
  resetKey?: string | number
  className?: string
  inputClassName?: string
  browseDisabledReason?: string
  browseLabel?: string
  browseAriaLabel?: string
  locale?: HelmxLocale
  copy?: Partial<DirectoryPickerCopy>
  listDirs?: PluginClientNodesPort['listNodeDirs']
  onKeyDown?: (event: ReactKeyboardEvent<HTMLInputElement>) => void
}

export function DirectoryInput({
  value, onChange, nodeId = 'local', mode = 'directory', id, name, ariaLabel, placeholder,
  size = 'md', invalid, disabled = false, readOnly = false, inline = false, resetKey,
  className, inputClassName, browseDisabledReason, browseLabel, browseAriaLabel, locale: localeProp,
  copy: copyOverride, listDirs: listDirsProp, onKeyDown,
}: DirectoryInputProps) {
  const hostLocale = usePluginLocale()
  const hostPort = useContext(PluginClientHostContext)
  const nodes = useOptionalHostNodes()
  const [pickerOpen, setPickerOpen] = useState(false)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const shouldFocusInputOnCloseRef = useRef(false)

  const copy = useResolvedCopy(DIRECTORY_PICKER_COPY, localeProp ?? hostLocale, copyOverride)
  const effectiveListDirs = listDirsProp ?? hostPort?.listNodeDirs
  const browseTarget = resolveBrowseNodeTarget(nodeId, nodes, { hasListDirs: effectiveListDirs !== undefined })
  const browseAria = browseAriaLabel ?? (mode === 'file' ? copy.browseFileAria : copy.browseAria)
  const canBrowseNow = !disabled && !readOnly && browseDisabledReason === undefined && browseTarget.canBrowse
  const browseTitle = browseDisabledReason ?? resolveBrowseNodeTooltip(browseTarget, copy, browseAria)

  useEffect(() => { if (!canBrowseNow) setPickerOpen(false) }, [canBrowseNow])
  useEffect(() => { setPickerOpen(false) }, [resetKey])
  useEffect(() => {
    if (pickerOpen) shouldFocusInputOnCloseRef.current = false
    else if (shouldFocusInputOnCloseRef.current) {
      shouldFocusInputOnCloseRef.current = false
      inputRef.current?.focus({ preventScroll: true })
    }
  }, [pickerOpen])

  return (
    <div className={className ? `cwd-picker-row ${className}` : 'cwd-picker-row'}>
      <Input
        ref={inputRef} id={id} name={name} type="text" size={size} mono
        className={inputClassName ? `cwd-picker-input ${inputClassName}` : 'cwd-picker-input'}
        aria-label={ariaLabel} placeholder={placeholder} invalid={invalid} disabled={disabled} readOnly={readOnly}
        value={value} onChange={(event) => onChange(event.target.value)} onKeyDown={onKeyDown}
      />
      <Button
        type="button" size={size} icon={mode === 'file' ? 'file' : 'folder-open'}
        className="cwd-picker-trigger" disabled={!canBrowseNow} title={browseTitle}
        aria-label={browseAria} onClick={() => setPickerOpen(true)}
      >
        {browseLabel ?? copy.browse}
      </Button>
      {pickerOpen && <DirectoryPicker
        inline={inline} mode={mode} nodeId={browseTarget.nodeId} initialPath={value}
        copy={copy} listDirs={effectiveListDirs}
        onCloseAutoFocus={event => {
          // A selection already moved focus to the input. Ordinary dismissals return to Browse.
          if (inputRef.current && inputRef.current === document.activeElement) event.preventDefault()
        }}
        onClose={() => setPickerOpen(false)}
        onSelect={(dir) => { shouldFocusInputOnCloseRef.current = true; setPickerOpen(false); onChange(dir) }}
      />}
    </div>
  )
}
