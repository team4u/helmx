/**
 * Shared backend contracts, constants, and JSON Schemas for `builtin:notes`.
 *
 * Notice: all JSON Schema `description` fields remain plain English (no Chinese)
 * to satisfy `plugin-display-metadata.test.ts` execution-copy invariants.
 */

import { s, SCHEMA_PRIMITIVES, type Infer } from '@helmx/protocol/browser'

export const NOTES_PLUGIN_ID = 'builtin:notes' as const
export const NOTES_PROFILE_ID = 'notes' as const
export const NOTES_SKILL_ID = 'notes' as const
export const NOTES_SCREEN_ID = 'library' as const
export const NOTES_META_DOC = 'meta' as const
export const NOTES_SOURCES_DOC = 'sources' as const
export const NOTES_DEFAULT_VAULT_ID = 'default' as const
export const NOTES_VAULT_ID_RE = /^[a-z0-9][a-z0-9_-]{1,31}$/
export const NOTES_VAULT_LABEL_MAX_LENGTH = 80 as const

export const NOTES_VAULT_SUBDIRS = ['inbox', 'topics', 'projects', 'assets'] as const
export const NOTES_IGNORED_DIR_NAMES: ReadonlySet<string> = new Set([
  'node_modules',
  'dist',
  'build',
  'target',
  'vendor',
  '__pycache__',
  '.next',
  'coverage',
])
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

export interface NotesPluginConfig {
  vaultDir?: string
}

export interface NotesMetaDoc {
  rev: number
}

export interface NotesVaultSource {
  id: string
  label: string
  nodeId: string
  path: string
  autoCommit?: boolean
}

export interface NotesSourcesDoc {
  vaults: NotesVaultSource[]
}

// ---------------------------------------------------------------------------
// JSON Schemas (plain English descriptions only)
// ---------------------------------------------------------------------------

export const NOTE_SUMMARY_SCHEMA = s.object({
  path: s.string({ description: 'POSIX relative path inside the Vault' }),
  title: s.string({ description: 'Resolved note display title' }),
  excerpt: s.string({ description: 'Compact plain-text body preview' }),
  preview: s.optional(s.string({ description: 'Multi-line plain-text preview for note stream cards' })),
  tags: s.array(s.string(), { description: 'Normalized frontmatter tags' }),
  modifiedAt: s.number({ description: 'Last modified timestamp in epoch milliseconds' }),
  size: s.integer({ description: 'File size in UTF-8 bytes' }),
  folder: s.string({ description: 'Parent relative directory path inside the Vault' }),
})

export const NOTE_TREE_NODE_SCHEMA = s.object({
  name: s.string({ description: 'Directory or file basename' }),
  path: s.string({ description: 'POSIX relative path inside the Vault' }),
  kind: s.enum(['dir', 'file'] as const, { description: 'Tree node kind' }),
  count: s.optional(s.integer({ description: 'Total Markdown notes inside this directory subtree' })),
  title: s.optional(s.string({ description: 'Resolved note title for file nodes' })),
  modifiedAt: s.optional(
    s.number({ description: 'Last modified timestamp in epoch milliseconds for file nodes' }),
  ),
  children: s.optional(s.array(s.anyObject(), { description: 'Child nodes for directory entries' })),
})

export const NOTE_TAG_COUNT_SCHEMA = s.object({
  tag: s.string({ description: 'Tag name' }),
  count: s.integer({ description: 'Number of visible notes carrying this tag' }),
})

export const VAULT_ID_PARAM_SCHEMA = s.string({
  minLength: 1,
  description: 'Optional Vault ID (defaults to "default")',
})

export const VAULT_INFO_SCHEMA = s.object({
  id: s.string({ description: 'Unique Vault identifier ("default" or external vault ID)' }),
  label: s.string({ description: 'Display name of the Vault' }),
  nodeId: s.string({
    description: 'Compute node ID hosting this Vault ("local" or registered remote node ID)',
  }),
  path: s.string({ description: 'Absolute root directory path of the Vault on its host node' }),
  isDefault: s.boolean({ description: 'Whether this entry is the built-in primary Vault' }),
  exists: s.boolean({
    description: 'Whether the directory currently exists on its host node when online',
  }),
  online: s.boolean({ description: 'Whether the host compute node for this Vault is currently online' }),
  autoCommit: s.boolean({
    description:
      'Whether debounced .md-only Git auto-commit is enabled for this Vault (always true for default Vault)',
  }),
})

export const VAULTS_INPUT_SCHEMA = SCHEMA_PRIMITIVES.emptyObject

export const VAULTS_OUTPUT_SCHEMA = s.object({
  vaults: s.array(VAULT_INFO_SCHEMA, {
    description: 'Default Vault followed by all registered external local or remote folder vaults',
  }),
})

