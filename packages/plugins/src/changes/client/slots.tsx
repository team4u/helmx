/**
 * Decoupled read-only UI slot contributions from `builtin:changes` into sibling plugins.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import './styles.css'
import { useCallback, useEffect, useState, type MouseEvent, type ReactNode } from 'react'
import type { PreviewToolbarSlotProps } from '@helmx/protocol/browser'
import { Button, HelmxIcon, IconButton, resolveLocalizedText } from '@helmx/ui'
import { usePluginAction, usePluginContext, usePluginLocale, usePlugins } from '@helmx/plugin-client'
import { WORKTREE_PLUGIN_ID } from './inspector-helpers.ts'
import { useInspection } from './useChangesInspectorModel.ts'
import { CHG_COPY, chgInspectTitle, chgPreviewGitDiffTitle } from './copy.ts'
import { buildChangesScreenTarget, parseWorkspaceInspectResult, parseWorktreeListResult, resolveRepoRelativeFilePath } from './diff-model.ts'

const CHANGES_WORKBENCH_TAB_ID = 'plugin:builtin:changes/changes'

export interface WorktreeRef { id?: string; path: string; branch: string }
export interface WorkflowWorktreeInspectSlotProps { worktree?: WorktreeRef; nodeId?: string; baseCommit?: string; taskLabel?: string; parentConversationId?: number }
export interface WorktreeTraceInspectSlotProps { onNavigate?: () => void; worktree?: WorktreeRef; nodeId?: string; parentConversationId?: number }
export interface SwarmWorktreeActionsSlotProps { onNavigate?: () => void; worktreeId?: string; path?: string; branch?: string; nodeId?: string; parentConversationId?: number; mode?: 'member' | 'retained' | 'snapshot' }

const resolveWorktreeId = (worktree: WorktreeRef, nodeId?: string): string => worktree.id ?? `${nodeId || 'local'}:${worktree.path}`

function WorktreeInspectButton({ worktreeId, targetLabel, className, onNavigate }: { onNavigate?: () => void; worktreeId: string; targetLabel: string; className?: string }): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const label = chgInspectTitle(targetLabel, locale)
  return (
    <IconButton
      variant="ghost" size="xs" icon="file-diff" className={className} label={label} title={label}
      onClick={(e: MouseEvent<HTMLButtonElement>) => {
        e.stopPropagation()
        onNavigate?.()
        if (ctx.conversationId !== undefined) ctx.openWorkbench(CHANGES_WORKBENCH_TAB_ID, { wt: worktreeId })
        else ctx.openSplitScreen(buildChangesScreenTarget({ wt: worktreeId }))
      }}
    />
  )
}

export function WorkflowWorktreeInspectSlot({ worktree, nodeId }: WorkflowWorktreeInspectSlotProps): ReactNode {
  return worktree ? <WorktreeInspectButton worktreeId={resolveWorktreeId(worktree, nodeId)} targetLabel={worktree.branch} className="chg-compact-slot-btn" /> : null
}

export function WorktreeTraceInspectSlot({ worktree, nodeId, onNavigate }: WorktreeTraceInspectSlotProps): ReactNode {
  // 几何由宿主 TimelineRow 的公共动作容器统一约束，不带私有尺寸类。
  return worktree ? <WorktreeInspectButton worktreeId={resolveWorktreeId(worktree, nodeId)} targetLabel={worktree.branch} onNavigate={onNavigate} /> : null
}

export function SwarmWorktreeActionsSlot({ worktreeId, path, branch, nodeId, onNavigate }: SwarmWorktreeActionsSlotProps): ReactNode {
  const resolvedWtId = worktreeId ?? (path ? `${nodeId || 'local'}:${path}` : undefined)
  return resolvedWtId ? <WorktreeInspectButton worktreeId={resolvedWtId} targetLabel={branch ?? resolvedWtId} onNavigate={onNavigate} className="chg-compact-slot-btn" /> : null
}

interface ReportChangesProps {
  worktreeId: string; targetConversationId: number; reportedAt: number; jump: (target: string) => void
}

export function ReportChangesSlot(props: ReportChangesProps) {
  const { plugins } = usePlugins()
  const provider = plugins.find(p => p.id === WORKTREE_PLUGIN_ID && p.enabled && !p.error && (!p.status || p.status === 'active'))
  return provider?.actions.includes('inspect_worktree') && provider.actions.includes('list_worktrees')
    ? <ReportChanges key={props.worktreeId} {...props} /> : null
}

function ReportChanges({ worktreeId, targetConversationId, reportedAt, jump }: ReportChangesProps) {
  const locale = usePluginLocale()
  const { run, pending } = usePluginAction({ notifyError: true })
  const [verified, setVerified] = useState(false)
  const ctx = usePluginContext()
  // The current conversation directory may have changed since delivery. Only use the recorded registration.
  const check = useCallback((onVerified?: (valid: boolean) => void) => {
    void run('list_worktrees', {}, { pluginId: WORKTREE_PLUGIN_ID, onSuccess: raw => {
      const valid = parseWorktreeListResult(raw).some(w => w.id === worktreeId && w.status === 'active'
        && w.parentConversationId === targetConversationId && w.createdAt > 0 && w.createdAt <= reportedAt)
      setVerified(valid)
      onVerified?.(valid)
    } })
  }, [run, worktreeId, targetConversationId, reportedAt])
  useEffect(() => { check() }, [check])
  const open = () => check(valid => {
    if (valid) jump(buildChangesScreenTarget({ wt: worktreeId }))
    else ctx.notify(locale === 'zh-CN' ? '关联工作树已不可用' : 'The linked worktree is no longer available', 'warning')
  })
  return verified ? <Button size="sm" pending={pending}
    title={locale === 'zh-CN' ? '当前改动可能包含回报后的变更' : 'Current changes may include later work'}
    onClick={open}>{resolveLocalizedText(CHG_COPY.viewChanges, locale)}</Button> : null
}

/** Preview toolbar action (`PREVIEW_TOOLBAR_SLOT`): renders only for uncommitted changed files inside the repo. */
export function PreviewFileDiffSlot({ source, loaded }: PreviewToolbarSlotProps): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const file = loaded && source.kind === 'workspace-file' && source.conversationId > 0 ? source : undefined
  const key = file ? JSON.stringify([file.conversationId, file.path, file.resolvedPath, file.nodeId]) : ''
  const { data: repo, error } = useInspection(key, file && {
    request: { actionId: 'inspect_workspace', input: { conversationId: file.conversationId, scope: 'working' } },
    conversationId: file.conversationId, parse: parseWorkspaceInspectResult, invalid: CHG_COPY.invalidWorkspaceResponse,
  })
  if (!file || error !== undefined || !repo?.isGitRepo || (file.nodeId && file.nodeId !== repo.nodeId)) return null
  const relative = resolveRepoRelativeFilePath({ ...file, repoRoot: repo.repoRoot, cwd: repo.cwd })
  const entry = repo.files.find(f => f.path === relative)
  if (!entry) return null
  const label = resolveLocalizedText(CHG_COPY.viewGitDiff, locale)
  return (
    <Button
      variant="secondary" size="sm" icon={<HelmxIcon name="file-diff" size={12} />} data-changes-preview-diff="true"
      title={chgPreviewGitDiffTitle(entry.additions, entry.deletions, locale)} aria-label={label}
      onClick={() => ctx.openWorkbench(CHANGES_WORKBENCH_TAB_ID, { scope: 'working', file: entry.path })}
    >
      <span className="pane-action-label">{label}</span>
    </Button>
  )
}
