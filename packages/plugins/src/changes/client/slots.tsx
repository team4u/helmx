/**
 * Decoupled read-only UI slot contributions from `builtin:changes` into sibling plugins
 * (`builtin:workflow` and `builtin:swarm`):
 * - WorkflowWorktreeInspectSlot (`builtin:workflow/worktree-inspect`): compact `file-diff`
 *   icon button in ExecutionCard header actions (switches to Workbench `Changes` tab or split fallback);
 * - WorktreeTraceInspectSlot (`builtin:workflow/worktree-trace-inspect`): named `file-diff`
 *   icon button injected into the timeline SubagentToolView actions zone (geometry is
 *   owned by the host TimelineRow action container, so it carries no private sizing class);
 * - SwarmWorktreeActionsSlot (`builtin:swarm/worktree-actions`): compact `file-diff`
 *   icon button on member, retained-branch, and snapshot rows.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import './styles.css'
import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import type { PluginClientContext, PreviewToolbarSlotProps } from '@helmx/protocol/browser'
import { Button, HelmxIcon, IconButton, resolveLocalizedText } from '@helmx/ui'
import { usePluginContext, usePluginLocale } from '@helmx/plugin-client'
import type { GitDiffFileEntry } from '../../contracts-types.js'
import { CHG_COPY, chgInspectTitle, chgPreviewGitDiffTitle } from './copy.ts'
import {
  buildChangesScreenTarget,
  parseWorkspaceInspectResult,
  resolveRepoRelativeFilePath,
} from './diff-model.ts'

const CHANGES_WORKBENCH_TAB_ID = 'plugin:builtin:changes/changes'

export interface WorktreeRef {
  id?: string
  path: string
  branch: string
}

export interface WorkflowWorktreeInspectSlotProps {
  worktree?: WorktreeRef
  nodeId?: string
  baseCommit?: string
  taskLabel?: string
  parentConversationId?: number
}

export interface WorktreeTraceInspectSlotProps {
  worktree?: WorktreeRef
  nodeId?: string
  parentConversationId?: number
}

export interface SwarmWorktreeActionsSlotProps {
  worktreeId?: string
  path?: string
  branch?: string
  nodeId?: string
  parentConversationId?: number
  mode?: 'member' | 'retained' | 'snapshot'
}

function resolveWorktreeTargetId(worktree: WorktreeRef, nodeId?: string): string {
  return worktree.id ?? (nodeId ? `${nodeId}:${worktree.path}` : `local:${worktree.path}`)
}

function openWorktreeChanges(ctx: PluginClientContext, worktreeId: string): void {
  if (ctx.conversationId !== undefined) {
    ctx.openWorkbench(CHANGES_WORKBENCH_TAB_ID, { wt: worktreeId })
    return
  }
  ctx.openSplitScreen(buildChangesScreenTarget({ wt: worktreeId }))
}

function renderCompactWorktreeInspectButton(
  ctx: PluginClientContext,
  worktreeId: string,
  label: string,
  className?: string,
): ReactNode {
  return (
    <IconButton
      variant="ghost"
      size="xs"
      icon="file-diff"
      className={className}
      label={label}
      title={label}
      onClick={(e: MouseEvent<HTMLButtonElement>) => {
        e.stopPropagation()
        openWorktreeChanges(ctx, worktreeId)
      }}
    />
  )
}

export function WorkflowWorktreeInspectSlot(props: WorkflowWorktreeInspectSlotProps): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const { worktree, nodeId } = props
  if (worktree === undefined) return null
  const resolvedWtId = resolveWorktreeTargetId(worktree, nodeId)
  const label = chgInspectTitle(worktree.branch, locale)
  return renderCompactWorktreeInspectButton(ctx, resolvedWtId, label, 'chg-compact-slot-btn')
}

export function WorktreeTraceInspectSlot(props: WorktreeTraceInspectSlotProps): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const { worktree, nodeId } = props
  if (worktree === undefined) return null
  const resolvedWtId = resolveWorktreeTargetId(worktree, nodeId)
  const label = chgInspectTitle(worktree.branch, locale)

  // 几何由宿主 TimelineRow 的公共动作容器统一约束（经 TimelineRowAction 包裹注入），不再带私有尺寸类。
  return renderCompactWorktreeInspectButton(ctx, resolvedWtId, label)
}

export function SwarmWorktreeActionsSlot(props: SwarmWorktreeActionsSlotProps): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const { worktreeId, path, branch, nodeId } = props

  const resolvedWtId = worktreeId ?? (path ? (nodeId ? `${nodeId}:${path}` : `local:${path}`) : undefined)
  if (resolvedWtId === undefined) return null

  const inspectLabel = chgInspectTitle(branch ?? resolvedWtId, locale)
  return renderCompactWorktreeInspectButton(ctx, resolvedWtId, inspectLabel, 'chg-compact-slot-btn')
}

/**
 * Preview toolbar action (`PREVIEW_TOOLBAR_SLOT`) contributed by `builtin:changes`.
 *
 * Honesty gate: only renders when the previewed workspace file actually resides inside the
 * conversation's Git repository AND appears in the current uncommitted working-tree changes
 * (after normalizing `conversation.cwd` / `resolvedPath` against `repoRoot`).
 */
