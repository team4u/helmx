/**
 * Shared backend contracts, constants, and JSON Schemas for `builtin:notes`.
 * All JSON Schema `description` fields remain plain English (no Chinese).
 */
import { READ_TOOL_TRUNCATION_SCHEMA, s, SCHEMA_PRIMITIVES, TOOL_EDIT_DIFF_SCHEMA, type ContextReference, type Infer } from '@helmx/protocol/browser'
import type { NotesScope } from './scope-contract.js'

export { NOTES_PLUGIN_ID, NOTES_PROFILE_ID, NOTES_SCREEN_ID, NOTES_META_DOC, NOTES_SOURCES_DOC, NOTES_DEFAULT_VAULT_ID, NOTES_VAULT_ID_RE } from './navigation.js'
export const NOTES_PICKER_SLOT = 'builtin:notes/picker' as const
export interface NoteChoice {
  reference: ContextReference
  nodeId?: string
  /** Picker-only coordinates. A vault ID can be reused for another directory. */
  vaultPath?: string
}
export interface NoteScopeChoice extends NotesScope { kind: 'noteScope'; label: string }
export type NoteSelection = NoteChoice | NoteScopeChoice
export type NotesPickerProps = {
  /** False while refreshing, when a selection is unavailable, or when the picker unmounts. */
  onValidityChange?: (valid: boolean) => void
  multiple?: boolean
  disabledIds?: readonly string[]
  disabledReason?: string
} & ({
  includeScopes?: false
  value: readonly NoteChoice[]
  onChange: (choices: NoteChoice[]) => void
} | {
  includeScopes: true
  value: readonly NoteSelection[]
  onChange: (choices: NoteSelection[]) => void
  disabledScopes?: readonly NoteScopeChoice[]
})

export const NOTES_SKILL_ID = 'notes' as const
export const NOTES_VAULT_LABEL_MAX_LENGTH = 80 as const

export const NOTES_VAULT_SUBDIRS = ['inbox', 'topics', 'projects', 'assets'] as const
export { NOTES_IGNORED_DIR_NAMES } from './text-primitives.js'
export const NOTES_MAX_FILE_BYTES = 1 * 1024 * 1024
export const NOTES_MAX_SCAN_FILES = 2000
export const NOTES_GREP_MAX_QUERIES = 16 as const
export const NOTES_GREP_MAX_CONTEXT_LINES = 10 as const
export const NOTES_GREP_DEFAULT_CONTEXT_LINES = 2 as const
export const NOTES_GREP_MAX_MATCHES = 100 as const
export const NOTES_GREP_DEFAULT_MATCHES = 30 as const
export const NOTES_GREP_MAX_LINE_CHARS = 500 as const
export const NOTES_GREP_MAX_OUTPUT_BYTES = 32 * 1024
export const NOTES_EDIT_MAX_BATCH_EDITS = 50 as const
/** Derived-index bound: note-link occurrences kept per note for backlinks (a note with more links keeps the first 500). */
export const NOTES_MAX_LINK_OCCURRENCES_PER_NOTE = 500 as const
export const NOTES_BACKLINK_EXCERPT_MAX_CHARS = 240 as const

export interface NotesPluginConfig { vaultNodeId?: string; vaultDir?: string }
export interface NotesMetaDoc { rev: number }
export interface NotesVaultSource { id: string; label: string; nodeId: string; path: string; bindingId: string }
export interface NotesSourcesDoc { vaults: NotesVaultSource[] }

// Composable schema primitives
export const VAULT_ID_PARAM_SCHEMA = s.string({ minLength: 1, description: 'Optional Vault ID (defaults to "default")' })
const VAULT_OPT = { vault: s.optional(VAULT_ID_PARAM_SCHEMA) }
const NOTE_PATH_PROP = s.string({ minLength: 1, description: 'Vault-relative POSIX path to the Markdown note' })
const FOLDER_OPT = s.optional(s.string({
  description: 'Optional Vault-relative POSIX folder path (defaults to inbox/YYYY-MM in default vault, or vault root in external vaults)',
}))
const REVISION_OPT = s.optional(s.string({ pattern: '^[0-9a-f]{64}$', description: 'Canonical file revision from an editable read or a successful edit' }))
const BINDING_ID = s.string({ pattern: '^[0-9a-f]{32}$', description: 'Vault binding ID. Changes when a vault is mounted again or redirected.' })
const EXPECTED_BINDING = s.optional(BINDING_ID)
const EXPECTED_SHA = s.string({ pattern: '^[a-f0-9]{64}$', description: 'SHA-256 of the entire file from a previous read' })
const CAS_SHA_OPT = s.optional(s.string({
  minLength: 1,
  description: 'Optional SHA-256 digest of the previous file content for optimistic CAS conflict checks',
}))
const VAULT_NODE_PATH_OUT = s.object({
  vault: s.string({ description: 'Vault ID ("default" or external vault ID)' }),
  nodeId: s.string({ description: 'Compute node ID hosting this Vault ("local" or registered remote node ID)' }),
  path: s.string({ description: 'Vault-relative POSIX path' }),
})
const VAULT_TARGET_OUT = s.extend(VAULT_NODE_PATH_OUT, {
  target: s.string({ description: 'Declarative deep-link navigation target to open this note directly (search hits append &anchor=L<start>[-L<end>] and &revision=<sha256> to open at the matching line)' }),
})
const FILE_STAT_PROPS = {
  modifiedAt: s.number({ description: 'Last modified timestamp in epoch milliseconds' }),
  size: s.integer({ description: 'File size in UTF-8 bytes' }),
}
const FILE_SHA_STAT_PROPS = {
  ...FILE_STAT_PROPS,
  sha256: s.string({ description: 'SHA-256 content digest of the full file' }),
}

