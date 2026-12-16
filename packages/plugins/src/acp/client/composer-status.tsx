/**
 * Quiet Surface ACP context occupancy pill and details popover (`COMPOSER_STATUS_SLOT`): ordinary occupancy
 * renders an icon-only entry (reading on hover / in the popover); capacity tones and a missing Hub MCP URL
 * keep the textual hint.
 * Fast Refresh compliant: exports only React components and TS types.
 */
import './styles.css'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { ComposerStatusSlotProps } from '@helmx/protocol/browser'
import {
  Badge,
  HelmxIcon,
  IconButton,
  Popover,
  PopoverClose,
  PopoverContent,
  PopoverHeader,
  PopoverTrigger,
  StatusLight,
  resolveLocalizedText,
  type LocalizedText,
} from '@helmx/ui'
import { useHostModels, usePluginDoc, usePluginLocale, usePluginSessionDoc } from '@helmx/plugin-client'
import {
  ACP_CONTEXT_CLOSE,
  ACP_CONTEXT_CWD_LABEL,
  ACP_CONTEXT_MCP_MISSING_PILL,
  ACP_CONTEXT_NODE_LABEL,
  ACP_CONTEXT_NO_WINDOW_NOTE,
  ACP_CONTEXT_OCCUPANCY_HEADING,
  ACP_CONTEXT_POPOVER_TITLE,
  ACP_CONTEXT_RUNTIME_HEADING,
  ACP_CONTEXT_SOURCE_NOTE,
  ACP_CONTEXT_UNREPORTED,
  ACP_CONTEXT_UNREPORTED_NOTE,
  ACP_CONTEXT_USAGE_CACHE_READ,
  ACP_CONTEXT_USAGE_HEADING,
  ACP_CONTEXT_USAGE_IN,
  ACP_CONTEXT_USAGE_OUT,
  ACP_CONTEXT_USAGE_THOUGHT,
  acpContextPillAriaLabel,
  acpMcpStatusLabel,
  acpProcessStateLabel,
} from './copy.ts'
import { ACP_AGENTS_DOC, parseAgentsDoc } from './models.ts'
import {
  ACP_RUNTIME_SESSION_DOC,
  ACP_TURNS_SESSION_DOC,
  acpProcessStateTone,
  formatAcpContextTokens,
  isQuietAcpContextPill,
  parseAcpRuntimeDoc,
  parseAcpTurnsDoc,
  resolveAcpContextOccupancy,
  resolveAcpContextPillDisplay,
  resolveEffectiveAcpModel,
  type AcpMcpStatus,
  type AcpProcessState,
} from './turn-models.ts'

export interface AcpComposerStatusProps extends ComposerStatusSlotProps {
  inlinePopover?: boolean
}

