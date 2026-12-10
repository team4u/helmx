import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  Badge,
  Button,
  Callout,
  Card,
  ConfirmDialog,
  DetailDrawer,
  EmptyState,
  Field,
  Input,
  KvGrid,
  MonoId,
  Stack,
  ToggleChip,
  ToggleChipGroup,
} from '@helmx/ui'
import { PluginSlot } from '@helmx/plugin-client'
import { nodesApi } from '../lib/api.js'
import { formatBytes } from '../lib/format.js'
import { useOptionalNodes } from '../lib/store-context.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import {
  formatHubEndpointTag,
  formatUptime,
  formatUsage,
  resolveHubEndpointOptions,
  validateNodeIdInput,
} from '../modals/nodes-modal-model.js'
import {
  canRetryNodeAutoUpgrade,
  describeNodeAutoUpgrade,
  getNodeDisplayName,
  isNodeLocal,
  isNodeOnline,
  type NodeInfo,
} from './node-center-model.js'
import {
  NODE_DETAIL_SECTION_SLOT,
  buildNodeConnectGuide,
  isLoopbackHubUrl,
  type HubAccessInfo,
  type NodeConnectGuide,
  type NodeUpgradeCheckResult,
} from '@helmx/protocol/browser'
import { CopyableCommandRow, MonoValue, NodeSectionTitle } from './node-detail/NodeDetailPrimitives.js'

export interface NodeDetailDrawerProps {
  node: NodeInfo | null
  open: boolean
  onClose: () => void
  /** Render inline (uniform assertions for tests and SSR). */
  inline?: boolean
  /** Whether the drawer is in the new-node enrollment mode. */
  isNew?: boolean
  /** Optional Hub reachable address summary override (defaults to `local` node `hubAccess`). */
  hubAccess?: HubAccessInfo
  onTokenIssued?: (token: string) => void
  onRefresh?: () => Promise<unknown> | void
}

type NodeOpKind = 'token' | 'health' | 'del' | 'retry'
interface ScopedValue<T> {
  nodeId: string
  value: T
}

function resolveScoped<T>(entry: ScopedValue<T> | null, expectedNodeId: string | undefined): T | null {
  return expectedNodeId && entry !== null && entry.nodeId === expectedNodeId ? entry.value : null
}

/**
 * Right slide-over drawer of the full-screen Compute Nodes Center (`NodeDetailDrawer`).
 */