export const ADD_VAULT_INPUT_SCHEMA = s.object({
  path: s.string({
    minLength: 1,
    description: 'Absolute directory path on the target node to mount as an external Notes Vault',
  }),
  nodeId: s.optional(
    s.string({
      minLength: 1,
      description: 'Optional target compute node ID hosting the directory (defaults to "local")',
    }),
  ),
  id: s.optional(
    s.string({
      minLength: 2,
      maxLength: 32,
      description:
        'Optional custom external Vault ID matching ^[a-z0-9][a-z0-9_-]{1,31}$ (auto-derived from folder basename when omitted)',
    }),
  ),
  label: s.optional(
    s.string({
      minLength: 1,
      maxLength: 80,
      description: 'Optional display name for the external Vault (defaults to folder basename)',
    }),
  ),
  autoCommit: s.optional(
    s.boolean({
      description:
        'Optional toggle to enable debounced .md-only Git auto-commit when the folder is its own Git repository (defaults to false)',
    }),
  ),
})

export const UPDATE_VAULT_INPUT_SCHEMA = s.object({
  id: s.string({ minLength: 1, description: 'External Vault ID to update' }),
  label: s.optional(
    s.string({
      minLength: 1,
      maxLength: 80,
      description:
        'Optional new display name for the external Vault (at least one of label or autoCommit is required)',
    }),
  ),
  autoCommit: s.optional(
    s.boolean({
      description:
        'Optional toggle for debounced .md-only Git auto-commit on this external Vault (at least one of label or autoCommit is required)',
    }),
  ),
})

export const REMOVE_VAULT_INPUT_SCHEMA = s.object({
  id: s.string({
    minLength: 1,
    description: 'External Vault ID to unlink from the Notes Library without deleting disk files',
  }),
})

export const REMOVE_VAULT_OUTPUT_SCHEMA = s.object({
  id: s.string({ description: 'Removed external Vault ID' }),
  removed: s.literal(true, { description: 'Always true on successful unlink' }),
})

export const COMPLETE_NOTES_INPUT_SCHEMA = s.object({
  query: s.optional(
    s.string({
      description: 'Optional filter text matching note title, path, or tags across all available vaults',
    }),
  ),
  conversationId: s.optional(
    s.number({ description: 'Optional calling conversation ID passed by composer completion' }),
  ),
  profileId: s.optional(
    s.string({
      minLength: 1,
      description: 'Optional calling profile ID passed by standby composer completion',
    }),
  ),
  limit: s.optional(
    s.integer({
      minimum: 1,
      maximum: 50,
      description: 'Optional maximum number of completion items to return (defaults to 50)',
    }),
  ),
})

export const COMPLETE_NOTES_OUTPUT_SCHEMA = s.object({
  items: s.array(
    s.object({
      id: s.string({ description: 'Canonical note reference ID (path or vaultId:path)' }),
      label: s.string({ description: 'Note display title' }),
      insertText: s.string({
        description: 'Empty string because selection attaches a structured ContextReference chip',
      }),
      hint: s.string({
        description: 'Relative note path (prefixed with vault label for external vaults)',
      }),
      icon: s.string({ description: 'Display icon name' }),
      reference: s.object({
        provider: s.string({ description: 'Context reference provider plugin ID' }),
        id: s.string({ description: 'Canonical note reference ID' }),
        label: s.string({ description: 'Note display title' }),
        hint: s.optional(s.string({ description: 'Note path hint' })),
        icon: s.optional(s.string({ description: 'Display icon name' })),
        target: s.optional(s.string({ description: 'Deep-link screen target to open the note' })),
      }),
    }),
    { description: 'Matching notes across all available vaults formatted for composer @ completion' },
  ),
})

export const INDEX_INPUT_SCHEMA = s.object({
  vault: s.optional(VAULT_ID_PARAM_SCHEMA),
  folder: s.optional(
    s.string({
      description:
        'Optional Vault-relative POSIX folder prefix to restrict returned notes, tree, and tag counts (e.g. "inbox" or "projects/alpha")',
    }),
  ),
})

export const INDEX_OUTPUT_SCHEMA = s.object({
  vault: s.string({ description: 'Resolved Vault ID ("default" or external vault ID)' }),
  nodeId: s.string({
    description: 'Compute node ID hosting this Vault ("local" or registered remote node ID)',
  }),
  vaultDir: s.string({ description: 'Effective Vault root directory path on its host node' }),
  target: s.string({
    description: 'Declarative deep-link navigation target to open this Vault in the Notes Library',
  }),
  notes: s.array(NOTE_SUMMARY_SCHEMA, {
    description: 'All visible Markdown notes in the Vault ordered by modifiedAt descending',
  }),
  tree: s.array(NOTE_TREE_NODE_SCHEMA, {
    description: 'Directory tree of all visible Vault folders containing Markdown notes',
  }),
  tags: s.array(NOTE_TAG_COUNT_SCHEMA, {
    description: 'Aggregated tag counts across all visible notes ordered by count descending',
  }),
})