export function AcpComposerStatus(props: AcpComposerStatusProps): ReactNode {
  const locale = usePluginLocale()
  const t = (text: LocalizedText): string => resolveLocalizedText(text, locale)
  const hostModels = useHostModels()
  const conversationId = props.conversation?.id
  const rawModel = props.conversation?.model || props.effectiveModel

  const resolved = useMemo(() => resolveEffectiveAcpModel(rawModel, hostModels?.modelTiers), [rawModel, hostModels?.modelTiers])
  const rawRuntime = usePluginSessionDoc<unknown>(ACP_RUNTIME_SESSION_DOC, { conversationId })
  const rawTurns = usePluginSessionDoc<unknown>(ACP_TURNS_SESSION_DOC, { conversationId })
  const rawAgents = usePluginDoc(ACP_AGENTS_DOC)

  const runtime = useMemo(() => parseAcpRuntimeDoc(rawRuntime), [rawRuntime])
  const turnsDoc = useMemo(() => parseAcpTurnsDoc(rawTurns), [rawTurns])
  const agents = useMemo(() => parseAgentsDoc(rawAgents), [rawAgents])

  const [open, setOpen] = useState(false)
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const prevConvRef = useRef(conversationId)

  useEffect(() => {
    if (prevConvRef.current === conversationId) return
    prevConvRef.current = conversationId
    setOpen(false)
  }, [conversationId])

  if (resolved === null) return null

  const matchingRuntime = runtime?.agentId === resolved.agentId ? runtime : null
  const matchingActiveTurn = matchingRuntime?.activeTurn?.agentId === resolved.agentId ? matchingRuntime.activeTurn : null
  const matchingBinding = turnsDoc?.lastBinding?.agentId === resolved.agentId ? turnsDoc.lastBinding : null
  const latestArchivedTurn = turnsDoc?.turns ? [...turnsDoc.turns].reverse().find((x) => x.agentId === resolved.agentId) ?? null : null
  const matchedAgent = agents.find((a) => a.id === resolved.agentId)

  const processState: AcpProcessState = matchingRuntime
    ? matchingRuntime.processState
    : matchingActiveTurn
      ? matchingActiveTurn.status === 'awaiting_ask' ? 'awaiting_ask' : 'running'
      : 'standby'

  const mcpStatus: AcpMcpStatus | undefined =
    matchingRuntime?.mcpStatus ??
    matchingActiveTurn?.mcpStatus ??
    matchingBinding?.mcpStatus ??
    (matchedAgent?.lastProbe?.supportsMcpHttp === false ? 'unsupported' : undefined)

  const occupancy = resolveAcpContextOccupancy(matchingRuntime, matchingActiveTurn, matchingBinding)
  const display = resolveAcpContextPillDisplay(occupancy, mcpStatus, t(ACP_CONTEXT_MCP_MISSING_PILL))
  if (display === null) return null

  const agentName = matchingRuntime?.agentName ?? matchingActiveTurn?.agentName ?? matchingBinding?.agentName ?? matchedAgent?.name ?? resolved.agentId
  const nodeId = matchingRuntime?.nodeId ?? matchingActiveTurn?.nodeId ?? matchingBinding?.nodeId
  const cwd = matchingRuntime?.cwd || matchingActiveTurn?.cwd || matchingBinding?.cwd || undefined
  const latestUsage = matchingActiveTurn?.usage ?? latestArchivedTurn?.usage

  const stateLabel = acpProcessStateLabel(processState, locale)
  const mcpLabel = mcpStatus ? acpMcpStatusLabel(mcpStatus, locale) : undefined
  const pillToneClass = display.tone === 'err' ? ' helmx-toolbar-pill--err' : display.tone === 'warn' ? ' helmx-toolbar-pill--warn' : ''
  // Quiet Surface: ordinary occupancy collapses to an icon-only entry; the reading stays in `aria-label` / `title` and the popover.
  const quiet = isQuietAcpContextPill(display)
  const triggerAria = acpContextPillAriaLabel({
    displayText: display.text,
    agentName,
    processStateLabel: stateLabel,
    ...(mcpLabel ? { mcpStatusLabel: mcpLabel } : {}),
    locale,
  })
  const occupancySummary =
    display.isOccupancy && display.windowLabel && display.usedLabel && display.percent !== undefined
      ? `${display.usedLabel} / ${display.windowLabel} (${display.percent.toFixed(1)}%)`
      : display.isOccupancy && display.usedLabel
        ? display.usedLabel
        : t(ACP_CONTEXT_UNREPORTED)
  const occupancyNote = !display.isOccupancy
    ? t(ACP_CONTEXT_UNREPORTED_NOTE)
    : display.windowLabel
      ? t(ACP_CONTEXT_SOURCE_NOTE)
      : t(ACP_CONTEXT_NO_WINDOW_NOTE)
  const mcpBadgeTone = mcpStatus === 'mounted' ? 'ok' : mcpStatus === 'hub_url_missing' ? 'warn' : 'neutral'

  const usageItems: Array<[LocalizedText, number]> = latestUsage
    ? [
        [ACP_CONTEXT_USAGE_IN, latestUsage.inputTokens],
        ...(latestUsage.cacheReadTokens && latestUsage.cacheReadTokens > 0 ? [[ACP_CONTEXT_USAGE_CACHE_READ, latestUsage.cacheReadTokens] as [LocalizedText, number]] : []),
        [ACP_CONTEXT_USAGE_OUT, latestUsage.outputTokens],
        ...(latestUsage.thoughtTokens && latestUsage.thoughtTokens > 0 ? [[ACP_CONTEXT_USAGE_THOUGHT, latestUsage.thoughtTokens] as [LocalizedText, number]] : []),
      ]
    : []

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={`helmx-toolbar-pill acp-context-trigger${pillToneClass}`}
          aria-label={triggerAria}
          title={triggerAria}
          data-process-state={processState}
          data-mcp-status={mcpStatus}
          data-acp-context-quiet={quiet ? 'true' : undefined}
        >
          {quiet ? <HelmxIcon name="cpu" size={11} /> : <span className={display.isOccupancy ? 'truncate mono tabular-nums' : 'truncate'}>{display.text}</span>}
          {display.showMcpWarningDot ? (
            <span data-acp-mcp-warn-dot="true">
              <StatusLight tone="blocked" size="sm" decorative />
            </span>
          ) : null}
        </button>
      </PopoverTrigger>
      <PopoverContent
        ref={popoverRef}
        tabIndex={-1}
        portalled={props.inlinePopover !== true}
        side="top"
        align="start"
        sideOffset={8}
        collisionPadding={12}
        className="acp-context-popover flex-col gap-2"
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          popoverRef.current?.focus({ preventScroll: true })
        }}
      >
        <PopoverHeader
          divider
          className="acp-context-popover-header"
          title={<span className="acp-context-popover-title">{t(ACP_CONTEXT_POPOVER_TITLE)}</span>}
          subtitle={<span className="acp-context-popover-subtitle truncate text-xs mono" title={resolved.canonicalModel}>{resolved.canonicalModel}</span>}
          trailing={
            <PopoverClose asChild>
              <IconButton variant="ghost" size="xs" icon="x" label={t(ACP_CONTEXT_CLOSE)} />
            </PopoverClose>
          }
        />

        <div className="acp-context-box flex-col gap-1">
          <div className="acp-context-window-top flex-between">
            <span className="acp-context-section-heading text-xs">{t(ACP_CONTEXT_OCCUPANCY_HEADING)}</span>
            <span className="acp-context-window-value mono tabular-nums">{occupancySummary}</span>
          </div>
          {display.percent !== undefined ? (
            <div className="acp-context-window-bar w-full" aria-hidden="true">
              <div
                className={`acp-context-window-fill acp-context-window-fill--${display.tone}`}
                style={{ width: `${Math.min(100, Math.max(0, display.percent)).toFixed(1)}%` }}
              />
            </div>
          ) : null}
          <div className="acp-context-note text-xs">{occupancyNote}</div>
        </div>

        {usageItems.length > 0 ? (
          <div className="acp-context-box flex-col gap-1">
            <span className="acp-context-section-heading text-xs">{t(ACP_CONTEXT_USAGE_HEADING)}</span>
            <div className="acp-context-usage-row mono tabular-nums">
              {usageItems.map(([label, val]) => (
                <span key={typeof label === 'string' ? label : label.en} className="acp-context-usage-item" title={val.toLocaleString()}>
                  <span className="text-muted">{t(label)}</span>{' '}
                  <span className="acp-context-usage-val">{formatAcpContextTokens(val)}</span>
                </span>
              ))}
            </div>
          </div>
        ) : null}

        <div className="acp-context-box flex-col gap-1">
          <span className="acp-context-section-heading text-xs">{t(ACP_CONTEXT_RUNTIME_HEADING)}</span>
          <div className="flex-between gap-2">
            <span className="acp-context-agent-name truncate">{agentName}</span>
            <StatusLight tone={acpProcessStateTone(processState)} label={stateLabel} />
          </div>
          {mcpLabel ? (
            <div className="flex-row-sm flex-wrap">
              <Badge tone={mcpBadgeTone}>{mcpLabel}</Badge>
            </div>
          ) : null}
          {nodeId || cwd ? (
            <div className="acp-context-env-rows flex-col-xs text-xs">
              {nodeId ? (
                <div className="acp-context-env-row flex-between gap-2">
                  <span className="text-muted shrink-0">{t(ACP_CONTEXT_NODE_LABEL)}</span>
                  <span className="mono truncate">{nodeId}</span>
                </div>
              ) : null}
              {cwd ? (
                <div className="acp-context-env-row flex-between gap-2">
                  <span className="text-muted shrink-0">{t(ACP_CONTEXT_CWD_LABEL)}</span>
                  <span className="mono break-word acp-context-cwd">{cwd}</span>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      </PopoverContent>
    </Popover>
  )
}
