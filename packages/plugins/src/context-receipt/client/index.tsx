/**
 * builtin:context-receipt unified composer context status pill and 3-layer details popover (`COMPOSER_STATUS_SLOT`).
 * Fast Refresh compliant: exports ONLY the PascalCase `ContextReceiptPill` component.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { ComposerStatusSlotProps } from '@helmx/protocol/browser'
import {
  Badge,
  Button,
  EmptyState,
  HelmxIcon,
  IconButton,
  Popover,
  PopoverClose,
  PopoverContent,
  PopoverHeader,
  PopoverTrigger,
  StatusLight,
} from '@helmx/ui'
import {
  usePluginContext,
  usePluginSessionDoc,
  usePluginTranslator,
} from '@helmx/plugin-client'
import type { ContextReceiptRecord, ContextReceiptSection, ContextReceiptSessionDoc } from '../contracts.js'
import {
  CHANGE_REASON_COPY,
  CONTEXT_RECEIPT_COPY,
  OUTCOME_COPY,
  RESET_REASON_COPY,
  SECTION_DIFF_COPY,
  contextPillAriaLabel,
  contextReceiptSubtitle,
  detailsToggleLabel,
  historyMessagesMeta,
  measuredBreakdownMeta,
  requestLabel,
  warnSectionCountBadge,
} from './copy.js'
import {
  RECEIPT_DOC_NAME,
  computeBucketShares,
  errorTextOf,
  formatCacheHitPercent,
  formatChars,
  formatCompactTokens,
  formatSignedTokenDelta,
  hasObservedCacheActivity,
  parseReceiptHistoryResult,
  parseReceiptSessionDoc,
  resolveContextUsageDisplay,
  shortHash,
  sortSectionsForDisplay,
} from './models.js'
import './styles.css'

export function ContextReceiptPill(props: ComposerStatusSlotProps): ReactNode {
  const ctx = usePluginContext()
  const t = usePluginTranslator()
  const conversation = props.conversation
  const conversationId = conversation?.id
  const rawDoc = usePluginSessionDoc<ContextReceiptSessionDoc | null>(RECEIPT_DOC_NAME)
  const doc = useMemo(() => parseReceiptSessionDoc(rawDoc), [rawDoc])

  const [open, setOpen] = useState(false)
  const [selectedSeq, setSelectedSeq] = useState<number | null>(null)
  const [historyReceipts, setHistoryReceipts] = useState<ReadonlyArray<ContextReceiptRecord> | null>(null)
  const [historyLoading, setHistoryLoading] = useState(false)
  const [historyError, setHistoryError] = useState<string | undefined>(undefined)
  const [detailsExpanded, setDetailsExpanded] = useState(false)

  const popoverRef = useRef<HTMLDivElement | null>(null)
  const callActionRef = useRef(ctx.callAction)
  callActionRef.current = ctx.callAction

  useEffect(() => {
    setOpen(false)
    setSelectedSeq(null)
    setHistoryReceipts(null)
    setHistoryError(undefined)
    setHistoryLoading(false)
    setDetailsExpanded(false)
  }, [conversationId])

  useEffect(() => {
    if (!open) {
      setSelectedSeq(null)
      setDetailsExpanded(false)
    }
  }, [open])

  const historyCount = doc?.historyCount ?? 0
  const latestSeq = doc?.latest.seq
  const latestOutcome = doc?.latest.outcome

  useEffect(() => {
    if (!open || conversationId === undefined || historyCount <= 1) {
      setHistoryLoading(false)
      if (historyCount <= 1) {
        setHistoryReceipts(null)
        setHistoryError(undefined)
      }
      return
    }
    let cancelled = false
    setHistoryLoading(true)
    setHistoryError(undefined)
    void callActionRef
      .current('history', { conversationId, limit: 10 })
      .then((res) => {
        if (cancelled) return
        const parsed = parseReceiptHistoryResult(res)
        if (!parsed) {
          setHistoryError('invalid history response')
          return
        }
        setHistoryReceipts(parsed.receipts)
      })
      .catch((err) => {
        if (cancelled) return
        setHistoryError(errorTextOf(err))
      })
      .finally(() => {
        if (!cancelled) setHistoryLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [open, conversationId, historyCount, latestSeq, latestOutcome])

  const mergedReceipts = useMemo<ReadonlyArray<ContextReceiptRecord>>(() => {
    if (doc === null) return []
    const latest = doc.latest
    if (historyReceipts === null || historyReceipts.length === 0) return [latest]
    let matchedLatest = false
    const merged = historyReceipts.map((item) => {
      if (item.seq === latest.seq) {
        matchedLatest = true
        return latest
      }
      return item
    })
    return matchedLatest ? merged : [latest, ...merged]
  }, [doc, historyReceipts])

  if (conversationId === undefined) return null

  const usageDisplay = resolveContextUsageDisplay(
    conversation?.contextUsage,
    doc?.latest ?? null,
    t(CONTEXT_RECEIPT_COPY.compactingStatus),
  )
  if (usageDisplay === null) return null

  const latest = doc?.latest ?? null
  const active =
    latest !== null
      ? (selectedSeq !== null ? mergedReceipts.find((r) => r.seq === selectedSeq) : undefined) ?? latest
      : null

  const pillFailed = latest !== null && latest.outcome !== 'pending' && latest.outcome !== 'ok'
  // Capacity color on the pill belongs strictly to window utilization; while compacting
  // is running, suppress any pre-compaction stale warning dot.
  const pillHasIssue =
    !usageDisplay.isCompacting &&
    latest !== null &&
    (latest.prefixChanged || latest.warnCount > 0 || pillFailed)

  const pillToneClass =
    usageDisplay.tone === 'high'
      ? ' helmx-toolbar-pill--err'
      : usageDisplay.tone === 'warn'
        ? ' helmx-toolbar-pill--warn'
        : ''

  const hasObservedCache = hasObservedCacheActivity(mergedReceipts)

  const triggerAria = t(
    contextPillAriaLabel({
      displayText: usageDisplay.text,
      isCompacting: usageDisplay.isCompacting,
      cacheHitPercent:
        hasObservedCache && latest?.measuredUsage !== undefined
          ? formatCacheHitPercent(latest.measuredUsage.cacheHitRate)
          : undefined,
      seq: latest?.seq,
      drifted: !usageDisplay.isCompacting && latest?.prefixChanged === true,
      warnCount: !usageDisplay.isCompacting ? latest?.warnCount : undefined,
      outcome: !usageDisplay.isCompacting ? latest?.outcome : undefined,
    }),
  )

  const sortedSections = active !== null ? sortSectionsForDisplay(active.sections) : []
  const anomalousSections = sortedSections.filter((s) => s.tone === 'warn' || s.diff !== 'unchanged')
  const hasIssue =
    active !== null &&
    (active.prefixChanged || active.warnCount > 0 || (active.outcome !== 'pending' && active.outcome !== 'ok'))

  const statusTone =
    active?.baselineStatus === 'stable'
      ? 'ok'
      : active?.baselineStatus === 'drifted'
        ? 'warn'
        : 'neutral'
  const statusLabel =
    active === null
      ? ''
      : active.baselineStatus === 'stable'
        ? t(CONTEXT_RECEIPT_COPY.statusStable)
        : active.baselineStatus === 'drifted'
          ? t(CONTEXT_RECEIPT_COPY.statusDrifted)
          : t(CONTEXT_RECEIPT_COPY.statusReset)

  const shares = active !== null ? computeBucketShares(active) : null
  const windowSummaryText =
    usageDisplay.windowLabel !== undefined && usageDisplay.usedLabel !== undefined && usageDisplay.percent !== undefined
      ? `${usageDisplay.usedLabel} / ${usageDisplay.windowLabel} (${usageDisplay.percent.toFixed(1)}%)`
      : usageDisplay.text

  const windowHintText = usageDisplay.isCompacting
    ? t(CONTEXT_RECEIPT_COPY.windowCompactingHint)
    : conversation?.contextUsage?.tokens === null
      ? t(CONTEXT_RECEIPT_COPY.windowUnknownAfterCompaction)
      : usageDisplay.windowLabel === undefined
        ? t(CONTEXT_RECEIPT_COPY.windowUnknownNoWindow)
        : undefined

  const renderSectionRow = (section: ContextReceiptSection): ReactNode => (
    <div key={section.id} className="context-receipt-section-row">
      <span className="context-receipt-section-main">
        <span className="context-receipt-section-id mono" title={section.id}>
          {section.id}
        </span>
        {section.tone === 'warn' ? (
          <Badge tone="warn">{t(CONTEXT_RECEIPT_COPY.sectionWarnBadge)}</Badge>
        ) : null}
        {section.diff !== 'unchanged' ? (
          <Badge tone={section.diff === 'added' ? 'accent' : 'warn'}>
            {t(SECTION_DIFF_COPY[section.diff])}
          </Badge>
        ) : null}
      </span>
      <span className="context-receipt-section-stats mono tabular-nums">
        ~{formatCompactTokens(section.estimatedTokens)} tok
      </span>
    </div>
  )

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={`helmx-toolbar-pill context-receipt-trigger${pillToneClass}`}
          aria-label={triggerAria}
          title={triggerAria}
          {...(latest !== null ? { 'data-receipt-seq': latest.seq } : {})}
        >
          <span className="context-receipt-trigger-label mono tabular-nums">{usageDisplay.text}</span>
          {pillHasIssue ? (
            <span className="context-receipt-issue-dot" data-context-receipt-dot="true">
              <StatusLight tone={pillFailed ? 'failed' : 'blocked'} size="sm" decorative />
            </span>
          ) : null}
        </button>
      </PopoverTrigger>
      <PopoverContent
        ref={popoverRef}
        tabIndex={-1}
        portalled
        side="top"
        align="start"
        sideOffset={8}
        collisionPadding={12}
        className="context-receipt-popover"
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          popoverRef.current?.focus({ preventScroll: true })
        }}
      >
        <PopoverHeader
          divider
          className="context-receipt-popover-header"
          title={<span className="context-receipt-popover-title">{t(CONTEXT_RECEIPT_COPY.popoverTitle)}</span>}
          subtitle={
            active !== null ? (
              <span className="context-receipt-popover-subtitle mono tabular-nums" title={active.model}>
                {contextReceiptSubtitle(active.model, active.seq, active.attempt, active.durationMs)}
              </span>
            ) : conversation?.model ? (
              <span className="context-receipt-popover-subtitle mono tabular-nums" title={conversation.model}>
                {conversation.model}
              </span>
            ) : undefined
          }
          trailing={
            <PopoverClose asChild>
              <IconButton variant="ghost" size="xs" icon="x" label={t(CONTEXT_RECEIPT_COPY.close)} />
            </PopoverClose>
          }
        />

        {/* Layer 1: Current conversation context window occupancy */}
        <div className="context-receipt-window">
          <div className="context-receipt-window-top">
            <span className="context-receipt-section-heading">{t(CONTEXT_RECEIPT_COPY.windowHeading)}</span>
            <span className="context-receipt-window-value mono tabular-nums">{windowSummaryText}</span>
          </div>
          {usageDisplay.percent !== undefined && !usageDisplay.isCompacting ? (
            <div className="context-receipt-window-bar" aria-hidden="true">
              <div
                className={`context-receipt-window-fill context-receipt-window-fill--${usageDisplay.tone}`}
                style={{ width: `${Math.min(100, Math.max(0, usageDisplay.percent)).toFixed(1)}%` }}
              />
            </div>
          ) : null}
          {windowHintText !== undefined ? (
            <div className="context-receipt-note">{windowHintText}</div>
          ) : null}
        </div>

        {active === null ? (
          /* Layer 2 (Cold open): honest empty state until next turn records a receipt */
          <EmptyState
            compact
            title={t(CONTEXT_RECEIPT_COPY.noReceiptTitle)}
            hint={t(CONTEXT_RECEIPT_COPY.noReceiptDescription)}
          />
        ) : (
          <>
            {/* Layer 2: Request status, measured cache/prompt billing & 4-bucket share bar */}
            <div className="context-receipt-status-block">
              <div className="context-receipt-status-top">
                <div className="context-receipt-status-badges">
                  <span className="context-receipt-request-seq mono tabular-nums">{t(requestLabel(active.seq))}</span>
                  <Badge
                    tone={statusTone}
                    title={`${t(CONTEXT_RECEIPT_COPY.prefixDigest)} ${shortHash(active.prefixSha256)} (${active.prefixSha256})`}
                  >
                    {statusLabel}
                  </Badge>
                  {active.warnCount > 0 ? (
                    <Badge tone="warn">{t(warnSectionCountBadge(active.warnCount))}</Badge>
                  ) : null}
                </div>
                {active.outcome === 'pending' ? (
                  <Badge tone="neutral">{t(OUTCOME_COPY.pending)}</Badge>
                ) : active.outcome !== 'ok' ? (
                  <Badge tone={active.outcome === 'error' ? 'err' : 'warn'}>{t(OUTCOME_COPY[active.outcome])}</Badge>
                ) : null}
              </div>

              {active.measuredUsage !== undefined ? (
                <div className="context-receipt-measured">
                  <div className="context-receipt-measured-row">
                    <span className="context-receipt-measured-right mono tabular-nums">
                      <span className="context-receipt-measured-label">{t(CONTEXT_RECEIPT_COPY.measuredPromptLabel)}</span>
                      <span className="context-receipt-measured-value">
                        {formatCompactTokens(active.measuredUsage.promptTokens)}
                      </span>
                      {active.promptTokensDelta !== undefined ? (
                        <span className="context-receipt-delta">
                          ({formatSignedTokenDelta(active.promptTokensDelta)})
                        </span>
                      ) : null}
                      <span className="context-receipt-measured-sep">·</span>
                      <span className="context-receipt-measured-label">{t(CONTEXT_RECEIPT_COPY.measuredOutputLabel)}</span>
                      <span className="context-receipt-measured-value">
                        {formatCompactTokens(active.measuredUsage.outputTokens)}
                      </span>
                    </span>
                  </div>
                  {hasObservedCache ? (
                    <div className="context-receipt-measured-row">
                      <span className="context-receipt-measured-right mono tabular-nums">
                        <span className="context-receipt-measured-label">{t(CONTEXT_RECEIPT_COPY.cacheHitLabel)}</span>
                        <span className="context-receipt-measured-value">
                          {formatCacheHitPercent(active.measuredUsage.cacheHitRate)}
                        </span>
                        <span className="context-receipt-measured-meta">
                          ({t(
                            measuredBreakdownMeta(
                              active.measuredUsage.cacheReadTokens,
                              active.measuredUsage.cacheWriteTokens,
                              active.measuredUsage.inputTokens,
                            ),
                          )})
                        </span>
                      </span>
                    </div>
                  ) : null}
                </div>
              ) : (
                <div className="context-receipt-measured">
                  <div className="context-receipt-measured-row">
                    <span className="context-receipt-measured-right mono tabular-nums">
                      <span className="context-receipt-measured-label">{t(CONTEXT_RECEIPT_COPY.estimatedPromptLabel)}</span>
                      <span className="context-receipt-measured-value">
                        ~{formatCompactTokens(active.totalEstimatedTokens)}
                      </span>
                      {active.estimatedTokensDelta !== undefined ? (
                        <span className="context-receipt-delta">
                          ({formatSignedTokenDelta(active.estimatedTokensDelta)})
                        </span>
                      ) : null}
                    </span>
                  </div>
                  {active.outcome === 'ok' ? (
                    <div className="context-receipt-note">{t(CONTEXT_RECEIPT_COPY.usageUnreported)}</div>
                  ) : active.outcome !== 'pending' && active.errorMessage !== undefined ? (
                    <div className="context-receipt-error">{active.errorMessage}</div>
                  ) : null}
                </div>
              )}

              {active.resetReason !== undefined ? (
                <div className="context-receipt-note">{t(RESET_REASON_COPY[active.resetReason])}</div>
              ) : null}

              {active.changedReasons.length > 0 ? (
                <div className="context-receipt-reasons">
                  {active.changedReasons.map((reason) => (
                    <Badge key={reason} tone="warn">
                      {t(CHANGE_REASON_COPY[reason])}
                    </Badge>
                  ))}
                </div>
              ) : null}

              {active.removedSectionIds.length > 0 ? (
                <div className="context-receipt-diff-line mono">
                  {t(CONTEXT_RECEIPT_COPY.removedSectionsLabel)} {active.removedSectionIds.join(', ')}
                </div>
              ) : null}

              {active.addedToolNames.length > 0 ? (
                <div className="context-receipt-diff-line mono">
                  {t(CONTEXT_RECEIPT_COPY.addedToolsLabel)} {active.addedToolNames.join(', ')}
                </div>
              ) : null}

              {active.removedToolNames.length > 0 ? (
                <div className="context-receipt-diff-line mono">
                  {t(CONTEXT_RECEIPT_COPY.removedToolsLabel)} {active.removedToolNames.join(', ')}
                </div>
              ) : null}
            </div>

            {shares !== null ? (
              <div className="context-receipt-composition">
                <div className="context-receipt-composition-bar" aria-label={t(CONTEXT_RECEIPT_COPY.compositionHeading)}>
                  {active.baseSystemEstimatedTokens > 0 ? (
                    <div
                      className="context-receipt-comp-seg context-receipt-comp-seg--system"
                      style={{ flexGrow: active.baseSystemEstimatedTokens }}
                    />
                  ) : null}
                  {active.sectionsEstimatedTokens > 0 ? (
                    <div
                      className="context-receipt-comp-seg context-receipt-comp-seg--sections"
                      style={{ flexGrow: active.sectionsEstimatedTokens }}
                    />
                  ) : null}
                  {active.toolsEstimatedTokens > 0 ? (
                    <div
                      className="context-receipt-comp-seg context-receipt-comp-seg--tools"
                      style={{ flexGrow: active.toolsEstimatedTokens }}
                    />
                  ) : null}
                  {active.historyEstimatedTokens > 0 ? (
                    <div
                      className="context-receipt-comp-seg context-receipt-comp-seg--history"
                      style={{ flexGrow: active.historyEstimatedTokens }}
                    />
                  ) : null}
                </div>
                <div className="context-receipt-composition-legend mono tabular-nums">
                  <span
                    className="context-receipt-comp-item"
                    title={`~${formatCompactTokens(active.baseSystemEstimatedTokens)} tok (${formatChars(active.baseSystemChars)} ch)`}
                  >
                    <span className="context-receipt-comp-dot context-receipt-comp-seg--system" />
                    <span>{t(CONTEXT_RECEIPT_COPY.bucketBaseSystem)} {shares.baseSystem}%</span>
                  </span>
                  <span
                    className="context-receipt-comp-item"
                    title={`~${formatCompactTokens(active.sectionsEstimatedTokens)} tok (${active.sections.length})`}
                  >
                    <span className="context-receipt-comp-dot context-receipt-comp-seg--sections" />
                    <span>{t(CONTEXT_RECEIPT_COPY.bucketSections)} {shares.sections}%</span>
                  </span>
                  <span
                    className="context-receipt-comp-item"
                    title={`~${formatCompactTokens(active.toolsEstimatedTokens)} tok (${active.toolCount})`}
                  >
                    <span className="context-receipt-comp-dot context-receipt-comp-seg--tools" />
                    <span>{t(CONTEXT_RECEIPT_COPY.bucketTools)} {shares.tools}%</span>
                  </span>
                  <span
                    className="context-receipt-comp-item"
                    title={`~${formatCompactTokens(active.historyEstimatedTokens)} tok (${t(historyMessagesMeta(active.historyMessageCount))})`}
                  >
                    <span className="context-receipt-comp-dot context-receipt-comp-seg--history" />
                    <span>{t(CONTEXT_RECEIPT_COPY.bucketHistory)} {shares.history}%</span>
                  </span>
                </div>
              </div>
            ) : null}

            {/* Layer 3: Auto-surfaced anomalies + single details disclosure + compact history */}
            <div className="context-receipt-details">
              {!detailsExpanded && anomalousSections.length > 0 ? (
                <div className="context-receipt-anomalies">
                  <div className="context-receipt-section-heading">
                    {t(CONTEXT_RECEIPT_COPY.anomaliesHeading)} ({anomalousSections.length})
                  </div>
                  <div className="context-receipt-section-list">
                    {anomalousSections.map(renderSectionRow)}
                  </div>
                </div>
              ) : null}

              {sortedSections.length > 0 || active.toolCount > 0 ? (
                <div>
                  <Button
                    variant="inline"
                    size="xs"
                    aria-expanded={detailsExpanded}
                    onClick={() => setDetailsExpanded((prev) => !prev)}
                  >
                    <HelmxIcon name={detailsExpanded ? 'chevron-down' : 'chevron-right'} size={12} />
                    <span>{t(detailsToggleLabel(sortedSections.length, active.toolCount, detailsExpanded))}</span>
                  </Button>
                </div>
              ) : null}

              {detailsExpanded ? (
                <div className="context-receipt-details-body">
                  {sortedSections.length > 0 ? (
                    <div className="context-receipt-section-list">
                      {sortedSections.map(renderSectionRow)}
                    </div>
                  ) : (
                    <div className="context-receipt-note">{t(CONTEXT_RECEIPT_COPY.noSections)}</div>
                  )}
                  {active.toolCount > 0 ? (
                    <div className="context-receipt-tool-list">
                      {active.toolNames.map((name) => (
                        <span key={name} className="context-receipt-tool-chip mono">
                          {name}
                        </span>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}

              {historyCount > 1 ? (
                <div className="context-receipt-history" role="group" aria-label={t(CONTEXT_RECEIPT_COPY.historyHeading)}>
                  <span className="context-receipt-history-label">{t(CONTEXT_RECEIPT_COPY.historyHeading)}</span>
                  {receiptsRow(mergedReceipts, active.seq, hasObservedCache, t, setSelectedSeq)}
                  {historyLoading ? (
                    <span className="context-receipt-history-label">{t(CONTEXT_RECEIPT_COPY.historyLoading)}</span>
                  ) : null}
                </div>
              ) : null}

              {historyError !== undefined ? (
                <div className="context-receipt-error" role="alert">
                  {historyError}
                </div>
              ) : null}
            </div>
          </>
        )}
        {hasIssue ? <span className="sr-only" data-context-receipt-issue="true" /> : null}
      </PopoverContent>
    </Popover>
  )
}

function receiptsRow(
  receipts: ReadonlyArray<ContextReceiptRecord>,
  activeSeq: number,
  hasObservedCache: boolean,
  t: ReturnType<typeof usePluginTranslator>,
  onSelect: (seq: number) => void,
): ReactNode {
  return receipts.map((item) => {
    const isSelected = item.seq === activeSeq
    const driftMarker = item.prefixChanged ? ' !' : ''
    const itemSuffix =
      hasObservedCache && item.measuredUsage !== undefined
        ? ` ${formatCacheHitPercent(item.measuredUsage.cacheHitRate)}${driftMarker}`
        : item.outcome !== 'pending' && item.outcome !== 'ok'
          ? ` · ${t(OUTCOME_COPY[item.outcome])}${driftMarker}`
          : driftMarker
    return (
      <Button
        key={item.seq}
        variant={isSelected ? 'secondary' : 'ghost'}
        size="xs"
        aria-pressed={isSelected}
        onClick={() => onSelect(item.seq)}
      >
        <span className="mono tabular-nums">#{item.seq}{itemSuffix}</span>
      </Button>
    )
  })
}
