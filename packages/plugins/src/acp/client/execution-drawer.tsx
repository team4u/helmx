/**
 * Read-only ACP execution trajectory drawer (`AcpExecutionDrawer`).
 * Fetches `builtin:acp.inspect({ executionId })`, shows metadata, tool calls
 * (with input/output previews), thought summary, output preview, usage, and lastError,
 * and polls every 2s while open and in-flight (`running` / `awaiting_ask`).
 * Fast Refresh compliant: exports only React components and TS types.
 */
import { useEffect, useState, type ReactNode } from 'react'
import {
  Badge,
  Button,
  Callout,
  Card,
  DetailDrawer,
  EmptyState,
  HelmxIcon,
  KvGrid,
  LoadingState,
  ModelBadge,
  MonoId,
  Stack,
  StatusLight,
  formatCompactTimestamp,
  resolveLocalizedText,
  type LocalizedText,
} from '@helmx/ui'
import { usePluginContext, usePluginLocale } from '@helmx/plugin-client'
import {
  acpExecutionStatusTone,
  acpToolCallStatusTone,
  formatAcpUsageText,
  isActiveAcpStatus,
  parseAcpInspectOutput,
  type AcpInspectDto,
} from './execution-models.ts'
import {
  turnTraceToInspectDto,
  type AcpTurnTrace,
} from './turn-models.ts'
import {
  ACP_EXEC_DRAWER_DEFAULT_TITLE,
  ACP_EXEC_DRAWER_ERROR,
  ACP_EXEC_DRAWER_ERROR_TITLE,
  ACP_EXEC_DRAWER_KV_CWD,
  ACP_EXEC_DRAWER_KV_EXECUTION,
  ACP_EXEC_DRAWER_KV_MCP,
  ACP_EXEC_DRAWER_KV_MODEL,
  ACP_EXEC_DRAWER_KV_NODE,
  ACP_EXEC_DRAWER_KV_RUNTIME,
  ACP_EXEC_DRAWER_KV_UPDATED,
  ACP_EXEC_DRAWER_KV_USAGE,
  ACP_EXEC_DRAWER_LOADING,
  ACP_EXEC_DRAWER_OUTPUT_EMPTY,
  ACP_EXEC_DRAWER_OUTPUT_TITLE,
  ACP_EXEC_DRAWER_REFRESH,
  ACP_EXEC_DRAWER_THOUGHT_TITLE,
  ACP_EXEC_DRAWER_TOOLS_EMPTY,
  ACP_EXEC_DRAWER_TOOLS_TITLE,
  ACP_EXEC_DRAWER_TOOL_INPUT,
  ACP_EXEC_DRAWER_TOOL_OUTPUT,
  acpExecutionStatusLabel,
  acpMcpStatusLabel,
  acpToolStatusLabel,
} from './copy.ts'

const POLL_INTERVAL_MS = 2_000

export interface AcpExecutionDrawerProps {
  open: boolean
  executionId?: string
  /** Direct turn trace from `acp_turns` sessionDoc (bypasses `inspect` RPC & polling). */
  turn?: AcpTurnTrace
  agentType?: string
  label?: string
  nodeId?: string
  fallbackStatus?: string
  onClose: () => void
  /** Render drawer inline without portal (for isolated DOM tests). */
  inline?: boolean
}

