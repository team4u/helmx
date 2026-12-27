/** Shared execution-node Select + working-directory input fields for SessionEnvBar & StandbyEnvBar. */
import { useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import type * as React from 'react'
import type { Profile } from '@helmx/protocol/browser'
import { DirectoryPickerModal, WorkspaceSelect, PluginClientHostContext, resolveBrowseNodeTarget, resolveBrowseNodeTooltip, resolveDirectoryPickerCopy } from '@helmx/plugin-client'
import { HelmxIcon, IconButton, Input, Select } from '@helmx/ui'
import type { EnvDraft } from './composer-model.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { nodesApi } from '../lib/api.js'
import { useNodes } from '../lib/store-context.js'
import { buildNodeSelectOptions } from '../modals/nodes-modal-model.js'

export interface ComposerEnvFieldsProps {
  resources?: Profile['resources']; resolving?: boolean; onWorkspaceChange?: (env: EnvDraft) => void
  nodeId: string; cwd: string; disabled: boolean; nodeAriaLabel: string; cwdAriaLabel: string
  cwdPlaceholder: string; cwdInvalid?: boolean; onNodeChange: (nextNodeId: string) => void
  onCwdChange: (nextCwd: string) => void; onCwdKeyDown?: (e: React.KeyboardEvent<HTMLInputElement>) => void
}

const NOOP_SUB = (): (() => void) => () => {}
const UNDEF = (): undefined => undefined

export function ComposerEnvFields({
  resources, onWorkspaceChange, resolving, nodeId, cwd, disabled: locked, nodeAriaLabel, cwdAriaLabel, cwdPlaceholder, cwdInvalid, onNodeChange, onCwdChange, onCwdKeyDown,
}: ComposerEnvFieldsProps): React.JSX.Element {
  const disabled = locked || !!resolving
  const hostPort = useContext(PluginClientHostContext)
  const nodes = useNodes()
  const sub = useCallback((l: () => void) => (hostPort?.subscribeNodes ? hostPort.subscribeNodes(l) : NOOP_SUB()), [hostPort])
  const snap = useCallback(() => hostPort?.getNodes?.(), [hostPort])
  const hostNodes = useSyncExternalStore(sub, snap, hostPort?.getNodes ? snap : UNDEF)
  const { locale, t } = useWebLocale()
  const [pickerOpen, setPickerOpen] = useState(false)
  useEffect(() => { if (disabled) setPickerOpen(false) }, [disabled])

  const dirCopy = useMemo(() => resolveDirectoryPickerCopy(locale), [locale])
  const browseTarget = useMemo(() => resolveBrowseNodeTarget(nodeId, hostPort?.getNodes !== undefined ? hostNodes : nodes, { hasListDirs: true }), [nodeId, hostPort, hostNodes, nodes])
  const browseTitle = useMemo(() => resolveBrowseNodeTooltip(browseTarget, dirCopy, t('common.browseWorkingDirectory')), [browseTarget, dirCopy, t])
  const workspaces = resources?.filter(r => r.kind === 'workspace') ?? []
  const nodeOptions = useMemo(() => buildNodeSelectOptions({ nodes, selectedNodeId: nodeId, t, unknownNodeLabel: (id) => t('composer.env.nodeUnknownOption', { nodeId: id }) }), [nodes, nodeId, t])

  return (
    <>
      {!!workspaces.length && onWorkspaceChange && <span className="composer-env-item">
        <WorkspaceSelect size="sm" className="composer-env-select" label={t('composer.env.profileWorkspace')} disabled={locked}
          workspaces={workspaces} requireOnline value={workspaces.find(w => w.nodeId === nodeId && w.cwd === cwd)?.id ?? ''}
          onChange={id => {
            const workspace = workspaces.find(w => w.id === id)
            if (workspace) onWorkspaceChange({ nodeId: workspace.nodeId, cwd: workspace.cwd })
          }} />
      </span>}
      <span className="composer-env-item">
        <Select className="composer-env-select" aria-label={nodeAriaLabel} disabled={disabled} value={nodeId} options={nodeOptions} onChange={(e) => onNodeChange(e.target.value)} />
      </span>
      <span className="composer-env-item composer-env-cwd-wrap">
        <HelmxIcon name="folder" size={12} className="composer-env-cwd-icon" />
        <Input mono className="composer-env-cwd-input" aria-label={cwdAriaLabel} invalid={cwdInvalid} value={cwd} disabled={disabled} placeholder={cwdPlaceholder} onChange={(e) => onCwdChange(e.target.value)} onKeyDown={onCwdKeyDown} />
        <IconButton size="sm" variant="secondary" icon="folder-open" className="composer-env-cwd-browse" label={t('common.browseWorkingDirectory')} title={browseTitle} disabled={disabled || !browseTarget.canBrowse} onClick={() => setPickerOpen(true)} />
      </span>
      <DirectoryPickerModal open={pickerOpen} nodeId={nodeId} initialPath={cwd} locale={locale} listDirs={hostPort?.listNodeDirs ?? nodesApi.listDirs} onClose={() => setPickerOpen(false)} onSelect={(dir) => { setPickerOpen(false); onCwdChange(dir) }} />
    </>
  )
}