export const NOTE_SUMMARY_SCHEMA = s.object({
  path: s.string({ description: 'POSIX relative path inside the Vault' }),
  title: s.string({ description: 'Resolved note display title' }),
  excerpt: s.string({ description: 'Compact plain-text body preview' }),
  preview: s.optional(s.string({ description: 'Bounded Markdown preview for note stream cards' })),
  ...FILE_STAT_PROPS,
  folder: s.string({ description: 'Parent relative directory path inside the Vault' }),
})

export const NOTE_TREE_NODE_SCHEMA = s.object({
  name: s.string({ description: 'Directory or file basename' }),
  path: s.string({ description: 'POSIX relative path inside the Vault' }),
  kind: s.enum(['dir', 'file'] as const, { description: 'Tree node kind' }),
  count: s.optional(s.integer({ description: 'Total Markdown notes inside this directory subtree' })),
  title: s.optional(s.string({ description: 'Resolved note title for file nodes' })),
  modifiedAt: s.optional(s.number({ description: 'Last modified timestamp in epoch milliseconds for file nodes' })),
  children: s.optional(s.array(s.anyObject(), { description: 'Child nodes for directory entries' })),
})

export const VAULT_INFO_SCHEMA = s.object({
  bindingId: BINDING_ID,
  id: s.string({ description: 'Unique Vault identifier ("default" or external vault ID)' }),
  label: s.string({ description: 'Display name of the Vault' }),
  nodeId: s.string({ description: 'Compute node ID hosting this Vault ("local" or registered remote node ID)' }),
  path: s.string({ description: 'Absolute root directory path of the Vault on its host node' }),
  isDefault: s.boolean({ description: 'Whether this entry is the built-in primary Vault' }),
  exists: s.boolean({ description: 'Whether the directory currently exists on its host node when online' }),
  online: s.boolean({ description: 'Whether the host compute node for this Vault is currently online' }),
})

export const VAULTS_INPUT_SCHEMA = SCHEMA_PRIMITIVES.emptyObject
export const VAULTS_OUTPUT_SCHEMA = s.object({
  vaults: s.array(VAULT_INFO_SCHEMA, { description: 'Default Vault followed by all registered external local or remote folder vaults' }),
})

export const ADD_VAULT_INPUT_SCHEMA = s.object({
  path: s.string({ minLength: 1, description: 'Absolute directory path on the target node to mount as an external Notes Vault' }),
  nodeId: s.optional(s.string({ minLength: 1, description: 'Optional target compute node ID hosting the directory (defaults to "local")' })),
  id: s.optional(s.string({ minLength: 2, maxLength: 32, description: 'Optional custom external Vault ID matching ^[a-z0-9][a-z0-9_-]{1,31}$ (auto-derived from folder basename when omitted)' })),
  label: s.optional(s.string({ minLength: 1, maxLength: 80, description: 'Optional display name for the external Vault (defaults to folder basename)' })),
})

export const UPDATE_VAULT_INPUT_SCHEMA = s.object({
  id: s.string({ minLength: 1, description: 'External Vault ID to update' }),
  label: s.string({ minLength: 1, maxLength: 80, description: 'New display name for the external Vault' }),
})

export const REMOVE_VAULT_INPUT_SCHEMA = s.object({
  id: s.string({ minLength: 1, description: 'External Vault ID to unlink from the Notes Library without deleting disk files' }),
})
export const REMOVE_VAULT_OUTPUT_SCHEMA = s.object({
  id: s.string({ description: 'Removed external Vault ID' }),
  removed: s.literal(true, { description: 'Always true on successful unlink' }),
})

export const COMPLETE_NOTES_INPUT_SCHEMA = s.object({
  query: s.optional(s.string({ description: 'Optional filter text matching note title, path, or body across all available vaults; "<note query>#<section filter>" lists the sections (ATX headings) of the best matching note filtered by the suffix' })),
  conversationId: s.optional(s.number({ description: 'Optional calling conversation ID passed by composer completion' })),
  profileId: s.optional(s.string({ minLength: 1, description: 'Optional calling profile ID passed by standby composer completion' })),
  limit: s.optional(s.integer({ minimum: 1, maximum: 50, description: 'Optional maximum number of completion items to return (defaults to 50)' })),
})

