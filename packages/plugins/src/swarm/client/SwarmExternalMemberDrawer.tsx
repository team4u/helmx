/**
 * Read-only trajectory detail drawer for external Swarm members (Fast Refresh compliant: components & types only).
 */
import { useEffect, useState, type ReactNode } from 'react'
import type { HelmxLocale } from '@helmx/protocol/browser'
import {
  Badge, Button, Callout, Card, DetailDrawer, EmptyState, HelmxIcon, KvGrid, List, ListRow, LoadingState,
  ModelBadge, MonoId, Stack, StatusLight, resolveLocalizedText, type LocalizedText, type StatusLightTone,
} from '@helmx/ui'
import { usePluginContext } from '@helmx/plugin-client'
import { isPlainObject } from './board-model.ts'
import type { SwarmPanelMemberRow } from './model-panel.ts'
import * as C from './copy.ts'

interface ExternalToolCallView {
  id: string
  name: string
  status: 'running' | 'completed' | 'failed'
  title?: string
  detail?: string
}

interface ExternalUsageView {
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  totalTokens?: number
}

interface ExternalInspectPayload {
  agentType?: string
  executionId?: string
  nodeId?: string
  cwd?: string
  model?: string
  thinkingLevel?: string
  status: string
  doing: string | null
  completionSeq: number
  worktreeId?: string
  toolCalls: ExternalToolCallView[]
  thoughtSummary?: string
  outputPreview: string
  usage?: ExternalUsageView
  lastError?: string
}

export interface SwarmExternalMemberDrawerProps {
  locale: HelmxLocale
  groupId: string
  conversationId: number | undefined
  member: SwarmPanelMemberRow | undefined
  onClose: () => void
}

const LIVE_STATE_TONE: Record<string, StatusLightTone> = {
  working: 'working',
  blocked: 'blocked',
  error: 'failed',
  done: 'done',
  missing: 'pending',
  idle: 'idle',
}

const TOOL_STATUS_TONE: Record<ExternalToolCallView['status'], StatusLightTone> = {
  running: 'working',
  completed: 'done',
  failed: 'failed',
}

function parseToolCalls(raw: unknown): ExternalToolCallView[] {
  if (!Array.isArray(raw)) return []
  const out: ExternalToolCallView[] = []
  for (const item of raw) {
    if (!isPlainObject(item) || typeof item['id'] !== 'string' || typeof item['name'] !== 'string') continue
    const status = item['status']
    if (status !== 'running' && status !== 'completed' && status !== 'failed') continue
    out.push({
      id: item['id'],
      name: item['name'],
      status,
      ...(typeof item['title'] === 'string' && item['title'].trim() ? { title: item['title'] } : {}),
      ...(typeof item['detail'] === 'string' && item['detail'].trim() ? { detail: item['detail'] } : {}),
    })
  }
  return out
}

function parseUsage(raw: unknown): ExternalUsageView | undefined {
  if (!isPlainObject(raw)) return undefined
  const num = (k: string): number | undefined =>
    typeof raw[k] === 'number' && Number.isFinite(raw[k]) ? raw[k] : undefined
  const u: ExternalUsageView = {
    ...(num('inputTokens') !== undefined ? { inputTokens: num('inputTokens') } : {}),
    ...(num('outputTokens') !== undefined ? { outputTokens: num('outputTokens') } : {}),
    ...(num('cacheReadTokens') !== undefined ? { cacheReadTokens: num('cacheReadTokens') } : {}),
    ...(num('cacheWriteTokens') !== undefined ? { cacheWriteTokens: num('cacheWriteTokens') } : {}),
    ...(num('totalTokens') !== undefined ? { totalTokens: num('totalTokens') } : {}),
  }
  return Object.keys(u).length > 0 ? u : undefined
}

