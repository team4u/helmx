export const GIT_DIFF_FILE_STATUSES = ['M', 'A', 'D', 'R', 'C', 'U'] as const
export const GIT_DIFF_ROW_KINDS = ['add', 'remove', 'context'] as const
export const GIT_DIFF_FILE_KINDS = ['diff', 'untracked', 'binary', 'too_large', 'special_file', 'unchanged', 'absent'] as const
export const GIT_DIFF_LIMIT_REASONS = ['line_budget_exceeded', 'byte_limit_exceeded'] as const
export const GIT_DIFF_SUMMARY_COUNTS = ['totalFiles', 'additions', 'deletions', 'untrackedCount', 'dirtyFileCount'] as const
export const WORKSPACE_DIFF_SCOPES = ['working', 'unpushed', 'commit', 'since'] as const
export const WORKSPACE_DIFF_BASES = ['HEAD', 'upstream', 'commit', 'baseCommit'] as const
export const NON_GIT_REASONS = ['not_a_git_repo', 'bare_repository'] as const
