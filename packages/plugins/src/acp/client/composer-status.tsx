/**
 * Quiet Surface ACP context occupancy pill and details popover (`COMPOSER_STATUS_SLOT`).
 * Displays honest upstream ACP `usage_update` occupancy (`2.3%/1M` or `24.5k`) using the exact
 * `helmx-toolbar-pill` visual language, or a compact warning pill when `mcpStatus === 'hub_url_missing'`,
 * and returns `null` when silent and healthy. Clicking opens a Radix Popover with context occupancy,
 * latest turn token usage, runtime/MCP/node/cwd details, and an `<AcpExecutionDrawer>` trigger.
 * Fast Refresh compliant: exports only React components and TS types.
 */
import './styles.css'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { ComposerStatusSlotProps } from '@helmx/protocol/browser'
import {
  Badge,
  Button,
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
import {
  useHostModels,
  usePluginDoc,
  usePluginLocale,
  usePluginSessionDoc,
} from '@helmx/plugin-client'
import {
  ACP_CONTEXT_CLOSE,
  ACP_CONTEXT_CWD_LABEL,
  ACP_CONTEXT_INSPECT_TURN,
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
import { AcpExecutionDrawer } from './execution-drawer.tsx'
import { ACP_AGENTS_DOC, parseAgentsDoc } from './models.ts'
import {
  ACP_RUNTIME_SESSION_DOC,
  ACP_TURNS_SESSION_DOC,
  acpProcessStateTone,
  formatAcpContextTokens,
  parseAcpRuntimeDoc,
  parseAcpTurnsDoc,
  resolveAcpContextOccupancy,
  resolveAcpContextPillDisplay,
  resolveEffectiveAcpModel,
  type AcpMcpStatus,
  type AcpProcessState,
  type AcpTurnTrace,
} from './turn-models.ts'

export interface AcpComposerStatusProps extends ComposerStatusSlotProps {
  /** Render popover content inline without portal (for isolated DOM tests). */
  inlinePopover?: boolean
  /** Render execution drawer inline without portal (for isolated DOM tests). */
  inlineDrawer?: boolean
}

export function AcpComposerStatus(props: AcpComposerStatusProps): ReactNode {
  const locale = usePluginLocale()
  const t = (text: LocalizedText): string => resolveLocalizedText(text, locale)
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

  const [open, setOpen] = useState(false)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [everOpenedDrawer, setEverOpenedDrawer] = useState(false)
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const prevConversationIdRef = useRef(conversationId)

  useEffect(() => {
    if (prevConversationIdRef.current === conversationId) return
    prevConversationIdRef.current = conversationId
    setOpen(false)
    setDrawerOpen(false)
    setEverOpenedDrawer(false)
  }, [conversationId])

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
  const latestArchivedTurn: AcpTurnTrace | null = (() => {
    const turns = turnsDoc?.turns
    if (!turns || turns.length === 0) return null
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      if (turns[i]!.agentId === resolved.agentId) return turns[i]!
    }
    return null
  })()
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

  const occupancy = resolveAcpContextOccupancy(matchingRuntime, matchingActiveTurn, matchingBinding)
  const display = resolveAcpContextPillDisplay(occupancy, mcpStatus, t(ACP_CONTEXT_MCP_MISSING_PILL))
  if (display === null) return null

  const agentName =
    matchingRuntime?.agentName ??
    matchingActiveTurn?.agentName ??
    matchingBinding?.agentName ??
    matchedAgent?.name ??
    resolved.agentId
  const nodeId = matchingRuntime?.nodeId ?? matchingActiveTurn?.nodeId ?? matchingBinding?.nodeId
  const cwd = matchingRuntime?.cwd || matchingActiveTurn?.cwd || matchingBinding?.cwd || undefined
  const inspectableTurn = matchingActiveTurn ?? latestArchivedTurn
  const latestUsage = matchingActiveTurn?.usage ?? latestArchivedTurn?.usage

  const stateLabel = acpProcessStateLabel(processState, locale)
  const mcpLabel = mcpStatus !== undefined ? acpMcpStatusLabel(mcpStatus, locale) : undefined
  const pillToneClass =
    display.tone === 'err'
      ? ' helmx-toolbar-pill--err'
      : display.tone === 'warn'
        ? ' helmx-toolbar-pill--warn'
        : ''

  const triggerAria = acpContextPillAriaLabel({
    displayText: display.text,
    agentName,
    processStateLabel: stateLabel,
    ...(mcpLabel !== undefined ? { mcpStatusLabel: mcpLabel } : {}),
    locale,
  })

  const occupancySummary =
    display.isOccupancy && display.windowLabel !== undefined && display.usedLabel !== undefined && display.percent !== undefined
      ? `${display.usedLabel} / ${display.windowLabel} (${display.percent.toFixed(1)}%)`
      : display.isOccupancy && display.usedLabel !== undefined
        ? display.usedLabel
        : t(ACP_CONTEXT_UNREPORTED)

  const occupancyNote = !display.isOccupancy
    ? t(ACP_CONTEXT_UNREPORTED_NOTE)
    : display.windowLabel !== undefined
      ? t(ACP_CONTEXT_SOURCE_NOTE)
      : t(ACP_CONTEXT_NO_WINDOW_NOTE)

  const mcpBadgeTone =
    mcpStatus === 'mounted' ? 'ok' : mcpStatus === 'hub_url_missing' ? 'warn' : 'neutral'

  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            className={`helmx-toolbar-pill acp-context-trigger${pillToneClass}`}
            aria-label={triggerAria}
            title={triggerAria}
            data-process-state={processState}
            data-mcp-status={mcpStatus}
          >
            <span className={display.isOccupancy ? 'truncate mono tabular-nums' : 'truncate'}>
              {display.text}
            </span>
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
            subtitle={
              <span className="acp-context-popover-subtitle truncate text-xs mono" title={resolved.canonicalModel}>
                {resolved.canonicalModel}
              </span>
            }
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

          {latestUsage !== undefined ? (
            <div className="acp-context-box flex-col gap-1">
              <span className="acp-context-section-heading text-xs">{t(ACP_CONTEXT_USAGE_HEADING)}</span>
              <div className="acp-context-usage-row mono tabular-nums">
                <span className="acp-context-usage-item" title={latestUsage.inputTokens.toLocaleString()}>
                  <span className="text-muted">{t(ACP_CONTEXT_USAGE_IN)}</span>{' '}
                  <span className="acp-context-usage-val">{formatAcpContextTokens(latestUsage.inputTokens)}</span>
                </span>
                {latestUsage.cacheReadTokens !== undefined && latestUsage.cacheReadTokens > 0 ? (
                  <span className="acp-context-usage-item" title={latestUsage.cacheReadTokens.toLocaleString()}>
                    <span className="text-muted">{t(ACP_CONTEXT_USAGE_CACHE_READ)}</span>{' '}
                    <span className="acp-context-usage-val">{formatAcpContextTokens(latestUsage.cacheReadTokens)}</span>
                  </span>
                ) : null}
                <span className="acp-context-usage-item" title={latestUsage.outputTokens.toLocaleString()}>
                  <span className="text-muted">{t(ACP_CONTEXT_USAGE_OUT)}</span>{' '}
                  <span className="acp-context-usage-val">{formatAcpContextTokens(latestUsage.outputTokens)}</span>
                </span>
                {latestUsage.thoughtTokens !== undefined && latestUsage.thoughtTokens > 0 ? (
                  <span className="acp-context-usage-item" title={latestUsage.thoughtTokens.toLocaleString()}>
                    <span className="text-muted">{t(ACP_CONTEXT_USAGE_THOUGHT)}</span>{' '}
                    <span className="acp-context-usage-val">{formatAcpContextTokens(latestUsage.thoughtTokens)}</span>
                  </span>
                ) : null}
              </div>
            </div>
          ) : null}

          <div className="acp-context-box flex-col gap-1">
            <span className="acp-context-section-heading text-xs">{t(ACP_CONTEXT_RUNTIME_HEADING)}</span>
            <div className="flex-between gap-2">
              <span className="acp-context-agent-name truncate">{agentName}</span>
              <StatusLight tone={acpProcessStateTone(processState)} label={stateLabel} />
            </div>
            {mcpLabel !== undefined ? (
              <div className="flex-row-sm flex-wrap">
                <Badge tone={mcpBadgeTone}>{mcpLabel}</Badge>
              </div>
            ) : null}
            {nodeId !== undefined || cwd !== undefined ? (
              <div className="acp-context-env-rows flex-col-xs text-xs">
                {nodeId !== undefined ? (
                  <div className="acp-context-env-row flex-between gap-2">
                    <span className="text-muted shrink-0">{t(ACP_CONTEXT_NODE_LABEL)}</span>
                    <span className="mono truncate">{nodeId}</span>
                  </div>
                ) : null}
                {cwd !== undefined ? (
                  <div className="acp-context-env-row flex-between gap-2">
                    <span className="text-muted shrink-0">{t(ACP_CONTEXT_CWD_LABEL)}</span>
                    <span className="mono break-word acp-context-cwd">{cwd}</span>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>

          {inspectableTurn !== null ? (
            <div className="acp-context-popover-footer">
              <Button
                variant="secondary"
                size="xs"
                onClick={() => {
                  setOpen(false)
                  setEverOpenedDrawer(true)
                  setDrawerOpen(true)
                }}
              >
                <span>{t(ACP_CONTEXT_INSPECT_TURN)}</span>
                <HelmxIcon name="chevron-right" size={12} />
              </Button>
            </div>
          ) : null}
        </PopoverContent>
      </Popover>
      {everOpenedDrawer && inspectableTurn !== null ? (
        <AcpExecutionDrawer
          open={drawerOpen}
          turn={inspectableTurn}
          inline={props.inlineDrawer}
          onClose={() => setDrawerOpen(false)}
        />
      ) : null}
    </>
  )
}
