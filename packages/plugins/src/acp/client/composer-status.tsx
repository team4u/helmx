/**
 * Read-only ACP runtime & MCP status pill (`COMPOSER_STATUS_SLOT`) for `builtin:acp`.
 * Shown whenever the current conversation or standby draft resolves to an `acp/*` model
 * (including via `tier/*`): displays honest process state (warm / standby / running / awaiting)
 * and honest MCP mount state (`MCP 已挂载` / `仅原生工具` / `远端未配置 Hub URL`).
 * Fast Refresh compliant: exports only React components and TS types.
 */
import './styles.css'
import { useMemo, type ReactNode } from 'react'
import type { ComposerStatusSlotProps } from '@helmx/protocol/browser'
import { HelmxIcon, StatusLight } from '@helmx/ui'
import {
  useHostModels,
  usePluginDoc,
  usePluginLocale,
  usePluginSessionDoc,
} from '@helmx/plugin-client'
import {
  ACP_BADGE_LABEL,
  acpMcpStatusLabel,
  acpProcessStateLabel,
} from './copy.ts'
import { ACP_AGENTS_DOC, parseAgentsDoc } from './models.ts'
import {
  ACP_RUNTIME_SESSION_DOC,
  ACP_TURNS_SESSION_DOC,
  acpProcessStateTone,
  parseAcpRuntimeDoc,
  parseAcpTurnsDoc,
  resolveEffectiveAcpModel,
  type AcpMcpStatus,
  type AcpProcessState,
} from './turn-models.ts'

export function AcpComposerStatus(props: ComposerStatusSlotProps): ReactNode {
  const locale = usePluginLocale()
  const hostModels = useHostModels()
  const conversationId = props.conversation?.id
  const rawModel = props.conversation?.model || props.effectiveModel

  const resolved = useMemo(
    () => resolveEffectiveAcpModel(rawModel, hostModels?.modelTiers),
    [rawModel, hostModels?.modelTiers],
  )

  const rawRuntime = usePluginSessionDoc<unknown>(ACP_RUNTIME_SESSION_DOC, {
    conversationId,
  })
  const rawTurns = usePluginSessionDoc<unknown>(ACP_TURNS_SESSION_DOC, {
    conversationId,
  })
  const rawAgents = usePluginDoc(ACP_AGENTS_DOC)

  const runtime = useMemo(() => parseAcpRuntimeDoc(rawRuntime), [rawRuntime])
  const turnsDoc = useMemo(() => parseAcpTurnsDoc(rawTurns), [rawTurns])
  const agents = useMemo(() => parseAgentsDoc(rawAgents), [rawAgents])

  if (resolved === null) return null

  const matchingRuntime = runtime !== null && runtime.agentId === resolved.agentId ? runtime : null
  const matchingActiveTurn =
    turnsDoc?.activeTurn !== null &&
    turnsDoc?.activeTurn !== undefined &&
    turnsDoc.activeTurn.agentId === resolved.agentId
      ? turnsDoc.activeTurn
      : null
  const matchingBinding =
    turnsDoc?.lastBinding !== undefined && turnsDoc.lastBinding.agentId === resolved.agentId
      ? turnsDoc.lastBinding
      : null
  const matchedAgent = agents.find((a) => a.id === resolved.agentId)

  const processState: AcpProcessState = matchingRuntime
    ? matchingRuntime.processState
    : matchingActiveTurn
      ? (matchingActiveTurn.status === 'awaiting_ask' ? 'awaiting_ask' : 'running')
      : 'standby'

  const mcpStatus: AcpMcpStatus | undefined =
    matchingRuntime?.mcpStatus ??
    matchingActiveTurn?.mcpStatus ??
    matchingBinding?.mcpStatus ??
    (matchedAgent?.lastProbe?.supportsMcpHttp === false ? 'unsupported' : undefined)

  const stateLabel = acpProcessStateLabel(processState, locale)
  const mcpLabel = mcpStatus !== undefined ? acpMcpStatusLabel(mcpStatus, locale) : undefined
  const tone = acpProcessStateTone(processState)
  const fullLabel = [ACP_BADGE_LABEL, stateLabel, mcpLabel].filter(Boolean).join(' · ')

  return (
    <span
      className="acp-composer-status"
      role="status"
      data-process-state={processState}
      data-mcp-status={mcpStatus}
      title={fullLabel}
    >
      <HelmxIcon name="cpu" size={11} className="acp-composer-status-icon" />
      <StatusLight tone={tone} size="sm" decorative />
      <span className="acp-composer-status-tag">{ACP_BADGE_LABEL}</span>
      <span className="acp-composer-status-sep" aria-hidden="true">·</span>
      <span className="acp-composer-status-state">{stateLabel}</span>
      {mcpLabel !== undefined ? (
        <>
          <span className="acp-composer-status-sep" aria-hidden="true">·</span>
          <span
            className={`acp-composer-status-mcp${mcpStatus === 'hub_url_missing' ? ' acp-composer-status-mcp--warn' : ''}`}
          >
            {mcpLabel}
          </span>
        </>
      ) : null}
    </span>
  )
}
