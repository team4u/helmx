/**
 * `builtin:changes`: read-only Git diff inspector plugin (default-enabled, zero static dep on worktree/workflow/swarm).
 */
import { PREVIEW_TOOLBAR_SLOT, type PluginDefinition } from '@helmx/protocol'
import { resolvePluginClientAssets } from './asset-paths.js'
import {
  CHANGES_PANEL_ID,
  CHANGES_PLUGIN_ID,
  CHANGES_SCREEN_ID,
  SWARM_PLUGIN_ID,
  WORKFLOW_PLUGIN_ID,
} from './contracts.js'
import { COLLABORATION_PLUGIN_ID } from './collaboration/contracts.js'
import { registerChangesActions } from './changes/actions.js'

export { CHANGES_PANEL_ID, CHANGES_PLUGIN_ID, CHANGES_SCREEN_ID }

export function createChangesPlugin(): PluginDefinition {
  return {
    id: CHANGES_PLUGIN_ID,
    name: { en: 'Changes', 'zh-CN': '改动' },
    description: {
      en: 'Read-only Git diff inspector for conversation workspaces and managed worktrees: uncommitted changes, unpushed commits, commit history, and on-demand file diffs.',
      'zh-CN': '通用只读 Git 差异检视：支持普通会话工作区（未提交 / 未推送 / 提交历史 / 选定基线）与受管工作树按需单文件彩色 Diff。',
    },
    icon: 'file-diff',
    version: '0.1.0',
    ...resolvePluginClientAssets(CHANGES_PLUGIN_ID, 'changes', 'changes_plugin_client_missing'),
    definePlugin(ctx) {
      registerChangesActions(ctx)

      const label = { en: 'Changes', 'zh-CN': '改动' }
      ctx.ui.screen({
        id: CHANGES_SCREEN_ID,
        label,
        description: {
          en: 'Inspect uncommitted changes, unpushed commits, commit history, and file diffs across workspaces and worktrees.',
          'zh-CN': '检视会话工作区与受管工作树的未提交改动、未推送提交、提交历史与单文件差异。',
        },
        keywords: ['diff', 'git', 'changes', 'worktree', 'commit', 'patch', 'review', '变更', '改动', '代码差异'],
        icon: 'file-diff',
        client: { module: 'screen.tsx', export: 'ChangesInspectorScreen' },
      })
      ctx.ui.workbenchPanel({
        id: CHANGES_PANEL_ID,
        label,
        icon: 'file-diff',
        order: 25,
        layout: 'full-bleed',
        preferredWidth: 'wide',
        purpose: 'workspace-changes',
        client: { module: 'workbench.tsx', export: 'ChangesWorkbenchPanel' },
      })
      const slots = [
        ['workflow-worktree-inspect', `${WORKFLOW_PLUGIN_ID}/worktree-inspect`, 100, 'WorkflowWorktreeInspectSlot'],
        ['workflow-trace-inspect', `${WORKFLOW_PLUGIN_ID}/worktree-trace-inspect`, 100, 'WorktreeTraceInspectSlot'],
        ['swarm-worktree-actions', `${SWARM_PLUGIN_ID}/worktree-actions`, 100, 'SwarmWorktreeActionsSlot'],
        ['report-changes', `${COLLABORATION_PLUGIN_ID}/result-changes`, 100, 'ReportChangesSlot'],
        ['preview-file-diff', PREVIEW_TOOLBAR_SLOT, 90, 'PreviewFileDiffSlot'],
      ] as const
      for (const [id, target, priority, exportName] of slots) {
        ctx.ui.slot({ id, target, priority, client: { module: 'slots.tsx', export: exportName } })
      }
    },
  }
}
