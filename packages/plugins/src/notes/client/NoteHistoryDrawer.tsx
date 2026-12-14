/**
 * Right-side `<DetailDrawer>` (`540px`) + dockable wide `<ModalDialog>` diff inspector
 * for single-file Git version history and CAS-guarded restore (`NoteHistoryDrawer`).
 * Fast Refresh compliant: exports only React components and TS types.
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  Badge,
  Button,
  Callout,
  ConfirmDialog,
  DetailDrawer,
  DiffView,
  EmptyState,
  IconButton,
  List,
  ListRow,
  LoadingState,
  ModalDialog,
  PaneToolbar,
  Select,
  Stack,
  buildTextDiffHunks,
  resolveLocalizedText,
  type SelectOption,
} from '@helmx/ui'
import type { HelmxLocale, LocalizedText } from '@helmx/protocol/browser'

export interface NoteHistoryEntry {
  rev: string
  shortRev: string
  date: string
  timestamp: number
  author: string
  subject: string
}

export interface NoteHistoryDrawerProps {
  open: boolean
  onClose: () => void
  locale: HelmxLocale
  noteTitle: string
  notePath: string
  isDefaultVault?: boolean
  gitAvailable: boolean
  canInitGit: boolean
  autoCommit?: boolean
  isOwnRepo?: boolean
  initializingGit: boolean
  enablingAutoCommit?: boolean
  entries: readonly NoteHistoryEntry[]
  selectedRev: string | null | undefined
  selectedContent: string | null | undefined
  currentContent: string
  loadingHistory: boolean
  loadingRevision: boolean
  restoring: boolean
  error?: string | null
  inline?: boolean
  onSelectRev: (rev: string) => void
  onInitGit: () => void
  onEnableAutoCommit?: () => void
  onRestore: (rev: string) => void
}

const HISTORY_COPY = {
  drawerTitle: { en: 'Version History', 'zh-CN': '历史版本' },
  expandedDiffTitle: { en: 'Revision Diff', 'zh-CN': '历史版本差异' },
  close: { en: 'Close', 'zh-CN': '关闭' },
  backToHistory: { en: 'Back to list', 'zh-CN': '返回列表' },
  loadingHistory: { en: 'Loading version history...', 'zh-CN': '正在读取版本历史...' },
  loadingRevision: { en: 'Loading revision diff...', 'zh-CN': '正在读取版本内容...' },
  noGitTitle: { en: 'Git history is not enabled', 'zh-CN': '当前目录未启用 Git 版本历史' },
  noGitDescCanInit: {
    en: 'Initialize a local Git repository in this vault folder to track future revisions of your notes.',
    'zh-CN': '可在当前笔记库目录初始化本地 Git 仓库，以记录后续的笔记版本变更。',
  },
  noGitDescUnavailable: {
    en: 'Git is not available in this vault folder or on this host, so revision history cannot be read.',
    'zh-CN': '当前笔记库未在 Git 仓库内且宿主未检测到 Git，无法读取或初始化历史版本。',
  },
  initGitButton: { en: 'Initialize Git', 'zh-CN': '初始化 Git' },
  autoCommitDisabledDesc: {
    en: 'Auto-commit is off for this vault. Only manual commits are shown.',
    'zh-CN': '此笔记本未开启自动提交，仅显示手动提交的版本',
  },
  enableAutoCommitButton: { en: 'Enable auto-commit', 'zh-CN': '开启自动提交' },
  parentRepoNotice: {
    en: 'This vault is inside a parent Git repository, so auto-commit will not take effect.',
    'zh-CN': '此笔记本位于上层 Git 仓库内，自动提交不会生效',
  },
  emptyCommitsTitle: { en: 'No recorded revisions yet', 'zh-CN': '尚无历史提交记录' },
  emptyCommitsDesc: {
    en: 'This note has not been committed to Git history yet.',
    'zh-CN': '这篇笔记尚未产生 Git 提交记录。',
  },
  commitsSectionLabel: { en: 'Revisions', 'zh-CN': '提交记录' },
  revisionSelectLabel: { en: 'Select revision', 'zh-CN': '切换历史版本' },
  diffSectionLabel: { en: 'Changes if restored', 'zh-CN': '恢复变更预览' },
  diffAria: { en: 'Revision diff preview', 'zh-CN': '历史版本差异预览' },
  wrapLines: { en: 'Wrap long lines', 'zh-CN': '自动换行' },
  unwrapLines: { en: 'Disable line wrap', 'zh-CN': '取消换行' },
  expandDiff: { en: 'Expand diff preview', 'zh-CN': '放大检视差异' },
  diffUnchanged: {
    en: 'This revision matches the current note content.',
    'zh-CN': '该历史版本与当前笔记内容完全一致。',
  },
  selectRevisionHint: {
    en: 'Select a revision above to preview differences.',
    'zh-CN': '点击上方任意提交以预览与当前内容的差异。',
  },
  restoreButton: { en: 'Restore this version', 'zh-CN': '恢复到此版本' },
  confirmRestoreTitle: { en: 'Restore this version?', 'zh-CN': '确认恢复到此版本？' },
  confirmRestoreConfirm: { en: 'Restore version', 'zh-CN': '确认恢复' },
  cancel: { en: 'Cancel', 'zh-CN': '取消' },
} as const satisfies Record<string, LocalizedText>

function formatRestoreConfirmBody(shortRev: string, notePath: string, locale: HelmxLocale): string {
  return locale === 'zh-CN'
    ? `将把「${notePath}」的内容替换为历史版本 ${shortRev} 并通过 CAS 保存写入磁盘（若文件已被并发修改会安全拦截）。`
    : `This will replace "${notePath}" with revision ${shortRev} and save via CAS lock (concurrent edits on disk are protected).`
}

export function NoteHistoryDrawer({
  open,
  onClose,
  locale,
  noteTitle,
  notePath,
  isDefaultVault = false,
  gitAvailable,
  canInitGit,
  autoCommit = true,
  isOwnRepo = true,
  initializingGit,
  enablingAutoCommit = false,
  entries,
  selectedRev,
  selectedContent,
  currentContent,
  loadingHistory,
  loadingRevision,
  restoring,
  error,
  inline,
  onSelectRev,
  onInitGit,
  onEnableAutoCommit,
  onRestore,
}: NoteHistoryDrawerProps): ReactNode {
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [expandedDiffOpen, setExpandedDiffOpen] = useState(false)
  const [wrapLines, setWrapLines] = useState(true)

  useEffect(() => {
    if (!open) {
      setConfirmOpen(false)
      setExpandedDiffOpen(false)
    }
  }, [open])

  const hasSelectedContent = typeof selectedContent === 'string'
  const diffResult = useMemo(
    () =>
      hasSelectedContent
        ? buildTextDiffHunks(currentContent, selectedContent, { contextLines: 3 })
        : { hunks: [], additions: 0, deletions: 0, changed: false },
    [hasSelectedContent, currentContent, selectedContent],
  )

  const revisionOptions = useMemo<SelectOption<string>[]>(
    () =>
      entries.map((entry) => ({
        value: entry.rev,
        label: entry.subject !== '' ? `${entry.shortRev} · ${entry.subject}` : entry.shortRev,
        meta: entry.date,
      })),
    [entries],
  )

  const t = (text: LocalizedText): string => resolveLocalizedText(text, locale)
  const selectedEntry = selectedRev ? entries.find((item) => item.rev === selectedRev) : undefined
  const canRestore =
    gitAvailable && !loadingHistory && !loadingRevision && !restoring && !!selectedRev && hasSelectedContent
  const hasVisibleDiff = diffResult.changed && diffResult.hunks.length > 0
  const showRevisionsStage = !loadingHistory && gitAvailable && entries.length > 0

  const renderDiffStats = (): ReactNode =>
    hasSelectedContent && hasVisibleDiff ? (
      <span className="notes-history-diff-stats flex-row shrink-0 text-xs mono tabular-nums">
        {diffResult.additions > 0 ? <span className="notes-diff-stat-add">{`+${diffResult.additions}`}</span> : null}
        {diffResult.deletions > 0 ? <span className="notes-diff-stat-del">{`−${diffResult.deletions}`}</span> : null}
      </span>
    ) : null

  const renderDiffBody = (resetPrefix: string): ReactNode => {
    if (loadingRevision) return <LoadingState label={t(HISTORY_COPY.loadingRevision)} />
    if (!selectedRev) return <div className="notes-diff-unchanged text-muted">{t(HISTORY_COPY.selectRevisionHint)}</div>
    if (!hasSelectedContent) return null
    if (!hasVisibleDiff) return <div className="notes-diff-unchanged text-muted">{t(HISTORY_COPY.diffUnchanged)}</div>
    return (
      <DiffView
        hunks={diffResult.hunks}
        wrapLines={wrapLines}
        resetKey={`${resetPrefix}:${selectedRev}`}
        ariaLabel={t(HISTORY_COPY.diffAria)}
      />
    )
  }

  return (
    <>
      <DetailDrawer
        open={open && !expandedDiffOpen}
        onClose={onClose}
        inline={inline}
        className="notes-hub-drawer"
        bodyClassName={showRevisionsStage ? 'notes-history-drawer-body' : undefined}
        title={t(HISTORY_COPY.drawerTitle)}
        titleExtra={noteTitle.trim() !== '' ? <Badge tone="neutral">{noteTitle}</Badge> : undefined}
        meta={notePath}
        footer={
          <>
            <div className="flex-1" />
            {gitAvailable && entries.length > 0 ? (
              <>
                <Button variant="ghost" size="sm" onClick={onClose} disabled={restoring}>
                  {t(HISTORY_COPY.close)}
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  icon="rotate-ccw"
                  pending={restoring}
                  disabled={!canRestore}
                  onClick={() => setConfirmOpen(true)}
                >
                  {t(HISTORY_COPY.restoreButton)}
                </Button>
              </>
            ) : (
              <Button variant="secondary" size="sm" onClick={onClose}>
                {t(HISTORY_COPY.close)}
              </Button>
            )}
          </>
        }
      >
        {showRevisionsStage ? (
          <div className="notes-history-layout flex-col flex-1 min-h-0">
            {error ? (
              <Callout tone="err">
                <div className="break-word">{error}</div>
              </Callout>
            ) : null}

            {!isOwnRepo ? (
              <Callout tone={autoCommit ? 'warn' : 'info'}>
                <div>{t(HISTORY_COPY.parentRepoNotice)}</div>
              </Callout>
            ) : !autoCommit && !isDefaultVault ? (
              <Callout tone="info">
                <Stack gap="xs" align="start">
                  <div>{t(HISTORY_COPY.autoCommitDisabledDesc)}</div>
                  {onEnableAutoCommit !== undefined ? (
                    <Button
                      variant="secondary"
                      size="xs"
                      pending={enablingAutoCommit}
                      disabled={enablingAutoCommit}
                      onClick={onEnableAutoCommit}
                    >
                      {t(HISTORY_COPY.enableAutoCommitButton)}
                    </Button>
                  ) : null}
                </Stack>
              </Callout>
            ) : null}

            <div className="notes-history-commits-section flex-col shrink-0">
              <div className="notes-history-section-label text-muted">{t(HISTORY_COPY.commitsSectionLabel)}</div>
              <div className="notes-history-commits-scroll">
                <List density="compact">
                  {entries.map((entry) => (
                    <ListRow
                      key={entry.rev}
                      selected={entry.rev === selectedRev}
                      title={entry.subject || entry.shortRev}
                      meta={
                        <span className="notes-history-meta-row flex-row flex-wrap gap-2">
                          <span className="mono">{entry.shortRev}</span>
                          {entry.author !== '' ? <span>{entry.author}</span> : null}
                          <span className="tabular-nums">{entry.date}</span>
                        </span>
                      }
                      onSelect={() => onSelectRev(entry.rev)}
                    />
                  ))}
                </List>
              </div>
            </div>

            <div className="notes-history-diff-section flex-col flex-1 min-h-0">
              <div className="notes-history-diff-head flex-between gap-2 shrink-0">
                <div className="flex-row gap-2 min-w-0">
                  <span className="notes-history-section-label notes-history-section-label--inline text-muted">
                    {t(HISTORY_COPY.diffSectionLabel)}
                  </span>
                  {renderDiffStats()}
                </div>
                <div className="flex-row shrink-0 gap-1">
                  <IconButton
                    variant="ghost"
                    size="xs"
                    icon="wrap-text"
                    active={wrapLines}
                    label={t(wrapLines ? HISTORY_COPY.unwrapLines : HISTORY_COPY.wrapLines)}
                    onClick={() => setWrapLines((v) => !v)}
                  />
                  <IconButton
                    variant="ghost"
                    size="xs"
                    icon="maximize-2"
                    disabled={!selectedRev || loadingRevision || !hasSelectedContent}
                    label={t(HISTORY_COPY.expandDiff)}
                    onClick={() => setExpandedDiffOpen(true)}
                  />
                </div>
              </div>
              <div className="notes-history-diff-scroll flex-1 min-h-0">
                {renderDiffBody('drawer')}
              </div>
            </div>
          </div>
        ) : (
          <Stack gap="md">
            {error ? (
              <Callout tone="err">
                <div className="break-word">{error}</div>
              </Callout>
            ) : null}

            {loadingHistory ? (
              <LoadingState label={t(HISTORY_COPY.loadingHistory)} />
            ) : !gitAvailable ? (
              <EmptyState
                icon="git-branch"
                title={t(HISTORY_COPY.noGitTitle)}
                hint={t(canInitGit ? HISTORY_COPY.noGitDescCanInit : HISTORY_COPY.noGitDescUnavailable)}
                action={
                  canInitGit ? (
                    <Button
                      variant="primary"
                      size="sm"
                      icon="git-branch"
                      pending={initializingGit}
                      disabled={initializingGit}
                      onClick={onInitGit}
                    >
                      {t(HISTORY_COPY.initGitButton)}
                    </Button>
                  ) : undefined
                }
              />
            ) : (
              <>
                {!isOwnRepo ? (
                  <Callout tone={autoCommit ? 'warn' : 'info'}>
                    <div>{t(HISTORY_COPY.parentRepoNotice)}</div>
                  </Callout>
                ) : !autoCommit && !isDefaultVault ? (
                  <Callout tone="info">
                    <Stack gap="xs" align="start">
                      <div>{t(HISTORY_COPY.autoCommitDisabledDesc)}</div>
                      {onEnableAutoCommit !== undefined ? (
                        <Button
                          variant="secondary"
                          size="xs"
                          pending={enablingAutoCommit}
                          disabled={enablingAutoCommit}
                          onClick={onEnableAutoCommit}
                        >
                          {t(HISTORY_COPY.enableAutoCommitButton)}
                        </Button>
                      ) : null}
                    </Stack>
                  </Callout>
                ) : null}

                <EmptyState
                  compact
                  icon="git-commit"
                  title={t(HISTORY_COPY.emptyCommitsTitle)}
                  hint={t(HISTORY_COPY.emptyCommitsDesc)}
                />
              </>
            )}
          </Stack>
        )}
      </DetailDrawer>

      <ModalDialog
        open={open && expandedDiffOpen}
        onClose={() => setExpandedDiffOpen(false)}
        dockable
        size="lg"
        flushBody
        inline={inline}
        className="notes-history-diff-modal"
        title={t(HISTORY_COPY.expandedDiffTitle)}
        titleExtra={noteTitle.trim() !== '' ? <Badge tone="neutral">{noteTitle}</Badge> : undefined}
        description={notePath}
        toolbar={
          <PaneToolbar
            surface="transparent"
            border="none"
            density="compact"
            label={t(HISTORY_COPY.diffAria)}
            start={
              revisionOptions.length > 0 ? (
                <div className="notes-history-rev-select-wrap">
                  <Select
                    size="sm"
                    aria-label={t(HISTORY_COPY.revisionSelectLabel)}
                    value={selectedRev ?? ''}
                    options={revisionOptions}
                    popoverClassName="helmx-select-popover-wide"
                    onChange={(ev) => {
                      if (ev.target.value !== '') onSelectRev(ev.target.value)
                    }}
                  />
                </div>
              ) : undefined
            }
            meta={
              <>
                {selectedEntry?.author ? <span className="text-xs text-muted">{selectedEntry.author}</span> : null}
                {renderDiffStats()}
              </>
            }
            actions={
              <>
                <IconButton
                  variant="ghost"
                  size="sm"
                  icon="wrap-text"
                  active={wrapLines}
                  label={t(wrapLines ? HISTORY_COPY.unwrapLines : HISTORY_COPY.wrapLines)}
                  onClick={() => setWrapLines((v) => !v)}
                />
                <Button
                  variant="ghost"
                  size="sm"
                  icon="arrow-left"
                  title={t(HISTORY_COPY.backToHistory)}
                  aria-label={t(HISTORY_COPY.backToHistory)}
                  onClick={() => setExpandedDiffOpen(false)}
                >
                  <span className="pane-action-label">{t(HISTORY_COPY.backToHistory)}</span>
                </Button>
              </>
            }
          />
        }
        footer={
          <>
            <div className="flex-1" />
            <Button variant="ghost" size="sm" onClick={() => setExpandedDiffOpen(false)} disabled={restoring}>
              {t(HISTORY_COPY.close)}
            </Button>
            <Button
              variant="primary"
              size="sm"
              icon="rotate-ccw"
              pending={restoring}
              disabled={!canRestore}
              onClick={() => setConfirmOpen(true)}
            >
              {t(HISTORY_COPY.restoreButton)}
            </Button>
          </>
        }
      >
        <div className="notes-history-modal-body flex-col flex-1 min-h-0">
          {error ? (
            <Callout tone="err">
              <div className="break-word">{error}</div>
            </Callout>
          ) : null}
          {renderDiffBody('modal')}
        </div>
      </ModalDialog>

      <ConfirmDialog
        open={confirmOpen && !!selectedRev}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !restoring) setConfirmOpen(false)
        }}
        title={t(HISTORY_COPY.confirmRestoreTitle)}
        description={formatRestoreConfirmBody(selectedEntry?.shortRev ?? selectedRev ?? '', notePath, locale)}
        confirmText={t(HISTORY_COPY.confirmRestoreConfirm)}
        cancelText={t(HISTORY_COPY.cancel)}
        danger
        pending={restoring}
        inline={inline}
        onConfirm={() => {
          if (selectedRev) {
            setConfirmOpen(false)
            setExpandedDiffOpen(false)
            onRestore(selectedRev)
          }
        }}
        onCancel={() => setConfirmOpen(false)}
      />
    </>
  )
}