export const COMPLETE_NOTES_OUTPUT_SCHEMA = s.object({
  items: s.array(
    s.object({
      id: s.string({ description: 'Canonical note reference ID (path or vaultId:path)' }),
      label: s.string({ description: 'Note display title' }),
      insertText: s.string({ description: 'Empty string because selection attaches a structured ContextReference chip' }),
      hint: s.string({ description: 'Relative note path (prefixed with vault label for external vaults)' }),
      icon: s.string({ description: 'Display icon name' }),
      reference: s.object({
        provider: s.string({ description: 'Context reference provider plugin ID' }),
        id: s.string({ description: 'Canonical note reference ID (path or vaultId:path), with a #L<start> or #L<start>-L<end> suffix for a section' }),
        label: s.string({ description: 'Note display title ("<title>#<section>" for a section)' }),
        hint: s.optional(s.string({ description: 'Note path hint (with the line range for a section)' })),
        icon: s.optional(s.string({ description: 'Display icon name' })),
        target: s.optional(s.string({ description: 'Deep-link screen target to open the note (with &anchor=L<start>[-L<end>] and &revision=<sha256> for a section)' })),
      }),
    }),
    { description: 'Matching notes across all available vaults formatted for composer @ completion' },
  ),
})

export const WATCH_INPUT_SCHEMA = s.object({
  ...VAULT_OPT,
  timeoutMs: s.optional(s.integer({ minimum: 1, maximum: 300_000, description: 'Maximum wait in milliseconds (default 30000)' })),
})
export const WATCH_OUTPUT_SCHEMA = s.object({
  vault: s.string(), nodeId: s.string(),
  status: s.enum(['changed', 'timeout'] as const),
  paths: s.array(s.string(), { description: 'Changed or removed Markdown paths relative to the Vault' }),
  tree: s.boolean({ description: 'Refresh the Vault index' }),
  overflow: s.boolean({ description: 'Change paths may be incomplete. Re-read the Vault index.' }),
})

export const INDEX_INPUT_SCHEMA = s.object({
  live: s.optional(s.boolean({ description: 'Use the active Vault subscription for index freshness' })),
  ...VAULT_OPT,
  folder: s.optional(s.string({ description: 'Optional Vault-relative POSIX folder prefix to restrict returned notes and directory tree (e.g. "inbox" or "projects/alpha")' })),
})

export const INDEX_OUTPUT_SCHEMA = s.object({
  vault: s.string({ description: 'Resolved Vault ID ("default" or external vault ID)' }),
  nodeId: s.string({ description: 'Compute node ID hosting this Vault ("local" or registered remote node ID)' }),
  vaultDir: s.string({ description: 'Effective Vault root directory path on its host node' }),
  target: s.string({ description: 'Declarative deep-link navigation target to open this Vault in the Notes Library' }),
  notes: s.array(NOTE_SUMMARY_SCHEMA, { description: 'All visible Markdown notes in the Vault ordered by modifiedAt descending' }),
  tree: s.array(NOTE_TREE_NODE_SCHEMA, { description: 'Directory tree of all visible Vault folders containing Markdown notes' }),
})

export const READ_TEXT_INPUT_SCHEMA = s.object({
  ...VAULT_OPT,
  expectedBindingId: EXPECTED_BINDING,
  expectedSha256: s.optional(EXPECTED_SHA),
  path: NOTE_PATH_PROP,
  editable: s.optional(s.boolean({ description: 'Return complete numbered lines and a revision for line-based edits' })),
  offset: s.optional(s.integer({ minimum: 1, description: 'Optional 1-based starting line number in the Markdown file' })),
  limit: s.optional(s.integer({ minimum: 1, description: 'Optional maximum number of lines to return starting from offset (defaults to line 1)' })),
})

export const READ_INPUT_SCHEMA = s.extend(READ_TEXT_INPUT_SCHEMA, {
  live: s.optional(s.boolean({ description: 'Use the active Vault subscription for index freshness' })),
})

export const NOTE_BACKLINK_SCHEMA = s.object({
  vault: s.string({ description: 'Source Vault ID of the referencing note' }),
  path: s.string({ description: 'Vault-relative POSIX path of the referencing note' }),
  title: s.string({ description: 'Display title of the referencing note' }),
  line: s.integer({ minimum: 1, description: '1-based Markdown source line of the referencing link inside the referencing note (one backlink item per reference occurrence)' }),
  endLine: s.optional(s.integer({ minimum: 1, description: 'Inclusive 1-based ending line when the link Markdown spans multiple lines' })),
  excerpt: s.string({ description: 'Actual Markdown source around the referencing link (the whole line when short, otherwise a 240-character window centered on the link)' }),
  heading: s.optional(s.string({ description: 'Nearest ATX heading above or on the referencing line, when the referencing note has one' })),
  revision: s.optional(s.string({ description: 'SHA-256 of the referencing note content the occurrence was indexed from' })),
})

