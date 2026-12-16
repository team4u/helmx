/**
 * builtin:context-receipt unified composer context status pill and 3-layer details popover (`COMPOSER_STATUS_SLOT`).
 * Quiet Surface: ordinary occupancy renders an icon-only entry (reading on hover / in the popover); capacity tones,
 * compaction and receipt anomalies keep the textual reading.
 * Fast Refresh compliant: exports ONLY the PascalCase `ContextReceiptPill` component.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { ComposerStatusSlotProps, LocalizedText } from '@helmx/protocol/browser'
import {
  Badge, Button, EmptyState, HelmxIcon, IconButton, Popover, PopoverClose, PopoverContent,
  PopoverHeader, PopoverTrigger, StatusLight, ToggleChip,
} from '@helmx/ui'
import { useHostModels, usePluginContext, usePluginSessionDoc, usePluginTranslator } from '@helmx/plugin-client'
import type { ContextReceiptRecord, ContextReceiptSection, ContextReceiptSessionDoc } from '../contracts.js'
import {
  CHANGE_REASON_COPY, CONTEXT_RECEIPT_COPY as C, OUTCOME_COPY, RESET_REASON_COPY, SECTION_DIFF_COPY,
  contextPillAriaLabel, contextReceiptSubtitle, detailsToggleLabel, historyMessagesMeta,
  measuredBreakdownMeta, requestLabel, warnSectionCountBadge,
} from './copy.js'
import {
  RECEIPT_DOC_NAME, computeBucketShares, errorTextOf, formatCacheHitPercent, formatChars, formatCompactTokens,
  formatSignedTokenDelta, hasObservedCacheActivity, isQuietContextPill, parseReceiptHistoryResult, parseReceiptSessionDoc,
  resolveContextUsageDisplay, shortHash, sortSectionsForDisplay,
} from './models.js'
import './styles.css'

const SectionRow = ({ section, t }: { section: ContextReceiptSection; t: (x: LocalizedText) => string }): ReactNode => (
  <div className="context-receipt-section-row flex-between">
    <span className="flex-row-sm flex-1 min-w-0">
      <span className="context-receipt-section-id mono truncate" title={section.id}>{section.id}</span>
      {section.tone === 'warn' ? <Badge tone="warn">{t(C.sectionWarnBadge)}</Badge> : null}
      {section.diff !== 'unchanged' ? <Badge tone={section.diff === 'added' ? 'accent' : 'warn'}>{t(SECTION_DIFF_COPY[section.diff])}</Badge> : null}
    </span>
    <span className="context-receipt-section-stats shrink-0 text-xs mono tabular-nums">~{formatCompactTokens(section.estimatedTokens)} tok</span>
  </div>
)

export function ContextReceiptPill(props: ComposerStatusSlotProps): ReactNode {
  const ctx = usePluginContext()
  const t = usePluginTranslator()
  const hostModels = useHostModels()
  const conversation = props.conversation
  const conversationId = conversation?.id
  const rawDoc = usePluginSessionDoc<ContextReceiptSessionDoc | null>(RECEIPT_DOC_NAME)
  const doc = useMemo(() => parseReceiptSessionDoc(rawDoc), [rawDoc])

  const isAgentTurnModel = useMemo(() => {
    const rawRef = (conversation?.model || props.effectiveModel || '').trim()
    if (!rawRef || !hostModels) return false
    if (rawRef.startsWith('tier/')) {
      const tier = hostModels.modelTiers?.find((entry) => entry.id === rawRef.slice(5))
      return tier?.executionMode === 'agent_turn' || (tier !== undefined && hostModels.models.find((m) => m.id === tier.model)?.executionMode === 'agent_turn')
    }
    return hostModels.models.find((m) => m.id === rawRef)?.executionMode === 'agent_turn'
  }, [conversation?.model, props.effectiveModel, hostModels])

  const [open, setOpen] = useState(false)
  const [selectedSeq, setSelectedSeq] = useState<number | null>(null)
  const [historyReceipts, setHistoryReceipts] = useState<ReadonlyArray<ContextReceiptRecord> | null>(null)
  const [historyLoading, setHistoryLoading] = useState(false)
  const [historyError, setHistoryError] = useState<string | undefined>(undefined)
  const [detailsExpanded, setDetailsExpanded] = useState(false)

  const popoverRef = useRef<HTMLDivElement | null>(null)
  const prevConversationIdRef = useRef(conversationId)
  const callActionRef = useRef(ctx.callAction)
  callActionRef.current = ctx.callAction

  useEffect(() => {
    if (prevConversationIdRef.current === conversationId) return
    prevConversationIdRef.current = conversationId
    setOpen(false); setSelectedSeq(null); setHistoryReceipts(null); setHistoryError(undefined); setHistoryLoading(false); setDetailsExpanded(false)
  }, [conversationId])

  useEffect(() => { if (!open) { setSelectedSeq(null); setDetailsExpanded(false) } }, [open])

  const historyCount = doc?.historyCount ?? 0
  const latestSeq = doc?.latest.seq
  const latestOutcome = doc?.latest.outcome

  useEffect(() => {
    if (!open || conversationId === undefined || historyCount <= 1) {
      setHistoryLoading(false)
      if (historyCount <= 1) { setHistoryReceipts(null); setHistoryError(undefined) }
      return
    }
    let cancelled = false
    setHistoryLoading(true)
    setHistoryError(undefined)
    void callActionRef.current('history', { conversationId, limit: 10 })
      .then((res) => {
        if (cancelled) return
        const parsed = parseReceiptHistoryResult(res)
        if (!parsed) setHistoryError('invalid history response')
        else setHistoryReceipts(parsed.receipts)
      })
      .catch((err) => { if (!cancelled) setHistoryError(errorTextOf(err)) })
      .finally(() => { if (!cancelled) setHistoryLoading(false) })
    return () => { cancelled = true }
  }, [open, conversationId, historyCount, latestSeq, latestOutcome])

  const mergedReceipts = useMemo<ReadonlyArray<ContextReceiptRecord>>(() => {
    if (!doc) return []
    if (!historyReceipts?.length) return [doc.latest]
    let matched = false
    const merged = historyReceipts.map((item) => (item.seq === doc.latest.seq ? ((matched = true), doc.latest) : item))
    return matched ? merged : [doc.latest, ...merged]
  }, [doc, historyReceipts])

  if (conversationId === undefined || isAgentTurnModel) return null
  const usageDisplay = resolveContextUsageDisplay(conversation?.contextUsage, doc?.latest ?? null, t(C.compactingStatus))
  if (!usageDisplay) return null

  const latest = doc?.latest ?? null
  const active = latest ? ((selectedSeq !== null ? mergedReceipts.find((r) => r.seq === selectedSeq) : undefined) ?? latest) : null
  const pillFailed = latest !== null && latest.outcome !== 'pending' && latest.outcome !== 'ok'
  const pillHasIssue = !usageDisplay.isCompacting && latest !== null && (latest.prefixChanged || latest.warnCount > 0 || pillFailed)
  const pillToneClass = usageDisplay.tone === 'high' ? ' helmx-toolbar-pill--err' : usageDisplay.tone === 'warn' ? ' helmx-toolbar-pill--warn' : ''
  // Quiet Surface: ordinary occupancy collapses to an icon-only entry; the reading stays in `aria-label` / `title` and the popover.
  const quiet = isQuietContextPill(usageDisplay, pillHasIssue)
  const hasObservedCache = hasObservedCacheActivity(mergedReceipts)

  const triggerAria = t(contextPillAriaLabel({
    displayText: usageDisplay.text, isCompacting: usageDisplay.isCompacting,
    cacheHitPercent: hasObservedCache && latest?.measuredUsage ? formatCacheHitPercent(latest.measuredUsage.cacheHitRate) : undefined,
    seq: latest?.seq, drifted: !usageDisplay.isCompacting && latest?.prefixChanged === true,
    warnCount: !usageDisplay.isCompacting ? latest?.warnCount : undefined,
    outcome: !usageDisplay.isCompacting ? latest?.outcome : undefined,
  }))

  const sortedSections = active ? sortSectionsForDisplay(active.sections) : []
  const anomalousSections = sortedSections.filter((s) => s.tone === 'warn' || s.diff !== 'unchanged')
  const hasIssue = active !== null && (active.prefixChanged || active.warnCount > 0 || (active.outcome !== 'pending' && active.outcome !== 'ok'))
  const statusTone = active?.baselineStatus === 'stable' ? 'ok' : active?.baselineStatus === 'drifted' ? 'warn' : 'neutral'
  const statusLabel = active ? t(active.baselineStatus === 'stable' ? C.statusStable : active.baselineStatus === 'drifted' ? C.statusDrifted : C.statusReset) : ''
  const shares = active ? computeBucketShares(active) : null

  const windowSummaryText = usageDisplay.windowLabel !== undefined && usageDisplay.usedLabel !== undefined && usageDisplay.percent !== undefined
    ? `${usageDisplay.usedLabel} / ${usageDisplay.windowLabel} (${usageDisplay.percent.toFixed(1)}%)`
    : usageDisplay.text
  const windowHintText = usageDisplay.isCompacting
    ? t(C.windowCompactingHint)
    : conversation?.contextUsage?.tokens === null ? t(C.windowUnknownAfterCompaction)
      : usageDisplay.windowLabel === undefined ? t(C.windowUnknownNoWindow) : undefined

  const buckets = active && shares ? ([
    { key: 'system', tokens: active.baseSystemEstimatedTokens, share: shares.baseSystem, label: t(C.bucketBaseSystem), title: `~${formatCompactTokens(active.baseSystemEstimatedTokens)} tok (${formatChars(active.baseSystemChars)} ch)` },
    { key: 'sections', tokens: active.sectionsEstimatedTokens, share: shares.sections, label: t(C.bucketSections), title: `~${formatCompactTokens(active.sectionsEstimatedTokens)} tok (${active.sections.length})` },
    { key: 'tools', tokens: active.toolsEstimatedTokens, share: shares.tools, label: t(C.bucketTools), title: `~${formatCompactTokens(active.toolsEstimatedTokens)} tok (${active.toolCount})` },
    { key: 'history', tokens: active.historyEstimatedTokens, share: shares.history, label: t(C.bucketHistory), title: `~${formatCompactTokens(active.historyEstimatedTokens)} tok (${t(historyMessagesMeta(active.historyMessageCount))})` },
  ] as const) : []

  const diffLines = active
    ? ([[C.removedSectionsLabel, active.removedSectionIds], [C.addedToolsLabel, active.addedToolNames], [C.removedToolsLabel, active.removedToolNames]] as const).filter(([, items]) => items.length > 0)
    : []

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={`helmx-toolbar-pill context-receipt-trigger${pillToneClass}`}
          aria-label={triggerAria}
          title={triggerAria}
          {...(latest ? { 'data-receipt-seq': latest.seq } : {})}
          data-context-receipt-quiet={quiet ? 'true' : undefined}
        >
          {quiet ? <HelmxIcon name="layers" size={11} /> : <span className="truncate mono tabular-nums">{usageDisplay.text}</span>}
          {pillHasIssue ? <span data-context-receipt-dot="true"><StatusLight tone={pillFailed ? 'failed' : 'blocked'} size="sm" decorative /></span> : null}
        </button>
      </PopoverTrigger>
      <PopoverContent
        ref={popoverRef} tabIndex={-1} portalled side="top" align="start" sideOffset={8} collisionPadding={12}
        className="context-receipt-popover flex-col gap-2"
        onOpenAutoFocus={(event) => { event.preventDefault(); popoverRef.current?.focus({ preventScroll: true }) }}
      >
        <PopoverHeader
          divider className="context-receipt-popover-header"
          title={<span className="context-receipt-popover-title">{t(C.popoverTitle)}</span>}
          subtitle={
            active ? (
              <span className="context-receipt-popover-subtitle truncate text-xs mono tabular-nums" title={active.model}>
                {contextReceiptSubtitle(active.model, active.seq, active.attempt, active.durationMs)}
              </span>
            ) : conversation?.model ? (
              <span className="context-receipt-popover-subtitle truncate text-xs mono tabular-nums" title={conversation.model}>{conversation.model}</span>
            ) : undefined
          }
          trailing={<PopoverClose asChild><IconButton variant="ghost" size="xs" icon="x" label={t(C.close)} /></PopoverClose>}
        />

        {/* Layer 1: Current conversation context window occupancy */}
        <div className="context-receipt-box flex-col gap-1">
          <div className="context-receipt-window-top flex-between">
            <span className="context-receipt-section-heading text-xs">{t(C.windowHeading)}</span>
            <span className="context-receipt-window-value mono tabular-nums">{windowSummaryText}</span>
          </div>
          {usageDisplay.percent !== undefined && !usageDisplay.isCompacting ? (
            <div className="context-receipt-window-bar w-full" aria-hidden="true">
              <div className={`context-receipt-window-fill context-receipt-window-fill--${usageDisplay.tone}`} style={{ width: `${Math.min(100, Math.max(0, usageDisplay.percent)).toFixed(1)}%` }} />
            </div>
          ) : null}
          {windowHintText ? <div className="context-receipt-note text-xs">{windowHintText}</div> : null}
        </div>

        {!active ? (
          <EmptyState compact title={t(C.noReceiptTitle)} hint={t(C.noReceiptDescription)} />
        ) : (
          <>
            {/* Layer 2: Request status, measured cache/prompt billing & 4-bucket share bar */}
            <div className="context-receipt-box flex-col gap-1">
              <div className="flex-between flex-wrap">
                <div className="flex-row-sm flex-wrap">
                  <span className="context-receipt-request-seq text-xs mono tabular-nums">{t(requestLabel(active.seq))}</span>
                  <Badge tone={statusTone} title={`${t(C.prefixDigest)} ${shortHash(active.prefixSha256)} (${active.prefixSha256})`}>{statusLabel}</Badge>
                  {active.warnCount > 0 ? <Badge tone="warn">{t(warnSectionCountBadge(active.warnCount))}</Badge> : null}
                </div>
                {active.outcome === 'pending' ? <Badge tone="neutral">{t(OUTCOME_COPY.pending)}</Badge>
                  : active.outcome !== 'ok' ? <Badge tone={active.outcome === 'error' ? 'err' : 'warn'}>{t(OUTCOME_COPY[active.outcome])}</Badge> : null}
              </div>

              {active.measuredUsage ? (
                <div className="flex-col-xs">
                  <div className="context-receipt-measured-row mono tabular-nums">
                    <span className="text-xs text-muted shrink-0">{t(C.measuredPromptLabel)}</span>
                    <span className="context-receipt-measured-value">{formatCompactTokens(active.measuredUsage.promptTokens)}</span>
                    {active.promptTokensDelta !== undefined ? <span className="text-xs text-muted">({formatSignedTokenDelta(active.promptTokensDelta)})</span> : null}
                    <span className="text-xs text-muted">·</span>
                    <span className="text-xs text-muted shrink-0">{t(C.measuredOutputLabel)}</span>
                    <span className="context-receipt-measured-value">{formatCompactTokens(active.measuredUsage.outputTokens)}</span>
                  </div>
                  {hasObservedCache ? (
                    <div className="context-receipt-measured-row mono tabular-nums">
                      <span className="text-xs text-muted shrink-0">{t(C.cacheHitLabel)}</span>
                      <span className="context-receipt-measured-value">{formatCacheHitPercent(active.measuredUsage.cacheHitRate)}</span>
                      <span className="text-xs text-muted">
                        ({t(measuredBreakdownMeta(active.measuredUsage.cacheReadTokens, active.measuredUsage.cacheWriteTokens, active.measuredUsage.inputTokens))})
                      </span>
                    </div>
                  ) : null}
                </div>
              ) : (
                <div className="flex-col-xs">
                  <div className="context-receipt-measured-row mono tabular-nums">
                    <span className="text-xs text-muted shrink-0">{t(C.estimatedPromptLabel)}</span>
                    <span className="context-receipt-measured-value">~{formatCompactTokens(active.totalEstimatedTokens)}</span>
                    {active.estimatedTokensDelta !== undefined ? <span className="text-xs text-muted">({formatSignedTokenDelta(active.estimatedTokensDelta)})</span> : null}
                  </div>
                  {active.outcome === 'ok' ? <div className="context-receipt-note text-xs">{t(C.usageUnreported)}</div>
                    : active.outcome !== 'pending' && active.errorMessage ? <div className="context-receipt-error break-word">{active.errorMessage}</div> : null}
                </div>
              )}

              {active.resetReason ? <div className="context-receipt-note text-xs">{t(RESET_REASON_COPY[active.resetReason])}</div> : null}
              {active.changedReasons.length > 0 ? (
                <div className="flex-row-sm flex-wrap">
                  {active.changedReasons.map((reason) => <Badge key={reason} tone="warn">{t(CHANGE_REASON_COPY[reason])}</Badge>)}
                </div>
              ) : null}
              {diffLines.map(([label, items]) => (
                <div key={label.en} className="context-receipt-note text-xs mono break-word">{t(label)} {items.join(', ')}</div>
              ))}
            </div>

            {buckets.length > 0 ? (
              <div className="flex-col gap-1">
                <div className="context-receipt-composition-bar w-full" aria-label={t(C.compositionHeading)}>
                  {buckets.map((b) => (b.tokens > 0 ? <div key={b.key} className={`context-receipt-comp-seg context-receipt-comp-seg--${b.key}`} style={{ flexGrow: b.tokens }} /> : null))}
                </div>
                <div className="context-receipt-composition-legend flex-row-sm flex-wrap text-xs mono tabular-nums">
                  {buckets.map((b) => (
                    <span key={b.key} className="flex-row-sm nowrap" title={b.title}>
                      <span className={`context-receipt-comp-dot shrink-0 context-receipt-comp-seg--${b.key}`} />
                      <span>{b.label} {b.share}%</span>
                    </span>
                  ))}
                </div>
              </div>
            ) : null}

            {/* Layer 3: Auto-surfaced anomalies + single details disclosure + compact history */}
            <div className="context-receipt-details flex-col gap-1">
              {!detailsExpanded && anomalousSections.length > 0 ? (
                <div className="flex-col gap-1">
                  <div className="context-receipt-section-heading text-xs">{t(C.anomaliesHeading)} ({anomalousSections.length})</div>
                  <div className="flex-col-xs">{anomalousSections.map((s) => <SectionRow key={s.id} section={s} t={t} />)}</div>
                </div>
              ) : null}

              {sortedSections.length > 0 || active.toolCount > 0 ? (
                <div>
                  <Button variant="inline" size="xs" aria-expanded={detailsExpanded} onClick={() => setDetailsExpanded((v) => !v)}>
                    <HelmxIcon name={detailsExpanded ? 'chevron-down' : 'chevron-right'} size={12} />
                    <span>{t(detailsToggleLabel(sortedSections.length, active.toolCount, detailsExpanded))}</span>
                  </Button>
                </div>
              ) : null}

              {detailsExpanded ? (
                <div className="flex-col gap-1">
                  {sortedSections.length > 0
                    ? <div className="flex-col-xs">{sortedSections.map((s) => <SectionRow key={s.id} section={s} t={t} />)}</div>
                    : <div className="context-receipt-note text-xs">{t(C.noSections)}</div>}
                  {active.toolCount > 0 ? (
                    <div className="context-receipt-tool-list flex-row-sm flex-wrap">
                      {active.toolNames.map((name) => <span key={name} className="context-receipt-tool-chip text-xs mono">{name}</span>)}
                    </div>
                  ) : null}
                </div>
              ) : null}

              {historyCount > 1 ? (
                <div className="context-receipt-history divider-t flex-row-sm flex-wrap" role="group" aria-label={t(C.historyHeading)}>
                  <span className="context-receipt-history-label text-xs">{t(C.historyHeading)}</span>
                  {mergedReceipts.map((item) => {
                    const drift = item.prefixChanged ? ' !' : ''
                    const suffix = hasObservedCache && item.measuredUsage
                      ? ` ${formatCacheHitPercent(item.measuredUsage.cacheHitRate)}${drift}`
                      : item.outcome !== 'pending' && item.outcome !== 'ok' ? ` · ${t(OUTCOME_COPY[item.outcome])}${drift}` : drift
                    return (
                      <ToggleChip key={item.seq} size="xs" mono selected={item.seq === active.seq} className="tabular-nums" onClick={() => setSelectedSeq(item.seq)}>
                        {`#${item.seq}${suffix}`}
                      </ToggleChip>
                    )
                  })}
                  {historyLoading ? <span className="context-receipt-history-label text-xs">{t(C.historyLoading)}</span> : null}
                </div>
              ) : null}

              {historyError ? <div className="context-receipt-error break-word" role="alert">{historyError}</div> : null}
            </div>
          </>
        )}
        {hasIssue ? <span className="sr-only" data-context-receipt-issue="true" /> : null}
      </PopoverContent>
    </Popover>
  )
}
