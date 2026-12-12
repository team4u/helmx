/**
 * Transient editor-selection AI diff rewrite card (`SelectionRewriteCard`).
 *
 * - Offers three quick presets (`concise` / `polish` / `bullets`) plus a custom
 *   `sm (28px)` instruction `<Input>`;
 * - Renders a clean line-by-line added/removed diff preview (`originalText` vs
 *   `proposedText`) inside a quiet `<Card variant="subtle">` WITHOUT mutating
 *   the editor draft until the user explicitly clicks `[采纳]` (`variant="primary" size="sm"`).
 *
 * Fast Refresh compliant: exports only React components and TS types.
 */
import { useMemo, type KeyboardEvent, type ReactNode } from 'react'
import {
  Button,
  Callout,
  Card,
  HelmxIcon,
  IconButton,
  Input,
  LoadingState,
  resolveLocalizedText,
} from '@helmx/ui'
import type { HelmxLocale, LocalizedText } from '@helmx/protocol/browser'
import { computeTextLineDiff } from './selection-quote.ts'

export type SelectionRewritePresetId = 'concise' | 'polish' | 'bullets'

export interface SelectionRewriteCardProps {
  open: boolean
  originalText: string
  proposedText: string | null | undefined
  loading: boolean
  error?: string | null
  instruction: string
  onInstructionChange: (value: string) => void
  onRunPreset: (presetOrInstruction: SelectionRewritePresetId | string) => void
  onAccept: (proposedText: string) => void
  onDiscard: () => void
  locale: HelmxLocale
  className?: string
}

const REWRITE_COPY = {
  title: { en: 'Rewrite selection', 'zh-CN': 'AI 改写选区' },
  close: { en: 'Close rewrite preview', 'zh-CN': '关闭改写预览' },
  presetConcise: { en: 'Concise', 'zh-CN': '精简去水' },
  presetPolish: { en: 'Natural polish', 'zh-CN': '去 AI 味润色' },
  presetBullets: { en: 'To bullets', 'zh-CN': '转为要点' },
  instructionPlaceholder: { en: 'Custom rewrite instruction...', 'zh-CN': '输入自定义改写要求...' },
  instructionAria: { en: 'Custom rewrite instruction', 'zh-CN': '自定义改写要求' },
  runCustom: { en: 'Rewrite', 'zh-CN': '生成' },
  loading: { en: 'Generating rewrite...', 'zh-CN': '正在生成改写建议...' },
  unchanged: { en: 'Proposed text matches the original selection.', 'zh-CN': '生成结果与原文一致，无变更。' },
  diffAria: { en: 'Rewrite diff preview', 'zh-CN': '改写差异预览' },
  discard: { en: 'Discard', 'zh-CN': '放弃' },
  accept: { en: 'Accept', 'zh-CN': '采纳' },
} as const satisfies Record<string, LocalizedText>

const PRESET_DEFS: ReadonlyArray<{
  id: SelectionRewritePresetId
  label: LocalizedText
}> = [
  { id: 'concise', label: REWRITE_COPY.presetConcise },
  { id: 'polish', label: REWRITE_COPY.presetPolish },
  { id: 'bullets', label: REWRITE_COPY.presetBullets },
]