export const READ_INPUT_SCHEMA = s.object({
  vault: s.optional(VAULT_ID_PARAM_SCHEMA),
  path: s.string({ minLength: 1, description: 'Vault-relative POSIX path to the Markdown note' }),
  offset: s.optional(
    s.integer({
      minimum: 1,
      description: 'Optional 1-based starting line number in the raw Markdown file (including YAML frontmatter)',
    }),
  ),
  limit: s.optional(
    s.integer({
      minimum: 1,
      description: 'Optional maximum number of lines to return starting from offset (defaults to line 1)',
    }),
  ),
})

export const NOTE_METADATA_FIELD_SCHEMA = s.object({
  key: s.string({ description: 'Frontmatter metadata field key' }),
  value: s.optional(s.string({ description: 'Optional scalar or multiline string value' })),
  items: s.optional(s.array(s.string(), { description: 'Optional string array value for list fields' })),
})

export const NOTE_BACKLINK_SCHEMA = s.object({
  vault: s.string({ description: 'Source Vault ID of the referencing note' }),
  path: s.string({ description: 'Vault-relative POSIX path of the referencing note' }),
  title: s.string({ description: 'Display title of the referencing note' }),
  excerpt: s.optional(s.string({ description: 'Optional plain-text excerpt of the referencing note' })),
})

export const NOTE_SOURCE_CONVERSATION_SCHEMA = s.object({
  conversationId: s.integer({
    minimum: 1,
    description: 'Originating conversation ID parsed from frontmatter source URL',
  }),
  entryId: s.optional(s.integer({ minimum: 1, description: 'Optional originating conversation entry ID' })),
})

export const READ_OUTPUT_SCHEMA = s.object({
  vault: s.string({ description: 'Vault ID containing the note ("default" or external vault ID)' }),
  nodeId: s.string({
    description: 'Compute node ID hosting this Vault ("local" or registered remote node ID)',
  }),
  path: s.string({ description: 'Vault-relative POSIX path' }),
  target: s.string({ description: 'Declarative deep-link navigation target to open this note directly' }),
  title: s.string({ description: 'Resolved note display title' }),
  content: s.string({
    description:
      'Raw Markdown source (verbatim full file when offset and limit are omitted, or 1-based line slice)',
  }),
  totalLines: s.integer({ minimum: 0, description: 'Total number of lines in the full raw Markdown file' }),
  startLine: s.integer({
    minimum: 0,
    description: '1-based starting line number of returned content (0 when empty or out of range)',
  }),
  endLine: s.integer({
    minimum: 0,
    description: '1-based inclusive ending line number of returned content (0 when empty or out of range)',
  }),
  hasMore: s.boolean({ description: 'Whether additional lines remain in the note after endLine' }),
  tags: s.array(s.string(), { description: 'Normalized frontmatter tags' }),
  extraFields: s.optional(
    s.array(NOTE_METADATA_FIELD_SCHEMA, {
      description: 'Optional custom frontmatter metadata fields beyond tags and source',
    }),
  ),
  backlinks: s.optional(
    s.array(NOTE_BACKLINK_SCHEMA, {
      description: 'Notes across mounted Vaults that link to this note via standard Markdown links',
    }),
  ),
  sourceConversation: s.optional(NOTE_SOURCE_CONVERSATION_SCHEMA),
  modifiedAt: s.number({ description: 'Last modified timestamp in epoch milliseconds' }),
  size: s.integer({ description: 'Full file size in UTF-8 bytes' }),
  sha256: s.string({ description: 'SHA-256 content digest of the full file for optimistic CAS saving' }),
})

export const GREP_INPUT_SCHEMA = s.object({
  vault: s.optional(VAULT_ID_PARAM_SCHEMA),
  path: s.string({ minLength: 1, description: 'Vault-relative POSIX path to the Markdown note' }),
  query: s.optional(
    s.string({
      minLength: 1,
      description: 'Literal substring to match inside the note (mutually exclusive with queries)',
    }),
  ),
  queries: s.optional(
    s.array(s.string({ minLength: 1 }), {
      minItems: 1,
      maxItems: NOTES_GREP_MAX_QUERIES,
      description:
        'Literal substrings matched with OR semantics inside the note (1-16 items; mutually exclusive with query)',
    }),
  ),
  ignoreCase: s.optional(
    s.boolean({ description: 'Whether literal matching ignores letter case (defaults to true)' }),
  ),
  contextLines: s.optional(
    s.integer({
      minimum: 0,
      maximum: NOTES_GREP_MAX_CONTEXT_LINES,
      description: 'Number of surrounding lines before and after each match (0-10, defaults to 2)',
    }),
  ),
  maxMatches: s.optional(
    s.integer({
      minimum: 1,
      maximum: NOTES_GREP_MAX_MATCHES,
      description: 'Maximum number of matching lines to return (1-100, defaults to 30)',
    }),
  ),
})

