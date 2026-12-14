/**
 * Dockable side-by-side Git version history & CAS-guarded restore inspector
 * (`NoteHistoryDrawer`, built on `<ModalDialog dockable defaultWindowMode="docked">`).
 *
 * - Opens directly docked to the right side on desktop (`42%`, resizable `24%–66%`),
 *   keeping the note reader/editor live on the left with 0ms draft diff sync;
 * - Adapts automatically by container width (`@container (min-width: 720px)`):
 *   wide/fullscreen shows a split revisions sidebar + full-height `<DiffView>`,
 *   compact/docked shows a top `<Select>` revision switcher so `<DiffView>` gets
 *   100% of the panel area;
 * - Degrades automatically to a wide modal/fullscreen when mounted inside a narrow
 *   viewport or inside a split `.helmx-right-pane`.
 *
 * Fast Refresh compliant: exports only React components and TS types.
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  Badge,
  Button,
  Callout,
  ConfirmDialog,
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
  close: { en: 'Close', 'zh-CN': '关闭' },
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
  diffUnchanged: {
    en: 'This revision matches the current note content.',
    'zh-CN': '该历史版本与当前笔记内容完全一致。',
  },
  selectRevisionHint: {
    en: 'Select a revision to preview differences.',
    'zh-CN': '选择任意提交以预览与当前内容的差异。',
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
  const [wrapLines, setWrapLines] = useState(true)

  useEffect(() => {
    if (!open) setConfirmOpen(false)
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

  const notices = (
    <>
      {error ? (
        <Callout tone="err">
          <div className="break-word">{error}</div>
        </Callout>
      ) : null}
      {gitAvailable && !loadingHistory ? (
        !isOwnRepo ? (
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
        ) : null
      ) : null}
    </>
  )

  return (
    <>
      <ModalDialog
        open={open}
        onClose={onClose}
        dockable
        defaultWindowMode="docked"
        size="lg"
        flushBody
        inline={inline}
        icon="history"
        className="notes-history-panel"
        title={t(HISTORY_COPY.drawerTitle)}
        titleExtra={noteTitle.trim() !== '' ? <Badge tone="neutral">{noteTitle}</Badge> : undefined}
        description={notePath}
        toolbar={
          showRevisionsStage ? (
            <PaneToolbar
              surface="transparent"
              border="none"
              density="compact"
              label={t(HISTORY_COPY.diffAria)}
              start={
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
              }
              meta={
                <>
                  <span className="notes-history-toolbar-label text-xs text-muted">
                    {t(HISTORY_COPY.diffSectionLabel)}
                  </span>
                  {selectedEntry !== undefined ? (
                    <span className="notes-history-toolbar-rev flex-row gap-2 text-xs text-muted">
                      <span className="mono">{selectedEntry.shortRev}</span>
                      {selectedEntry.author !== '' ? <span>{selectedEntry.author}</span> : null}
                      <span className="tabular-nums">{selectedEntry.date}</span>
                    </span>
                  ) : null}
                  {hasSelectedContent && hasVisibleDiff ? (
                    <span className="notes-history-diff-stats flex-row shrink-0 text-xs mono tabular-nums">
                      {diffResult.additions > 0 ? (
                        <span className="notes-diff-stat-add">{`+${diffResult.additions}`}</span>
                      ) : null}
                      {diffResult.deletions > 0 ? (
                        <span className="notes-diff-stat-del">{`−${diffResult.deletions}`}</span>
                      ) : null}
                    </span>
                  ) : null}
                </>
              }
              actions={
                <IconButton
                  variant="ghost"
                  size="sm"
                  icon="wrap-text"
                  active={wrapLines}
                  label={t(wrapLines ? HISTORY_COPY.unwrapLines : HISTORY_COPY.wrapLines)}
                  onClick={() => setWrapLines((v) => !v)}
                />
              }
            />
          ) : undefined
        }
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
          <div className="notes-history-stage flex-col flex-1 min-h-0">
            {error || !isOwnRepo || (!autoCommit && !isDefaultVault) ? (
              <div className="notes-history-notices flex-col gap-2 shrink-0">{notices}</div>
            ) : null}
            <div className="notes-history-split flex-1 min-h-0">
              <aside className="notes-history-sidebar flex-col min-h-0" aria-label={t(HISTORY_COPY.commitsSectionLabel)}>
                <div className="notes-history-sidebar-title text-muted">{t(HISTORY_COPY.commitsSectionLabel)}</div>
                <div className="notes-history-sidebar-scroll flex-1 min-h-0">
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
              </aside>
              <div className="notes-history-diff-pane flex-col flex-1 min-w-0 min-h-0">
                {loadingRevision ? (
                  <LoadingState label={t(HISTORY_COPY.loadingRevision)} />
                ) : !selectedRev ? (
                  <div className="notes-diff-unchanged text-muted">{t(HISTORY_COPY.selectRevisionHint)}</div>
                ) : !hasSelectedContent ? null : hasVisibleDiff ? (
                  <DiffView
                    hunks={diffResult.hunks}
                    wrapLines={wrapLines}
                    resetKey={selectedRev}
                    ariaLabel={t(HISTORY_COPY.diffAria)}
                  />
                ) : (
                  <div className="notes-diff-unchanged text-muted">{t(HISTORY_COPY.diffUnchanged)}</div>
                )}
              </div>
            </div>
          </div>
        ) : (
          <div className="notes-history-empty-wrap">
            <Stack gap="md">
              {notices}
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
                <EmptyState
                  compact
                  icon="git-commit"
                  title={t(HISTORY_COPY.emptyCommitsTitle)}
                  hint={t(HISTORY_COPY.emptyCommitsDesc)}
                />
              )}
            </Stack>
          </div>
        )}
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
            onRestore(selectedRev)
          }
        }}
        onCancel={() => setConfirmOpen(false)}
      />
    </>
  )
}
