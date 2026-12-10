/**
 * builtin:plan shared contracts, constants, JSON schemas, and pure boundary guards.
 */
import {
  isJsonObject,
  s,
  type ConversationScope,
  type ConversationSummary,
  type Infer,
} from '@helmx/protocol/browser'
import type { PluginClientAssets } from '../asset-paths.js'
import {
  asConversationEntryEvent,
  asDeletedConversationId,
} from '../shared-helpers.js'

export { asConversationEntryEvent, asDeletedConversationId as asPlanDeletedConversationId }

export const READ_ONLY_PLANNING_BASE_TOOLS: ReadonlySet<string> = new Set([
  'read',
  'read_artifact',
  'load_skill',
  'ask_user',
  'bash',
  'run_action',
])

export const READ_ONLY_PLANNING_INSPECTION_RULE =
  '1. Research only: use `read`, `read_artifact`, and `load_skill` to inspect files and artifacts. Use `bash` strictly for read-only observation (code search, builds, typecheck, tests, `git status`/`log`/`diff`) and `run_action` strictly for read-only queries (`discover`, `describe`, and read-only status/inspection actions). Never edit files, redirect output into workspace files, create commits, or mutate external/host state.'

export const PLAN_PLUGIN_ID = 'builtin:plan' as const
export const PLAN_SESSION_DOC = 'plan' as const
export const PLAN_BADGES_DOC = 'plan-badges' as const
export const PLAN_PANEL_ID = 'plan' as const
export const PLAN_COMMAND_ID = 'toggle-plan' as const
export const PLAN_COMMAND_SLASH = 'plan' as const
export const PLAN_ACTION_HANDOFF = 'handoff' as const
export const PLAN_HANDOFF_COMMAND_ID = 'handoff' as const
export const PLAN_HANDOFF_COMMAND_SLASH = 'handoff' as const
export const PLAN_ELIGIBLE_SCOPE: ConversationScope = {
  topLevelOnly: true,
}
export const PLAN_TOOL_SAVE = 'plan_save' as const
export const PLAN_TOOL_PROPOSE = 'plan_propose' as const

export const PLAN_RECORD_DOC = 'plan-record' as const
export const PLAN_MODE_SECTION_ID = 'plan.mode' as const
export const PLAN_INPUT_META_KEY = PLAN_PLUGIN_ID

export const PLAN_TITLE_MAX_CHARS = 120
export const PLAN_MARKDOWN_MAX_BYTES = 98_304
export const PLAN_SUMMARY_MAX_CHARS = 300
export const PLAN_HANDOFF_MAX_BYTES = 131_072
export const PLAN_HANDOFF_NOTE_MAX_CHARS = 8_000
export const PLAN_HANDOFF_RECENT_TURNS = 8
export const PLAN_HANDOFF_MESSAGE_MAX_CHARS = 4_000
export const PLAN_HANDOFF_CONTEXT_MAX_BYTES = 48_000

/**
 * Strict tool whitelist enforced during planning mode (read-only research, kernel `ask_user`,
 * native `bash`/`run_action` under read-only prompt guidance, and plan authoring tools only;
 * excludes `update_steps` and all file-editing / dispatch tools).
 */
export const PLAN_MODE_TOOL_WHITELIST: ReadonlySet<string> = new Set([
  ...READ_ONLY_PLANNING_BASE_TOOLS,
  PLAN_TOOL_SAVE,
  PLAN_TOOL_PROPOSE,
])

export const PLAN_MODES = ['normal', 'planning'] as const
export type PlanMode = (typeof PLAN_MODES)[number]

export const PLAN_PROPOSE_OUTCOMES = [
  'approved',
  'approved_handoff',
  'revised',
  'cancelled',
  'superseded',
  'error',
] as const
export type PlanProposeOutcome = (typeof PLAN_PROPOSE_OUTCOMES)[number]