export const GREP_MATCH_SCHEMA = s.object({
  line: s.integer({
    minimum: 1,
    description: '1-based line number in the raw Markdown file (including frontmatter)',
  }),
  text: s.string({ description: 'Redacted matching line text (bounded to 500 characters)' }),
  before: s.optional(
    s.array(s.string(), { description: 'Optional redacted context lines immediately preceding the match' }),
  ),
  after: s.optional(
    s.array(s.string(), { description: 'Optional redacted context lines immediately following the match' }),
  ),
})

export const GREP_OUTPUT_SCHEMA = s.object({
  path: s.string({ description: 'Vault-relative POSIX path of the searched note' }),
  totalLines: s.integer({ minimum: 0, description: 'Total number of lines in the raw Markdown file' }),
  matches: s.array(GREP_MATCH_SCHEMA, {
    description: 'Matching lines in document order with exact 1-based line numbers',
  }),
  truncated: s.boolean({
    description: 'Whether additional matching lines were omitted due to maxMatches or the 32 KiB output budget',
  }),
})

const NOTE_TEXT_EDIT_SCHEMA = s.object({
  oldText: s.string({ minLength: 1, description: 'Exact unique text to replace' }),
  newText: s.string({ description: 'Replacement text (must differ from oldText)' }),
})

export const EDIT_INPUT_SCHEMA = s.object({
  vault: s.optional(VAULT_ID_PARAM_SCHEMA),
  path: s.string({ minLength: 1, description: 'Vault-relative POSIX path to the Markdown note' }),
  oldText: s.optional(
    s.string({
      minLength: 1,
      description:
        'Exact unique text to replace in single-edit mode (requires newText; mutually exclusive with edits and append)',
    }),
  ),
  newText: s.optional(
    s.string({
      description: 'Replacement text in single-edit mode (requires oldText; must differ from oldText)',
    }),
  ),
  edits: s.optional(
    s.array(NOTE_TEXT_EDIT_SCHEMA, {
      minItems: 1,
      maxItems: NOTES_EDIT_MAX_BATCH_EDITS,
      description:
        'Atomic list of non-overlapping exact unique text replacements applied against the current note snapshot (1-50 items; mutually exclusive with oldText/newText and append)',
    }),
  ),
  append: s.optional(
    s.string({
      minLength: 1,
      description:
        'Markdown text to append at the end of the note body before any trailing raw record block (mutually exclusive with oldText/newText and edits)',
    }),
  ),
  expectedSha256: s.optional(
    s.string({
      minLength: 1,
      description: 'Optional SHA-256 digest of the previous file content for optimistic CAS conflict checks',
    }),
  ),
})

export const EDIT_OUTPUT_SCHEMA = s.object({
  vault: s.string({ description: 'Vault ID containing the edited note' }),
  nodeId: s.string({ description: 'Compute node ID hosting this Vault' }),
  path: s.string({ description: 'Edited Vault-relative POSIX path' }),
  target: s.string({
    description: 'Declarative deep-link navigation target to open the edited note directly',
  }),
  sha256: s.string({ description: 'Updated SHA-256 content digest' }),
  modifiedAt: s.number({ description: 'Updated modified timestamp in epoch milliseconds' }),
  size: s.integer({ description: 'Updated file size in UTF-8 bytes' }),
  totalLines: s.integer({ minimum: 0, description: 'Total number of lines in the updated note file' }),
  appliedEdits: s.integer({
    minimum: 1,
    description: 'Number of applied replacements or append operations',
  }),
})

export const SAVE_INPUT_SCHEMA = s.object({
  vault: s.optional(VAULT_ID_PARAM_SCHEMA),
  path: s.string({ minLength: 1, description: 'Vault-relative POSIX path to save' }),
  content: s.string({ description: 'Full Markdown document text to persist' }),
  expectedSha256: s.optional(
    s.string({
      minLength: 1,
      description: 'Optional SHA-256 digest of the previous file content for optimistic CAS conflict checks',
    }),
  ),
})