export const READ_OUTPUT_SCHEMA = s.extend(VAULT_TARGET_OUT, {
  ...FILE_SHA_STAT_PROPS,
  bindingId: BINDING_ID,
  title: s.string({ description: 'Resolved note display title' }),
  content: s.string({ description: 'Markdown source (full file or line slice), with display-only line numbers when editable is true' }),
  revision: REVISION_OPT,
  nextOffset: s.optional(SCHEMA_PRIMITIVES.safePositiveInt),
  truncation: s.optional(READ_TOOL_TRUNCATION_SCHEMA),
  totalLines: s.integer({ minimum: 0, description: 'Total number of lines in the full raw Markdown file' }),
  startLine: s.integer({ minimum: 0, description: '1-based starting line number of returned content (0 when empty or out of range)' }),
  endLine: s.integer({ minimum: 0, description: '1-based inclusive ending line number of returned content (0 when empty or out of range)' }),
  hasMore: s.boolean({ description: 'Whether additional lines remain in the note after endLine' }),
  backlinks: s.optional(s.array(NOTE_BACKLINK_SCHEMA, { description: 'Notes across mounted Vaults that link to this note via standard Markdown links' })),
})

export const GREP_INPUT_SCHEMA = s.object({
  ...VAULT_OPT,
  path: NOTE_PATH_PROP,
  query: s.optional(s.string({ minLength: 1, description: 'Literal substring to match inside the note (mutually exclusive with queries)' })),
  queries: s.optional(s.array(s.string({ minLength: 1 }), { minItems: 1, maxItems: NOTES_GREP_MAX_QUERIES, description: 'Literal substrings matched with OR semantics inside the note (1-16 items; mutually exclusive with query)' })),
  ignoreCase: s.optional(s.boolean({ description: 'Whether literal matching ignores letter case (defaults to true)' })),
  contextLines: s.optional(s.integer({ minimum: 0, maximum: NOTES_GREP_MAX_CONTEXT_LINES, description: 'Number of surrounding lines before and after each match (0-10, defaults to 2)' })),
  maxMatches: s.optional(s.integer({ minimum: 1, maximum: NOTES_GREP_MAX_MATCHES, description: 'Maximum number of matching lines to return (1-100, defaults to 30)' })),
})

export const GREP_MATCH_SCHEMA = s.object({
  line: s.integer({ minimum: 1, description: '1-based line number in the Markdown file' }),
  text: s.string({ description: 'Redacted matching line text (bounded to 500 characters)' }),
  before: s.optional(s.array(s.string(), { description: 'Optional redacted context lines immediately preceding the match' })),
  after: s.optional(s.array(s.string(), { description: 'Optional redacted context lines immediately following the match' })),
})

export const GREP_OUTPUT_SCHEMA = s.object({
  path: s.string({ description: 'Vault-relative POSIX path of the searched note' }),
  totalLines: s.integer({ minimum: 0, description: 'Total number of lines in the raw Markdown file' }),
  matches: s.array(GREP_MATCH_SCHEMA, { description: 'Matching lines in document order with exact 1-based line numbers' }),
  truncated: s.boolean({ description: 'Whether additional matching lines were omitted due to maxMatches or the 32 KiB output budget' }),
})

const editLine = (description: string) => s.optional(s.integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description }))
const NOTE_EDIT_FIELDS = {
  oldText: s.optional(s.string({ minLength: 1, description: 'Exact text to replace (unique unless replaceAll is true)' })),
  newText: s.optional(s.string({ description: 'Literal replacement text (empty string deletes)' })),
  replaceAll: s.optional(s.boolean({ description: 'Replace every exact occurrence in the note or specified range' })),
  allowEmbeddedMatch: s.optional(s.boolean({ description: 'Allow replaceAll to replace occurrences inside longer identifiers' })),
  start: editLine('First line of the inclusive edit or search range. Requires revision.'),
  end: editLine('Last line of the inclusive edit or search range. Requires revision.'),
  before: editLine('Insert immediately above this line. Requires revision.'),
  after: editLine('Insert immediately below this line. Requires revision.'),
  text: s.optional(s.string({ minLength: 1, description: 'Text to insert with before or after, without line number labels' })),
}

const NOTE_TEXT_EDIT_SCHEMA = s.object(NOTE_EDIT_FIELDS)

export const EDIT_INPUT_SCHEMA = s.object({
  ...VAULT_OPT,
  expectedBindingId: EXPECTED_BINDING,
  path: NOTE_PATH_PROP,
  revision: REVISION_OPT,
  ...NOTE_EDIT_FIELDS,
  edits: s.optional(s.array(NOTE_TEXT_EDIT_SCHEMA, { minItems: 1, maxItems: NOTES_EDIT_MAX_BATCH_EDITS, description: 'Atomic list of non-overlapping edits against one original snapshot. Omit top-level operation fields and append.' })),
  append: s.optional(s.string({ minLength: 1, description: 'Markdown text to append at the end of the note. Omit other operation fields and edits.' })),
  expectedSha256: CAS_SHA_OPT,
})