export const PLAN_SAVE_META_SCHEMA = s.object({
  kind: s.enum(['save'] as const),
  title: s.string({ minLength: 1, maxLength: PLAN_TITLE_MAX_CHARS }),
  version: s.integer({ minimum: 1 }),
  lineCount: s.integer({ minimum: 0 }),
  charCount: s.integer({ minimum: 0 }),
})

export const PLAN_PROPOSE_META_SCHEMA = s.object({
  kind: s.enum(['propose'] as const),
  title: s.string({ minLength: 1, maxLength: PLAN_TITLE_MAX_CHARS }),
  version: s.integer({ minimum: 1 }),
  outcome: s.enum(PLAN_PROPOSE_OUTCOMES),
  artifactId: s.optional(s.string({ minLength: 1 })),
  artifactName: s.optional(s.string({ minLength: 1 })),
  executionModel: s.optional(s.string({ minLength: 1 })),
  executionProfileId: s.optional(s.string({ minLength: 1 })),
  handoffConversationId: s.optional(s.integer({ minimum: 1 })),
})

export const PLAN_TOOL_META_SCHEMA = s.union([PLAN_SAVE_META_SCHEMA, PLAN_PROPOSE_META_SCHEMA] as const)

const PLAN_DRAFT_SCHEMA = s.object({
  title: s.string(),
  markdown: s.string(),
  version: s.integer({ minimum: 1 }),
  updatedAt: s.number(),
})

const PLAN_APPROVED_SCHEMA = s.object({
  title: s.string(),
  version: s.integer({ minimum: 1 }),
  artifactId: s.string(),
  artifactName: s.string(),
  approvedAt: s.number(),
  handoffUsed: s.boolean(),
  executionModel: s.optional(s.string()),
  executionProfileId: s.optional(s.string()),
  handoffConversationId: s.optional(s.integer({ minimum: 1 })),
})

export const PLAN_SESSION_VIEW_SCHEMA = s.object({
  mode: s.enum(PLAN_MODES),
  awaitingApproval: s.boolean(),
  draft: s.optional(PLAN_DRAFT_SCHEMA),
  previousDraft: s.optional(PLAN_DRAFT_SCHEMA),
  approved: s.optional(PLAN_APPROVED_SCHEMA),
})

export const PLAN_HANDOFF_OUTPUT_SCHEMA = s.object({
  conversationId: s.integer({ minimum: 1 }),
  profileId: s.string({ minLength: 1 }),
  nodeId: s.string({ minLength: 1 }),
  cwd: s.string(),
  sourceConversationId: s.integer({ minimum: 1 }),
})

export type PlanDraftSummary = Infer<typeof PLAN_DRAFT_SCHEMA>
export type PlanApprovedInfo = Infer<typeof PLAN_APPROVED_SCHEMA>
export type PlanSessionView = Infer<typeof PLAN_SESSION_VIEW_SCHEMA>
export type PlanToolPresentationMeta = Infer<typeof PLAN_TOOL_META_SCHEMA>
export type PlanHandoffResult = Infer<typeof PLAN_HANDOFF_OUTPUT_SCHEMA>

export interface PlanBadgeEntry {
  count: number
  tone: 'accent' | 'warn' | 'neutral'
  footerText?: { en: string; 'zh-CN': string }
}

export interface PlanBadgesDoc {
  byConversation: Record<string, PlanBadgeEntry>
}

export interface PlanPluginConfig {
  executionModel?: string
}

export interface PlanPluginOptions {
  clientAssets?: PluginClientAssets
}

export interface PlanConversationRecord {
  conversationId: number
  mode: PlanMode
  pendingAskId?: string
  draft?: PlanDraftSummary
  previousDraft?: PlanDraftSummary
  lastProposedVersion?: number
  approved?: PlanApprovedInfo
}

const PLAN_SLASH_RE = /^\/plan(?:\s+([\s\S]*))?$/
const HANDOFF_LEADING_MENTION_RE = /^@([^\s]+)(?:\s+([\s\S]*))?$/

