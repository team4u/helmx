/**
 * Right-side `<DetailDrawer>` (`540px`) for reviewing and selectively applying
 * Inbox AI Organizer proposals (`InboxOrganizerDrawer`).
 *
 * - Per-proposal `<Checkbox>` selection with select-all / clear toggle;
 * - Expandable line-by-line diff preview (`beforeContent` vs `newContent`);
 * - `[应用已选 (N)]` primary action (gated by `<ConfirmDialog danger>` when any
 *   selected proposal deletes a note);
 * - Honest CAS conflict / skip & error reporting via `<Callout>`.
 *
 * Fast Refresh compliant: exports only React components and TS types.
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  Badge,
  Button,
  Callout,
  Checkbox,
  ConfirmDialog,
  DetailDrawer,
  EmptyState,
  Input,
  LoadingState,
  Stack,
  resolveLocalizedText,
  type BadgeTone,
} from '@helmx/ui'
import type { HelmxLocale, LocalizedText } from '@helmx/protocol/browser'
import { computeTextLineDiff } from './selection-quote.ts'

export type InboxOrganizerProposalKind = 'update' | 'create' | 'move' | 'delete' | 'merge'

export interface InboxOrganizerMergeSource {
  path: string
  expectedSha256: string
}

export interface InboxOrganizerProposalItem {
  id: string
  kind: InboxOrganizerProposalKind
  summary: string
  vault: string
  path: string
  targetVault?: string
  targetPath?: string
  expectedSha256?: string
  sourcePaths?: InboxOrganizerMergeSource[]
  beforeContent?: string
  newContent?: string
}

export interface InboxOrganizerSkippedConflict {
  id: string
  path: string
  reason?: string
}

export interface InboxOrganizerApplyError {
  id: string
  path?: string
  message: string
}

export interface InboxOrganizerResultSummary {
  applied: readonly string[]
  skippedConflicts: readonly InboxOrganizerSkippedConflict[]
  errors: readonly InboxOrganizerApplyError[]
}

export interface InboxOrganizerDrawerProps {
  open: boolean
  onClose: () => void
  locale: HelmxLocale
  proposals: readonly InboxOrganizerProposalItem[]
  loading: boolean
  applying: boolean
  error?: string | null
  resultSummary?: InboxOrganizerResultSummary | null
  inline?: boolean
  onGenerate: (hint?: string) => void
  onApply: (selectedIds: string[]) => void
}

const ORGANIZER_COPY = {
  drawerTitle: { en: 'Inbox Organizer', 'zh-CN': '整理收件箱' },
  close: { en: 'Close', 'zh-CN': '关闭' },
  hintPlaceholder: {
    en: 'Optional focus hint (e.g. group architecture decisions into topics/)',
    'zh-CN': '可选整理要求（如：把架构决策归档到 topics/）',
  },
  hintAria: { en: 'Inbox organization hint', 'zh-CN': '收件箱整理要求' },
  loading: { en: 'Analyzing inbox notes...', 'zh-CN': '正在分析收件箱笔记...' },
  emptyTitle: { en: 'No organizer proposals yet', 'zh-CN': '暂无整理建议' },
  emptyDesc: {
    en: 'Generate reviewable proposals to file, tag, merge, or clean up notes in your inbox. Nothing is written until you approve.',
    'zh-CN': '生成可审查的收件箱整理建议（归档、补全标签、合并或清理）。所有改动需经你勾选确认后才会写入。',
  },
  generate: { en: 'Generate proposals', 'zh-CN': '生成整理建议' },
  regenerate: { en: 'Regenerate', 'zh-CN': '重新生成' },
  selectAll: { en: 'Select all', 'zh-CN': '全选' },
  clearSelection: { en: 'Clear selection', 'zh-CN': '取消全选' },
  showDiff: { en: 'Preview diff', 'zh-CN': '查看变更' },
  hideDiff: { en: 'Hide diff', 'zh-CN': '收起变更' },
  diffAria: { en: 'Proposal diff preview', 'zh-CN': '整理建议差异预览' },
  diffUnchanged: { en: 'No content line changes.', 'zh-CN': '正文内容无行级变更。' },
  kindCreate: { en: 'Create', 'zh-CN': '新建' },
  kindUpdate: { en: 'Update', 'zh-CN': '更新' },
  kindMove: { en: 'Move', 'zh-CN': '移动' },
  kindMerge: { en: 'Merge', 'zh-CN': '合并' },
  kindDelete: { en: 'Delete', 'zh-CN': '删除' },
  confirmDeleteTitle: { en: 'Apply proposals including deletions?', 'zh-CN': '确认应用含删除项的整理建议？' },
  confirmDeleteConfirm: { en: 'Apply selected', 'zh-CN': '确认应用' },
  cancel: { en: 'Cancel', 'zh-CN': '取消' },
} as const satisfies Record<string, LocalizedText>

function proposalKindMeta(kind: InboxOrganizerProposalKind): {
  tone: BadgeTone
  label: LocalizedText
} {
  switch (kind) {
    case 'create':
      return { tone: 'ok', label: ORGANIZER_COPY.kindCreate }
    case 'update':
      return { tone: 'accent', label: ORGANIZER_COPY.kindUpdate }
    case 'move':
      return { tone: 'warn', label: ORGANIZER_COPY.kindMove }
    case 'merge':
      return { tone: 'accent', label: ORGANIZER_COPY.kindMerge }
    case 'delete':
      return { tone: 'err', label: ORGANIZER_COPY.kindDelete }
  }
}

function formatApplyButtonLabel(count: number, locale: HelmxLocale): string {
  return locale === 'zh-CN' ? `应用已选 (${count})` : `Apply selected (${count})`
}

function formatSelectionCountLabel(selected: number, total: number, locale: HelmxLocale): string {
  return locale === 'zh-CN'
    ? `已选 ${selected} / ${total} 项`
    : `${selected} of ${total} selected`
}

function formatDeleteConfirmDescription(deleteCount: number, totalCount: number, locale: HelmxLocale): string {
  if (locale === 'zh-CN') {
    return `即将应用 ${totalCount} 项建议，其中包含 ${deleteCount} 项删除操作。每项均受 CAS 锁保护，若文件已被修改将安全跳过。`
  }
  return `You are about to apply ${totalCount} proposals, including ${deleteCount} deletion(s). Each write is CAS-guarded and skips concurrent edits safely.`
}

function formatResultHeadline(summary: InboxOrganizerResultSummary, locale: HelmxLocale): string {
  const appliedCount = summary.applied.length
  const skippedCount = summary.skippedConflicts.length
  const errorCount = summary.errors.length
  if (locale === 'zh-CN') {
    const parts = [`已应用 ${appliedCount} 项`]
    if (skippedCount > 0) parts.push(`因并发修改跳过 ${skippedCount} 项`)
    if (errorCount > 0) parts.push(`失败 ${errorCount} 项`)
    return parts.join('，')
  }
  const parts = [`Applied ${appliedCount}`]
  if (skippedCount > 0) parts.push(`skipped ${skippedCount} conflict(s)`)
  if (errorCount > 0) parts.push(`${errorCount} error(s)`)
  return parts.join(', ')
}

function ProposalDiffPreview({
  beforeContent,
  newContent,
  locale,
}: {
  beforeContent?: string
  newContent?: string
  locale: HelmxLocale
}): ReactNode {
  const diffLines = useMemo(
    () => computeTextLineDiff(beforeContent ?? '', newContent ?? ''),
    [beforeContent, newContent],
  )
  const hasVisibleChanges = diffLines.some((line) => line.kind !== 'context')
  const t = (text: LocalizedText): string => resolveLocalizedText(text, locale)

  if (!hasVisibleChanges) {
    return <div className="notes-diff-unchanged">{t(ORGANIZER_COPY.diffUnchanged)}</div>
  }

  return (
    <div className="notes-diff-viewer" role="region" aria-label={t(ORGANIZER_COPY.diffAria)}>
      {diffLines.map((line, idx) => {
        const marker = line.kind === 'add' ? '+' : line.kind === 'remove' ? '-' : ' '
        const lineClass =
          line.kind === 'add'
            ? 'notes-diff-line notes-diff-line--add'
            : line.kind === 'remove'
              ? 'notes-diff-line notes-diff-line--remove'
              : 'notes-diff-line'
        return (
          <div key={`${idx}:${line.kind}`} className={lineClass} data-diff-kind={line.kind}>
            <span className="notes-diff-gutter" aria-hidden="true">
              {marker}
            </span>
            <span className="notes-diff-text">{line.text === '' ? ' ' : line.text}</span>
          </div>
        )
      })}
    </div>
  )
}

export function InboxOrganizerDrawer({
  open,
  onClose,
  locale,
  proposals,
  loading,
  applying,
  error,
  resultSummary,
  inline,
  onGenerate,
  onApply,
}: InboxOrganizerDrawerProps): ReactNode {
  const proposalKeySignature = useMemo(
    () => proposals.map((item) => item.id).join('\u0000'),
    [proposals],
  )
  const [selectedIds, setSelectedIds] = useState<string[]>(() =>
    proposals.map((item) => item.id),
  )
  const [expandedDiffIds, setExpandedDiffIds] = useState<ReadonlySet<string>>(() => new Set())
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false)
  const [hintDraft, setHintDraft] = useState('')

  const triggerGenerate = (): void => {
    const cleanHint = hintDraft.trim()
    onGenerate(cleanHint !== '' ? cleanHint : undefined)
  }

  useEffect(() => {
    setSelectedIds(proposals.map((item) => item.id))
    setExpandedDiffIds(new Set())
    setConfirmDeleteOpen(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- sync selection when proposal ID set changes
  }, [proposalKeySignature])

  useEffect(() => {
    if (!open) {
      setConfirmDeleteOpen(false)
    }
  }, [open])

  const t = (text: LocalizedText): string => resolveLocalizedText(text, locale)

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds])
  const validSelectedIds = useMemo(
    () => proposals.filter((item) => selectedSet.has(item.id)).map((item) => item.id),
    [proposals, selectedSet],
  )
  const selectedDeleteCount = useMemo(
    () => proposals.filter((item) => selectedSet.has(item.id) && item.kind === 'delete').length,
    [proposals, selectedSet],
  )

  const toggleItem = (id: string, checked: boolean): void => {
    setSelectedIds((prev) => {
      if (checked) {
        return prev.includes(id) ? prev : [...prev, id]
      }
      return prev.filter((existing) => existing !== id)
    })
  }

  const toggleDiff = (id: string): void => {
    setExpandedDiffIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) {
        next.delete(id)
      } else {
        next.add(id)
      }
      return next
    })
  }

  const handleApplyClick = (): void => {
    if (validSelectedIds.length === 0 || applying) return
    if (selectedDeleteCount > 0) {
      setConfirmDeleteOpen(true)
      return
    }
    onApply(validSelectedIds)
  }

  const allSelected = proposals.length > 0 && validSelectedIds.length === proposals.length
  const resultTone =
    resultSummary !== undefined && resultSummary !== null
      ? resultSummary.errors.length > 0
        ? 'err'
        : resultSummary.skippedConflicts.length > 0
          ? 'warn'
          : 'ok'
      : 'ok'

  return (
    <DetailDrawer
      open={open}
      onClose={onClose}
      inline={inline}
      className="notes-hub-drawer"
      title={t(ORGANIZER_COPY.drawerTitle)}
      titleExtra={
        proposals.length > 0 ? (
          <Badge tone="neutral">
            <span className="tabular-nums">{proposals.length}</span>
          </Badge>
        ) : undefined
      }
      footer={
        <>
          <Button
            variant="secondary"
            size="sm"
            icon="refresh-cw"
            pending={loading}
            disabled={loading || applying}
            onClick={triggerGenerate}
          >
            {t(ORGANIZER_COPY.regenerate)}
          </Button>
          <div className="flex-1" />
          <Button variant="ghost" size="sm" onClick={onClose} disabled={applying}>
            {t(ORGANIZER_COPY.close)}
          </Button>
          <Button
            variant="primary"
            size="sm"
            icon="check"
            pending={applying}
            disabled={applying || loading || validSelectedIds.length === 0}
            onClick={handleApplyClick}
          >
            {formatApplyButtonLabel(validSelectedIds.length, locale)}
          </Button>
        </>
      }
      aux={
        <ConfirmDialog
          open={confirmDeleteOpen}
          onOpenChange={(nextOpen) => {
            if (!nextOpen && !applying) setConfirmDeleteOpen(false)
          }}
          title={t(ORGANIZER_COPY.confirmDeleteTitle)}
          description={formatDeleteConfirmDescription(
            selectedDeleteCount,
            validSelectedIds.length,
            locale,
          )}
          confirmText={t(ORGANIZER_COPY.confirmDeleteConfirm)}
          cancelText={t(ORGANIZER_COPY.cancel)}
          danger
          pending={applying}
          inline={inline}
          onConfirm={() => {
            setConfirmDeleteOpen(false)
            onApply(validSelectedIds)
          }}
          onCancel={() => setConfirmDeleteOpen(false)}
        />
      }
    >
      <Stack gap="md">
        <Input
          size="sm"
          value={hintDraft}
          onChange={(event) => setHintDraft(event.target.value)}
          placeholder={t(ORGANIZER_COPY.hintPlaceholder)}
          aria-label={t(ORGANIZER_COPY.hintAria)}
          disabled={loading || applying}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !loading && !applying) {
              event.preventDefault()
              triggerGenerate()
            }
          }}
        />

        {error !== undefined && error !== null && error !== '' ? (
          <Callout tone="err">
            <div className="break-word">{error}</div>
          </Callout>
        ) : null}

        {resultSummary !== undefined && resultSummary !== null ? (
          <Callout tone={resultTone}>
            <div className="break-word">{formatResultHeadline(resultSummary, locale)}</div>
            {resultSummary.skippedConflicts.length > 0 ? (
              <ul className="notes-organizer-result-list">
                {resultSummary.skippedConflicts.map((conflict) => (
                  <li key={`conflict:${conflict.id}`} className="mono">
                    {conflict.reason !== undefined && conflict.reason !== ''
                      ? `${conflict.path}: ${conflict.reason}`
                      : conflict.path}
                  </li>
                ))}
              </ul>
            ) : null}
            {resultSummary.errors.length > 0 ? (
              <ul className="notes-organizer-result-list">
                {resultSummary.errors.map((item) => (
                  <li key={`err:${item.id}`} className="break-word">
                    {item.path !== undefined && item.path !== ''
                      ? `${item.path}: ${item.message}`
                      : item.message}
                  </li>
                ))}
              </ul>
            ) : null}
          </Callout>
        ) : null}

        {loading ? (
          <LoadingState label={t(ORGANIZER_COPY.loading)} />
        ) : proposals.length === 0 ? (
          <EmptyState
            icon="sparkles"
            title={t(ORGANIZER_COPY.emptyTitle)}
            hint={t(ORGANIZER_COPY.emptyDesc)}
            action={
              <Button
                variant="primary"
                size="sm"
                icon="sparkles"
                disabled={applying}
                onClick={triggerGenerate}
              >
                {t(ORGANIZER_COPY.generate)}
              </Button>
            }
          />
        ) : (
          <>
            <div className="notes-organizer-bar">
              <span className="notes-organizer-count tabular-nums">
                {formatSelectionCountLabel(validSelectedIds.length, proposals.length, locale)}
              </span>
              {proposals.length > 1 ? (
                <Button
                  variant="inline"
                  size="xs"
                  disabled={applying}
                  onClick={() =>
                    setSelectedIds(allSelected ? [] : proposals.map((item) => item.id))
                  }
                >
                  {allSelected
                    ? t(ORGANIZER_COPY.clearSelection)
                    : t(ORGANIZER_COPY.selectAll)}
                </Button>
              ) : null}
            </div>

            <Stack gap="sm">
              {proposals.map((item) => {
                const checked = selectedSet.has(item.id)
                const kindMeta = proposalKindMeta(item.kind)
                const hasDiff =
                  item.beforeContent !== undefined || item.newContent !== undefined
                const diffExpanded = expandedDiffIds.has(item.id)
                const routeLabel =
                  item.kind === 'merge' && item.targetPath !== undefined && item.targetPath !== ''
                    ? `${(item.sourcePaths?.map((s) => s.path) ?? [item.path]).join(' + ')} -> ${item.targetPath}`
                    : item.kind === 'move' && item.targetPath !== undefined && item.targetPath !== ''
                      ? `${item.path} -> ${item.targetPath}`
                      : item.path

                return (
                  <div
                    key={item.id}
                    className="notes-organizer-proposal"
                    data-proposal-id={item.id}
                    data-proposal-kind={item.kind}
                  >
                    <div className="notes-organizer-proposal-head">
                      <Checkbox
                        checked={checked}
                        disabled={applying}
                        aria-label={item.summary || item.path}
                        onChange={(nextChecked) => toggleItem(item.id, nextChecked)}
                      />
                      <div className="notes-organizer-proposal-main">
                        <div className="notes-organizer-proposal-title-row">
                          <Badge tone={kindMeta.tone}>{t(kindMeta.label)}</Badge>
                          <span className="notes-organizer-proposal-summary">
                            {item.summary}
                          </span>
                        </div>
                        <div className="notes-organizer-proposal-path mono">{routeLabel}</div>
                      </div>
                    </div>

                    {hasDiff ? (
                      <div className="notes-organizer-proposal-actions">
                        <Button
                          variant="inline"
                          size="xs"
                          icon={diffExpanded ? 'chevron-down' : 'chevron-right'}
                          aria-expanded={diffExpanded}
                          onClick={() => toggleDiff(item.id)}
                        >
                          {diffExpanded
                            ? t(ORGANIZER_COPY.hideDiff)
                            : t(ORGANIZER_COPY.showDiff)}
                        </Button>
                      </div>
                    ) : null}

                    {hasDiff && diffExpanded ? (
                      <ProposalDiffPreview
                        beforeContent={item.beforeContent}
                        newContent={item.newContent}
                        locale={locale}
                      />
                    ) : null}
                  </div>
                )
              })}
            </Stack>
          </>
        )}
      </Stack>
    </DetailDrawer>
  )
}