export const SAVE_OUTPUT_SCHEMA = s.object({
  vault: s.string({ description: 'Vault ID containing the saved note' }),
  nodeId: s.string({ description: 'Compute node ID hosting this Vault' }),
  path: s.string({ description: 'Saved Vault-relative POSIX path' }),
  target: s.string({
    description: 'Declarative deep-link navigation target to open the saved note directly',
  }),
  content: s.string({
    description: 'Full Markdown content actually persisted after secret redaction',
  }),
  sha256: s.string({ description: 'Updated SHA-256 content digest' }),
  modifiedAt: s.number({ description: 'Updated modified timestamp in epoch milliseconds' }),
  size: s.integer({ description: 'Saved file size in UTF-8 bytes' }),
})

export const CREATE_INPUT_SCHEMA = s.object({
  vault: s.optional(VAULT_ID_PARAM_SCHEMA),
  folder: s.optional(
    s.string({
      description:
        'Optional Vault-relative POSIX folder path (defaults to inbox/YYYY-MM in default vault, or vault root in external vaults)',
    }),
  ),
  title: s.optional(s.string({ description: 'Optional initial note filename title (without .md extension)' })),
  content: s.optional(
    s.string({ description: 'Optional initial Markdown body content (zero YAML frontmatter unless tags are provided)' }),
  ),
  tags: s.optional(s.array(s.string(), { description: 'Optional initial frontmatter tags' })),
})

export const IMPORT_NOTE_INPUT_SCHEMA = s.object({
  sourcePath: s.optional(
    s.string({
      minLength: 1,
      description:
        'Source Markdown or UTF-8 text file path on the target node (relative paths resolve against the calling conversation cwd; mutually exclusive with artifactId)',
    }),
  ),
  nodeId: s.optional(
    s.string({
      minLength: 1,
      description:
        'Optional compute node ID hosting sourcePath (defaults to the calling conversation nodeId, or "local" outside a conversation)',
    }),
  ),
  artifactId: s.optional(
    s.string({
      minLength: 1,
      description: 'Conversation artifact ID to import directly as a Markdown note (mutually exclusive with sourcePath)',
    }),
  ),
  conversationId: s.optional(
    s.integer({
      minimum: 1,
      description:
        'Optional conversation ID used to authorize artifactId reads, resolve relative sourcePath, and record frontmatter source provenance (defaults to current conversation context)',
    }),
  ),
  vault: s.optional(VAULT_ID_PARAM_SCHEMA),
  folder: s.optional(
    s.string({
      description:
        'Optional Vault-relative POSIX folder path (defaults to inbox/YYYY-MM in default vault, or vault root in external vaults)',
    }),
  ),
  title: s.optional(
    s.string({
      minLength: 1,
      description: 'Optional note filename title without .md extension (defaults to the source filename stem)',
    }),
  ),
  tags: s.optional(
    s.array(s.string(), {
      description: 'Optional frontmatter tags to add or merge with any existing frontmatter tags',
    }),
  ),
})

export const IMPORT_NOTE_OUTPUT_SCHEMA = s.object({
  vault: s.string({ description: 'Target Vault ID where the imported note was saved' }),
  nodeId: s.string({ description: 'Compute node ID hosting the target Vault' }),
  path: s.string({ description: 'Vault-relative POSIX path of the newly imported note' }),
  title: s.string({ description: 'Resolved display title derived from the imported filename' }),
  target: s.string({
    description: 'Declarative deep-link navigation target to open the imported note directly',
  }),
  tags: s.array(s.string(), { description: 'Normalized frontmatter tags present on the imported note' }),
  sourceKind: s.enum(['artifact', 'file'] as const, {
    description: 'Origin kind of the imported note ("artifact" or "file")',
  }),
  sourceConversation: s.optional(NOTE_SOURCE_CONVERSATION_SCHEMA),
  sha256: s.string({ description: 'SHA-256 digest of the persisted note content' }),
  modifiedAt: s.number({ description: 'File modified timestamp in epoch milliseconds' }),
  size: s.integer({ description: 'Persisted file size in UTF-8 bytes' }),
  totalLines: s.integer({ minimum: 0, description: 'Total number of lines in the persisted note' }),
})

export const RENAME_INPUT_SCHEMA = s.object({
  vault: s.optional(VAULT_ID_PARAM_SCHEMA),
  path: s.string({ minLength: 1, description: 'Current Vault-relative POSIX path of the note to rename or move' }),
  title: s.optional(
    s.string({
      minLength: 1,
      description: 'New note title (filename without .md) within the same folder',
    }),
  ),
  newPath: s.optional(
    s.string({
      minLength: 1,
      description: 'Explicit destination Vault-relative POSIX .md path (overrides title when provided)',
    }),
  ),
})

