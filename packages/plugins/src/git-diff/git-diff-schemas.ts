/**
 * Shared JSON Schemas for git-diff summary and file inspection action contracts
 * (shared by `builtin:worktree` and `builtin:changes`; English machine descriptions only).
 */
import { s } from '@helmx/protocol/browser'

const GIT_DIFF_FILE_STATUSES = ['M', 'A', 'D', 'R', 'C', 'U'] as const

export const GIT_DIFF_FILE_ENTRY_SCHEMA = s.object({
  path: s.string(),
  oldPath: s.optional(s.string()),
  status: s.enum(GIT_DIFF_FILE_STATUSES),
  additions: s.number(),
  deletions: s.number(),
  binary: s.boolean(),
  untracked: s.boolean(),
})

export const GIT_DIFF_COMMIT_ENTRY_SCHEMA = s.object({
  oid: s.string(),
  shortOid: s.string(),
  subject: s.string(),
  author: s.string(),
  committedAt: s.number(),
  unpushed: s.optional(s.boolean()),
})

export const GIT_DIFF_SUMMARY_SCHEMA = s.object({
  totalFiles: s.number(),
  additions: s.number(),
  deletions: s.number(),
  untrackedCount: s.number(),
  dirtyFileCount: s.number(),
})

export const GIT_DIFF_HUNK_ROW_SCHEMA = s.object({
  kind: s.enum(['add', 'remove', 'context'] as const),
  oldLine: s.optional(s.number()),
  newLine: s.optional(s.number()),
  text: s.string(),
})

export const GIT_DIFF_HUNK_SCHEMA = s.object({
  oldStart: s.number(),
  oldLines: s.number(),
  newStart: s.number(),
  newLines: s.number(),
  header: s.string(),
  rows: s.array(GIT_DIFF_HUNK_ROW_SCHEMA),
})

export const GIT_DIFF_FILE_RESULT_SCHEMA = s.object({
  kind: s.enum(['diff', 'untracked', 'binary', 'too_large', 'special_file', 'unchanged', 'absent'] as const),
  filePath: s.string(),
  oldPath: s.optional(s.string()),
  status: s.optional(s.enum(GIT_DIFF_FILE_STATUSES)),
  additions: s.optional(s.number()),
  deletions: s.optional(s.number()),
  hunks: s.optional(s.array(GIT_DIFF_HUNK_SCHEMA)),
  reason: s.optional(s.enum(['line_budget_exceeded', 'byte_limit_exceeded'] as const)),
  size: s.optional(s.number()),
  fileKind: s.optional(s.string()),
})