export function NodeDetailDrawer({
  node,
  open,
  onClose,
  inline = false,
  isNew = false,
  hubAccess: hubAccessProp,
  onTokenIssued,
  onRefresh,
}: NodeDetailDrawerProps): React.JSX.Element {
  const { t } = useWebLocale()
  const storeNodes = useOptionalNodes()
  const [issuedTokenState, setIssuedTokenState] = useState<{
    nodeId: string
    token: string
    connectGuide?: NodeConnectGuide
  } | null>(null)
  const [issuedHubAccess, setIssuedHubAccess] = useState<HubAccessInfo | null>(null)
  const [newNodeId, setNewNodeId] = useState('')
  const [tokenError, setTokenError] = useState<string | null>(null)
  const [selectedEndpointUrl, setSelectedEndpointUrl] = useState<string | null>(null)
  const [customMode, setCustomMode] = useState(false)
  const [customHubUrl, setCustomHubUrl] = useState('')
  const [showMoreEndpoints, setShowMoreEndpoints] = useState(false)

  const [busy, setBusy] = useState<Record<NodeOpKind, boolean>>({
    token: false,
    health: false,
    del: false,
    retry: false,
  })
  const [healthState, setHealthState] = useState<ScopedValue<NodeUpgradeCheckResult> | null>(null)
  const [healthErrorState, setHealthErrorState] = useState<ScopedValue<string> | null>(null)
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false)
  const [deleteErrorState, setDeleteErrorState] = useState<ScopedValue<string> | null>(null)
  const [retryErrorState, setRetryErrorState] = useState<ScopedValue<string> | null>(null)

  const mountedRef = useRef(true)
  const opGenRef = useRef<Record<NodeOpKind, number>>({ token: 0, health: 0, del: 0, retry: 0 })

  const isLocal = node ? isNodeLocal(node) : false
  const canDelete = !isNew && !isLocal && node !== null
  const isOnline = node ? isNodeOnline(node) : false
  const displayName = isNew
    ? t('nodes.drawer.newTitle')
    : node
      ? getNodeDisplayName(node, t)
      : t('nodes.drawer.titleFallback')

  const rawOrigin = typeof window !== 'undefined' ? window.location?.origin : undefined
  const localHubAccess = useMemo(
    () => storeNodes?.find((n) => n.id === 'local' || n.kind === 'local')?.hubAccess,
    [storeNodes],
  )
  const effectiveHubAccess = issuedHubAccess ?? hubAccessProp ?? localHubAccess

  const resolvedEndpoints = useMemo(
    () =>
      resolveHubEndpointOptions({
        hubAccess: effectiveHubAccess,
        browserOrigin: rawOrigin,
        preferredUrl: !isNew ? node?.hubUrl : undefined,
      }),
    [effectiveHubAccess, rawOrigin, isNew, node?.hubUrl],
  )

  const activeEndpointUrl =
    selectedEndpointUrl !== null && resolvedEndpoints.all.some((opt) => opt.url === selectedEndpointUrl)
      ? selectedEndpointUrl
      : resolvedEndpoints.defaultUrl

  const effectiveHubUrl = customMode
    ? customHubUrl.trim() || resolvedEndpoints.defaultUrl
    : activeEndpointUrl

  const issueHubUrl = useMemo(() => {
    const trimmed = effectiveHubUrl.trim()
    if (trimmed === '' || trimmed === '<HUB_URL>') return undefined
    try {
      const parsed = new URL(trimmed)
      return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname !== ''
        ? trimmed.replace(/\/+$/, '')
        : undefined
    } catch {
      return undefined
    }
  }, [effectiveHubUrl])

  const isLoopbackEffective = effectiveHubUrl !== '<HUB_URL>' && isLoopbackHubUrl(effectiveHubUrl)
  const targetNodeId = isNew ? newNodeId.trim() : node?.id ?? ''
  const activeExistingId = open && !isNew ? node?.id : undefined

  const issuedToken =
    open && targetNodeId !== '' && issuedTokenState?.nodeId === targetNodeId ? issuedTokenState.token : null
  const healthResult = resolveScoped(healthState, activeExistingId)
  const healthError = resolveScoped(healthErrorState, activeExistingId)
  const deleteError = resolveScoped(deleteErrorState, canDelete ? activeExistingId : undefined)
  const retryAutoUpgradeError = resolveScoped(retryErrorState, activeExistingId)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      opGenRef.current.token += 1
      opGenRef.current.health += 1
      opGenRef.current.del += 1
      opGenRef.current.retry += 1
    }
  }, [])

  // Clear one-time token state and invalidate in-flight token requests on target/mode/visibility change.
  useEffect(() => {
    opGenRef.current.token += 1
    setIssuedTokenState(null)
    setTokenError(null)
    setBusy((prev) => (prev.token ? { ...prev, token: false } : prev))
  }, [open, isNew, targetNodeId])

  useEffect(() => {
    opGenRef.current.health += 1
    opGenRef.current.del += 1
    opGenRef.current.retry += 1
    setHealthState(null)
    setHealthErrorState(null)
    setConfirmDeleteOpen(false)
    setDeleteErrorState(null)
    setRetryErrorState(null)
    setBusy((prev) => ({ ...prev, health: false, del: false, retry: false }))
    setIssuedHubAccess(null)
    setSelectedEndpointUrl(null)
    setCustomMode(false)
    setCustomHubUrl('')
    setShowMoreEndpoints(false)
    if (!open || !isNew) setNewNodeId('')
  }, [open, isNew, node?.id])

  useEffect(() => {
    if (node?.autoUpgrade?.status !== 'failed') setRetryErrorState(null)
  }, [node?.autoUpgrade?.status])

  const isCurrentOp = (kind: NodeOpKind, gen: number): boolean =>
    mountedRef.current && opGenRef.current[kind] === gen

  const runNodeOp = async (
    kind: NodeOpKind,
    task: (isCurrent: () => boolean) => Promise<void>,
    onError: (message: string) => void,
  ): Promise<void> => {
    const gen = ++opGenRef.current[kind]
    const isCurrent = () => isCurrentOp(kind, gen)
    setBusy((prev) => ({ ...prev, [kind]: true }))
    try {
      await task(isCurrent)
    } catch (err) {
      if (isCurrent()) onError(err instanceof Error ? err.message : String(err))
    } finally {
      if (isCurrent()) setBusy((prev) => ({ ...prev, [kind]: false }))
    }
  }

  const serverConnectGuide =
    open &&
    targetNodeId !== '' &&
    issuedTokenState?.nodeId === targetNodeId &&
    issuedTokenState.connectGuide !== undefined &&
    (issueHubUrl === undefined ||
      issuedTokenState.connectGuide.hubUrl.replace(/\/+$/, '').toLowerCase() === issueHubUrl.toLowerCase())
      ? issuedTokenState.connectGuide
      : null

  const guide = targetNodeId
    ? serverConnectGuide ??
      buildNodeConnectGuide(effectiveHubUrl, {
        nodeId: targetNodeId,
        token: issuedToken || '<TOKEN>',
      })
    : null

  const handleIssueToken = async () => {
    if (isNew) {
      const validation = validateNodeIdInput(newNodeId, t)
      if (!validation.ok) {
        setTokenError(validation.error)
        return
      }
    }
    const requestedNodeId = targetNodeId
    if (!requestedNodeId) {
      setTokenError(t('nodes.drawer.invalidNodeId'))
      return
    }
    setTokenError(null)
    await runNodeOp(
      'token',
      async (isCurrent) => {
        const res = await nodesApi.issueToken(requestedNodeId, issueHubUrl)
        if (!isCurrent()) return
        setIssuedTokenState({
          nodeId: requestedNodeId,
          token: res.token,
          ...(res.connectGuide !== undefined ? { connectGuide: res.connectGuide } : {}),
        })
        if (res.hubAccess !== undefined) setIssuedHubAccess(res.hubAccess)
        onTokenIssued?.(res.token)
        if (onRefresh) await onRefresh()
      },
      setTokenError,
    )
  }

  const handleHealthCheck = async () => {
    const requestedNodeId = node?.id
    if (!requestedNodeId) return
    setHealthErrorState(null)
    await runNodeOp(
      'health',
      async (isCurrent) => {
        const res = await nodesApi.checkUpgrade(requestedNodeId)
        if (isCurrent()) setHealthState({ nodeId: requestedNodeId, value: res })
      },
      (message) => setHealthErrorState({ nodeId: requestedNodeId, value: message }),
    )
  }

  const handleConfirmDelete = async () => {
    const requestedNodeId = node?.id
    if (!requestedNodeId || !canDelete || busy.del) return
    setDeleteErrorState(null)
    await runNodeOp(
      'del',
      async (isCurrent) => {
        await nodesApi.remove(requestedNodeId)
        if (!isCurrent()) return
        setConfirmDeleteOpen(false)
        onClose()
        if (onRefresh) await onRefresh()
      },
      (message) => {
        setConfirmDeleteOpen(false)
        setDeleteErrorState({ nodeId: requestedNodeId, value: message })
      },
    )
  }

  const handleRetryAutoUpgrade = async () => {
    const requestedNodeId = node?.id
    if (!requestedNodeId || !canRetryNodeAutoUpgrade(node) || busy.retry) return
    setRetryErrorState(null)
    await runNodeOp(
      'retry',
      async (isCurrent) => {
        await nodesApi.retryAutoUpgrade(requestedNodeId)
        if (isCurrent() && onRefresh) await onRefresh()
      },
      (message) => setRetryErrorState({ nodeId: requestedNodeId, value: message }),
    )
  }

  const health = node?.health
  const autoUpgradeView =
    !isNew && node?.autoUpgrade !== undefined ? describeNodeAutoUpgrade(node.autoUpgrade, t) : null
  const canRetryAutoUpgrade = !isNew && canRetryNodeAutoUpgrade(node)
  const memUsage = health ? formatUsage(health.memFreeBytes, health.memTotalBytes, t) : null
  const diskUsage = health ? formatUsage(health.diskFreeBytes, health.diskTotalBytes, t) : null
  const uptime = formatUptime(health?.uptimeSec ?? node?.uptimeSec)
  const tools = Array.isArray(node?.tools) ? node.tools : []

  const overviewItems = node
    ? [
        [t('nodes.drawer.os'), node.os || node.platform || '--'],
        [t('nodes.drawer.arch'), node.arch || '--'],
        [t('nodes.drawer.version'), node.version || '--'],
        [t('nodes.drawer.hostname'), node.hostname || '--'],
        [t('nodes.drawer.cwd'), node.cwd || '--'],
        [t('nodes.drawer.channel'), node.hubUrl || (isLocal ? t('nodes.drawer.localIpc') : '--')],
        [t('nodes.drawer.uptime'), uptime],
      ].map(([key, val]) => ({ key: key!, value: <MonoValue>{val}</MonoValue> }))
    : []

  const systemLoadValue = health?.loadAvg
    ? `${health.loadAvg[0]?.toFixed(2) ?? '--'} / ${health.loadAvg[1]?.toFixed(2) ?? '--'} / ${health.loadAvg[2]?.toFixed(2) ?? '--'}`
    : health?.load1 !== undefined
      ? `${health.load1} / ${health.load5 ?? '--'} / ${health.load15 ?? '--'}`
      : '--'

  const healthItems = [
    [t('nodes.drawer.cpuUsage'), health?.cpuUsagePercent !== undefined ? `${health.cpuUsagePercent}%` : '--'],
    [t('nodes.drawer.systemLoad'), systemLoadValue],
    [
      t('nodes.drawer.memUsage'),
      memUsage?.label ?? (health?.memTotalBytes !== undefined ? formatBytes(health.memTotalBytes) : '--'),
    ],
    [
      t('nodes.drawer.diskSpace'),
      diskUsage?.label ?? (health?.diskTotalBytes !== undefined ? formatBytes(health.diskTotalBytes) : '--'),
    ],
  ].map(([key, val]) => ({ key: key!, value: <MonoValue>{val}</MonoValue> }))

  const guideCommandGroups: Array<{
    label: string
    commands: Array<{ text: string; copyLabel?: string }>
    hint?: string
  }> = guide
    ? [
        {
          label: t('nodes.drawer.serviceInstallLabel'),
          commands: [{ text: guide.serviceInstallCommand, copyLabel: t('nodes.drawer.copyCommand') }],
          hint: t('nodes.drawer.serviceInstallLingerHint'),
        },
        {
          label: t('nodes.drawer.oneLineLabel'),
          commands: [{ text: guide.oneLineCommand, copyLabel: t('nodes.drawer.copyCommand') }],
        },
        {
          label: t('nodes.drawer.maintenanceLabel'),
          commands: [{ text: guide.startDaemonCommand }, { text: guide.doctorCommand }],
        },
      ]
    : []

  return (
    <DetailDrawer
      open={open}
      inline={inline}
      onClose={() => {
        if (!busy.del) onClose()
      }}
      title={displayName}
      titleClassName="break-word"
      titleExtra={
        <>
          {!isNew && (
            <Badge tone={isOnline ? 'ok' : 'neutral'} icon={isOnline ? 'check' : 'circle'}>
              {isOnline ? t('common.online') : t('common.offline')}
            </Badge>
          )}
          {isLocal && <Badge tone="neutral">{t('nodes.local')}</Badge>}
          {node?.version && (
            <Badge tone="neutral" mono>
              {node.version.startsWith('v') ? node.version : `v${node.version}`}
            </Badge>
          )}
        </>
      }
      meta={!isNew && node?.id ? <MonoId value={node.id} /> : undefined}
      metaClassName="text-subtle break-word"
      aria-label={displayName}
      closeLabel={t('common.close')}
      initialFocus={isNew ? 'first-field' : 'container'}
      onSubmit={
        !isLocal || isNew
          ? () => {
              if (!busy.token && (!isNew || newNodeId.trim() !== '')) {
                void handleIssueToken()
              }
            }
          : undefined
      }
      footer={
        <Stack direction="horizontal" gap="sm" align="center" justify="between" className="flex-1">
          <div>
            {canDelete && (
              <Button
                variant="danger"
                size="sm"
                icon="trash-2"
                disabled={busy.del}
                onClick={() => setConfirmDeleteOpen(true)}
              >
                {busy.del ? t('nodes.drawer.deleting') : t('nodes.drawer.delete')}
              </Button>
            )}
          </div>
          <Button size="sm" disabled={busy.del} onClick={() => { if (!busy.del) onClose() }}>
            {t('common.close')}
          </Button>
        </Stack>
      }
      aux={
        canDelete && node ? (
          <ConfirmDialog
            open={confirmDeleteOpen}
            inline={inline}
            onOpenChange={(nextOpen) => {
              if (!nextOpen && !busy.del) setConfirmDeleteOpen(false)
            }}
            title={t('nodes.drawer.deleteConfirm.title')}
            description={t('nodes.drawer.deleteConfirm.body', { name: displayName, id: node.id })}
            confirmText={busy.del ? t('nodes.drawer.deleting') : t('nodes.drawer.deleteConfirm.confirm')}
            cancelText={t('common.cancel')}
            danger
            pending={busy.del}
            onConfirm={() => void handleConfirmDelete()}
            onCancel={() => {
              if (!busy.del) setConfirmDeleteOpen(false)
            }}
          />
        ) : undefined
      }
    >
      {!node && !isNew ? (
        <EmptyState title={t('nodes.drawer.noSelection')} />
      ) : (
        <>
          {deleteError && (
            <Callout tone="err">
              <span className="callout-text" role="alert">{deleteError}</span>
            </Callout>
          )}

          {autoUpgradeView && (
            <Callout
              tone={autoUpgradeView.tone}
              title={autoUpgradeView.detail !== undefined ? autoUpgradeView.title : undefined}
            >
              <Stack direction="vertical" gap="xs">
                <div className="callout-text break-word" role={autoUpgradeView.role}>
                  {autoUpgradeView.detail ?? autoUpgradeView.title}
                </div>
                {canRetryAutoUpgrade && (
                  <Stack direction="horizontal" gap="sm" align="center">
                    <Button
                      variant="secondary"
                      size="sm"
                      icon="rotate-ccw"
                      pending={busy.retry}
                      onClick={() => void handleRetryAutoUpgrade()}
                    >
                      {busy.retry
                        ? t('nodes.drawer.autoUpgrade.retryingAction')
                        : t('nodes.drawer.autoUpgrade.retryAction')}
                    </Button>
                  </Stack>
                )}
              </Stack>
            </Callout>
          )}

          {retryAutoUpgradeError && (
            <Callout tone="err">
              <span className="callout-text break-word" role="alert">{retryAutoUpgradeError}</span>
            </Callout>
          )}

          {!isNew && node && (
            <Card variant="subtle" title={<NodeSectionTitle icon="cpu" label={t('nodes.drawer.overview')} />}>
              <KvGrid items={overviewItems} />
            </Card>
          )}

          {!isNew && node && (
            <PluginSlot
              ownerPluginId="builtin:node"
              name={NODE_DETAIL_SECTION_SLOT}
              slotProps={{ nodeId: node.id, isLocal, isOnline, isNew: false }}
            />
          )}

          {!isNew && node && (
            <Card
              variant="subtle"
              title={<NodeSectionTitle icon="activity" label={t('nodes.drawer.healthSection')} />}
              actions={
                <Button
                  size="sm"
                  icon="activity"
                  pending={busy.health}
                  onClick={() => void handleHealthCheck()}
                >
                  {busy.health ? t('nodes.drawer.checking') : t('nodes.drawer.healthAction')}
                </Button>
              }
            >
              <KvGrid items={healthItems} />
              {healthResult && (
                <Callout tone={healthResult.updateAvailable ? 'warn' : 'ok'}>
                  <span className="callout-text" role="status">
                    {healthResult.updateAvailable
                      ? t('nodes.drawer.updateAvailable', { version: healthResult.latestVersion })
                      : t('nodes.drawer.upToDate')}
                  </span>
                </Callout>
              )}
              {healthError && (
                <Callout tone="err">
                  <span className="callout-text" role="alert">{healthError}</span>
                </Callout>
              )}
            </Card>
          )}

          {(!isLocal || isNew) && (
            <Card
              variant="subtle"
              className="border-accent"
              title={<NodeSectionTitle icon="key" label={t('nodes.drawer.enrollSection')} />}
            >
              {isNew && (
                <Field label={t('nodes.drawer.nodeId')} htmlFor="new-node-id-input" layout="horizontal">
                  <Input
                    mono
                    invalid={tokenError !== null}
                    placeholder={t('nodes.drawer.nodeIdPlaceholder')}
                    value={newNodeId}
                    onChange={(e) => setNewNodeId(e.target.value)}
                  />
                </Field>
              )}

              <Stack direction="horizontal" gap="sm" align="center">
                <Button
                  variant="primary"
                  size="sm"
                  icon="key"
                  pending={busy.token}
                  disabled={isNew && !newNodeId.trim()}
                  onClick={() => void handleIssueToken()}
                >
                  {issuedToken ? t('nodes.drawer.reissueToken') : t('nodes.drawer.issueToken')}
                </Button>
              </Stack>

              {tokenError && (
                <Callout tone="err">
                  <span className="callout-text" role="alert">{tokenError}</span>
                </Callout>
              )}

              {issuedToken && (
                <Stack direction="vertical" gap="xs">
                  <div className="text-subtle">{t('nodes.drawer.tokenLabel')}</div>
                  <CopyableCommandRow text={issuedToken} label={t('nodes.drawer.copyToken')} />
                </Stack>
              )}

              {guide && (
                <Stack direction="vertical" gap="xs">
                  <div className="text-subtle">{t('nodes.drawer.installLabel')}</div>
                  <CopyableCommandRow text={guide.installCommand} label={t('nodes.drawer.copyCommand')} />

                  <div className="node-endpoint-picker flex-col">
                    <div className="node-endpoint-header flex-between flex-wrap">
                      <span className="text-subtle">{t('nodes.drawer.hubUrlLabel')}</span>
                      {resolvedEndpoints.listenSummary && (
                        <span className="node-endpoint-listen mono text-xs">
                          {t('nodes.drawer.listenSummary', { addr: resolvedEndpoints.listenSummary })}
                        </span>
                      )}
                    </div>
                    <ToggleChipGroup label={t('nodes.drawer.hubUrlLabel')}>
                      {(showMoreEndpoints ? resolvedEndpoints.all : resolvedEndpoints.primary).map((opt) => (
                        <ToggleChip
                          key={opt.url}
                          size="sm"
                          selected={!customMode && activeEndpointUrl === opt.url}
                          onClick={() => {
                            setCustomMode(false)
                            setSelectedEndpointUrl(opt.url)
                          }}
                        >
                          <span className="node-endpoint-chip-host mono text-xs truncate">{opt.displayLabel}</span>
                          <span className="node-endpoint-chip-tag shrink-0 nowrap">
                            {formatHubEndpointTag(opt, t)}
                          </span>
                        </ToggleChip>
                      ))}
                      {resolvedEndpoints.more.length > 0 && (
                        <Button
                          variant="secondary"
                          size="sm"
                          icon={showMoreEndpoints ? 'chevron-up' : 'chevron-down'}
                          aria-expanded={showMoreEndpoints}
                          onClick={() => setShowMoreEndpoints((v) => !v)}
                        >
                          {showMoreEndpoints
                            ? t('nodes.drawer.lessEndpoints')
                            : t('nodes.drawer.moreEndpoints', { count: resolvedEndpoints.more.length })}
                        </Button>
                      )}
                      <ToggleChip
                        size="sm"
                        icon="edit"
                        selected={customMode}
                        onClick={() => {
                          if (!customMode) {
                            setCustomHubUrl((prev) => prev || activeEndpointUrl)
                            setCustomMode(true)
                          } else {
                            setCustomMode(false)
                          }
                        }}
                      >
                        {t('nodes.drawer.customEndpoint')}
                      </ToggleChip>
                    </ToggleChipGroup>
                    {customMode && (
                      <Input
                        mono
                        aria-label={t('nodes.drawer.customEndpointAria')}
                        placeholder={t('nodes.drawer.customEndpointPlaceholder')}
                        value={customHubUrl}
                        onChange={(e) => setCustomHubUrl(e.target.value)}
                      />
                    )}
                    {isLoopbackEffective && (
                      <Callout tone="warn">
                        <span className="callout-text">
                          {effectiveHubAccess?.loopbackOnly
                            ? t('nodes.drawer.loopbackOnlyWarning')
                            : t('nodes.drawer.loopbackSelectedWarning')}
                        </span>
                      </Callout>
                    )}
                  </div>

                  {guideCommandGroups.map((group) => (
                    <React.Fragment key={group.label}>
                      <div className="text-subtle">{group.label}</div>
                      {group.commands.map((cmd) => (
                        <CopyableCommandRow key={cmd.text} text={cmd.text} label={cmd.copyLabel} />
                      ))}
                      {group.hint && <div className="text-subtle">{group.hint}</div>}
                    </React.Fragment>
                  ))}
                </Stack>
              )}
            </Card>
          )}

          {!isNew && (
            <Card variant="subtle" title={<NodeSectionTitle icon="wrench" label={t('nodes.drawer.toolsSection')} />}>
              <Stack direction="horizontal" gap="xs" align="center" wrap>
                {tools.length > 0 ? (
                  tools.map((tool) => (
                    <Badge key={tool} tone="neutral" mono icon="terminal" title={t('nodes.drawer.toolTitle', { tool })}>
                      {tool}
                    </Badge>
                  ))
                ) : (
                  <span className="text-subtle">{t('nodes.toolsUnreported')}</span>
                )}
              </Stack>
            </Card>
          )}
        </>
      )}
    </DetailDrawer>
  )
}