export const RENAME_OUTPUT_SCHEMA = s.object({
  vault: s.string({ description: 'Vault ID containing the renamed note' }),
  nodeId: s.string({ description: 'Compute node ID hosting this Vault' }),
  oldPath: s.string({ description: 'Previous Vault-relative POSIX path before rename' }),
  path: s.string({ description: 'New Vault-relative POSIX path after rename' }),
  title: s.string({ description: 'New note display title derived from the renamed filename' }),
  target: s.string({
    description: 'Declarative deep-link navigation target to open the renamed note directly',
  }),
  modifiedAt: s.number({ description: 'File modified timestamp in epoch milliseconds' }),
  size: s.integer({ description: 'File size in UTF-8 bytes' }),
  updatedLinks: s.array(s.string(), {
    description: 'Other same-vault note paths whose relative Markdown links were automatically updated',
  }),
})

const RETAINED_ASSET_REASON_SCHEMA = s.enum(
  [
    'referenced_by_other_notes',
    'reference_scan_incomplete',
    'excluded',
    'not_found',
    'delete_failed',
  ] as const,
  { description: 'Reason why the asset was kept on disk when deleting the note' },
)

export const NOTE_RETAINED_ASSET_SCHEMA = s.object({
  path: s.string({ description: 'Retained Vault-relative POSIX asset path under assets/' }),
  reason: RETAINED_ASSET_REASON_SCHEMA,
  referencedBy: s.optional(
    s.array(s.string(), { description: 'Other note paths that still reference this retained asset' }),
  ),
})

export const DELETE_INPUT_SCHEMA = s.object({
  vault: s.optional(VAULT_ID_PARAM_SCHEMA),
  path: s.string({ minLength: 1, description: 'Vault-relative POSIX path to delete' }),
  deleteOrphanAssets: s.optional(
    s.boolean({
      description: 'When true, also delete attachments referenced by this note that are unused elsewhere',
    }),
  ),
  excludeAssets: s.optional(
    s.array(s.string({ minLength: 1 }), {
      description: 'Optional asset paths under assets/ to retain even if no saved note references them',
    }),
  ),
})

export const DELETE_OUTPUT_SCHEMA = s.object({
  path: s.string({ description: 'Deleted Vault-relative POSIX path' }),
  deleted: s.literal(true, { description: 'Always true on successful deletion' }),
  deletedAssets: s.array(s.string(), {
    description: 'Orphan asset paths under assets/ removed alongside the note',
  }),
  retainedAssets: s.array(NOTE_RETAINED_ASSET_SCHEMA, {
    description: 'Referenced assets kept on disk alongside the retention reason',
  }),
})

export const CREATE_FOLDER_INPUT_SCHEMA = s.object({
  vault: s.optional(VAULT_ID_PARAM_SCHEMA),
  path: s.string({
    minLength: 1,
    description: 'Vault-relative POSIX folder path to create (e.g. "projects/alpha")',
  }),
})

export const CREATE_FOLDER_OUTPUT_SCHEMA = s.object({
  vault: s.string({ description: 'Vault ID containing the created folder' }),
  nodeId: s.string({ description: 'Compute node ID hosting this Vault' }),
  path: s.string({ description: 'Normalized Vault-relative POSIX folder path' }),
  created: s.literal(true, { description: 'Always true when the folder is created' }),
})

export const RENAME_FOLDER_INPUT_SCHEMA = s.object({
  vault: s.optional(VAULT_ID_PARAM_SCHEMA),
  path: s.string({
    minLength: 1,
    description: 'Current Vault-relative POSIX folder path to rename or move',
  }),
  newPath: s.string({
    minLength: 1,
    description: 'Destination Vault-relative POSIX folder path',
  }),
})

export const RENAMED_NOTE_PATH_PAIR_SCHEMA = s.object({
  oldPath: s.string({ description: 'Previous Vault-relative POSIX note path' }),
  path: s.string({ description: 'New Vault-relative POSIX note path after folder rename' }),
})

export const RENAME_FOLDER_OUTPUT_SCHEMA = s.object({
  vault: s.string({ description: 'Vault ID containing the renamed folder' }),
  nodeId: s.string({ description: 'Compute node ID hosting this Vault' }),
  oldPath: s.string({ description: 'Previous Vault-relative POSIX folder path' }),
  path: s.string({ description: 'New Vault-relative POSIX folder path' }),
  movedNotes: s.array(RENAMED_NOTE_PATH_PAIR_SCHEMA, {
    description: 'All Markdown notes moved alongside the folder',
  }),
  updatedLinks: s.array(s.string(), {
    description: 'Same-vault note paths whose relative Markdown or asset links were automatically updated',
  }),
})

export const DELETE_FOLDER_INPUT_SCHEMA = s.object({
  vault: s.optional(VAULT_ID_PARAM_SCHEMA),
  path: s.string({
    minLength: 1,
    description: 'Vault-relative POSIX folder path to delete',
  }),
  recursive: s.optional(
    s.boolean({
      description: 'When true, recursively delete a non-empty folder and all entries inside; defaults to false (409 folder_not_empty when non-empty)',
    }),
  ),
  deleteOrphanAssets: s.optional(
    s.boolean({
      description: 'When true alongside recursive deletion, also delete attachments under assets/ referenced exclusively by deleted notes',
    }),
  ),
})

