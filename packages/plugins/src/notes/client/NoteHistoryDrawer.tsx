/**
 * Dockable side-by-side Git version history & CAS-guarded restore inspector (`NoteHistoryDrawer`).
 * Fast Refresh compliant: exports only React components and TS types.
 */
import { memo, useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  Badge, Button, Callout, ConfirmDialog, DiffView, EmptyState, IconButton, LoadingState, ModalDialog,
  PaneToolbar, Select, Stack, buildTextDiffHunks, resolveLocalizedText, type SelectOption,
} from '@helmx/ui'
import type { HelmxLocale, LocalizedText } from '@helmx/protocol/browser'

import { usePluginQuery } from '@helmx/plugin-client'
import type { NoteHistoryResult, NoteRevisionResult, NoteReadResult } from '../contracts.js'
import type { NotesLibraryModel } from './useNotesLibraryModel.ts'
import { getNoteBasenameTitle, vaultActionParam } from './models.ts'

interface NoteHistoryDrawerProps extends Pick<NotesLibraryModel, 'store' | 'history' | 'locale'> {
  vaultId: string
  notePath: string
  note?: NoteReadResult
  onCloseAutoFocus?: (event: Event) => void
  inline?: boolean
}

const HISTORY_COPY = {
  drawerTitle: { en: 'Version History', 'zh-CN': '历史版本' },
  close: { en: 'Close', 'zh-CN': '关闭' },
  loadingHistory: { en: 'Loading version history...', 'zh-CN': '正在读取版本历史...' },
  loadingRevision: { en: 'Loading revision diff...', 'zh-CN': '正在读取版本内容...' },
  noGitTitle: { en: 'Git history is not enabled', 'zh-CN': '当前目录未启用 Git 版本历史' },
  noGitDescCanInit: {
    en: 'Initialize a local repository here, then commit changes with Git to record revisions.',
    'zh-CN': '可在当前笔记库目录初始化本地仓库，之后用 Git 手动提交以记录版本。',
  },
  noGitDescUnavailable: {
    en: 'Git is not available in this vault folder or on this host, so revision history cannot be read.',
    'zh-CN': '当前笔记库未在 Git 仓库内且宿主未检测到 Git，无法读取或初始化历史版本。',
  },
  initGitButton: { en: 'Initialize Git', 'zh-CN': '初始化 Git' },
  emptyCommitsTitle: { en: 'No recorded revisions yet', 'zh-CN': '尚无历史提交记录' },
  emptyCommitsDesc: { en: 'This note has not been committed to Git history yet.', 'zh-CN': '这篇笔记尚未产生 Git 提交记录。' },
  revisionSelectLabel: { en: 'Select revision', 'zh-CN': '切换历史版本' },
  prevRevision: { en: 'Newer revision', 'zh-CN': '较新版本' },
  nextRevision: { en: 'Older revision', 'zh-CN': '更早版本' },
  diffAria: { en: 'Revision diff preview', 'zh-CN': '历史版本差异预览' },
  wrapLines: { en: 'Wrap long lines', 'zh-CN': '自动换行' },
  unwrapLines: { en: 'Disable line wrap', 'zh-CN': '取消换行' },
  diffUnchanged: { en: 'This revision matches the current note content.', 'zh-CN': '该历史版本与当前笔记内容完全一致。' },
  selectRevisionHint: { en: 'Select a revision above to preview differences.', 'zh-CN': '选择上方任意提交以预览与当前内容的差异。' },
  restoreButton: { en: 'Restore this version', 'zh-CN': '恢复到此版本' },
  confirmRestoreTitle: { en: 'Restore this version?', 'zh-CN': '确认恢复到此版本？' },
  confirmRestoreConfirm: { en: 'Restore version', 'zh-CN': '确认恢复' },
  cancel: { en: 'Cancel', 'zh-CN': '取消' },
} as const satisfies Record<string, LocalizedText>

const formatRestoreConfirmBody = (shortRev: string, notePath: string, locale: HelmxLocale): string =>
  locale === 'zh-CN'
    ? `将把「${notePath}」的内容替换为历史版本 ${shortRev} 并通过 CAS 保存写入磁盘（若文件已被并发修改会安全拦截）。`
    : `This will replace "${notePath}" with revision ${shortRev} and save via CAS lock (concurrent edits on disk are protected).`