export const CREATE_PRESENTATION_SCHEMA = s.extend(VAULT_NODE_PATH_OUT, {
  openInWorkbench: s.boolean(),
})

const EDIT_RECEIPT_FIELDS = {
  replaced: s.boolean({ description: 'Whether the edit changed the persisted note' }),
  diff: TOOL_EDIT_DIFF_SCHEMA,
  hints: s.optional(s.array(s.string(), { maxItems: 3, description: 'Warnings about whitespace or Unicode changes in the diff' })),
}
export const EDIT_PRESENTATION_SCHEMA = s.extend(VAULT_NODE_PATH_OUT, EDIT_RECEIPT_FIELDS)
export const EDIT_OUTPUT_SCHEMA = s.extend(VAULT_TARGET_OUT, {
  ...FILE_SHA_STAT_PROPS,
  ...EDIT_RECEIPT_FIELDS,
  revision: REVISION_OPT,
  totalLines: s.integer({ minimum: 0, description: 'Total number of lines in the updated note file' }),
  appliedEdits: s.integer({ minimum: 1, description: 'Number of planned replacements or append operations' }),
})

export const SAVE_INPUT_SCHEMA = s.object({
  ...VAULT_OPT,
  path: s.string({ minLength: 1, description: 'Vault-relative POSIX path to save' }),
  content: s.string({ description: 'Full Markdown document text to persist' }),
  expectedBindingId: EXPECTED_BINDING,
  expectedSha256: EXPECTED_SHA,
})

export const SAVE_OUTPUT_SCHEMA = s.extend(VAULT_TARGET_OUT, {
  ...FILE_SHA_STAT_PROPS,
  content: s.string({ description: 'Full Markdown content actually persisted after secret redaction' }),
})

export const CREATE_INPUT_SCHEMA = s.object({
  ...VAULT_OPT,
  openInWorkbench: s.optional(s.boolean({ description: 'Request a workbench preview only when the user explicitly asks to open or display the new note. Omit for ordinary saves.' })),
  folder: FOLDER_OPT,
  title: s.optional(s.string({ description: 'Optional initial note filename title (without .md extension)' })),
  content: s.optional(s.string({ description: 'Optional initial standard Markdown content' })),
})

export const IMPORT_NOTE_INPUT_SCHEMA = s.object({
  sourcePath: s.optional(s.string({ minLength: 1, description: 'Source Markdown or UTF-8 text file path on the target node (relative paths resolve against the calling conversation cwd; mutually exclusive with artifactId)' })),
  nodeId: s.optional(s.string({ minLength: 1, description: 'Optional compute node ID hosting sourcePath (defaults to the calling conversation nodeId, or "local" outside a conversation)' })),
  artifactId: s.optional(s.string({ minLength: 1, description: 'Conversation artifact ID to import directly as a Markdown note (mutually exclusive with sourcePath)' })),
  conversationId: s.optional(s.integer({ minimum: 1, description: 'Optional conversation ID used to authorize artifactId reads and resolve relative sourcePath (defaults to current conversation context)' })),
  ...VAULT_OPT,
  folder: FOLDER_OPT,
  title: s.optional(s.string({ minLength: 1, description: 'Optional note filename title without .md extension (defaults to the source filename stem)' })),
})

export const IMPORT_NOTE_OUTPUT_SCHEMA = s.extend(VAULT_TARGET_OUT, {
  ...FILE_SHA_STAT_PROPS,
  title: s.string({ description: 'Resolved display title derived from the imported filename' }),
  sourceKind: s.enum(['artifact', 'file'] as const, { description: 'Origin kind of the imported note ("artifact" or "file")' }),
  totalLines: s.integer({ minimum: 0, description: 'Total number of lines in the persisted note' }),
})

export const RENAME_INPUT_SCHEMA = s.object({
  ...VAULT_OPT,
  path: s.string({ minLength: 1, description: 'Current Vault-relative POSIX path of the note to rename or move' }),
  title: s.optional(s.string({ minLength: 1, description: 'New note title (filename without .md) within the same folder' })),
  newPath: s.optional(s.string({ minLength: 1, description: 'Explicit destination Vault-relative POSIX .md path (overrides title when provided)' })),
})

export const RENAME_OUTPUT_SCHEMA = s.extend(VAULT_TARGET_OUT, {
  ...FILE_STAT_PROPS,
  oldPath: s.string({ description: 'Previous Vault-relative POSIX path before rename' }),
  title: s.string({ description: 'New note display title derived from the renamed filename' }),
  updatedLinks: s.array(s.string(), { description: 'Other same-vault note paths whose relative Markdown links were automatically updated' }),
})