export const DELETE_FOLDER_OUTPUT_SCHEMA = s.object({
  vault: s.string({ description: 'Vault ID containing the deleted folder' }),
  nodeId: s.string({ description: 'Compute node ID hosting this Vault' }),
  path: s.string({ description: 'Deleted Vault-relative POSIX folder path' }),
  deleted: s.literal(true, { description: 'Always true on successful deletion' }),
  deletedNotes: s.array(s.string(), {
    description: 'Markdown note paths deleted inside this folder',
  }),
  deletedOtherFiles: s.integer({
    minimum: 0,
    description: 'Number of non-Markdown files removed inside this folder',
  }),
  deletedAssets: s.array(s.string(), {
    description: 'Orphan asset paths under assets/ removed alongside deleted notes',
  }),
  retainedAssets: s.array(NOTE_RETAINED_ASSET_SCHEMA, {
    description: 'Referenced assets kept on disk alongside the retention reason',
  }),
})

export const SEARCH_INPUT_SCHEMA = s.object({
  query: s.string({ description: 'Search query text matching note title, tags, path, or body content' }),
  vault: s.optional(VAULT_ID_PARAM_SCHEMA),
  tag: s.optional(s.string({ minLength: 1, description: 'Optional tag filter applied to indexed notes' })),
  folder: s.optional(
    s.string({
      description: 'Optional Vault-relative POSIX folder prefix filter (e.g. "inbox" or "projects/alpha")',
    }),
  ),
  sourceConversationId: s.optional(
    s.integer({
      minimum: 1,
      description: 'Optional originating conversation ID filter matching captured notes frontmatter source',
    }),
  ),
  limit: s.optional(
    s.integer({
      minimum: 1,
      maximum: 100,
      description: 'Optional maximum number of search hits to return (defaults to 20)',
    }),
  ),
  offset: s.optional(
    s.integer({
      minimum: 0,
      maximum: 10_000,
      description: 'Optional number of ranked hits to skip for pagination (defaults to 0)',
    }),
  ),
})

export const SEARCH_NOTE_HIT_SCHEMA = s.object({
  vault: s.string({ description: 'Vault ID containing the matching note' }),
  nodeId: s.string({ description: 'Compute node ID hosting the Vault' }),
  path: s.string({ description: 'Vault-relative POSIX path of the matching note' }),
  target: s.string({
    description: 'Declarative deep-link navigation target to open the matching note directly',
  }),
  title: s.string({ description: 'Resolved display title of the matching note' }),
  tags: s.array(s.string(), { description: 'Normalized frontmatter tags' }),
  excerpt: s.string({ description: 'Plain-text note excerpt' }),
  snippet: s.string({ description: 'Plain-text snippet centered around the first matching term' }),
  modifiedAt: s.number({ description: 'Last modified timestamp in epoch milliseconds' }),
  score: s.number({ description: 'Deterministic relevance ranking score' }),
  sourceConversationId: s.optional(
    s.integer({
      minimum: 1,
      description: 'Optional originating conversation ID parsed from frontmatter source URL',
    }),
  ),
})

export const SEARCH_OUTPUT_SCHEMA = s.object({
  hits: s.array(SEARCH_NOTE_HIT_SCHEMA, {
    description: 'Ranked full-text search hits across mounted Notes Vaults',
  }),
  hasMore: s.boolean({
    description: 'Whether additional matching notes exist beyond offset + hits.length',
  }),
})

export const CAPTURE_CONVERSATION_INPUT_SCHEMA = s.object({
  conversationId: s.optional(
    s.integer({
      minimum: 1,
      description: 'Target conversation ID to distill into a note (defaults to current conversation context)',
    }),
  ),
  vault: s.optional(VAULT_ID_PARAM_SCHEMA),
  hint: s.optional(
    s.string({ description: 'Optional focus hint or vault prefix for conversation distillation' }),
  ),
  model: s.optional(
    s.string({
      minLength: 1,
      description: 'Optional explicit model or tier reference override for conversation distillation',
    }),
  ),
})

export const CAPTURE_CONVERSATION_OUTPUT_SCHEMA = s.object({
  vault: s.string({ description: 'Target Vault ID where the captured note was saved' }),
  nodeId: s.string({ description: 'Compute node ID hosting the target Vault' }),
  path: s.string({ description: 'Vault-relative POSIX path of the newly created note' }),
  title: s.string({ description: 'Resolved display title of the captured note' }),
  target: s.string({ description: 'Deep-link screen target to open the captured note' }),
  conversationId: s.integer({ minimum: 1, description: 'Source conversation ID recorded in frontmatter' }),
})

