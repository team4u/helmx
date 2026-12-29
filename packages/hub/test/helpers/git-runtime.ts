import type { AgentExecutionInfo } from '@helmx/protocol'
import {
  extractWorktreeExecutionMeta,
  type GitDiffFileResult,
  type ManagedWorktreeRecord,
  type WorkflowRunSummary,
  type WorkspaceInspectResult,
  type WorktreeInspectResult,
} from '@helmx/plugins/contracts'
import { createGitTemplate, type GitTemplate } from '@helmx/test-kit/git'
import { cleanupDir, makeTempDir } from '@helmx/test-kit/node'
import { join } from 'node:path'
import { beforeAll } from 'vitest'
import { createChangesPlugin } from '@helmx/plugins/changes'
import { createWorkflowPlugin } from '@helmx/plugins/workflow'
import { createWorktreePlugin } from '@helmx/plugins/worktree'
import { openHubTestEnv } from './hub-test-env.js'

export const worktreeOf = (info: AgentExecutionInfo | undefined) => info && extractWorktreeExecutionMeta(info).worktree
export type GitRuntime = Awaited<ReturnType<typeof openGitRuntime>>
export interface CleanupResult {
  removed: boolean
  worktreeId: string
  path: string
  branch: string
  nodeId: string
  branchDeleted: boolean
  processUsage?: string
}

/** Clone before starting the app so tests can prepare commits or untracked files first. */
export function gitSuite(prefix: string) {
  let root: string
  let template: GitTemplate
  beforeAll(async () => {
    root = await makeTempDir(`helmx-${prefix}-`)
    template = createGitTemplate(`helmx-${prefix}-tpl-`)
    return async () => {
      template.cleanup()
      await cleanupDir(root)
    }
  })
  return (name: string) => {
    const dir = join(root, name)
    const repo = template.cloneTo(join(dir, 'repo'))
    return { dir, repo, open: () => openGitRuntime(dir, repo) }
  }
}

async function openGitRuntime(dir: string, repo: string) {
  const dataDir = join(dir, 'data')
  const { kernel, faux, close } = await openHubTestEnv({
    dataDir, cwd: repo, builtinFactories: [createWorkflowPlugin, createWorktreePlugin, createChangesPlugin],
  })
  const action = <T>(plugin: string, id: string) => (input: Record<string, unknown>) =>
    kernel.plugins.invokeAction(plugin, id, input) as Promise<T>
  return {
    dir, repo, dataDir, kernel, faux, close,
    cleanupWorktree: action<CleanupResult>('builtin:worktree', 'cleanup_worktree'),
    listWorktrees: action<{ worktrees: ManagedWorktreeRecord[] }>('builtin:worktree', 'list_worktrees'),
    inspectWorktree: action<WorktreeInspectResult>('builtin:worktree', 'inspect_worktree'),
    inspectWorktreeFile: action<GitDiffFileResult>('builtin:worktree', 'inspect_worktree_file'),
    inspectWs: action<WorkspaceInspectResult>('builtin:changes', 'inspect_workspace'),
    inspectFile: action<GitDiffFileResult>('builtin:changes', 'inspect_workspace_file'),
    inspectRun: (runId: string) => kernel.plugins.invokeAction('builtin:workflow', 'inspect', { runId }) as Promise<{ run: WorkflowRunSummary }>,
  }
}