const RETAINED_ASSET_REASON_SCHEMA = s.enum(
  ['referenced_by_other_notes', 'reference_scan_incomplete', 'excluded', 'not_found', 'delete_failed'] as const,
  { description: 'Reason why the asset was kept on disk when deleting the note' },
)

export const NOTE_RETAINED_ASSET_SCHEMA = s.object({
  path: s.string({ description: 'Retained Vault-relative POSIX asset path under assets/' }),
  reason: RETAINED_ASSET_REASON_SCHEMA,
  referencedBy: s.optional(s.array(s.string(), { description: 'Other note paths that still reference this retained asset' })),
})

export const DELETE_INPUT_SCHEMA = s.object({
  ...VAULT_OPT,
  path: s.string({ minLength: 1, description: 'Vault-relative POSIX path to delete' }),
  deleteOrphanAssets: s.optional(s.boolean({ description: 'When true, also delete attachments referenced by this note that are unused elsewhere' })),
  excludeAssets: s.optional(s.array(s.string({ minLength: 1 }), { description: 'Optional asset paths under assets/ to retain even if no saved note references them' })),
})

export const DELETE_OUTPUT_SCHEMA = s.object({
  path: s.string({ description: 'Deleted Vault-relative POSIX path' }),
  deleted: s.literal(true, { description: 'Always true on successful deletion' }),
  deletedAssets: s.array(s.string(), { description: 'Orphan asset paths under assets/ removed alongside the note' }),
  retainedAssets: s.array(NOTE_RETAINED_ASSET_SCHEMA, { description: 'Referenced assets kept on disk alongside the retention reason' }),
})

export const CREATE_FOLDER_INPUT_SCHEMA = s.object({
  ...VAULT_OPT,
  path: s.string({ minLength: 1, description: 'Vault-relative POSIX folder path to create (e.g. "projects/alpha")' }),
})
export const CREATE_FOLDER_OUTPUT_SCHEMA = s.extend(VAULT_NODE_PATH_OUT, {
  created: s.literal(true, { description: 'Always true when the folder is created' }),
})

export const RENAME_FOLDER_INPUT_SCHEMA = s.object({
  ...VAULT_OPT,
  path: s.string({ minLength: 1, description: 'Current Vault-relative POSIX folder path to rename or move' }),
  newPath: s.string({ minLength: 1, description: 'Destination Vault-relative POSIX folder path' }),
})
export const RENAMED_NOTE_PATH_PAIR_SCHEMA = s.object({
  oldPath: s.string({ description: 'Previous Vault-relative POSIX note path' }),
  path: s.string({ description: 'New Vault-relative POSIX note path after folder rename' }),
})
export const RENAME_FOLDER_OUTPUT_SCHEMA = s.extend(VAULT_NODE_PATH_OUT, {
  oldPath: s.string({ description: 'Previous Vault-relative POSIX folder path' }),
  movedNotes: s.array(RENAMED_NOTE_PATH_PAIR_SCHEMA, { description: 'All Markdown notes moved alongside the folder' }),
  updatedLinks: s.array(s.string(), { description: 'Same-vault note paths whose relative Markdown or asset links were automatically updated' }),
})

export const DELETE_FOLDER_INPUT_SCHEMA = s.object({
  ...VAULT_OPT,
  path: s.string({ minLength: 1, description: 'Vault-relative POSIX folder path to delete' }),
  recursive: s.optional(s.boolean({ description: 'When true, recursively delete a non-empty folder and all entries inside; defaults to false (409 folder_not_empty when non-empty)' })),
  deleteOrphanAssets: s.optional(s.boolean({ description: 'When true alongside recursive deletion, also delete attachments under assets/ referenced exclusively by deleted notes' })),
})
export const DELETE_FOLDER_OUTPUT_SCHEMA = s.extend(VAULT_NODE_PATH_OUT, {
  deleted: s.literal(true, { description: 'Always true on successful deletion' }),
  deletedNotes: s.array(s.string(), { description: 'Markdown note paths deleted inside this folder' }),
  deletedOtherFiles: s.integer({ minimum: 0, description: 'Number of non-Markdown files removed inside this folder' }),
  deletedAssets: s.array(s.string(), { description: 'Orphan asset paths under assets/ removed alongside deleted notes' }),
  retainedAssets: s.array(NOTE_RETAINED_ASSET_SCHEMA, { description: 'Referenced assets kept on disk alongside the retention reason' }),
})