export const HISTORY_INPUT_SCHEMA = s.object({
  path: s.string({ minLength: 1, description: 'Vault-relative POSIX path to the Markdown note' }),
  vault: s.optional(VAULT_ID_PARAM_SCHEMA),
  limit: s.optional(
    s.integer({
      minimum: 1,
      maximum: 200,
      description: 'Optional maximum number of Git commits to return (defaults to 30)',
    }),
  ),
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
  canInitGit: s.boolean({
    description: 'Whether a new Git repository can safely be initialized in this Vault',
  }),
  autoCommit: s.boolean({
    description: 'Whether debounced .md-only Git auto-commit is enabled for this Vault',
  }),
  isOwnRepo: s.boolean({
    description: 'Whether this Vault directory itself is the root of its own Git repository',
  }),
  entries: s.array(HISTORY_ENTRY_SCHEMA, {
    description: 'Reverse-chronological Git commits touching this note',
  }),
})

export const REVISION_INPUT_SCHEMA = s.object({
  path: s.string({ minLength: 1, description: 'Vault-relative POSIX path to the Markdown note' }),
  rev: s.string({
    minLength: 7,
    maxLength: 40,
    description: 'Hexadecimal Git commit SHA to read via read-only git show',
  }),
  vault: s.optional(VAULT_ID_PARAM_SCHEMA),
})

export const REVISION_OUTPUT_SCHEMA = s.object({
  rev: s.string({ description: 'Resolved Git commit SHA' }),
  path: s.string({ description: 'Vault-relative POSIX path of the note' }),
  content: s.string({ description: 'Full historical Markdown text at the requested revision' }),
})

export const INIT_GIT_INPUT_SCHEMA = s.object({
  vault: s.optional(VAULT_ID_PARAM_SCHEMA),
})

export const INIT_GIT_OUTPUT_SCHEMA = s.object({
  initialized: s.literal(true, { description: 'Always true when Git initialization succeeds' }),
  repoRoot: s.string({ description: 'Canonical root path of the newly initialized Git repository' }),
})

const REWRITE_SELECTION_PRESET_SCHEMA = s.enum(['concise', 'polish', 'bullets'] as const, {
  description: 'Optional built-in rewrite preset identifier',
})

export const REWRITE_SELECTION_INPUT_SCHEMA = s.object({
  text: s.string({
    minLength: 1,
    description: 'Selected Markdown passage to rewrite without mutating disk files',
  }),
  instruction: s.optional(s.string({ description: 'Custom rewrite instruction text' })),
  preset: s.optional(REWRITE_SELECTION_PRESET_SCHEMA),
  notePath: s.optional(s.string({ description: 'Optional note path providing brief context for the rewrite' })),
  vault: s.optional(VAULT_ID_PARAM_SCHEMA),
  conversationId: s.optional(
    s.integer({
      minimum: 1,
      description: 'Optional conversation ID whose effective model should be used for rewriting',
    }),
  ),
  model: s.optional(
    s.string({ minLength: 1, description: 'Optional explicit model or tier reference override' }),
  ),
})

export const REWRITE_SELECTION_OUTPUT_SCHEMA = s.object({
  proposedText: s.string({
    description: 'AI-proposed replacement Markdown text for user review before acceptance',
  }),
  model: s.optional(s.string({ description: 'Optional effective model identifier used for the rewrite' })),
})

// ---------------------------------------------------------------------------
// Single-Source Inferred Domain Types
// ---------------------------------------------------------------------------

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

export interface NoteTreeNode {
  name: string
  path: string
  kind: 'dir' | 'file'
  count?: number
  title?: string
  modifiedAt?: number
  children?: NoteTreeNode[]
}

export type NoteTagCount = Infer<typeof NOTE_TAG_COUNT_SCHEMA>

export interface NotesIndexResult extends Omit<Infer<typeof INDEX_OUTPUT_SCHEMA>, 'tree'> {
  tree: NoteTreeNode[]
}

export type NoteMetadataField = Infer<typeof NOTE_METADATA_FIELD_SCHEMA>
export type NoteBacklink = Infer<typeof NOTE_BACKLINK_SCHEMA>
export type NoteSourceConversation = Infer<typeof NOTE_SOURCE_CONVERSATION_SCHEMA>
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
export type RewriteSelectionPreset = Infer<typeof REWRITE_SELECTION_PRESET_SCHEMA>
export type RewriteSelectionInput = Infer<typeof REWRITE_SELECTION_INPUT_SCHEMA>
export type RewriteSelectionResult = Infer<typeof REWRITE_SELECTION_OUTPUT_SCHEMA>
