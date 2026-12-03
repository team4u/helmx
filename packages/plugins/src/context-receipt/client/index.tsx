/**
 * builtin:context-receipt composer status pill and details popover (`COMPOSER_STATUS_SLOT`).
 * Fast Refresh compliant: exports ONLY the PascalCase `ContextReceiptPill` component.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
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
} from '@helmx/ui'
import {
  usePluginContext,
  usePluginLocale,
  usePluginSessionDoc,
  usePluginTranslator,
} from '@helmx/plugin-client'
import type { ContextReceiptOutcome, ContextReceiptRecord, ContextReceiptSessionDoc } from '../contracts.js'
import {
  CHANGE_REASON_COPY,
  CONTEXT_RECEIPT_COPY,
  OUTCOME_COPY,
  RESET_REASON_COPY,
  SECTION_DIFF_COPY,
  contextReceiptSubtitle,
  contextReceiptTriggerAriaLabel,
  historyMessagesMeta,
  measuredBreakdownMeta,
  toolsToggleLabel,
  warnSectionCountBadge,
} from './copy.ts'
import {
  RECEIPT_DOC_NAME,
  errorTextOf,
  formatCacheHitPercent,
  formatChars,
  formatCompactTokens,
  formatSignedTokenDelta,
  parseReceiptHistoryResult,
  parseReceiptSessionDoc,
  shortHash,
  sortSectionsForDisplay,
} from './models.ts'
import './styles.css'

export function ContextReceiptPill(props: ComposerStatusSlotProps): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = usePluginTranslator()
  const conversationId = props.conversation?.id
  const rawDoc = usePluginSessionDoc<ContextReceiptSessionDoc | null>(RECEIPT_DOC_NAME)
  const doc = useMemo(() => parseReceiptSessionDoc(rawDoc), [rawDoc])

  const [open, setOpen] = useState(false)
  const [selectedSeq, setSelectedSeq] = useState<number | null>(null)
  const [historyReceipts, setHistoryReceipts] = useState<ReadonlyArray<ContextReceiptRecord> | null>(null)
  const [historyLoading, setHistoryLoading] = useState(false)
  const [historyError, setHistoryError] = useState<string | undefined>(undefined)
  const [toolsExpanded, setToolsExpanded] = useState(false)

  const popoverRef = useRef<HTMLDivElement | null>(null)
  const callActionRef = useRef(ctx.callAction)
  callActionRef.current = ctx.callAction

  useEffect(() => {
    setOpen(false)
    setSelectedSeq(null)
    setHistoryReceipts(null)
    setHistoryError(undefined)
    setHistoryLoading(false)
    setToolsExpanded(false)
  }, [conversationId])

  useEffect(() => {
    if (!open) {
      setSelectedSeq(null)
      setToolsExpanded(false)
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

  if (conversationId === undefined || doc === null) return null

  const latest = doc.latest
  const receipts = mergedReceipts
  const active =
    (selectedSeq !== null ? receipts.find((r) => r.seq === selectedSeq) : undefined) ?? latest

  const hasIssue =
    active.prefixChanged || active.warnCount > 0 || (active.outcome !== 'pending' && active.outcome !== 'ok')
  const pillFailed = latest.outcome !== 'pending' && latest.outcome !== 'ok'
  const pillHasIssue = latest.prefixChanged || latest.warnCount > 0 || pillFailed
  const triggerCompactTokens = formatCompactTokens(latest.totalEstimatedTokens)
  const latestMeasured = latest.measuredUsage
  const triggerPrimary =
    latestMeasured !== undefined ? formatCompactTokens(latestMeasured.promptTokens) : `~${triggerCompactTokens}`
  const triggerCacheHit =
    latestMeasured !== undefined ? formatCacheHitPercent(latestMeasured.cacheHitRate) : undefined
  const triggerAria = t(
    contextReceiptTriggerAriaLabel(
      locale,
      latest.seq,
      triggerCompactTokens,
      latestMeasured !== undefined
        ? { promptTokens: triggerPrimary, cacheHitPercent: triggerCacheHit! }
        : undefined,
    ),
  )

  const sortedSections = sortSectionsForDisplay(active.sections)
  const statusTone =
    active.baselineStatus === 'stable'
      ? 'ok'
      : active.baselineStatus === 'drifted'
        ? 'warn'
        : 'neutral'
  const statusLabel =
    active.baselineStatus === 'stable'
      ? t(CONTEXT_RECEIPT_COPY.statusStable)
      : active.baselineStatus === 'drifted'
        ? t(CONTEXT_RECEIPT_COPY.statusDrifted)
        : t(CONTEXT_RECEIPT_COPY.statusReset)

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={`helmx-toolbar-pill context-receipt-trigger${pillHasIssue ? ' helmx-toolbar-pill--warn context-receipt-trigger--warn' : ''}`}
          aria-label={triggerAria}
          title={triggerAria}
          data-receipt-seq={latest.seq}
        >
          <HelmxIcon name={pillHasIssue ? 'alert-triangle' : 'layers'} size={11} />
          <span className="context-receipt-trigger-label mono tabular-nums">
            <span>#{latest.seq}</span>
            <span>·</span>
            <span>{triggerPrimary}</span>
            {triggerCacheHit !== undefined ? (
              <>
                <span>·</span>
                <span>{triggerCacheHit}</span>
              </>
            ) : null}
            {latest.prefixChanged ? (
              <span className="context-receipt-trigger-tag">{t(CONTEXT_RECEIPT_COPY.pillDriftedSuffix)}</span>
            ) : pillFailed ? (
              <span className="context-receipt-trigger-tag">
                {t(OUTCOME_COPY[latest.outcome as Exclude<ContextReceiptOutcome, 'ok'>])}
              </span>
            ) : null}
          </span>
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
            <span className="context-receipt-popover-subtitle mono tabular-nums" title={active.model}>
              {contextReceiptSubtitle(active.model, active.seq, active.attempt, active.durationMs)}
            </span>
          }
          trailing={
            <PopoverClose asChild>
              <IconButton variant="ghost" size="xs" icon="x" label={t(CONTEXT_RECEIPT_COPY.close)} />
            </PopoverClose>
          }
        />

        {historyCount > 1 ? (
          <div className="context-receipt-history" role="group" aria-label={t(CONTEXT_RECEIPT_COPY.historyHeading)}>
            <span className="context-receipt-history-label">{t(CONTEXT_RECEIPT_COPY.historyHeading)}</span>
            {receipts.map((item) => {
              const isSelected = item.seq === active.seq
              const driftMarker = item.prefixChanged ? ' !' : ''
              const itemSuffix =
                item.measuredUsage !== undefined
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
                  onClick={() => setSelectedSeq(item.seq)}
                >
                  <span className="mono tabular-nums">#{item.seq}{itemSuffix}</span>
                </Button>
              )
            })}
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

        <div className="context-receipt-status-block">
          <div className="context-receipt-status-top">
            <div className="context-receipt-status-badges">
              <Badge tone={statusTone}>{statusLabel}</Badge>
              {active.warnCount > 0 ? (
                <Badge tone="warn">{t(warnSectionCountBadge(active.warnCount))}</Badge>
              ) : null}
            </div>
            <span className="context-receipt-prefix-hash mono tabular-nums" title={active.prefixSha256}>
              {t(CONTEXT_RECEIPT_COPY.prefixDigest)} {shortHash(active.prefixSha256)}
            </span>
          </div>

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

        <div className="context-receipt-measured">
          <div className="context-receipt-measured-header">
            <span className="context-receipt-section-heading">{t(CONTEXT_RECEIPT_COPY.measuredHeading)}</span>
            {active.outcome === 'pending' ? (
              <Badge tone="neutral">{t(OUTCOME_COPY.pending)}</Badge>
            ) : active.outcome !== 'ok' ? (
              <Badge tone={active.outcome === 'error' ? 'err' : 'warn'}>{t(OUTCOME_COPY[active.outcome])}</Badge>
            ) : null}
          </div>
          {active.measuredUsage !== undefined ? (
            <>
              <div className="context-receipt-measured-row">
                <span className="context-receipt-measured-label">{t(CONTEXT_RECEIPT_COPY.cacheHitLabel)}</span>
                <span className="context-receipt-measured-right mono tabular-nums">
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
              <div className="context-receipt-measured-row">
                <span className="context-receipt-measured-label">{t(CONTEXT_RECEIPT_COPY.measuredPromptLabel)}</span>
                <span className="context-receipt-measured-right mono tabular-nums">
                  <span className="context-receipt-measured-value">
                    {formatCompactTokens(active.measuredUsage.promptTokens)} tok
                  </span>
                  {active.promptTokensDelta !== undefined ? (
                    <span className="context-receipt-delta">
                      ({formatSignedTokenDelta(active.promptTokensDelta)})
                    </span>
                  ) : null}
                  <span className="context-receipt-measured-sep">·</span>
                  <span className="context-receipt-measured-meta">
                    {t(CONTEXT_RECEIPT_COPY.measuredOutputLabel)}{' '}
                    {formatCompactTokens(active.measuredUsage.outputTokens)} tok
                  </span>
                </span>
              </div>
            </>
          ) : active.outcome === 'ok' ? (
            <div className="context-receipt-note">{t(CONTEXT_RECEIPT_COPY.usageUnreported)}</div>
          ) : active.outcome !== 'pending' && active.errorMessage !== undefined ? (
            <div className="context-receipt-error">{active.errorMessage}</div>
          ) : null}
        </div>

        <div className="context-receipt-buckets">
          <div className="context-receipt-bucket">
            <span className="context-receipt-bucket-label">{t(CONTEXT_RECEIPT_COPY.bucketBaseSystem)}</span>
            <span className="context-receipt-bucket-value mono tabular-nums">
              ~{formatCompactTokens(active.baseSystemEstimatedTokens)} tok
            </span>
            <span className="context-receipt-bucket-meta mono tabular-nums">
              {formatChars(active.baseSystemChars)} ch
            </span>
          </div>
          <div className="context-receipt-bucket">
            <span className="context-receipt-bucket-label">
              {t(CONTEXT_RECEIPT_COPY.bucketSections)} ({active.sections.length})
            </span>
            <span className="context-receipt-bucket-value mono tabular-nums">
              ~{formatCompactTokens(active.sectionsEstimatedTokens)} tok
            </span>
            <span className="context-receipt-bucket-meta mono tabular-nums">
              {formatChars(active.sectionsChars)} ch
            </span>
          </div>
          <div className="context-receipt-bucket">
            <span className="context-receipt-bucket-label">
              {t(CONTEXT_RECEIPT_COPY.bucketTools)} ({active.toolCount})
            </span>
            <span className="context-receipt-bucket-value mono tabular-nums">
              ~{formatCompactTokens(active.toolsEstimatedTokens)} tok
            </span>
            <span className="context-receipt-bucket-meta mono tabular-nums">
              {formatChars(active.toolsChars)} ch
            </span>
          </div>
          <div className="context-receipt-bucket">
            <span className="context-receipt-bucket-label">
              {t(CONTEXT_RECEIPT_COPY.bucketHistory)} ({t(historyMessagesMeta(active.historyMessageCount))})
            </span>
            <span className="context-receipt-bucket-value mono tabular-nums">
              ~{formatCompactTokens(active.historyEstimatedTokens)} tok
            </span>
            <span className="context-receipt-bucket-meta mono tabular-nums">
              {formatChars(active.historyChars)} ch
            </span>
          </div>
        </div>

        <div className="context-receipt-summary-bar mono tabular-nums">
          <span className="context-receipt-summary-label">{t(CONTEXT_RECEIPT_COPY.totalEstimated)}</span>
          <span className="context-receipt-summary-value">
            ~{formatCompactTokens(active.totalEstimatedTokens)} tok
            {active.measuredUsage === undefined && active.estimatedTokensDelta !== undefined ? (
              <span className="context-receipt-delta"> ({formatSignedTokenDelta(active.estimatedTokensDelta)})</span>
            ) : null}
          </span>
        </div>

        <div className="context-receipt-sections">
          <div className="context-receipt-section-heading">
            {t(CONTEXT_RECEIPT_COPY.sectionsHeading)} ({sortedSections.length})
          </div>
          {sortedSections.length > 0 ? (
            <div className="context-receipt-section-list">
              {sortedSections.map((section) => (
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
                    ~{formatCompactTokens(section.estimatedTokens)}t · {formatChars(section.chars)}
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <div className="context-receipt-note">{t(CONTEXT_RECEIPT_COPY.noSections)}</div>
          )}
        </div>

        {active.toolCount > 0 ? (
          <div className="context-receipt-tools-box">
            <div>
              <Button
                variant="inline"
                size="xs"
                aria-expanded={toolsExpanded}
                onClick={() => setToolsExpanded((prev) => !prev)}
              >
                <HelmxIcon name={toolsExpanded ? 'chevron-down' : 'chevron-right'} size={12} />
                <span>{t(toolsToggleLabel(active.toolCount, toolsExpanded))}</span>
              </Button>
            </div>
            {toolsExpanded ? (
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
        {hasIssue ? <span className="sr-only" data-context-receipt-issue="true" /> : null}
      </PopoverContent>
    </Popover>
  )
}