function parseInspectPayload(raw: unknown): ExternalInspectPayload | undefined {
  if (!isPlainObject(raw) || typeof raw['status'] !== 'string' || typeof raw['completionSeq'] !== 'number') {
    return undefined
  }
  const usage = parseUsage(raw['usage'])
  return {
    ...(typeof raw['agentType'] === 'string' ? { agentType: raw['agentType'] } : {}),
    ...(typeof raw['executionId'] === 'string' ? { executionId: raw['executionId'] } : {}),
    ...(typeof raw['nodeId'] === 'string' ? { nodeId: raw['nodeId'] } : {}),
    ...(typeof raw['cwd'] === 'string' ? { cwd: raw['cwd'] } : {}),
    ...(typeof raw['model'] === 'string' ? { model: raw['model'] } : {}),
    ...(typeof raw['thinkingLevel'] === 'string' ? { thinkingLevel: raw['thinkingLevel'] } : {}),
    status: raw['status'],
    doing: typeof raw['doing'] === 'string' ? raw['doing'] : null,
    completionSeq: raw['completionSeq'],
    ...(typeof raw['worktreeId'] === 'string' ? { worktreeId: raw['worktreeId'] } : {}),
    toolCalls: parseToolCalls(raw['toolCalls']),
    ...(typeof raw['thoughtSummary'] === 'string' && raw['thoughtSummary'].trim() ? { thoughtSummary: raw['thoughtSummary'] } : {}),
    outputPreview: typeof raw['outputPreview'] === 'string' ? raw['outputPreview'] : '',
    ...(usage !== undefined ? { usage } : {}),
    ...(typeof raw['lastError'] === 'string' && raw['lastError'].trim() ? { lastError: raw['lastError'] } : {}),
  }
}

function formatUsageText(usage: ExternalUsageView): string {
  const parts: string[] = []
  if (usage.inputTokens !== undefined) parts.push(`in ${usage.inputTokens.toLocaleString()}`)
  if (usage.outputTokens !== undefined) parts.push(`out ${usage.outputTokens.toLocaleString()}`)
  if (usage.cacheReadTokens !== undefined && usage.cacheReadTokens > 0) parts.push(`cache ${usage.cacheReadTokens.toLocaleString()}`)
  if (usage.totalTokens !== undefined) parts.push(`total ${usage.totalTokens.toLocaleString()}`)
  return parts.join(' · ')
}

