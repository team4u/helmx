/** Browser-safe DTO types shared across git-diff probes, `builtin:worktree`, `builtin:changes`, and plugin client UIs. */
import type { Infer } from '@helmx/protocol/browser'
import type {
  GIT_DIFF_COMMIT_ENTRY_SCHEMA,
  GIT_DIFF_FILE_ENTRY_SCHEMA,
  GIT_DIFF_HUNK_ROW_SCHEMA,
  GIT_DIFF_HUNK_SCHEMA,
  GIT_DIFF_SUMMARY_SCHEMA,
} from './git-diff-schemas.js'

import type { GIT_DIFF_FILE_STATUSES, GIT_DIFF_LIMIT_REASONS, NON_GIT_REASONS, WORKSPACE_DIFF_BASES, WORKSPACE_DIFF_SCOPES } from '../changes/git-diff-values.js'

export type GitDiffFileStatus = (typeof GIT_DIFF_FILE_STATUSES)[number]
export type WorktreeDiffScope = 'all' | 'committed' | 'uncommitted'
export type WorkspaceDiffScope = (typeof WORKSPACE_DIFF_SCOPES)[number]

export type GitDiffFileEntry = Infer<typeof GIT_DIFF_FILE_ENTRY_SCHEMA>
export type GitDiffCommitEntry = Infer<typeof GIT_DIFF_COMMIT_ENTRY_SCHEMA>
export type GitDiffSummary = Infer<typeof GIT_DIFF_SUMMARY_SCHEMA>
export type GitDiffHunkRow = Infer<typeof GIT_DIFF_HUNK_ROW_SCHEMA>
export type GitDiffHunk = Infer<typeof GIT_DIFF_HUNK_SCHEMA>

export type GitDiffFileResult =
  | {
      kind: 'diff' | 'untracked'
      filePath: string
      oldPath?: string
      status: GitDiffFileStatus
      additions: number
      deletions: number
      hunks: GitDiffHunk[]
    }
  | { kind: 'binary'; filePath: string; oldPath?: string; status: GitDiffFileStatus; size?: number }
  | {
      kind: 'too_large'
      filePath: string
      oldPath?: string
      status: GitDiffFileStatus
      reason: (typeof GIT_DIFF_LIMIT_REASONS)[number]
      additions: number
      deletions: number
      size?: number
    }
  | { kind: 'special_file'; filePath: string; fileKind: string }
  | { kind: 'unchanged' | 'absent'; filePath: string }

export type WorkspaceInspectResult =
  | { isGitRepo: false; nodeId: string; cwd: string; nonGitReason: (typeof NON_GIT_REASONS)[number] }
  | {
      isGitRepo: true
      nodeId: string
      cwd: string
      repoRoot: string
      currentBranch: string
      currentHead?: string
      upstream?: string
      commitsAheadOfUpstream?: number
      commitsBehindUpstream?: number
      scope: WorkspaceDiffScope
      diffBase: (typeof WORKSPACE_DIFF_BASES)[number]
      selectedCommit?: string
      baseCommit?: string
      commits: GitDiffCommitEntry[]
      commitsTruncated: boolean
      summary: GitDiffSummary
      files: GitDiffFileEntry[]
      filesTruncated: boolean
    }
