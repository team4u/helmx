import React, { useEffect, useMemo, useState } from 'react'
import { NODE_DETAIL_SECTION_SLOT, buildNodeConnectGuide, isLoopbackHubUrl, type HubAccessInfo, type NodeConnectGuide, type NodeUpgradeCheckResult } from '@helmx/protocol/browser'
import { PluginSlot } from '@helmx/plugin-client'
import {
  Badge, Button, Callout, Card, ConfirmDialog, ModalDialog, EmptyState,
  ErrorText, Field, Input, KvGrid, MonoId, SearchBox, Stack, ToggleChip, ToggleChipGroup,
} from '@helmx/ui'
import { CollapsibleSettingsGroup, CopyableCodeRow, MonoValue, SectionTitle, StatusCallout } from '../centers/CenterPrimitives.js'
import { useAsyncOps } from '../centers/center-hooks.js'
import { formatVersionTag } from '../centers/center-utils.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { nodesApi } from '../lib/api.js'
import { errorText } from '../lib/error-text.js'
import { formatBytes } from '../lib/format.js'
import { useOptionalNodes } from '../lib/store-context.js'
import { formatHubEndpointTag, formatUptime, formatUsage, resolveHubEndpointOptions, validateNodeIdInput } from '../modals/nodes-modal-model.js'
import { canRetryNodeAutoUpgrade, describeNodeAutoUpgrade, getNodeDisplayName, isNodeLocal, isNodeOnline, type NodeInfo } from './node-center-model.js'

export interface NodeDetailDialogProps {
  node: NodeInfo | null; open: boolean; onClose: () => void; inline?: boolean; isNew?: boolean
  hubAccess?: HubAccessInfo; onTokenIssued?: (token: string) => void; onRefresh?: () => Promise<unknown> | void
}
type NodeOpKind = 'token' | 'health' | 'del' | 'retry'
type Scoped<T> = { nodeId: string; value: T } | null
const scoped = <T,>(entry: Scoped<T>, expected: string | undefined): T | null => (expected && entry?.nodeId === expected ? entry.value : null)
interface NodeDialogViewState {
  issuedHubAccess: HubAccessInfo | null; selectedEndpointUrl: string | null; customMode: boolean; customHubUrl: string
  showMoreEndpoints: boolean; health: Scoped<NodeUpgradeCheckResult>; healthError: Scoped<string>
  confirmDeleteOpen: boolean; deleteError: Scoped<string>; retryError: Scoped<string>
}
const INITIAL_VIEW: NodeDialogViewState = {
  issuedHubAccess: null, selectedEndpointUrl: null, customMode: false, customHubUrl: '', showMoreEndpoints: false,
  health: null, healthError: null, confirmDeleteOpen: false, deleteError: null, retryError: null,
}
const parseHttpUrl = (raw: string): string | undefined => {
  const t = raw.trim()
  if (!t || t === '<HUB_URL>') return undefined
  try { const p = new URL(t); return (p.protocol === 'http:' || p.protocol === 'https:') && p.hostname ? t.replace(/\/+$/, '') : undefined } catch { return undefined }
}