export const NoteHistoryDrawer = memo(function NoteHistoryDrawer({
  store, history, locale, notePath, note, vaultId, inline, onCloseAutoFocus,
}: NoteHistoryDrawerProps): ReactNode {
  const open = !!history
  const noteTitle = note?.title ?? getNoteBasenameTitle(notePath)
  const currentContent = note?.content ?? ''
  const target = { ...vaultActionParam(vaultId), path: notePath }
  // A fresh open must not enable restore with a revision cached by a previous drawer.
  const options = { enabled: open, revision: history?.id, retainData: true }
  const list = usePluginQuery<NoteHistoryResult>('history', { ...target, limit: 50 }, options)
  const { entries = [], gitAvailable, canInitGit } = list.ready ? list.data ?? {} : {}
  const selectedRev = history?.selectedRev ?? entries[0]?.rev
  const revision = usePluginQuery<NoteRevisionResult>('revision', { ...target, rev: selectedRev }, { ...options, enabled: !!selectedRev })
  const selectedContent = revision.ready ? revision.data?.content : undefined
  const loadingHistory = open && !list.ready && list.error === undefined
  const loadingRevision = !!selectedRev && !revision.ready && revision.error === undefined
  const error = history?.error ?? list.error ?? revision.error
  const notice = history?.notice
  const initializingGit = history?.pending === 'init'
  const restoring = history?.pending === 'restore'
  const onClose = store.closeHistory
  const onSelectRev = (rev: string) => {
    if (rev === selectedRev) revision.retry()
    store.selectHistoryRev(rev)
  }
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [wrapLines, setWrapLines] = useState(true)
  useEffect(() => { if (!open) setConfirmOpen(false) }, [open])

  const hasSelectedContent = typeof selectedContent === 'string'
  const diffResult = useMemo(
    () => (hasSelectedContent ? buildTextDiffHunks(currentContent, selectedContent, { contextLines: 3 }) : { hunks: [], additions: 0, deletions: 0, changed: false }),
    [hasSelectedContent, currentContent, selectedContent],
  )
  const revisionOptions = useMemo<SelectOption<string>[]>(
    () => entries.map((e) => ({
      value: e.rev,
      label: e.subject !== '' ? `${e.shortRev} · ${e.subject}` : e.shortRev,
      meta: e.author !== '' ? `${e.author} · ${e.date}` : e.date,
    })),
    [entries],
  )

  const t = (text: LocalizedText): string => resolveLocalizedText(text, locale)
  const selectedIndex = selectedRev ? entries.findIndex((item) => item.rev === selectedRev) : -1
  const selectedEntry = selectedIndex >= 0 ? entries[selectedIndex] : undefined
  const canRestore = gitAvailable && !loadingHistory && !loadingRevision && !restoring && !!selectedRev && hasSelectedContent
  const hasVisibleDiff = diffResult.changed && diffResult.hunks.length > 0
  const showRevisionsStage = !loadingHistory && gitAvailable && entries.length > 0
  const feedback = error ? <Callout tone="err"><div className="break-word" role="alert">{error}</div></Callout>
    : notice ? <Callout tone="ok"><span role="status">{notice}</span></Callout> : null

  return (
    <>
      <ModalDialog
        open={open} onClose={onClose} onCloseAutoFocus={onCloseAutoFocus} dockable defaultWindowMode="docked" size="lg" flushBody inline={inline}
        icon="history" className="notes-history-panel" title={t(HISTORY_COPY.drawerTitle)}
        titleExtra={noteTitle.trim() !== '' ? <Badge tone="neutral">{noteTitle}</Badge> : undefined}
        description={notePath}
        toolbar={
          showRevisionsStage ? (
            <PaneToolbar
              surface="transparent" border="none" density="compact" label={t(HISTORY_COPY.diffAria)}
              start={
                <div className="notes-history-rev-select-wrap">
                  <Select
                    size="sm" aria-label={t(HISTORY_COPY.revisionSelectLabel)} value={selectedRev ?? ''}
                    options={revisionOptions} popoverClassName="helmx-select-popover-wide"
                    onChange={(ev) => { if (ev.target.value !== '') onSelectRev(ev.target.value) }}
                  />
                </div>
              }
              meta={
                <>
                  {selectedEntry !== undefined ? (
                    <span className="notes-history-toolbar-meta flex-row gap-2 text-xs text-muted">
                      {selectedEntry.author !== '' ? <span>{selectedEntry.author}</span> : null}
                      <span className="tabular-nums">{selectedEntry.date}</span>
                    </span>
                  ) : null}
                  {hasSelectedContent && hasVisibleDiff ? (
                    <span className="notes-history-diff-stats flex-row shrink-0 text-xs mono tabular-nums">
                      {diffResult.additions > 0 ? <span className="notes-diff-stat-add">{`+${diffResult.additions}`}</span> : null}
                      {diffResult.deletions > 0 ? <span className="notes-diff-stat-del">{`−${diffResult.deletions}`}</span> : null}
                    </span>
                  ) : null}
                </>
              }
              actions={
                <>
                  {entries.length > 1 && selectedIndex >= 0 ? (
                    <div className="flex-row-sm">
                      <IconButton
                        variant="ghost" size="sm" icon="chevron-left" disabled={selectedIndex <= 0}
                        label={t(HISTORY_COPY.prevRevision)}
                        onClick={() => { const prev = entries[selectedIndex - 1]; if (prev) onSelectRev(prev.rev) }}
                      />
                      <span className="notes-history-pager-count text-xs mono tabular-nums">{`${selectedIndex + 1}/${entries.length}`}</span>
                      <IconButton
                        variant="ghost" size="sm" icon="chevron-right" disabled={selectedIndex >= entries.length - 1}
                        label={t(HISTORY_COPY.nextRevision)}
                        onClick={() => { const next = entries[selectedIndex + 1]; if (next) onSelectRev(next.rev) }}
                      />
                    </div>
                  ) : null}
                  <IconButton
                    variant="ghost" size="sm" icon="wrap-text" active={wrapLines}
                    label={t(wrapLines ? HISTORY_COPY.unwrapLines : HISTORY_COPY.wrapLines)}
                    onClick={() => setWrapLines((v) => !v)}
                  />
                </>
              }
            />
          ) : undefined
        }
        footer={
          <>
            <div className="flex-1" />
            {gitAvailable && entries.length > 0 ? (
              <>
                <Button variant="ghost" size="sm" onClick={onClose} disabled={restoring}>{t(HISTORY_COPY.close)}</Button>
                <Button variant="primary" size="sm" icon="rotate-ccw" pending={restoring} disabled={!canRestore} onClick={() => setConfirmOpen(true)}>
                  {t(HISTORY_COPY.restoreButton)}
                </Button>
              </>
            ) : (
              <Button variant="secondary" size="sm" onClick={onClose}>{t(HISTORY_COPY.close)}</Button>
            )}
          </>
        }
      >
        {showRevisionsStage ? (
          <div className="notes-history-stage flex-col flex-1 min-h-0">
            {feedback !== null ? <div className="notes-history-notices flex-col gap-2 shrink-0">{feedback}</div> : null}
            <div className="notes-history-diff-pane flex-col flex-1 min-w-0 min-h-0">
              {loadingRevision ? (
                <LoadingState label={t(HISTORY_COPY.loadingRevision)} />
              ) : !selectedRev ? (
                <div className="notes-diff-unchanged text-muted">{t(HISTORY_COPY.selectRevisionHint)}</div>
              ) : !hasSelectedContent ? null : hasVisibleDiff ? (
                <DiffView hunks={diffResult.hunks} wrapLines={wrapLines} resetKey={selectedRev} ariaLabel={t(HISTORY_COPY.diffAria)} />
              ) : (
                <div className="notes-diff-unchanged text-muted">{t(HISTORY_COPY.diffUnchanged)}</div>
              )}
            </div>
          </div>
        ) : (
          <div className="notes-history-empty-wrap">
            <Stack gap="md">
              {feedback}
              {loadingHistory ? (
                <LoadingState label={t(HISTORY_COPY.loadingHistory)} />
              ) : !gitAvailable ? (
                <EmptyState
                  icon="git-branch" title={t(HISTORY_COPY.noGitTitle)}
                  hint={t(canInitGit ? HISTORY_COPY.noGitDescCanInit : HISTORY_COPY.noGitDescUnavailable)}
                  action={
                    canInitGit ? (
                      <Button variant="primary" size="sm" icon="git-branch" pending={initializingGit} disabled={initializingGit} onClick={() => history && void store.writeHistory(history.id)}>
                        {t(HISTORY_COPY.initGitButton)}
                      </Button>
                    ) : undefined
                  }
                />
              ) : (
                <EmptyState compact icon="git-commit" title={t(HISTORY_COPY.emptyCommitsTitle)} hint={t(HISTORY_COPY.emptyCommitsDesc)} />
              )}
            </Stack>
          </div>
        )}
      </ModalDialog>

      <ConfirmDialog
        open={confirmOpen && !!selectedRev}
        onOpenChange={(nextOpen) => { if (!nextOpen && !restoring) setConfirmOpen(false) }}
        title={t(HISTORY_COPY.confirmRestoreTitle)}
        description={formatRestoreConfirmBody(selectedEntry?.shortRev ?? selectedRev ?? '', notePath, locale)}
        confirmText={t(HISTORY_COPY.confirmRestoreConfirm)} cancelText={t(HISTORY_COPY.cancel)} danger
        pending={restoring} inline={inline}
        onConfirm={() => {
          if (!history || !selectedRev) return
          setConfirmOpen(false)
          void store.writeHistory(history.id, { rev: selectedRev, shortRev: selectedEntry?.shortRev, content: selectedContent })
        }}
        onCancel={() => setConfirmOpen(false)}
      />
    </>
  )
})
