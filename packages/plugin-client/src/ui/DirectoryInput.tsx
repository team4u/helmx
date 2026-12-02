/**
 * Shared working directory form control (`DirectoryInput`):
 * - Combines a monospace `@helmx/ui` `<Input>` (with automatic `<Field>` context
 *   binding) and a height-matched browse `<Button>` + `<DirectoryPickerModal>`;
 * - Subscribes to `PluginClientHostContext` node status and `listNodeDirs`
 *   capability cleanly (zero crashes outside host provider, three-state honest
 *   tooltips when capability is absent, loading, offline, or unknown);
 * - Automatically closes any open picker modal when disabled, non-browsable, or
 *   when `resetKey` changes.
 *
 * Exports only the component and its props type (Fast Refresh compliant).
 */
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import type { HelmxLocale, HostNodesSlice } from '@helmx/protocol/browser'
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

export interface DirectoryInputProps {
  value: string
  onChange: (next: string) => void
  /** Target compute node to browse (blank/omitted resolves to `'local'`). */
  nodeId?: string
  /** Selection mode: `'directory'` (default) or `'file'`. */
  mode?: DirectoryPickerMode
  id?: string
  name?: string
  ariaLabel?: string
  placeholder?: string
  /** Visual height tier matching `@helmx/ui` 32px (`'md'`) / 28px (`'sm'`) parity. */
  size?: 'sm' | 'md'
  invalid?: boolean
  disabled?: boolean
  readOnly?: boolean
  inline?: boolean
  /** Optional scope key (e.g. active entity ID); changing it closes any open picker modal. */
  resetKey?: string | number
  className?: string
  inputClassName?: string
  browseLabel?: string
  browseAriaLabel?: string
  locale?: HelmxLocale
  copy?: Partial<DirectoryPickerCopy>
  /** Optional override for host `PluginClientNodesPort.listNodeDirs` (useful in isolated tests). */
  listDirs?: PluginClientNodesPort['listNodeDirs']
  onKeyDown?: (event: ReactKeyboardEvent<HTMLInputElement>) => void
}

const NOOP_SUBSCRIBE = (_listener: () => void): (() => void) => () => {}
const UNDEFINED_SNAPSHOT = (): undefined => undefined

function useOptionalHostNodes(): HostNodesSlice | undefined {
  const port = useContext(PluginClientHostContext)
  const subscribe = useCallback(
    (listener: () => void) => (port?.subscribeNodes ? port.subscribeNodes(listener) : NOOP_SUBSCRIBE(listener)),
    [port],
  )
  const getSnapshot = useCallback(
    () => (port?.getNodes ? port.getNodes() : undefined),
    [port],
  )
  return useSyncExternalStore(subscribe, getSnapshot, UNDEFINED_SNAPSHOT)
}

function joinCssClasses(...parts: Array<string | undefined>): string | undefined {
  const joined = parts.filter((p) => p !== undefined && p !== '').join(' ')
  return joined === '' ? undefined : joined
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

  const effectiveLocale = localeProp ?? hostLocale
  const copy = useMemo(
    () => mergeDirectoryPickerCopy(resolveDirectoryPickerCopy(effectiveLocale), copyOverride),
    [effectiveLocale, copyOverride],
  )

  const effectiveListDirs = listDirsProp ?? hostPort?.listNodeDirs
  const browseTarget = useMemo(
    () =>
      resolveBrowseNodeTarget(nodeId, nodes, {
        hasListDirs: effectiveListDirs !== undefined,
      }),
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

  return (
    <div className={joinCssClasses('cwd-picker-row', className)}>
      <Input
        id={id}
        name={name}
        type="text"
        size={size}
        mono
        className={joinCssClasses('cwd-picker-input', inputClassName)}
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
          setPickerOpen(false)
          onChange(dir)
        }}
      />
    </div>
  )
}