export function NodeDetailDialog({
  node, open, onClose, inline = false, isNew = false, hubAccess: hubAccessProp, onTokenIssued, onRefresh,
}: NodeDetailDialogProps): React.JSX.Element {
  const { t } = useWebLocale()
  const storeNodes = useOptionalNodes()
  const ops = useAsyncOps<NodeOpKind>()
  const [newNodeId, setNewNodeId] = useState('')
  const [tokenState, setTokenState] = useState<{ nodeId: string; token: string; connectGuide?: NodeConnectGuide } | null>(null)
  const [tokenError, setTokenError] = useState<string | null>(null)
  const [toolQuery, setToolQuery] = useState('')
  const [view, setView] = useState<NodeDialogViewState>(INITIAL_VIEW)
  const [busy, setBusy] = useState<Record<NodeOpKind, boolean>>({ token: false, health: false, del: false, retry: false })
  const patchView = (patch: Partial<NodeDialogViewState>) => setView((p) => ({ ...p, ...patch }))

  const isLocal = node ? isNodeLocal(node) : false
  const canDelete = !isNew && !isLocal && node !== null
  const isOnline = node ? isNodeOnline(node) : false
  const displayName = isNew ? t('nodes.drawer.newTitle') : node ? getNodeDisplayName(node, t) : t('nodes.drawer.titleFallback')
  const versionTag = formatVersionTag(node?.version)

  const rawOrigin = typeof window !== 'undefined' ? window.location?.origin : undefined
  const localHubAccess = useMemo(() => storeNodes?.find((n) => n.id === 'local' || n.kind === 'local')?.hubAccess, [storeNodes])
  const effectiveHubAccess = view.issuedHubAccess ?? hubAccessProp ?? localHubAccess
  const resolvedEndpoints = useMemo(() => resolveHubEndpointOptions({ hubAccess: effectiveHubAccess, browserOrigin: rawOrigin, preferredUrl: !isNew ? node?.hubUrl : undefined }), [effectiveHubAccess, rawOrigin, isNew, node?.hubUrl])
  const activeEndpointUrl = view.selectedEndpointUrl !== null && resolvedEndpoints.all.some((opt) => opt.url === view.selectedEndpointUrl) ? view.selectedEndpointUrl : resolvedEndpoints.defaultUrl
  const effectiveHubUrl = view.customMode ? view.customHubUrl.trim() || resolvedEndpoints.defaultUrl : activeEndpointUrl
  const issueHubUrl = useMemo(() => parseHttpUrl(effectiveHubUrl), [effectiveHubUrl])

  const targetNodeId = isNew ? newNodeId.trim() : node?.id ?? ''
  const activeExistingId = open && !isNew ? node?.id : undefined
  const issuedToken = open && targetNodeId && tokenState?.nodeId === targetNodeId ? tokenState.token : null
  const healthResult = scoped(view.health, activeExistingId)
  const healthError = scoped(view.healthError, activeExistingId)
  const deleteError = scoped(view.deleteError, canDelete ? activeExistingId : undefined)
  const retryError = scoped(view.retryError, activeExistingId)

  useEffect(() => {
    ops.invalidate('token'); setTokenState(null); setTokenError(null)
    setBusy((p) => (p.token ? { ...p, token: false } : p))
  }, [open, isNew, targetNodeId, ops])

  useEffect(() => {
    ops.invalidate('health'); ops.invalidate('del'); ops.invalidate('retry')
    setView(INITIAL_VIEW); setToolQuery('')
    setBusy((p) => ({ ...p, health: false, del: false, retry: false }))
    if (!open || !isNew) setNewNodeId('')
  }, [open, isNew, node?.id, ops])

  useEffect(() => {
    if (node?.autoUpgrade?.status !== 'failed') setView((p) => (p.retryError === null ? p : { ...p, retryError: null }))
  }, [node?.autoUpgrade?.status])

  const runNodeOp = async (kind: NodeOpKind, task: (isCurrent: () => boolean) => Promise<void>, onError: (msg: string) => void) => {
    const isCurrent = ops.begin(kind)
    setBusy((p) => ({ ...p, [kind]: true }))
    try { await task(isCurrent) }
    catch (err) { if (isCurrent()) onError(errorText(err)) }
    finally { if (isCurrent()) setBusy((p) => ({ ...p, [kind]: false })) }
  }

  const serverGuide = open && targetNodeId && tokenState?.nodeId === targetNodeId && tokenState.connectGuide &&
    (!issueHubUrl || tokenState.connectGuide.hubUrl.replace(/\/+$/, '').toLowerCase() === issueHubUrl.toLowerCase()) ? tokenState.connectGuide : null
  const guide = targetNodeId ? serverGuide ?? buildNodeConnectGuide(effectiveHubUrl, { nodeId: targetNodeId, token: issuedToken || '<TOKEN>' }) : null
  const customHubUrlError = view.customMode ? (!view.customHubUrl.trim() ? t('nodes.drawer.customEndpointRequired') : parseHttpUrl(view.customHubUrl) ? null : t('nodes.drawer.customEndpointInvalid')) : null
  const newNodeIdHint = isNew && newNodeId.trim() ? (() => { const v = validateNodeIdInput(newNodeId, t); return v.ok ? null : v.error })() : null

  const handleIssueToken = async () => {
    if (isNew) { const v = validateNodeIdInput(newNodeId, t); if (!v.ok) { setTokenError(v.error); return } }
    if (view.customMode && customHubUrlError !== null) { setTokenError(customHubUrlError); return }
    if (!targetNodeId) { setTokenError(t('nodes.drawer.invalidNodeId')); return }
    const requested = targetNodeId
    setTokenError(null)
    await runNodeOp('token', async (isCurrent) => {
      const res = await nodesApi.issueToken(requested, issueHubUrl)
      if (!isCurrent()) return
      setTokenState({ nodeId: requested, token: res.token, ...(res.connectGuide !== undefined ? { connectGuide: res.connectGuide } : {}) })
      if (res.hubAccess !== undefined) patchView({ issuedHubAccess: res.hubAccess })
      onTokenIssued?.(res.token)
      if (onRefresh) await onRefresh()
    }, setTokenError)
  }

  const handleHealthCheck = async () => {
    const id = node?.id
    if (!id) return
    patchView({ healthError: null })
    await runNodeOp('health', async (isCurrent) => {
      const res = await nodesApi.checkUpgrade(id)
      if (isCurrent()) patchView({ health: { nodeId: id, value: res } })
    }, (value) => patchView({ healthError: { nodeId: id, value } }))
  }

  const health = node?.health
  const autoUpgradeView = !isNew && node?.autoUpgrade !== undefined ? describeNodeAutoUpgrade(node.autoUpgrade, t) : null
  const memUsage = health ? formatUsage(health.memFreeBytes, health.memTotalBytes, t) : null
  const diskUsage = health ? formatUsage(health.diskFreeBytes, health.diskTotalBytes, t) : null
  const tools = Array.isArray(node?.tools) ? node.tools : []
  const toKv = (rows: Array<[string, string]>) => rows.map(([key, val]) => ({ key, value: <MonoValue>{val}</MonoValue> }))
  const systemLoadValue = health?.loadAvg
    ? `${health.loadAvg[0]?.toFixed(2) ?? '--'} / ${health.loadAvg[1]?.toFixed(2) ?? '--'} / ${health.loadAvg[2]?.toFixed(2) ?? '--'}`
    : health?.load1 !== undefined ? `${health.load1} / ${health.load5 ?? '--'} / ${health.load15 ?? '--'}` : '--'
  const guideGroups = guide ? [
    { label: t('nodes.drawer.serviceInstallLabel'), commands: [{ text: guide.serviceInstallCommand, copyLabel: t('nodes.drawer.copyCommand') }], hint: t('nodes.drawer.serviceInstallLingerHint') },
    { label: t('nodes.drawer.oneLineLabel'), commands: [{ text: guide.oneLineCommand, copyLabel: t('nodes.drawer.copyCommand') }] },
    { label: t('nodes.drawer.maintenanceLabel'), commands: [{ text: guide.startDaemonCommand }, { text: guide.doctorCommand }] },
  ] : []
  const filteredTools = toolQuery.trim() ? tools.filter((tool) => tool.toLowerCase().includes(toolQuery.trim().toLowerCase())) : tools

  return (
    <>
      <ModalDialog size="lg" fullscreenOnMobile
        open={open} inline={inline} closeWatcher={false} onClose={() => { if (!busy.del) onClose() }} title={displayName}
        titleExtra={
          <>
            {!isNew && <Badge tone={isOnline ? 'ok' : 'neutral'} icon={isOnline ? 'check' : 'circle'}>{t(isOnline ? 'status.online' : 'status.offline')}</Badge>}
            {isLocal && <Badge tone="neutral">{t('common.localMachine')}</Badge>}
            {versionTag && <Badge tone="neutral" mono>{versionTag}</Badge>}
          </>
        }
        meta={!isNew && node?.id ? <MonoId value={node.id} /> : undefined}
        aria-label={displayName} closeLabel={t('common.close')} initialFocus={isNew ? 'first-field' : 'container'}
        onSubmit={!isLocal || isNew ? () => { if (!busy.token && (!isNew || newNodeId.trim() !== '')) void handleIssueToken() } : undefined}
        footer={
          <Stack direction="horizontal" gap="sm" align="center" justify="between" className="flex-1">
            <div>
              {canDelete && <Button variant="danger" size="sm" icon="trash-2" disabled={busy.del} onClick={() => patchView({ confirmDeleteOpen: true })}>{t(busy.del ? 'nodes.drawer.deleting' : 'nodes.drawer.delete')}</Button>}
            </div>
            <Button size="sm" disabled={busy.del} onClick={() => { if (!busy.del) onClose() }}>{t('common.close')}</Button>
          </Stack>
        }
      >
        {!node && !isNew ? <EmptyState title={t('nodes.drawer.noSelection')} /> : (
          <>
            {deleteError && <StatusCallout tone="err">{deleteError}</StatusCallout>}
            {autoUpgradeView && (
              <Callout tone={autoUpgradeView.tone} title={autoUpgradeView.detail !== undefined ? autoUpgradeView.title : undefined}>
                <Stack direction="vertical" gap="xs">
                  <div className="callout-text break-word" role={autoUpgradeView.role}>{autoUpgradeView.detail ?? autoUpgradeView.title}</div>
                  {!isNew && canRetryNodeAutoUpgrade(node) && (
                    <Stack direction="horizontal" gap="sm" align="center">
                      <Button variant="secondary" size="sm" icon="rotate-ccw" pending={busy.retry} onClick={() => {
                        if (!node?.id || busy.retry) return
                        patchView({ retryError: null })
                        void runNodeOp('retry', async (isCurrent) => { await nodesApi.retryAutoUpgrade(node.id); if (isCurrent() && onRefresh) await onRefresh() }, (value) => patchView({ retryError: { nodeId: node.id, value } }))
                      }}>
                        {t(busy.retry ? 'nodes.drawer.autoUpgrade.retryingAction' : 'nodes.drawer.autoUpgrade.retryAction')}
                      </Button>
                    </Stack>
                  )}
                </Stack>
              </Callout>
            )}
            {retryError && <StatusCallout tone="err" breakWord>{retryError}</StatusCallout>}

            {!isNew && node && (
              <>
                <Card variant="subtle" title={<SectionTitle icon="cpu" label={t('nodes.drawer.overview')} />}>
                  <KvGrid items={toKv([
                    [t('nodes.drawer.os'), node.os || node.platform || '--'], [t('nodes.drawer.arch'), node.arch || '--'],
                    [t('nodes.drawer.version'), node.version || '--'], [t('nodes.drawer.hostname'), node.hostname || '--'],
                    [t('common.workingDirectory'), node.cwd || '--'], [t('nodes.drawer.channel'), node.hubUrl || (isLocal ? t('nodes.drawer.localIpc') : '--')],
                    [t('nodes.drawer.uptime'), formatUptime(health?.uptimeSec ?? node.uptimeSec)],
                  ])} />
                </Card>
                <PluginSlot ownerPluginId="builtin:node" name={NODE_DETAIL_SECTION_SLOT} slotProps={{ nodeId: node.id, isLocal, isOnline, isNew: false }} />
                <Card variant="subtle" title={<SectionTitle icon="activity" label={t('nodes.drawer.healthSection')} />}
                  actions={<Button size="sm" icon="activity" pending={busy.health} onClick={() => void handleHealthCheck()}>{t(busy.health ? 'nodes.drawer.checking' : 'nodes.drawer.healthAction')}</Button>}>
                  <KvGrid items={toKv([
                    [t('nodes.drawer.cpuUsage'), health?.cpuUsagePercent !== undefined ? `${health.cpuUsagePercent}%` : '--'],
                    [t('nodes.drawer.systemLoad'), systemLoadValue],
                    [t('nodes.drawer.memUsage'), memUsage?.label ?? (health?.memTotalBytes !== undefined ? formatBytes(health.memTotalBytes) : '--')],
                    [t('nodes.drawer.diskSpace'), diskUsage?.label ?? (health?.diskTotalBytes !== undefined ? formatBytes(health.diskTotalBytes) : '--')],
                  ])} />
                  {healthResult && <StatusCallout tone={healthResult.updateAvailable ? 'warn' : 'ok'} role="status">{healthResult.updateAvailable ? t('nodes.drawer.updateAvailable', { version: healthResult.latestVersion }) : t('nodes.drawer.upToDate')}</StatusCallout>}
                  {healthError && <StatusCallout tone="err" onRetry={() => void handleHealthCheck()} retryLabel={t('common.retry')} retryIcon="rotate-cw">{healthError}</StatusCallout>}
                </Card>
              </>
            )}

            {(!isLocal || isNew) && (
              <Card variant="subtle" className="border-accent" title={<SectionTitle icon="key" label={t('nodes.drawer.enrollSection')} />}>
                {isNew && (
                  <Field label={t('nodes.drawer.nodeId')} htmlFor="new-node-id-input" layout="horizontal">
                    <Stack direction="vertical" gap="xs">
                      <Input id="new-node-id-input" mono invalid={tokenError !== null || newNodeIdHint !== null} placeholder={t('nodes.drawer.nodeIdPlaceholder')} value={newNodeId} onChange={(e) => setNewNodeId(e.target.value)} />
                      {newNodeIdHint && <ErrorText>{newNodeIdHint}</ErrorText>}
                    </Stack>
                  </Field>
                )}
                <Stack direction="horizontal" gap="sm" align="center">
                  <Button variant="primary" size="sm" icon="key" pending={busy.token} disabled={(isNew && (!newNodeId.trim() || newNodeIdHint !== null)) || (view.customMode && view.customHubUrl.trim() !== '' && customHubUrlError !== null)} onClick={() => void handleIssueToken()}>
                    {t(issuedToken ? 'nodes.drawer.reissueToken' : 'nodes.drawer.issueToken')}
                  </Button>
                </Stack>
                {tokenError && <StatusCallout tone="err" onRetry={() => void handleIssueToken()} retryLabel={t('common.retry')} retryIcon="rotate-cw">{tokenError}</StatusCallout>}
                {issuedToken && <Stack direction="vertical" gap="xs"><div className="text-subtle">{t('nodes.drawer.tokenLabel')}</div><CopyableCodeRow text={issuedToken} label={t('nodes.drawer.copyToken')} /></Stack>}
                {guide && (
                  <Stack direction="vertical" gap="xs">
                    <div className="text-subtle">{t('nodes.drawer.installLabel')}</div>
                    <CopyableCodeRow text={guide.installCommand} label={t('nodes.drawer.copyCommand')} />
                    <div className="node-endpoint-picker flex-col">
                      <div className="node-endpoint-header flex-between flex-wrap">
                        <span className="text-subtle">{t('nodes.drawer.hubUrlLabel')}</span>
                        {resolvedEndpoints.listenSummary && <span className="node-endpoint-listen mono text-xs">{t('nodes.drawer.listenSummary', { addr: resolvedEndpoints.listenSummary })}</span>}
                      </div>
                      <ToggleChipGroup label={t('nodes.drawer.hubUrlLabel')}>
                        {(view.showMoreEndpoints ? resolvedEndpoints.all : resolvedEndpoints.primary).map((opt) => (
                          <ToggleChip key={opt.url} size="sm" selected={!view.customMode && activeEndpointUrl === opt.url} onClick={() => patchView({ customMode: false, selectedEndpointUrl: opt.url })}>
                            <span className="node-endpoint-chip-host mono text-xs truncate">{opt.displayLabel}</span>
                            <span className="node-endpoint-chip-tag shrink-0 nowrap">{formatHubEndpointTag(opt, t)}</span>
                          </ToggleChip>
                        ))}
                        {resolvedEndpoints.more.length > 0 && (
                          <Button variant="secondary" size="sm" icon={view.showMoreEndpoints ? 'chevron-up' : 'chevron-down'} aria-expanded={view.showMoreEndpoints} onClick={() => setView((p) => ({ ...p, showMoreEndpoints: !p.showMoreEndpoints }))}>
                            {view.showMoreEndpoints ? t('common.collapse') : t('nodes.drawer.moreEndpoints', { count: resolvedEndpoints.more.length })}
                          </Button>
                        )}
                        <ToggleChip size="sm" icon="edit" selected={view.customMode} onClick={() => setView((p) => ({ ...p, customMode: !p.customMode, ...(!p.customMode && !p.customHubUrl ? { customHubUrl: activeEndpointUrl } : {}) }))}>
                          {t('nodes.drawer.customEndpoint')}
                        </ToggleChip>
                      </ToggleChipGroup>
                      {view.customMode && (
                        <Stack direction="vertical" gap="xs">
                          <Input mono invalid={view.customHubUrl.trim() !== '' && customHubUrlError !== null} aria-label={t('nodes.drawer.customEndpointAria')} placeholder={t('nodes.drawer.customEndpointPlaceholder')} value={view.customHubUrl} onChange={(e) => patchView({ customHubUrl: e.target.value })} />
                          {view.customHubUrl.trim() !== '' && customHubUrlError && <ErrorText>{customHubUrlError}</ErrorText>}
                        </Stack>
                      )}
                      {effectiveHubUrl !== '<HUB_URL>' && isLoopbackHubUrl(effectiveHubUrl) && (
                        <StatusCallout tone="warn">{t(effectiveHubAccess?.loopbackOnly ? 'nodes.drawer.loopbackOnlyWarning' : 'nodes.drawer.loopbackSelectedWarning')}</StatusCallout>
                      )}
                    </div>
                    {guideGroups.map((group, idx) => {
                      const content = <>{group.commands.map((cmd) => <CopyableCodeRow key={cmd.text} text={cmd.text} label={'copyLabel' in cmd ? cmd.copyLabel : undefined} />)}{group.hint && <div className="text-subtle">{group.hint}</div>}</>
                      return idx === guideGroups.length - 1
                        ? <CollapsibleSettingsGroup key={group.label} persistKey="node-maintenance-commands" title={group.label} defaultOpen={false} keepMounted><Stack direction="vertical" gap="xs">{content}</Stack></CollapsibleSettingsGroup>
                        : <React.Fragment key={group.label}><div className="text-subtle">{group.label}</div>{content}</React.Fragment>
                    })}
                  </Stack>
                )}
              </Card>
            )}

            {!isNew && (
              <Card variant="subtle" title={<SectionTitle icon="wrench" label={t('nodes.drawer.toolsSection')} />}>
                <Stack direction="vertical" gap="xs">
                  {tools.length > 8 && <SearchBox size="sm" surface="subtle" value={toolQuery} onChange={setToolQuery} placeholder={t('nodes.drawer.searchToolsPlaceholder')} ariaLabel={t('nodes.drawer.searchToolsPlaceholder')} clearLabel={t('common.clearSearch')} />}
                  <Stack direction="horizontal" gap="xs" align="center" wrap>
                    {filteredTools.length > 0
                      ? filteredTools.map((tool) => <Badge key={tool} tone="neutral" mono icon="terminal" title={t('nodes.drawer.toolTitle', { tool })}>{tool}</Badge>)
                      : <span className="text-subtle">{t(tools.length === 0 ? 'nodes.toolsUnreported' : 'nodes.drawer.noMatchingTools')}</span>}
                  </Stack>
                </Stack>
              </Card>
            )}
          </>
        )}
      </ModalDialog>
      {canDelete && node ? (
        <ConfirmDialog
          open={view.confirmDeleteOpen} inline={inline}
          onOpenChange={(next) => { if (!next && !busy.del) patchView({ confirmDeleteOpen: false }) }}
          title={t('nodes.drawer.deleteConfirm.title')} description={t('nodes.drawer.deleteConfirm.body', { name: displayName, id: node.id })}
          confirmText={t(busy.del ? 'nodes.drawer.deleting' : 'nodes.drawer.deleteConfirm.confirm')}
          cancelText={t('common.cancel')} danger pending={busy.del}
          onConfirm={() => {
            if (!canDelete || busy.del) return
            patchView({ deleteError: null })
            void runNodeOp('del', async (isCurrent) => {
              await nodesApi.remove(node.id)
              if (!isCurrent()) return
              patchView({ confirmDeleteOpen: false }); onClose()
              if (onRefresh) await onRefresh()
            }, (value) => patchView({ confirmDeleteOpen: false, deleteError: { nodeId: node.id, value } }))
          }}
          onCancel={() => { if (!busy.del) patchView({ confirmDeleteOpen: false }) }}
        />
      ) : undefined}
    </>
  )
}