export const SEARCH_INPUT_SCHEMA = s.object({
  query: s.string({ description: 'Search query text matching note title, path, or body content' }),
  ...VAULT_OPT,
  folder: s.optional(s.string({ description: 'Optional Vault-relative POSIX folder prefix filter (e.g. "inbox" or "projects/alpha")' })),
  limit: s.optional(s.integer({ minimum: 1, maximum: 100, description: 'Optional maximum number of search hits to return (defaults to 20)' })),
  offset: s.optional(s.integer({ minimum: 0, maximum: 10_000, description: 'Optional number of ranked hits to skip for pagination (defaults to 0)' })),
})
export const SEARCH_NOTE_HIT_SCHEMA = s.extend(VAULT_TARGET_OUT, {
  title: s.string({ description: 'Resolved display title of the matching note' }),
  excerpt: s.string({ description: 'Plain-text note excerpt' }),
  snippet: s.string({ description: 'Plain-text snippet centered around the first matching term' }),
  line: s.optional(s.integer({ minimum: 1, description: '1-based Markdown source line of the first matching term in the note body (raw file line; use it instead of the snippet to locate the hit); absent when only the title or path matched' })),
  endLine: s.optional(s.integer({ minimum: 1, description: 'Inclusive 1-based ending line when the matched text spans multiple Markdown lines' })),
  revision: s.optional(s.string({ description: 'SHA-256 of the indexed note content; also carried on target as revision so a stale anchor is detectable before opening' })),
  modifiedAt: s.number({ description: 'Last modified timestamp in epoch milliseconds' }),
  score: s.number({ description: 'Deterministic relevance ranking score' }),
})
export const SEARCH_OUTPUT_SCHEMA = s.object({
  hits: s.array(SEARCH_NOTE_HIT_SCHEMA, { description: 'Ranked full-text search hits across mounted Notes Vaults' }),
  hasMore: s.boolean({ description: 'Whether additional matching notes exist beyond offset + hits.length' }),
})

export const CAPTURE_CONVERSATION_INPUT_SCHEMA = s.object({
  conversationId: s.optional(s.integer({ minimum: 1, description: 'Target conversation ID to distill into a note (defaults to current conversation context)' })),
  ...VAULT_OPT,
  hint: s.optional(s.string({ description: 'Optional focus hint or vault prefix for conversation distillation' })),
  model: s.optional(s.string({ minLength: 1, description: 'Optional explicit model or tier reference override for conversation distillation' })),
})
export const CAPTURE_CONVERSATION_OUTPUT_SCHEMA = s.extend(VAULT_TARGET_OUT, {
  title: s.string({ description: 'Resolved display title of the captured note' }),
  conversationId: s.integer({ minimum: 1, description: 'Captured conversation ID' }),
})

export const HISTORY_INPUT_SCHEMA = s.object({
  path: NOTE_PATH_PROP,
  ...VAULT_OPT,
  limit: s.optional(s.integer({ minimum: 1, maximum: 200, description: 'Optional maximum number of Git commits to return (defaults to 30)' })),
})
export const HISTORY_ENTRY_SCHEMA = s.object({
  rev: s.string({ description: 'Full Git commit SHA' }),
  shortRev: s.string({ description: 'Abbreviated Git commit SHA' }),
  date: s.string({ description: 'ISO author timestamp of the commit' }),
  timestamp: s.number({ description: 'Commit timestamp in epoch milliseconds' }),
  author: s.string({ description: 'Commit author name' }),
  subject: s.string({ description: 'Commit subject line' }),
  path: s.optional(s.string({ description: 'Vault-relative POSIX path of the note at this commit SHA' })),
})
export const HISTORY_OUTPUT_SCHEMA = s.object({
  gitAvailable: s.boolean({ description: 'Whether the Vault resides inside an accessible Git repository' }),
  canInitGit: s.boolean({ description: 'Whether a new Git repository can safely be initialized in this Vault' }),
  isOwnRepo: s.boolean({ description: 'Whether this Vault directory itself is the root of its own Git repository' }),
  entries: s.array(HISTORY_ENTRY_SCHEMA, { description: 'Reverse-chronological Git commits touching this note' }),
})

export const REVISION_INPUT_SCHEMA = s.object({
  path: NOTE_PATH_PROP,
  rev: s.string({ minLength: 7, maxLength: 40, description: 'Hexadecimal Git commit SHA to read via read-only git show' }),
  ...VAULT_OPT,
})
export const REVISION_OUTPUT_SCHEMA = s.object({
  rev: s.string({ description: 'Resolved Git commit SHA' }),
  path: s.string({ description: 'Vault-relative POSIX path of the note' }),
  content: s.string({ description: 'Full historical Markdown text at the requested revision' }),
})

export const INIT_GIT_INPUT_SCHEMA = s.object({ ...VAULT_OPT })
export const INIT_GIT_OUTPUT_SCHEMA = s.object({
  initialized: s.literal(true, { description: 'Always true when Git initialization succeeds' }),
  repoRoot: s.string({ description: 'Canonical root path of the newly initialized Git repository' }),
})

