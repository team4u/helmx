/**
 * Browser-safe DTO types shared across git-diff probes, `builtin:worktree`,
 * `builtin:changes`, and plugin client UIs. Zero Node/SDK imports.
 */
import type { Infer } from '@helmx/protocol/browser'
import type {
  GIT_DIFF_COMMIT_ENTRY_SCHEMA,
  GIT_DIFF_FILE_ENTRY_SCHEMA,
  GIT_DIFF_HUNK_ROW_SCHEMA,
  GIT_DIFF_HUNK_SCHEMA,
  GIT_DIFF_SUMMARY_SCHEMA,
} from './git-diff-schemas.js'

export type GitDiffFileStatus = 'M' | 'A' | 'D' | 'R' | 'C' | 'U'

export type WorktreeDiffScope = 'all' | 'committed' | 'uncommitted'

export type WorkspaceDiffScope = 'working' | 'unpushed' | 'commit' | 'since'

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
  | {
      kind: 'binary'
      filePath: string
      oldPath?: string
      status: GitDiffFileStatus
      size?: number
    }
  | {
      kind: 'too_large'
      filePath: string
      oldPath?: string
      status: GitDiffFileStatus
      reason: 'line_budget_exceeded' | 'byte_limit_exceeded'
      additions: number
      deletions: number
      size?: number
    }
  | {
      kind: 'special_file'
      filePath: string
      fileKind: string
    }
  | {
      kind: 'unchanged' | 'absent'
      filePath: string
    }

export type WorkspaceInspectResult =
  | {
      isGitRepo: false
      nodeId: string
      cwd: string
      nonGitReason: 'not_a_git_repo' | 'bare_repository'
    }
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
      diffBase: 'HEAD' | 'upstream' | 'commit' | 'baseCommit'
      selectedCommit?: string
      baseCommit?: string
      commits: GitDiffCommitEntry[]
      commitsTruncated: boolean
      summary: GitDiffSummary
      files: GitDiffFileEntry[]
      filesTruncated: boolean
    }
