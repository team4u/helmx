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
import type { MouseEvent, ReactNode } from 'react'
import type { PluginClientContext } from '@helmx/protocol/browser'
import { IconButton } from '@helmx/ui'
import { usePluginContext, usePluginLocale } from '@helmx/plugin-client'
import { chgInspectTitle } from './copy.ts'
import { buildChangesScreenTarget } from './diff-model.ts'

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
