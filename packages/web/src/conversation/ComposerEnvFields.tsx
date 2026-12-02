/**
 * Shared execution-node Select + working-directory input fields used by both
 * SessionEnvBar (empty conversation) and StandbyEnvBar (standby draft).
 */
import { useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import type * as React from 'react'
import {
  DirectoryPickerModal,
  PluginClientHostContext,
  resolveBrowseNodeTarget,
  resolveBrowseNodeTooltip,
  resolveDirectoryPickerCopy,
} from '@helmx/plugin-client'
import { HelmxIcon, IconButton, Input, Select } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { nodesApi } from '../lib/api.js'
import { useNodes } from '../lib/store-context.js'
import { buildNodeSelectOptions } from '../modals/nodes-modal-model.js'

export interface ComposerEnvFieldsProps {
  nodeId: string
  cwd: string
  disabled: boolean
  nodeAriaLabel: string
  cwdAriaLabel: string
  cwdPlaceholder: string
  cwdInvalid?: boolean
  onNodeChange: (nextNodeId: string) => void
  onCwdChange: (nextCwd: string) => void
  onCwdKeyDown?: (e: React.KeyboardEvent<HTMLInputElement>) => void
}

const NOOP_SUBSCRIBE = (_listener: () => void): (() => void) => () => {}
const UNDEFINED_SNAPSHOT = (): undefined => undefined

export function ComposerEnvFields({
  nodeId,
  cwd,
  disabled,
  nodeAriaLabel,
  cwdAriaLabel,
  cwdPlaceholder,
  cwdInvalid,
  onNodeChange,
  onCwdChange,
  onCwdKeyDown,
}: ComposerEnvFieldsProps): React.JSX.Element {
  const hostPort = useContext(PluginClientHostContext)
  const nodes = useNodes()
  const subscribeHostNodes = useCallback(
    (listener: () => void) => (hostPort?.subscribeNodes ? hostPort.subscribeNodes(listener) : NOOP_SUBSCRIBE(listener)),
    [hostPort],
  )
  const getHostNodesSnapshot = useCallback(
    () => (hostPort?.getNodes ? hostPort.getNodes() : undefined),
    [hostPort],
  )
  const hostNodes = useSyncExternalStore(
    subscribeHostNodes,
    getHostNodesSnapshot,
    hostPort?.getNodes ? getHostNodesSnapshot : UNDEFINED_SNAPSHOT,
  )
  const { locale, t } = useWebLocale()
  const [pickerOpen, setPickerOpen] = useState(false)

  useEffect(() => {
    if (disabled) setPickerOpen(false)
  }, [disabled])

  const dirCopy = useMemo(() => resolveDirectoryPickerCopy(locale), [locale])
  const effectiveNodes = hostPort?.getNodes !== undefined ? hostNodes : nodes
  const browseTarget = useMemo(
    () => resolveBrowseNodeTarget(nodeId, effectiveNodes, { hasListDirs: true }),
    [nodeId, effectiveNodes],
  )
  const browseTitle = useMemo(
    () => resolveBrowseNodeTooltip(browseTarget, dirCopy, t('composer.env.browseCwdAria')),
    [browseTarget, dirCopy, t],
  )

  const nodeOptions = useMemo(
    () =>
      buildNodeSelectOptions({
        nodes,
        selectedNodeId: nodeId,
        t,
        unknownNodeLabel: (id) => t('composer.env.nodeUnknownOption', { nodeId: id }),
      }),
    [nodes, nodeId, t],
  )

  return (
    <>
      <span className="composer-env-item">
        <Select
          className="composer-env-select"
          aria-label={nodeAriaLabel}
          disabled={disabled}
          value={nodeId}
          options={nodeOptions}
          onChange={(e) => onNodeChange(e.target.value)}
        />
      </span>
      <span className="composer-env-item composer-env-cwd-wrap">
        <HelmxIcon name="folder" size={12} className="composer-env-cwd-icon" />
        <Input
          mono
          className="composer-env-cwd-input"
          aria-label={cwdAriaLabel}
          invalid={cwdInvalid}
          value={cwd}
          disabled={disabled}
          placeholder={cwdPlaceholder}
          onChange={(e) => onCwdChange(e.target.value)}
          onKeyDown={onCwdKeyDown}
        />
        <IconButton
          size="sm"
          variant="secondary"
          icon="folder-open"
          className="composer-env-cwd-browse"
          label={t('composer.env.browseCwdAria')}
          title={browseTitle}
          disabled={disabled || !browseTarget.canBrowse}
          onClick={() => setPickerOpen(true)}
        />
      </span>
      <DirectoryPickerModal
        open={pickerOpen}
        nodeId={nodeId}
        initialPath={cwd}
        locale={locale}
        listDirs={hostPort?.listNodeDirs ?? nodesApi.listDirs}
        onClose={() => setPickerOpen(false)}
        onSelect={(dir) => {
          setPickerOpen(false)
          onCwdChange(dir)
        }}
      />
    </>
  )
}