export function SwarmExternalMemberDrawer({
  locale,
  groupId,
  conversationId,
  member,
  onClose,
}: SwarmExternalMemberDrawerProps): ReactNode {
  const ctx = usePluginContext()
  const t = (text: LocalizedText): string => resolveLocalizedText(text, locale)

  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const [data, setData] = useState<ExternalInspectPayload | undefined>(undefined)
  const [reloadNonce, setReloadNonce] = useState(0)

  const memberName = member?.name
  useEffect(() => {
    if (!memberName) {
      setData(undefined)
      setError(undefined)
      setLoading(false)
      return
    }
    let cancelled = false
    setLoading(true)
    setError(undefined)
    void ctx
      .callAction(
        'inspect_worker',
        { groupId, name: memberName },
        conversationId !== undefined ? { conversationId } : undefined,
      )
      .then((res) => {
        if (cancelled) return
        const parsed = parseInspectPayload(res)
        if (!parsed) setError(t(C.EXTERNAL_DRAWER_ERROR))
        else setData(parsed)
      })
      .catch((err: unknown) => {
        if (cancelled) return
        setError(err instanceof Error ? err.message : String(err))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => { cancelled = true }
  }, [ctx, groupId, memberName, conversationId, reloadNonce])

  const open = member !== undefined
  const effectiveStatus = data?.status ?? member?.liveState ?? 'idle'
  const effectiveAgentType = data?.agentType ?? member?.agentType
  const effectiveExecutionId = data?.executionId ?? member?.executionId
  const effectiveModel = data?.model ?? member?.model
  const effectiveThinking = data?.thinkingLevel ?? member?.thinkingLevel
  const effectiveWorktree = data?.worktreeId ?? member?.worktreeId

  const kvItems: Array<{ key: ReactNode; value: ReactNode }> = member
    ? [
        ...(effectiveAgentType ? [{ key: t(C.EXTERNAL_DRAWER_KV_RUNTIME), value: <Badge tone="accent" mono>{effectiveAgentType}</Badge> }] : []),
        ...(effectiveExecutionId ? [{ key: t(C.EXTERNAL_DRAWER_KV_EXECUTION), value: <MonoId value={effectiveExecutionId} /> }] : []),
        { key: t(C.EXTERNAL_DRAWER_KV_NODE), value: <span className="mono">{data?.nodeId ?? member.nodeId}</span> },
        ...(data?.cwd ? [{ key: t(C.EXTERNAL_DRAWER_KV_CWD), value: <span className="mono break-word">{data.cwd}</span> }] : []),
        ...(effectiveModel ? [{ key: t(C.EXTERNAL_DRAWER_KV_MODEL), value: <ModelBadge model={effectiveModel} thinkingLevel={effectiveThinking} /> }] : []),
        ...(effectiveWorktree ? [{ key: t(C.EXTERNAL_DRAWER_KV_WORKTREE), value: <span className="mono break-word">{effectiveWorktree}</span> }] : []),
        { key: t(C.EXTERNAL_DRAWER_KV_TURNS), value: <span className="mono tabular-nums">{data?.completionSeq ?? member.turnCount ?? 0}</span> },
        ...(data?.usage ? [{ key: t(C.EXTERNAL_DRAWER_KV_USAGE), value: <span className="mono tabular-nums">{formatUsageText(data.usage)}</span> }] : []),
      ]
    : []

  return (
    <DetailDrawer
      open={open}
      onClose={onClose}
      title={member ? `@${member.name}` : ''}
      titleExtra={
        member ? (
          <Stack direction="horizontal" gap="xs" align="center">
            {effectiveAgentType ? <Badge tone="accent" mono>{effectiveAgentType}</Badge> : null}
            <StatusLight
              tone={LIVE_STATE_TONE[effectiveStatus] ?? 'pending'}
              label={C.memberLiveStateLabel((effectiveStatus in LIVE_STATE_TONE ? effectiveStatus : 'idle') as SwarmPanelMemberRow['liveState'], locale)}
            />
          </Stack>
        ) : undefined
      }
      meta={effectiveExecutionId ? <MonoId value={effectiveExecutionId} /> : undefined}
      footer={
        member ? (
          <Button
            variant="secondary"
            size="sm"
            icon="rotate-cw"
            pending={loading}
            onClick={() => setReloadNonce((n) => n + 1)}
          >
            {t(C.EXTERNAL_DRAWER_REFRESH)}
          </Button>
        ) : undefined
      }
    >
      {loading && !data ? (
        <LoadingState label={t(C.EXTERNAL_DRAWER_LOADING)} />
      ) : (
        <Stack gap="md" className="sw-ext-drawer-body">
          {error ? (
            <Callout tone="err" title={t(C.EXTERNAL_DRAWER_ERROR)}>
              <p className="sw-panel-error-text break-word">{error}</p>
            </Callout>
          ) : null}

          {data?.lastError ? (
            <Callout tone="err" title={t(C.EXTERNAL_DRAWER_ERROR_TITLE)}>
              <p className="sw-panel-error-text break-word">{data.lastError}</p>
            </Callout>
          ) : null}

          {kvItems.length > 0 ? (
            <Card variant="subtle">
              <KvGrid items={kvItems} />
            </Card>
          ) : null}

          <Stack gap="xs">
            <div className="sw-panel-section-head flex-between">
              <span className="sw-panel-section-title text-sm">{t(C.EXTERNAL_DRAWER_TOOLS_TITLE)}</span>
              <Badge tone="neutral" className="tabular-nums">{data?.toolCalls.length ?? 0}</Badge>
            </div>
            {data && data.toolCalls.length > 0 ? (
              <List density="compact">
                {data.toolCalls.map((tc) => (
                  <ListRow
                    key={tc.id}
                    leading={<HelmxIcon name="wrench" size={13} />}
                    title={<span className="mono">{tc.name}</span>}
                    description={tc.title ?? tc.detail}
                    status={
                      <StatusLight
                        tone={TOOL_STATUS_TONE[tc.status]}
                        label={C.externalToolStatusLabel(tc.status, locale)}
                      />
                    }
                  />
                ))}
              </List>
            ) : (
              <EmptyState compact title={t(C.EXTERNAL_DRAWER_TOOLS_EMPTY)} />
            )}
          </Stack>

          {data?.thoughtSummary ? (
            <Stack gap="xs">
              <span className="sw-panel-section-title text-sm">{t(C.EXTERNAL_DRAWER_THOUGHT_TITLE)}</span>
              <Card variant="subtle">
                <pre className="sw-ext-drawer-pre break-word">{data.thoughtSummary}</pre>
              </Card>
            </Stack>
          ) : null}

          <Stack gap="xs">
            <span className="sw-panel-section-title text-sm">{t(C.EXTERNAL_DRAWER_OUTPUT_TITLE)}</span>
            {data?.outputPreview ? (
              <Card variant="subtle">
                <pre className="sw-ext-drawer-pre break-word">{data.outputPreview}</pre>
              </Card>
            ) : (
              <EmptyState compact title={t(C.EXTERNAL_DRAWER_OUTPUT_EMPTY)} />
            )}
          </Stack>
        </Stack>
      )}
    </DetailDrawer>
  )
}