/** Plan mode is supported on top-level conversations (`parentConversationId === undefined`, both `human` and `helmx`). */
export function isPlanConversationEligible(
  conv: Pick<ConversationSummary, 'parentConversationId' | 'ownedBy'>,
): boolean {
  return conv.parentConversationId === undefined
}

export function parsePlanSlashInput(
  text: string,
): { matched: false } | { matched: true; remainder: string } {
  const match = PLAN_SLASH_RE.exec(text.trim())
  if (match === null) return { matched: false }
  return { matched: true, remainder: (match[1] ?? '').trim() }
}

/**
 * Parse `/handoff` slash arguments: optional leading `@<profileId>` and optional trailing note text.
 * Does not fabricate a default profileId when `@<profileId>` is absent.
 */
export function parseHandoffSlashArgs(rawArgs: string): {
  profileId?: string
  note?: string
} {
  const trimmed = rawArgs.trim()
  if (trimmed === '') return {}
  const match = HANDOFF_LEADING_MENTION_RE.exec(trimmed)
  if (match !== null) {
    const profileId = match[1]?.trim()
    const note = (match[2] ?? '').trim()
    return {
      ...(profileId ? { profileId } : {}),
      ...(note !== '' ? { note } : {}),
    }
  }
  if (trimmed === '@' || /^@\s+/.test(trimmed)) {
    const note = trimmed.slice(1).trim()
    return note !== '' ? { note } : {}
  }
  return { note: trimmed }
}

/** Check whether `input.meta['builtin:plan']` explicitly requests entering planning mode. */
export function hasPlanModeInputMeta(meta: unknown): boolean {
  if (!isJsonObject(meta)) return false
  if (!Object.hasOwn(meta, PLAN_INPUT_META_KEY)) return false
  const entry = meta[PLAN_INPUT_META_KEY]
  if (!isJsonObject(entry)) return false
  return Object.hasOwn(entry, 'mode') && entry['mode'] === 'planning'
}

/** Validate, redact, and enforce size bounds on plan draft `title` and `markdown`. */
export function validateAndRedactPlanDraft(
  rawTitle: unknown,
  rawMarkdown: unknown,
  redact: (text: string) => string,
): { ok: true; title: string; markdown: string } | { ok: false; message: string } {
  const trimmedTitle = typeof rawTitle === 'string' ? rawTitle.trim() : ''
  if (trimmedTitle.length === 0 || trimmedTitle.length > PLAN_TITLE_MAX_CHARS) {
    return {
      ok: false,
      message: `Plan title must be a non-empty string within ${PLAN_TITLE_MAX_CHARS} characters.`,
    }
  }
  const rawMd = typeof rawMarkdown === 'string' ? rawMarkdown : ''
  if (rawMd.trim().length === 0) {
    return { ok: false, message: 'Plan markdown must be a non-empty string.' }
  }
  if (Buffer.byteLength(rawMd, 'utf8') > PLAN_MARKDOWN_MAX_BYTES) {
    return {
      ok: false,
      message: `Plan markdown exceeds maximum size of ${PLAN_MARKDOWN_MAX_BYTES} UTF-8 bytes.`,
    }
  }
  const title = redact(trimmedTitle).trim()
  if (title.length === 0 || title.length > PLAN_TITLE_MAX_CHARS) {
    return {
      ok: false,
      message: `Plan title after redaction must be 1-${PLAN_TITLE_MAX_CHARS} characters.`,
    }
  }
  const markdown = redact(rawMd)
  if (markdown.trim().length === 0) {
    return { ok: false, message: 'Plan markdown cannot be empty after redaction.' }
  }
  if (Buffer.byteLength(markdown, 'utf8') > PLAN_MARKDOWN_MAX_BYTES) {
    return {
      ok: false,
      message: `Plan markdown exceeds maximum size of ${PLAN_MARKDOWN_MAX_BYTES} UTF-8 bytes.`,
    }
  }
  return { ok: true, title, markdown }
}
