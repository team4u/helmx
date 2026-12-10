/**
 * Shared working directory / file form control (`DirectoryInput`).
 * Exports only the component and its props type (Fast Refresh compliant).
 */
import { useContext, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import type { HelmxLocale } from '@helmx/protocol/browser'
import { Button, Input } from '@helmx/ui'
import { PluginClientHostContext, type PluginClientNodesPort } from '../host-port.js'
import { usePluginLocale } from '../i18n.js'
import { DirectoryPickerModal } from './DirectoryPickerModal.js'
import {
  mergeDirectoryPickerCopy,
  resolveBrowseNodeTarget,
  resolveBrowseNodeTooltip,
  resolveDirectoryPickerCopy,
  type DirectoryPickerCopy,
  type DirectoryPickerMode,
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
  browseLabel?: string
  browseAriaLabel?: string
  locale?: HelmxLocale
  copy?: Partial<DirectoryPickerCopy>
  listDirs?: PluginClientNodesPort['listNodeDirs']
  onKeyDown?: (event: ReactKeyboardEvent<HTMLInputElement>) => void
}

export function DirectoryInput({
  value,
  onChange,
  nodeId = 'local',
  mode = 'directory',
  id,
  name,
  ariaLabel,
  placeholder,
  size = 'md',
  invalid,
  disabled = false,
  readOnly = false,
  inline = false,
  resetKey,
  className,
  inputClassName,
  browseLabel,
  browseAriaLabel,
  locale: localeProp,
  copy: copyOverride,
  listDirs: listDirsProp,
  onKeyDown,
}: DirectoryInputProps) {
  const hostLocale = usePluginLocale()
  const hostPort = useContext(PluginClientHostContext)
  const nodes = useOptionalHostNodes()
  const [pickerOpen, setPickerOpen] = useState(false)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const shouldFocusInputOnCloseRef = useRef(false)

  const copy = useMemo(
    () => mergeDirectoryPickerCopy(resolveDirectoryPickerCopy(localeProp ?? hostLocale), copyOverride),
    [localeProp, hostLocale, copyOverride],
  )
  const effectiveListDirs = listDirsProp ?? hostPort?.listNodeDirs
  const browseTarget = useMemo(
    () => resolveBrowseNodeTarget(nodeId, nodes, { hasListDirs: effectiveListDirs !== undefined }),
    [nodeId, nodes, effectiveListDirs],
  )

  const defaultBrowseAria = mode === 'file' ? copy.browseFileAria : copy.browseAria
  const canBrowseNow = !disabled && !readOnly && browseTarget.canBrowse
  const browseTitle = useMemo(
    () => resolveBrowseNodeTooltip(browseTarget, copy, browseAriaLabel ?? defaultBrowseAria),
    [browseTarget, copy, browseAriaLabel, defaultBrowseAria],
  )

  useEffect(() => {
    if (!canBrowseNow) setPickerOpen(false)
  }, [canBrowseNow])

  useEffect(() => {
    setPickerOpen(false)
  }, [resetKey])

  useEffect(() => {
    if (pickerOpen || !shouldFocusInputOnCloseRef.current) return
    shouldFocusInputOnCloseRef.current = false
    const focusInput = (): void => {
      const input = inputRef.current
      if (input !== null && input.isConnected && !input.disabled) {
        input.focus({ preventScroll: true })
      }
    }
    focusInput()
    if (typeof window === 'undefined') return
    const timer = window.setTimeout(() => {
      const active = typeof document !== 'undefined' ? document.activeElement : null
      if (
        active === null ||
        active === document.body ||
        active === document.documentElement ||
        active === triggerRef.current
      ) {
        focusInput()
      }
    }, 0)
    return () => window.clearTimeout(timer)
  }, [pickerOpen])

  return (
    <div className={className ? `cwd-picker-row ${className}` : 'cwd-picker-row'}>
      <Input
        ref={inputRef}
        id={id}
        name={name}
        type="text"
        size={size}
        mono
        className={inputClassName ? `cwd-picker-input ${inputClassName}` : 'cwd-picker-input'}
        aria-label={ariaLabel}
        placeholder={placeholder}
        invalid={invalid}
        disabled={disabled}
        readOnly={readOnly}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={onKeyDown}
      />
      <Button
        ref={triggerRef}
        type="button"
        size={size}
        icon={mode === 'file' ? 'file' : 'folder-open'}
        className="cwd-picker-trigger"
        disabled={!canBrowseNow}
        title={browseTitle}
        aria-label={browseAriaLabel ?? defaultBrowseAria}
        onClick={() => setPickerOpen(true)}
      >
        {browseLabel ?? copy.browse}
      </Button>
      <DirectoryPickerModal
        open={pickerOpen}
        inline={inline}
        mode={mode}
        nodeId={browseTarget.nodeId}
        initialPath={value}
        locale={localeProp}
        copy={copyOverride}
        listDirs={listDirsProp}
        onClose={() => setPickerOpen(false)}
        onSelect={(dir) => {
          shouldFocusInputOnCloseRef.current = true
          setPickerOpen(false)
          onChange(dir)
        }}
      />
    </div>
  )
}