export function PreviewFileDiffSlot(props: PreviewToolbarSlotProps): ReactNode {
  const { source, loaded, surface } = props
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const [matched, setMatched] = useState<{ key: string; entry: GitDiffFileEntry } | null>(null)
  const mountedRef = useRef(true)

  const eligible = source.kind === 'workspace-file' && loaded && source.conversationId > 0
  const sourceKey =
    source.kind === 'workspace-file'
      ? `${source.conversationId}:${source.resolvedPath ?? source.path}:${source.nodeId ?? ''}`
      : ''

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    if (!eligible || source.kind !== 'workspace-file') return
    let cancelled = false
    void ctx
      .callAction(
        'inspect_workspace',
        { conversationId: source.conversationId, scope: 'working' },
        { conversationId: source.conversationId },
      )
      .then((raw) => {
        if (cancelled || !mountedRef.current) return
        const parsed = parseWorkspaceInspectResult(raw)
        if (!parsed || !parsed.isGitRepo) {
          setMatched(null)
          return
        }
        const repoRel = resolveRepoRelativeFilePath({
          repoRoot: parsed.repoRoot,
          cwd: parsed.cwd,
          path: source.path,
          ...(source.resolvedPath !== undefined ? { resolvedPath: source.resolvedPath } : {}),
        })
        const entry = repoRel !== undefined ? parsed.files.find((f) => f.path === repoRel) : undefined
        setMatched(entry !== undefined ? { key: sourceKey, entry } : null)
      })
      .catch(() => {
        if (!cancelled && mountedRef.current) setMatched(null)
      })
    return () => {
      cancelled = true
    }
  }, [eligible, source, sourceKey, ctx])

  if (!eligible || matched === null || matched.key !== sourceKey) return null

  const label = resolveLocalizedText(CHG_COPY.viewGitDiff, locale)
  const title = chgPreviewGitDiffTitle(matched.entry.additions, matched.entry.deletions, locale)
  const className = surface === 'modal' ? 'preview-toolbar-action-btn' : 'preview-surface-changes-btn'

  return (
    <Button
      variant="secondary"
      size="sm"
      icon={<HelmxIcon name="file-diff" size={12} />}
      className={className}
      data-changes-preview-diff="true"
      title={title}
      aria-label={label}
      onClick={() => {
        ctx.openWorkbench(CHANGES_WORKBENCH_TAB_ID, {
          scope: 'working',
          file: matched.entry.path,
        })
      }}
    >
      <span className="pane-action-label">{label}</span>
    </Button>
  )
}