export function AcpExecutionDrawer({
  open,
  executionId,
  turn,
  agentType,
  label,
  nodeId,
  fallbackStatus,
  onClose,
  inline,
}: AcpExecutionDrawerProps): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = (text: LocalizedText): string => resolveLocalizedText(text, locale)

  const isDirectTurn = turn !== undefined
  const resolvedExecutionId = turn?.turnId ?? executionId ?? ''

  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const [fetchedData, setFetchedData] = useState<AcpInspectDto | undefined>(undefined)
  const [fetchNonce, setFetchNonce] = useState(0)

  // Reset cached payload if the target executionId changes.
  useEffect(() => {
    setFetchedData(undefined)
    setError(undefined)
  }, [resolvedExecutionId, isDirectTurn])

  useEffect(() => {
    if (!open || isDirectTurn || resolvedExecutionId === '') return
    let cancelled = false
    setLoading(true)
    setError(undefined)
    void ctx
      .callAction('inspect', { executionId: resolvedExecutionId })
      .then((res) => {
        if (cancelled) return
        const parsed = parseAcpInspectOutput(res)
        if (parsed === undefined) {
          setError(t(ACP_EXEC_DRAWER_ERROR))
        } else {
          setFetchedData(parsed)
        }
      })
      .catch((err: unknown) => {
        if (cancelled) return
        setError(err instanceof Error ? err.message : String(err))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [ctx, open, isDirectTurn, resolvedExecutionId, fetchNonce])

  const data: AcpInspectDto | undefined = isDirectTurn ? turnTraceToInspectDto(turn) : fetchedData
  const effectiveStatus = data?.status ?? fallbackStatus
  const shouldPoll = !isDirectTurn && open && !loading && error === undefined && isActiveAcpStatus(data?.status)

  useEffect(() => {
    if (!shouldPoll) return
    const timer = setTimeout(() => {
      setFetchNonce((n) => n + 1)
    }, POLL_INTERVAL_MS)
    return () => {
      clearTimeout(timer)
    }
  }, [shouldPoll, fetchNonce])

  const runtimeLabel = data ? `acp:${data.agentId}` : agentType
  const effectiveNodeId = data?.nodeId ?? nodeId
  const drawerTitle =
    label && label.trim() !== ''
      ? label.trim()
      : turn?.agentName && turn.agentName.trim() !== ''
        ? turn.agentName.trim()
        : t(ACP_EXEC_DRAWER_DEFAULT_TITLE)

  const kvItems: Array<{ key: ReactNode; value: ReactNode }> = [
    ...(runtimeLabel ? [{ key: t(ACP_EXEC_DRAWER_KV_RUNTIME), value: <Badge tone="accent" mono>{runtimeLabel}</Badge> }] : []),
    ...(resolvedExecutionId !== '' ? [{ key: t(ACP_EXEC_DRAWER_KV_EXECUTION), value: <MonoId value={resolvedExecutionId} /> }] : []),
    ...(effectiveNodeId ? [{ key: t(ACP_EXEC_DRAWER_KV_NODE), value: <span className="mono">{effectiveNodeId}</span> }] : []),
    ...(data?.cwd ? [{ key: t(ACP_EXEC_DRAWER_KV_CWD), value: <span className="mono break-word">{data.cwd}</span> }] : []),
    ...(data?.model ? [{ key: t(ACP_EXEC_DRAWER_KV_MODEL), value: <ModelBadge model={data.model} thinkingLevel={data.thinkingLevel} /> }] : []),
    ...(turn !== undefined
      ? [
          {
            key: t(ACP_EXEC_DRAWER_KV_MCP),
            value: (
              <Badge tone={turn.mcpStatus === 'mounted' ? 'ok' : turn.mcpStatus === 'hub_url_missing' ? 'warn' : 'neutral'}>
                {acpMcpStatusLabel(turn.mcpStatus, locale)}
              </Badge>
            ),
          },
        ]
      : []),
    ...(data?.usage ? [{ key: t(ACP_EXEC_DRAWER_KV_USAGE), value: <span className="mono tabular-nums">{formatAcpUsageText(data.usage)}</span> }] : []),
    ...(data?.updatedAt !== undefined && data.updatedAt > 0
      ? [{ key: t(ACP_EXEC_DRAWER_KV_UPDATED), value: <span className="tabular-nums">{formatCompactTimestamp(data.updatedAt)}</span> }]
      : []),
  ]

  return (
    <DetailDrawer
      open={open}
      onClose={onClose}
      inline={inline}
      title={drawerTitle}
      titleExtra={
        <Stack direction="horizontal" gap="xs" align="center">
          {runtimeLabel ? <Badge tone="accent" mono>{runtimeLabel}</Badge> : null}
          {effectiveStatus ? (
            <StatusLight
              tone={acpExecutionStatusTone(effectiveStatus)}
              label={acpExecutionStatusLabel(effectiveStatus, locale)}
            />
          ) : null}
        </Stack>
      }
      meta={resolvedExecutionId !== '' ? <MonoId value={resolvedExecutionId} /> : undefined}
      footer={
        !isDirectTurn ? (
          <Button
            variant="secondary"
            size="sm"
            icon="rotate-cw"
            pending={loading}
            onClick={() => setFetchNonce((n) => n + 1)}
          >
            {t(ACP_EXEC_DRAWER_REFRESH)}
          </Button>
        ) : undefined
      }
    >
      {loading && data === undefined ? (
        <LoadingState label={t(ACP_EXEC_DRAWER_LOADING)} />
      ) : (
        <Stack gap="md" className="acp-exec-drawer-body">
          {error ? (
            <Callout tone="err" title={t(ACP_EXEC_DRAWER_ERROR)}>
              <p className="acp-exec-error-text break-word">{error}</p>
            </Callout>
          ) : null}

          {data?.lastError ? (
            <Callout tone="err" title={t(ACP_EXEC_DRAWER_ERROR_TITLE)}>
              <p className="acp-exec-error-text break-word">{data.lastError}</p>
            </Callout>
          ) : null}

          {kvItems.length > 0 ? (
            <Card variant="subtle">
              <KvGrid items={kvItems} />
            </Card>
          ) : null}

          <Stack gap="xs">
            <div className="acp-exec-section-head">
              <span className="acp-exec-section-title">{t(ACP_EXEC_DRAWER_TOOLS_TITLE)}</span>
              <Badge tone="neutral" className="tabular-nums">{data?.toolCalls.length ?? 0}</Badge>
            </div>
            {data && data.toolCalls.length > 0 ? (
              <div className="acp-exec-tool-list">
                {data.toolCalls.map((tc) => {
                  const primaryTitle = tc.title ?? tc.kind ?? tc.toolCallId
                  const showKindBadge = tc.kind !== undefined && tc.kind !== primaryTitle
                  return (
                    <div key={tc.toolCallId} className="acp-exec-tool-item">
                      <div className="acp-exec-tool-head">
                        <span className="acp-exec-tool-title-wrap">
                          <HelmxIcon name="wrench" size={13} />
                          <span className="acp-exec-tool-title mono break-word">{primaryTitle}</span>
                          {showKindBadge ? <Badge tone="neutral" mono>{tc.kind}</Badge> : null}
                        </span>
                        <StatusLight
                          tone={acpToolCallStatusTone(tc.status)}
                          label={acpToolStatusLabel(tc.status, locale)}
                        />
                      </div>
                      {tc.inputPreview !== undefined || tc.outputPreview !== undefined ? (
                        <div className="acp-exec-tool-io">
                          {tc.inputPreview !== undefined ? (
                            <div className="acp-exec-tool-io-block">
                              <span className="acp-exec-tool-io-label">{t(ACP_EXEC_DRAWER_TOOL_INPUT)}</span>
                              <pre className="acp-exec-pre acp-exec-pre-compact break-word">{tc.inputPreview}</pre>
                            </div>
                          ) : null}
                          {tc.outputPreview !== undefined ? (
                            <div className="acp-exec-tool-io-block">
                              <span className="acp-exec-tool-io-label">{t(ACP_EXEC_DRAWER_TOOL_OUTPUT)}</span>
                              <pre className="acp-exec-pre acp-exec-pre-compact break-word">{tc.outputPreview}</pre>
                            </div>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  )
                })}
              </div>
            ) : (
              <EmptyState compact title={t(ACP_EXEC_DRAWER_TOOLS_EMPTY)} />
            )}
          </Stack>

          {data?.thoughtSummary ? (
            <Stack gap="xs">
              <span className="acp-exec-section-title">{t(ACP_EXEC_DRAWER_THOUGHT_TITLE)}</span>
              <Card variant="subtle">
                <pre className="acp-exec-pre break-word">{data.thoughtSummary}</pre>
              </Card>
            </Stack>
          ) : null}

          <Stack gap="xs">
            <span className="acp-exec-section-title">{t(ACP_EXEC_DRAWER_OUTPUT_TITLE)}</span>
            {data?.outputPreview ? (
              <Card variant="subtle">
                <pre className="acp-exec-pre break-word">{data.outputPreview}</pre>
              </Card>
            ) : (
              <EmptyState compact title={t(ACP_EXEC_DRAWER_OUTPUT_EMPTY)} />
            )}
          </Stack>
        </Stack>
      )}
    </DetailDrawer>
  )
}
