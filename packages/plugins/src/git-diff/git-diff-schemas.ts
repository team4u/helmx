/** Shared JSON Schemas for git-diff summary and file inspection action contracts. */
import { s, type Schema } from '@helmx/protocol/browser'
import { GIT_DIFF_FILE_KINDS, GIT_DIFF_FILE_STATUSES, GIT_DIFF_LIMIT_REASONS, GIT_DIFF_ROW_KINDS, GIT_DIFF_SUMMARY_COUNTS } from '../changes/git-diff-values.js'

export const GIT_DIFF_FILE_ENTRY_SCHEMA = s.object({
  path: s.string(), oldPath: s.optional(s.string()), status: s.enum(GIT_DIFF_FILE_STATUSES),
  additions: s.number(), deletions: s.number(), binary: s.boolean(), untracked: s.boolean(),
})

export const GIT_DIFF_COMMIT_ENTRY_SCHEMA = s.object({
  oid: s.string(), shortOid: s.string(), subject: s.string(), author: s.string(),
  committedAt: s.number(), unpushed: s.optional(s.boolean()),
})

export const GIT_DIFF_SUMMARY_SCHEMA = s.object(
  Object.fromEntries(GIT_DIFF_SUMMARY_COUNTS.map((key) => [key, s.number()])) as Record<(typeof GIT_DIFF_SUMMARY_COUNTS)[number], Schema<number>>,
)

export const GIT_DIFF_HUNK_ROW_SCHEMA = s.object({
  kind: s.enum(GIT_DIFF_ROW_KINDS),
  oldLine: s.optional(s.number()), newLine: s.optional(s.number()), text: s.string(),
})

export const GIT_DIFF_HUNK_SCHEMA = s.object({
  oldStart: s.number(), oldLines: s.number(), newStart: s.number(), newLines: s.number(),
  header: s.string(), rows: s.array(GIT_DIFF_HUNK_ROW_SCHEMA),
})

export const GIT_DIFF_FILE_RESULT_SCHEMA = s.object({
  kind: s.enum(GIT_DIFF_FILE_KINDS),
  filePath: s.string(), oldPath: s.optional(s.string()), status: s.optional(s.enum(GIT_DIFF_FILE_STATUSES)),
  additions: s.optional(s.number()), deletions: s.optional(s.number()),
  hunks: s.optional(s.array(GIT_DIFF_HUNK_SCHEMA)),
  reason: s.optional(s.enum(GIT_DIFF_LIMIT_REASONS)),
  size: s.optional(s.number()), fileKind: s.optional(s.string()),
})