export function SelectionRewriteCard({
  open,
  originalText,
  proposedText,
  loading,
  error,
  instruction,
  onInstructionChange,
  onRunPreset,
  onAccept,
  onDiscard,
  locale,
  className,
}: SelectionRewriteCardProps): ReactNode {
  const hasProposal = typeof proposedText === 'string' && proposedText !== ''
  const diffLines = useMemo(() => {
    if (!hasProposal) return []
    return computeTextLineDiff(originalText, proposedText)
  }, [hasProposal, originalText, proposedText])

  if (!open) {
    return null
  }

  const t = (text: LocalizedText): string => resolveLocalizedText(text, locale)
  const trimmedInstruction = instruction.trim()
  const hasVisibleChanges = diffLines.some((line) => line.kind !== 'context')

  const handleInstructionKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Enter') {
      event.preventDefault()
      if (!loading && trimmedInstruction !== '') {
        onRunPreset(trimmedInstruction)
      }
    } else if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      event.nativeEvent.stopPropagation()
      onDiscard()
    }
  }

  const cardClass = className ? `notes-rewrite-card flex-col ${className}` : 'notes-rewrite-card flex-col'

  return (
    <Card
      variant="subtle"
      className={cardClass}
      role="region"
      aria-label={t(REWRITE_COPY.title)}
      data-notes-rewrite-card="true"
    >
      <div className="notes-rewrite-head flex-between gap-2">
        <span className="notes-rewrite-title">
          <HelmxIcon name="sparkles" size={14} />
          <span>{t(REWRITE_COPY.title)}</span>
        </span>
        <IconButton
          variant="ghost"
          size="xs"
          icon="x"
          label={t(REWRITE_COPY.close)}
          onClick={onDiscard}
        />
      </div>

      <div className="notes-rewrite-presets flex-row flex-wrap">
        {PRESET_DEFS.map((preset) => (
          <Button
            key={preset.id}
            variant="secondary"
            size="sm"
            disabled={loading}
            onClick={() => onRunPreset(preset.id)}
          >
            {t(preset.label)}
          </Button>
        ))}
      </div>

      <div className="notes-rewrite-input-row flex-row">
        <Input
          size="sm"
          className="notes-rewrite-input-field flex-1 min-w-0"
          value={instruction}
          onChange={(event) => onInstructionChange(event.target.value)}
          onKeyDown={handleInstructionKeyDown}
          placeholder={t(REWRITE_COPY.instructionPlaceholder)}
          aria-label={t(REWRITE_COPY.instructionAria)}
          disabled={loading}
        />
        <Button
          variant="secondary"
          size="sm"
          icon="sparkles"
          pending={loading}
          disabled={loading || trimmedInstruction === ''}
          onClick={() => onRunPreset(trimmedInstruction)}
        >
          {t(REWRITE_COPY.runCustom)}
        </Button>
      </div>

      {error !== undefined && error !== null && error !== '' ? (
        <Callout tone="err">
          <div className="break-word">{error}</div>
        </Callout>
      ) : null}

      {loading ? (
        <LoadingState label={t(REWRITE_COPY.loading)} />
      ) : hasProposal ? (
        hasVisibleChanges ? (
          <div
            className="notes-diff-viewer"
            role="region"
            aria-label={t(REWRITE_COPY.diffAria)}
          >
            {diffLines.map((line, idx) => {
              const marker = line.kind === 'add' ? '+' : line.kind === 'remove' ? '-' : ' '
              const lineClass =
                line.kind === 'add'
                  ? 'notes-diff-line notes-diff-line--add'
                  : line.kind === 'remove'
                    ? 'notes-diff-line notes-diff-line--remove'
                    : 'notes-diff-line'
              return (
                <div
                  key={`${idx}:${line.kind}`}
                  className={`${lineClass} items-start gap-2 break-word`}
                  data-diff-kind={line.kind}
                >
                  <span className="notes-diff-gutter shrink-0" aria-hidden="true">
                    {marker}
                  </span>
                  <span className="notes-diff-text flex-1 min-w-0">{line.text === '' ? ' ' : line.text}</span>
                </div>
              )
            })}
          </div>
        ) : (
          <div className="notes-diff-unchanged">{t(REWRITE_COPY.unchanged)}</div>
        )
      ) : null}

      <div className="notes-rewrite-footer">
        <Button variant="ghost" size="sm" onClick={onDiscard}>
          {t(REWRITE_COPY.discard)}
        </Button>
        <Button
          variant="primary"
          size="sm"
          icon="check"
          disabled={loading || !hasProposal}
          onClick={() => {
            if (typeof proposedText === 'string' && proposedText !== '') {
              onAccept(proposedText)
            }
          }}
        >
          {t(REWRITE_COPY.accept)}
        </Button>
      </div>
    </Card>
  )
}