// Single-Source Inferred Domain Types
export type NotesVaultInfo = Infer<typeof VAULT_INFO_SCHEMA>
export type NotesVaultsResult = Infer<typeof VAULTS_OUTPUT_SCHEMA>
export type AddVaultInput = Infer<typeof ADD_VAULT_INPUT_SCHEMA>
export type UpdateVaultInput = Infer<typeof UPDATE_VAULT_INPUT_SCHEMA>
export type RemoveVaultInput = Infer<typeof REMOVE_VAULT_INPUT_SCHEMA>
export type RemoveVaultResult = Infer<typeof REMOVE_VAULT_OUTPUT_SCHEMA>
export type IndexNotesInput = Infer<typeof INDEX_INPUT_SCHEMA>
export type ReadNoteInput = Infer<typeof READ_INPUT_SCHEMA>
export type GrepNoteInput = Infer<typeof GREP_INPUT_SCHEMA>
export type GrepNoteMatch = Infer<typeof GREP_MATCH_SCHEMA>
export type GrepNoteResult = Infer<typeof GREP_OUTPUT_SCHEMA>
export type NoteTextEdit = Infer<typeof NOTE_TEXT_EDIT_SCHEMA>
export type EditNoteInput = Infer<typeof EDIT_INPUT_SCHEMA>
export type EditNoteResult = Infer<typeof EDIT_OUTPUT_SCHEMA>
export type SaveNoteInput = Infer<typeof SAVE_INPUT_SCHEMA>
export type CompleteNotesInput = Infer<typeof COMPLETE_NOTES_INPUT_SCHEMA>
export type NoteSummary = Infer<typeof NOTE_SUMMARY_SCHEMA>
export interface NoteTreeNode extends Omit<Infer<typeof NOTE_TREE_NODE_SCHEMA>, 'children'> { children?: NoteTreeNode[] }
export type NoteCompletionItem = Infer<typeof COMPLETE_NOTES_OUTPUT_SCHEMA>['items'][number]
export interface NotesIndexResult extends Omit<Infer<typeof INDEX_OUTPUT_SCHEMA>, 'tree'> { tree: NoteTreeNode[] }
export type NoteBacklink = Infer<typeof NOTE_BACKLINK_SCHEMA>
export type NoteReadResult = Infer<typeof READ_OUTPUT_SCHEMA>
export type NoteSaveResult = Infer<typeof SAVE_OUTPUT_SCHEMA>
export type CreateNoteInput = Infer<typeof CREATE_INPUT_SCHEMA>
export type ImportNoteInput = Infer<typeof IMPORT_NOTE_INPUT_SCHEMA>
export type ImportNoteResult = Infer<typeof IMPORT_NOTE_OUTPUT_SCHEMA>
export type RenameNoteInput = Infer<typeof RENAME_INPUT_SCHEMA>
export type NoteRenameResult = Infer<typeof RENAME_OUTPUT_SCHEMA>
export type NoteRetainedAssetReason = Infer<typeof RETAINED_ASSET_REASON_SCHEMA>
export type NoteRetainedAsset = Infer<typeof NOTE_RETAINED_ASSET_SCHEMA>
export type NoteDeleteResult = Infer<typeof DELETE_OUTPUT_SCHEMA>
export type DeleteVaultNoteInput = Infer<typeof DELETE_INPUT_SCHEMA>
export type CreateFolderInput = Infer<typeof CREATE_FOLDER_INPUT_SCHEMA>
export type CreateFolderResult = Infer<typeof CREATE_FOLDER_OUTPUT_SCHEMA>
export type RenameFolderInput = Infer<typeof RENAME_FOLDER_INPUT_SCHEMA>
export type RenameFolderResult = Infer<typeof RENAME_FOLDER_OUTPUT_SCHEMA>
export type DeleteFolderInput = Infer<typeof DELETE_FOLDER_INPUT_SCHEMA>
export type DeleteFolderResult = Infer<typeof DELETE_FOLDER_OUTPUT_SCHEMA>
export type SearchNotesInput = Infer<typeof SEARCH_INPUT_SCHEMA>
export type SearchNoteHit = Infer<typeof SEARCH_NOTE_HIT_SCHEMA>
export type SearchNotesResult = Infer<typeof SEARCH_OUTPUT_SCHEMA>
export type CaptureConversationInput = Infer<typeof CAPTURE_CONVERSATION_INPUT_SCHEMA>
export type CaptureConversationResult = Infer<typeof CAPTURE_CONVERSATION_OUTPUT_SCHEMA>
export type NoteHistoryInput = Infer<typeof HISTORY_INPUT_SCHEMA>
export type NoteHistoryEntryItem = Infer<typeof HISTORY_ENTRY_SCHEMA>
export type NoteHistoryResult = Infer<typeof HISTORY_OUTPUT_SCHEMA>
export type NoteRevisionInput = Infer<typeof REVISION_INPUT_SCHEMA>
export type NoteRevisionResult = Infer<typeof REVISION_OUTPUT_SCHEMA>
export type InitGitInput = Infer<typeof INIT_GIT_INPUT_SCHEMA>
export type InitGitResult = Infer<typeof INIT_GIT_OUTPUT_SCHEMA>
