/**
 * Shared backend contracts, constants, and JSON Schemas for `builtin:notes`.
 *
 * Notice: all JSON Schema `description` fields remain plain English (no Chinese)
 * to satisfy `plugin-display-metadata.test.ts` execution-copy invariants.
 */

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

export interface NotesVaultInfo {
  id: string
  label: string
  nodeId: string
  path: string
  isDefault: boolean
  exists: boolean
  online: boolean
  autoCommit: boolean
}

export interface NotesVaultsResult {
  vaults: NotesVaultInfo[]
}

export interface AddVaultInput {
  path: string
  nodeId?: string
  id?: string
  label?: string
  autoCommit?: boolean
}

export interface UpdateVaultInput {
  id: string
  label?: string
  autoCommit?: boolean
}

export interface RemoveVaultInput {
  id: string
}

export interface RemoveVaultResult {
  id: string
  removed: true
}

export interface IndexNotesInput {
  vault?: string
}

export interface ReadNoteInput {
  path: string
  vault?: string
  offset?: number
  limit?: number
}

export interface GrepNoteInput {
  path: string
  vault?: string
  query?: string
  queries?: string[]
  ignoreCase?: boolean
  contextLines?: number
  maxMatches?: number
}

export interface GrepNoteMatch {
  line: number
  text: string
  before?: string[]
  after?: string[]
}

export interface GrepNoteResult {
  path: string
  totalLines: number
  matches: GrepNoteMatch[]
  truncated: boolean
}

export interface NoteTextEdit {
  oldText: string
  newText: string
}

export interface EditNoteInput {
  path: string
  vault?: string
  oldText?: string
  newText?: string
  edits?: NoteTextEdit[]
  append?: string
  expectedSha256?: string
}

export interface EditNoteResult {
  vault: string
  nodeId: string
  path: string
  target: string
  sha256: string
  modifiedAt: number
  size: number
  totalLines: number
  appliedEdits: number
}

export interface SaveNoteInput {
  path: string
  content: string
  expectedSha256?: string
  vault?: string
}

export interface CompleteNotesInput {
  query?: string
  conversationId?: number
  profileId?: string
  limit?: number
}

export interface NoteSummary {
  path: string
  title: string
  excerpt: string
  tags: string[]
  capturedAt?: string
  modifiedAt: number
  size: number
  folder: string
}

export interface NoteTreeNode {
  name: string
  path: string
  kind: 'dir' | 'file'
  count?: number
  title?: string
  modifiedAt?: number
  children?: NoteTreeNode[]
}

export interface NoteTagCount {
  tag: string
  count: number
}

export interface NotesIndexResult {
  vault: string
  nodeId: string
  vaultDir: string
  target: string
  notes: NoteSummary[]
  tree: NoteTreeNode[]
  tags: NoteTagCount[]
}

export interface NoteMetadataField {
  key: string
  value?: string
  items?: string[]
}

export interface NoteBacklink {
  vault: string
  path: string
  title: string
  excerpt?: string
}

export interface NoteSourceConversation {
  conversationId: number
  entryId?: number
}

export interface NoteReadResult {
  vault: string
  nodeId: string
  path: string
  target: string
  title: string
  content: string
  totalLines: number
  startLine: number
  endLine: number
  hasMore: boolean
  tags: string[]
  capturedAt?: string
  extraFields?: NoteMetadataField[]
  backlinks?: NoteBacklink[]
  sourceConversation?: NoteSourceConversation
  modifiedAt: number
  size: number
  sha256: string
}

export interface NoteSaveResult {
  vault: string
  nodeId: string
  path: string
  target: string
  /** Server-side normalized (title-source contract) and redacted content actually written to disk. */
  content: string
  sha256: string
  modifiedAt: number
  size: number
}

export interface CreateNoteInput {
  vault?: string
  folder?: string
  title?: string
  content?: string
  tags?: string[]
}

export type NoteRetainedAssetReason =
  | 'referenced_by_other_notes'
  | 'reference_scan_incomplete'
  | 'excluded'
  | 'not_found'
  | 'delete_failed'

export interface NoteRetainedAsset {
  path: string
  reason: NoteRetainedAssetReason
  referencedBy?: string[]
}

export interface NoteDeleteResult {
  path: string
  deleted: true
  deletedAssets: string[]
  retainedAssets: NoteRetainedAsset[]
}

export interface DeleteVaultNoteInput {
  vault?: string
  path: string
  deleteOrphanAssets?: boolean
  excludeAssets?: string[]
}

export interface SearchNotesInput {
  query: string
  vault?: string
  tag?: string
  limit?: number
}

export interface SearchNoteHit {
  vault: string
  nodeId: string
  path: string
  target: string
  title: string
  tags: string[]
  excerpt: string
  snippet: string
  modifiedAt: number
  score: number
  sourceConversationId?: number
}

export interface SearchNotesResult {
  hits: SearchNoteHit[]
}

export interface CaptureConversationInput {
  conversationId?: number
  vault?: string
  hint?: string
  model?: string
}

export interface CaptureConversationResult {
  vault: string
  nodeId: string
  path: string
  title: string
  target: string
  conversationId: number
}

export interface NoteHistoryInput {
  path: string
  vault?: string
  limit?: number
}

export interface NoteHistoryEntryItem {
  rev: string
  shortRev: string
  date: string
  timestamp: number
  author: string
  subject: string
}

export interface NoteHistoryResult {
  gitAvailable: boolean
  canInitGit: boolean
  autoCommit: boolean
  isOwnRepo: boolean
  entries: NoteHistoryEntryItem[]
}

export interface NoteRevisionInput {
  path: string
  rev: string
  vault?: string
}

export interface NoteRevisionResult {
  rev: string
  path: string
  content: string
}

export interface InitGitInput {
  vault?: string
}

export interface InitGitResult {
  initialized: true
  repoRoot: string
}

export type RewriteSelectionPreset = 'concise' | 'polish' | 'bullets'

export interface RewriteSelectionInput {
  text: string
  instruction?: string
  preset?: RewriteSelectionPreset
  notePath?: string
  vault?: string
  conversationId?: number
  model?: string
}

export interface RewriteSelectionResult {
  proposedText: string
  model?: string
}

export const NOTE_SUMMARY_SCHEMA = {
  type: 'object',
  required: ['path', 'title', 'excerpt', 'tags', 'modifiedAt', 'size', 'folder'],
  additionalProperties: false,
  properties: {
    path: { type: 'string', description: 'POSIX relative path inside the Vault' },
    title: { type: 'string', description: 'Resolved note display title' },
    excerpt: { type: 'string', description: 'Compact plain-text body preview' },
    tags: { type: 'array', items: { type: 'string' }, description: 'Normalized frontmatter tags' },
    capturedAt: { type: 'string', description: 'Optional ISO capture timestamp from frontmatter' },
    modifiedAt: { type: 'number', description: 'Last modified timestamp in epoch milliseconds' },
    size: { type: 'integer', description: 'File size in UTF-8 bytes' },
    folder: { type: 'string', description: 'Parent relative directory path inside the Vault' },
  },
} as const

export const NOTE_TREE_NODE_SCHEMA = {
  type: 'object',
  required: ['name', 'path', 'kind'],
  additionalProperties: false,
  properties: {
    name: { type: 'string', description: 'Directory or file basename' },
    path: { type: 'string', description: 'POSIX relative path inside the Vault' },
    kind: { type: 'string', enum: ['dir', 'file'], description: 'Tree node kind' },
    count: { type: 'integer', description: 'Total Markdown notes inside this directory subtree' },
    title: { type: 'string', description: 'Resolved note title for file nodes' },
    modifiedAt: { type: 'number', description: 'Last modified timestamp in epoch milliseconds for file nodes' },
    children: {
      type: 'array',
      items: { type: 'object' },
      description: 'Child nodes for directory entries',
    },
  },
} as const

export const NOTE_TAG_COUNT_SCHEMA = {
  type: 'object',
  required: ['tag', 'count'],
  additionalProperties: false,
  properties: {
    tag: { type: 'string', description: 'Tag name' },
    count: { type: 'integer', description: 'Number of visible notes carrying this tag' },
  },
} as const

export const VAULT_ID_PARAM_SCHEMA = {
  type: 'string',
  minLength: 1,
  description: 'Optional Vault ID (defaults to "default")',
} as const

export const VAULT_INFO_SCHEMA = {
  type: 'object',
  required: ['id', 'label', 'nodeId', 'path', 'isDefault', 'exists', 'online', 'autoCommit'],
  additionalProperties: false,
  properties: {
    id: { type: 'string', description: 'Unique Vault identifier ("default" or external vault ID)' },
    label: { type: 'string', description: 'Display name of the Vault' },
    nodeId: { type: 'string', description: 'Compute node ID hosting this Vault ("local" or registered remote node ID)' },
    path: { type: 'string', description: 'Absolute root directory path of the Vault on its host node' },
    isDefault: { type: 'boolean', description: 'Whether this entry is the built-in primary Vault' },
    exists: { type: 'boolean', description: 'Whether the directory currently exists on its host node when online' },
    online: { type: 'boolean', description: 'Whether the host compute node for this Vault is currently online' },
    autoCommit: {
      type: 'boolean',
      description: 'Whether debounced .md-only Git auto-commit is enabled for this Vault (always true for default Vault)',
    },
  },
} as const

export const VAULTS_INPUT_SCHEMA = {
  type: 'object',
  properties: {},
  additionalProperties: false,
} as const

export const VAULTS_OUTPUT_SCHEMA = {
  type: 'object',
  required: ['vaults'],
  additionalProperties: false,
  properties: {
    vaults: {
      type: 'array',
      items: VAULT_INFO_SCHEMA,
      description: 'Default Vault followed by all registered external local or remote folder vaults',
    },
  },
} as const

export const ADD_VAULT_INPUT_SCHEMA = {
  type: 'object',
  required: ['path'],
  additionalProperties: false,
  properties: {
    path: {
      type: 'string',
      minLength: 1,
      description: 'Absolute directory path on the target node to mount as an external Notes Vault',
    },
    nodeId: {
      type: 'string',
      minLength: 1,
      description: 'Optional target compute node ID hosting the directory (defaults to "local")',
    },
    id: {
      type: 'string',
      minLength: 2,
      maxLength: 32,
      description: 'Optional custom external Vault ID matching ^[a-z0-9][a-z0-9_-]{1,31}$ (auto-derived from folder basename when omitted)',
    },
    label: {
      type: 'string',
      minLength: 1,
      maxLength: 80,
      description: 'Optional display name for the external Vault (defaults to folder basename)',
    },
    autoCommit: {
      type: 'boolean',
      description: 'Optional toggle to enable debounced .md-only Git auto-commit when the folder is its own Git repository (defaults to false)',
    },
  },
} as const

export const UPDATE_VAULT_INPUT_SCHEMA = {
  type: 'object',
  required: ['id'],
  additionalProperties: false,
  properties: {
    id: {
      type: 'string',
      minLength: 1,
      description: 'External Vault ID to update',
    },
    label: {
      type: 'string',
      minLength: 1,
      maxLength: 80,
      description: 'Optional new display name for the external Vault (at least one of label or autoCommit is required)',
    },
    autoCommit: {
      type: 'boolean',
      description: 'Optional toggle for debounced .md-only Git auto-commit on this external Vault (at least one of label or autoCommit is required)',
    },
  },
} as const

export const REMOVE_VAULT_INPUT_SCHEMA = {
  type: 'object',
  required: ['id'],
  additionalProperties: false,
  properties: {
    id: {
      type: 'string',
      minLength: 1,
      description: 'External Vault ID to unlink from the Notes Library without deleting disk files',
    },
  },
} as const

export const REMOVE_VAULT_OUTPUT_SCHEMA = {
  type: 'object',
  required: ['id', 'removed'],
  additionalProperties: false,
  properties: {
    id: { type: 'string', description: 'Removed external Vault ID' },
    removed: { type: 'boolean', description: 'Always true on successful unlink' },
  },
} as const

export const COMPLETE_NOTES_INPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    query: {
      type: 'string',
      description: 'Optional filter text matching note title, path, or tags across all available vaults',
    },
    conversationId: {
      type: 'number',
      description: 'Optional calling conversation ID passed by composer completion',
    },
    profileId: {
      type: 'string',
      minLength: 1,
      description: 'Optional calling profile ID passed by standby composer completion',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 50,
      description: 'Optional maximum number of completion items to return (defaults to 50)',
    },
  },
} as const

export const COMPLETE_NOTES_OUTPUT_SCHEMA = {
  type: 'object',
  required: ['items'],
  additionalProperties: false,
  properties: {
    items: {
      type: 'array',
      description: 'Matching notes across all available vaults formatted for composer @ completion',
      items: {
        type: 'object',
        required: ['id', 'label', 'insertText', 'hint', 'icon', 'reference'],
        additionalProperties: false,
        properties: {
          id: { type: 'string', description: 'Canonical note reference ID (path or vaultId:path)' },
          label: { type: 'string', description: 'Note display title' },
          insertText: { type: 'string', description: 'Empty string because selection attaches a structured ContextReference chip' },
          hint: { type: 'string', description: 'Relative note path (prefixed with vault label for external vaults)' },
          icon: { type: 'string', description: 'Display icon name' },
          reference: {
            type: 'object',
            required: ['provider', 'id', 'label'],
            additionalProperties: false,
            properties: {
              provider: { type: 'string', description: 'Context reference provider plugin ID' },
              id: { type: 'string', description: 'Canonical note reference ID' },
              label: { type: 'string', description: 'Note display title' },
              hint: { type: 'string', description: 'Note path hint' },
              icon: { type: 'string', description: 'Display icon name' },
              target: { type: 'string', description: 'Deep-link screen target to open the note' },
            },
          },
        },
      },
    },
  },
} as const

export const INDEX_INPUT_SCHEMA = {
  type: 'object',
  properties: {
    vault: VAULT_ID_PARAM_SCHEMA,
  },
  additionalProperties: false,
} as const

export const INDEX_OUTPUT_SCHEMA = {
  type: 'object',
  required: ['vault', 'nodeId', 'vaultDir', 'target', 'notes', 'tree', 'tags'],
  additionalProperties: false,
  properties: {
    vault: { type: 'string', description: 'Resolved Vault ID ("default" or external vault ID)' },
    nodeId: { type: 'string', description: 'Compute node ID hosting this Vault ("local" or registered remote node ID)' },
    vaultDir: { type: 'string', description: 'Effective Vault root directory path on its host node' },
    target: { type: 'string', description: 'Declarative deep-link navigation target to open this Vault in the Notes Library' },
    notes: {
      type: 'array',
      items: NOTE_SUMMARY_SCHEMA,
      description: 'All visible Markdown notes in the Vault ordered by modifiedAt descending',
    },
    tree: {
      type: 'array',
      items: NOTE_TREE_NODE_SCHEMA,
      description: 'Directory tree of all visible Vault folders containing Markdown notes',
    },
    tags: {
      type: 'array',
      items: NOTE_TAG_COUNT_SCHEMA,
      description: 'Aggregated tag counts across all visible notes ordered by count descending',
    },
  },
} as const

export const READ_INPUT_SCHEMA = {
  type: 'object',
  required: ['path'],
  additionalProperties: false,
  properties: {
    vault: VAULT_ID_PARAM_SCHEMA,
    path: { type: 'string', minLength: 1, description: 'Vault-relative POSIX path to the Markdown note' },
    offset: {
      type: 'integer',
      minimum: 1,
      description: 'Optional 1-based starting line number in the raw Markdown file (including YAML frontmatter)',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      description: 'Optional maximum number of lines to return starting from offset (defaults to line 1)',
    },
  },
} as const

export const NOTE_METADATA_FIELD_SCHEMA = {
  type: 'object',
  required: ['key'],
  additionalProperties: false,
  properties: {
    key: { type: 'string', description: 'Frontmatter metadata field key' },
    value: { type: 'string', description: 'Optional scalar or multiline string value' },
    items: {
      type: 'array',
      items: { type: 'string' },
      description: 'Optional string array value for list fields',
    },
  },
} as const

export const NOTE_BACKLINK_SCHEMA = {
  type: 'object',
  required: ['vault', 'path', 'title'],
  additionalProperties: false,
  properties: {
    vault: { type: 'string', description: 'Source Vault ID of the referencing note' },
    path: { type: 'string', description: 'Vault-relative POSIX path of the referencing note' },
    title: { type: 'string', description: 'Display title of the referencing note' },
    excerpt: { type: 'string', description: 'Optional plain-text excerpt of the referencing note' },
  },
} as const

export const NOTE_SOURCE_CONVERSATION_SCHEMA = {
  type: 'object',
  required: ['conversationId'],
  additionalProperties: false,
  properties: {
    conversationId: {
      type: 'integer',
      minimum: 1,
      description: 'Originating conversation ID parsed from frontmatter source URL',
    },
    entryId: {
      type: 'integer',
      minimum: 1,
      description: 'Optional originating conversation entry ID',
    },
  },
} as const

export const READ_OUTPUT_SCHEMA = {
  type: 'object',
  required: [
    'vault',
    'nodeId',
    'path',
    'target',
    'title',
    'content',
    'totalLines',
    'startLine',
    'endLine',
    'hasMore',
    'tags',
    'modifiedAt',
    'size',
    'sha256',
  ],
  additionalProperties: false,
  properties: {
    vault: { type: 'string', description: 'Vault ID containing the note ("default" or external vault ID)' },
    nodeId: { type: 'string', description: 'Compute node ID hosting this Vault ("local" or registered remote node ID)' },
    path: { type: 'string', description: 'Vault-relative POSIX path' },
    target: { type: 'string', description: 'Declarative deep-link navigation target to open this note directly' },
    title: { type: 'string', description: 'Resolved note display title' },
    content: {
      type: 'string',
      description: 'Raw Markdown source (verbatim full file when offset and limit are omitted, or 1-based line slice)',
    },
    totalLines: {
      type: 'integer',
      minimum: 0,
      description: 'Total number of lines in the full raw Markdown file',
    },
    startLine: {
      type: 'integer',
      minimum: 0,
      description: '1-based starting line number of returned content (0 when empty or out of range)',
    },
    endLine: {
      type: 'integer',
      minimum: 0,
      description: '1-based inclusive ending line number of returned content (0 when empty or out of range)',
    },
    hasMore: {
      type: 'boolean',
      description: 'Whether additional lines remain in the note after endLine',
    },
    tags: { type: 'array', items: { type: 'string' }, description: 'Normalized frontmatter tags' },
    capturedAt: { type: 'string', description: 'Optional ISO capture timestamp from frontmatter' },
    extraFields: {
      type: 'array',
      items: NOTE_METADATA_FIELD_SCHEMA,
      description: 'Optional custom frontmatter metadata fields beyond title, tags, and capturedAt',
    },
    backlinks: {
      type: 'array',
      items: NOTE_BACKLINK_SCHEMA,
      description: 'Notes across mounted Vaults that link to this note via standard Markdown links',
    },
    sourceConversation: NOTE_SOURCE_CONVERSATION_SCHEMA,
    modifiedAt: { type: 'number', description: 'Last modified timestamp in epoch milliseconds' },
    size: { type: 'integer', description: 'Full file size in UTF-8 bytes' },
    sha256: { type: 'string', description: 'SHA-256 content digest of the full file for optimistic CAS saving' },
  },
} as const

export const GREP_INPUT_SCHEMA = {
  type: 'object',
  required: ['path'],
  additionalProperties: false,
  properties: {
    vault: VAULT_ID_PARAM_SCHEMA,
    path: { type: 'string', minLength: 1, description: 'Vault-relative POSIX path to the Markdown note' },
    query: {
      type: 'string',
      minLength: 1,
      description: 'Literal substring to match inside the note (mutually exclusive with queries)',
    },
    queries: {
      type: 'array',
      minItems: 1,
      maxItems: NOTES_GREP_MAX_QUERIES,
      items: { type: 'string', minLength: 1 },
      description: 'Literal substrings matched with OR semantics inside the note (1-16 items; mutually exclusive with query)',
    },
    ignoreCase: {
      type: 'boolean',
      description: 'Whether literal matching ignores letter case (defaults to true)',
    },
    contextLines: {
      type: 'integer',
      minimum: 0,
      maximum: NOTES_GREP_MAX_CONTEXT_LINES,
      description: 'Number of surrounding lines before and after each match (0-10, defaults to 2)',
    },
    maxMatches: {
      type: 'integer',
      minimum: 1,
      maximum: NOTES_GREP_MAX_MATCHES,
      description: 'Maximum number of matching lines to return (1-100, defaults to 30)',
    },
  },
} as const

export const GREP_MATCH_SCHEMA = {
  type: 'object',
  required: ['line', 'text'],
  additionalProperties: false,
  properties: {
    line: { type: 'integer', minimum: 1, description: '1-based line number in the raw Markdown file (including frontmatter)' },
    text: { type: 'string', description: 'Redacted matching line text (bounded to 500 characters)' },
    before: {
      type: 'array',
      items: { type: 'string' },
      description: 'Optional redacted context lines immediately preceding the match',
    },
    after: {
      type: 'array',
      items: { type: 'string' },
      description: 'Optional redacted context lines immediately following the match',
    },
  },
} as const

export const GREP_OUTPUT_SCHEMA = {
  type: 'object',
  required: ['path', 'totalLines', 'matches', 'truncated'],
  additionalProperties: false,
  properties: {
    path: { type: 'string', description: 'Vault-relative POSIX path of the searched note' },
    totalLines: { type: 'integer', minimum: 0, description: 'Total number of lines in the raw Markdown file' },
    matches: {
      type: 'array',
      items: GREP_MATCH_SCHEMA,
      description: 'Matching lines in document order with exact 1-based line numbers',
    },
    truncated: {
      type: 'boolean',
      description: 'Whether additional matching lines were omitted due to maxMatches or the 32 KiB output budget',
    },
  },
} as const

export const EDIT_INPUT_SCHEMA = {
  type: 'object',
  required: ['path'],
  additionalProperties: false,
  properties: {
    vault: VAULT_ID_PARAM_SCHEMA,
    path: { type: 'string', minLength: 1, description: 'Vault-relative POSIX path to the Markdown note' },
    oldText: {
      type: 'string',
      minLength: 1,
      description: 'Exact unique text to replace in single-edit mode (requires newText; mutually exclusive with edits and append)',
    },
    newText: {
      type: 'string',
      description: 'Replacement text in single-edit mode (requires oldText; must differ from oldText)',
    },
    edits: {
      type: 'array',
      minItems: 1,
      maxItems: NOTES_EDIT_MAX_BATCH_EDITS,
      items: {
        type: 'object',
        required: ['oldText', 'newText'],
        additionalProperties: false,
        properties: {
          oldText: { type: 'string', minLength: 1, description: 'Exact unique text to replace' },
          newText: { type: 'string', description: 'Replacement text (must differ from oldText)' },
        },
      },
      description: 'Atomic ordered list of exact unique text replacements (1-50 items; mutually exclusive with oldText/newText and append)',
    },
    append: {
      type: 'string',
      minLength: 1,
      description: 'Markdown text to append at the end of the note body before any trailing raw record block (mutually exclusive with oldText/newText and edits)',
    },
    expectedSha256: {
      type: 'string',
      minLength: 1,
      description: 'Optional SHA-256 digest of the previous file content for optimistic CAS conflict checks',
    },
  },
} as const

export const EDIT_OUTPUT_SCHEMA = {
  type: 'object',
  required: ['vault', 'nodeId', 'path', 'target', 'sha256', 'modifiedAt', 'size', 'totalLines', 'appliedEdits'],
  additionalProperties: false,
  properties: {
    vault: { type: 'string', description: 'Vault ID containing the edited note' },
    nodeId: { type: 'string', description: 'Compute node ID hosting this Vault' },
    path: { type: 'string', description: 'Edited Vault-relative POSIX path' },
    target: { type: 'string', description: 'Declarative deep-link navigation target to open the edited note directly' },
    sha256: { type: 'string', description: 'Updated SHA-256 content digest' },
    modifiedAt: { type: 'number', description: 'Updated modified timestamp in epoch milliseconds' },
    size: { type: 'integer', description: 'Updated file size in UTF-8 bytes' },
    totalLines: { type: 'integer', minimum: 0, description: 'Total number of lines in the updated note file' },
    appliedEdits: { type: 'integer', minimum: 1, description: 'Number of applied replacements or append operations' },
  },
} as const

export const SAVE_INPUT_SCHEMA = {
  type: 'object',
  required: ['path', 'content'],
  additionalProperties: false,
  properties: {
    vault: VAULT_ID_PARAM_SCHEMA,
    path: { type: 'string', minLength: 1, description: 'Vault-relative POSIX path to save' },
    content: { type: 'string', description: 'Full Markdown document text to persist' },
    expectedSha256: {
      type: 'string',
      minLength: 1,
      description: 'Optional SHA-256 digest of the previous file content for optimistic CAS conflict checks',
    },
  },
} as const

// Title source contract: the frontmatter `title` is the single source of truth. On every
// write (`create`, `save`, `capture`), the first non-empty body H1 equal to that title is
// removed; `save` responds with the normalized `content` so callers replace their local draft.
export const SAVE_OUTPUT_SCHEMA = {
  type: 'object',
  required: ['vault', 'nodeId', 'path', 'target', 'content', 'sha256', 'modifiedAt', 'size'],
  additionalProperties: false,
  properties: {
    vault: { type: 'string', description: 'Vault ID containing the saved note' },
    nodeId: { type: 'string', description: 'Compute node ID hosting this Vault' },
    path: { type: 'string', description: 'Saved Vault-relative POSIX path' },
    target: { type: 'string', description: 'Declarative deep-link navigation target to open the saved note directly' },
    content: {
      type: 'string',
      description:
        'Normalized full Markdown actually persisted: the first body H1 is dropped when it equals the frontmatter title',
    },
    sha256: { type: 'string', description: 'Updated SHA-256 content digest' },
    modifiedAt: { type: 'number', description: 'Updated modified timestamp in epoch milliseconds' },
    size: { type: 'integer', description: 'Saved file size in UTF-8 bytes' },
  },
} as const

export const CREATE_INPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    vault: VAULT_ID_PARAM_SCHEMA,
    folder: {
      type: 'string',
      description: 'Optional Vault-relative POSIX folder path (defaults to inbox/YYYY-MM in default vault, or vault root in external vaults)',
    },
    title: {
      type: 'string',
      description: 'Optional initial note title stored in YAML frontmatter',
    },
    content: {
      type: 'string',
      description: 'Optional initial Markdown body content placed below frontmatter',
    },
    tags: {
      type: 'array',
      items: { type: 'string' },
      description: 'Optional initial frontmatter tags',
    },
  },
} as const

export const NOTE_RETAINED_ASSET_SCHEMA = {
  type: 'object',
  required: ['path', 'reason'],
  additionalProperties: false,
  properties: {
    path: { type: 'string', description: 'Retained Vault-relative POSIX asset path under assets/' },
    reason: {
      type: 'string',
      enum: [
        'referenced_by_other_notes',
        'reference_scan_incomplete',
        'excluded',
        'not_found',
        'delete_failed',
      ],
      description: 'Reason why the asset was kept on disk when deleting the note',
    },
    referencedBy: {
      type: 'array',
      items: { type: 'string' },
      description: 'Other note paths that still reference this retained asset',
    },
  },
} as const

export const DELETE_INPUT_SCHEMA = {
  type: 'object',
  required: ['path'],
  additionalProperties: false,
  properties: {
    vault: VAULT_ID_PARAM_SCHEMA,
    path: { type: 'string', minLength: 1, description: 'Vault-relative POSIX path to delete' },
    deleteOrphanAssets: {
      type: 'boolean',
      description: 'When true, also delete attachments referenced by this note that are unused elsewhere',
    },
    excludeAssets: {
      type: 'array',
      items: { type: 'string', minLength: 1 },
      description: 'Optional asset paths under assets/ to retain even if no saved note references them',
    },
  },
} as const

export const DELETE_OUTPUT_SCHEMA = {
  type: 'object',
  required: ['path', 'deleted', 'deletedAssets', 'retainedAssets'],
  additionalProperties: false,
  properties: {
    path: { type: 'string', description: 'Deleted Vault-relative POSIX path' },
    deleted: { type: 'boolean', description: 'Always true on successful deletion' },
    deletedAssets: {
      type: 'array',
      items: { type: 'string' },
      description: 'Orphan asset paths under assets/ removed alongside the note',
    },
    retainedAssets: {
      type: 'array',
      items: NOTE_RETAINED_ASSET_SCHEMA,
      description: 'Referenced assets kept on disk alongside the retention reason',
    },
  },
} as const

export const SEARCH_INPUT_SCHEMA = {
  type: 'object',
  required: ['query'],
  additionalProperties: false,
  properties: {
    query: {
      type: 'string',
      description: 'Search query text matching note title, tags, path, or body content',
    },
    vault: VAULT_ID_PARAM_SCHEMA,
    tag: {
      type: 'string',
      minLength: 1,
      description: 'Optional tag filter applied to indexed notes',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 100,
      description: 'Optional maximum number of search hits to return (defaults to 20)',
    },
  },
} as const

export const SEARCH_NOTE_HIT_SCHEMA = {
  type: 'object',
  required: ['vault', 'nodeId', 'path', 'target', 'title', 'tags', 'excerpt', 'snippet', 'modifiedAt', 'score'],
  additionalProperties: false,
  properties: {
    vault: { type: 'string', description: 'Vault ID containing the matching note' },
    nodeId: { type: 'string', description: 'Compute node ID hosting the Vault' },
    path: { type: 'string', description: 'Vault-relative POSIX path of the matching note' },
    target: { type: 'string', description: 'Declarative deep-link navigation target to open the matching note directly' },
    title: { type: 'string', description: 'Resolved display title of the matching note' },
    tags: { type: 'array', items: { type: 'string' }, description: 'Normalized frontmatter tags' },
    excerpt: { type: 'string', description: 'Plain-text note excerpt' },
    snippet: { type: 'string', description: 'Plain-text snippet centered around the first matching term' },
    modifiedAt: { type: 'number', description: 'Last modified timestamp in epoch milliseconds' },
    score: { type: 'number', description: 'Deterministic relevance ranking score' },
    sourceConversationId: {
      type: 'integer',
      minimum: 1,
      description: 'Optional originating conversation ID parsed from frontmatter source URL',
    },
  },
} as const

export const SEARCH_OUTPUT_SCHEMA = {
  type: 'object',
  required: ['hits'],
  additionalProperties: false,
  properties: {
    hits: {
      type: 'array',
      items: SEARCH_NOTE_HIT_SCHEMA,
      description: 'Ranked full-text search hits across mounted Notes Vaults',
    },
  },
} as const

export const CAPTURE_CONVERSATION_INPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    conversationId: {
      type: 'integer',
      minimum: 1,
      description: 'Target conversation ID to distill into a note (defaults to current conversation context)',
    },
    vault: VAULT_ID_PARAM_SCHEMA,
    hint: {
      type: 'string',
      description: 'Optional focus hint or vault prefix for conversation distillation',
    },
    model: {
      type: 'string',
      minLength: 1,
      description: 'Optional explicit model or tier reference override for conversation distillation',
    },
  },
} as const

export const CAPTURE_CONVERSATION_OUTPUT_SCHEMA = {
  type: 'object',
  required: ['vault', 'nodeId', 'path', 'title', 'target', 'conversationId'],
  additionalProperties: false,
  properties: {
    vault: { type: 'string', description: 'Target Vault ID where the captured note was saved' },
    nodeId: { type: 'string', description: 'Compute node ID hosting the target Vault' },
    path: { type: 'string', description: 'Vault-relative POSIX path of the newly created note' },
    title: { type: 'string', description: 'Resolved display title of the captured note' },
    target: { type: 'string', description: 'Deep-link screen target to open the captured note' },
    conversationId: { type: 'integer', minimum: 1, description: 'Source conversation ID recorded in frontmatter' },
  },
} as const

export const HISTORY_INPUT_SCHEMA = {
  type: 'object',
  required: ['path'],
  additionalProperties: false,
  properties: {
    path: { type: 'string', minLength: 1, description: 'Vault-relative POSIX path to the Markdown note' },
    vault: VAULT_ID_PARAM_SCHEMA,
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 200,
      description: 'Optional maximum number of Git commits to return (defaults to 30)',
    },
  },
} as const

export const HISTORY_ENTRY_SCHEMA = {
  type: 'object',
  required: ['rev', 'shortRev', 'date', 'timestamp', 'author', 'subject'],
  additionalProperties: false,
  properties: {
    rev: { type: 'string', description: 'Full Git commit SHA' },
    shortRev: { type: 'string', description: 'Abbreviated Git commit SHA' },
    date: { type: 'string', description: 'ISO author timestamp of the commit' },
    timestamp: { type: 'number', description: 'Commit timestamp in epoch milliseconds' },
    author: { type: 'string', description: 'Commit author name' },
    subject: { type: 'string', description: 'Commit subject line' },
  },
} as const

export const HISTORY_OUTPUT_SCHEMA = {
  type: 'object',
  required: ['gitAvailable', 'canInitGit', 'autoCommit', 'isOwnRepo', 'entries'],
  additionalProperties: false,
  properties: {
    gitAvailable: { type: 'boolean', description: 'Whether the Vault resides inside an accessible Git repository' },
    canInitGit: { type: 'boolean', description: 'Whether a new Git repository can safely be initialized in this Vault' },
    autoCommit: { type: 'boolean', description: 'Whether debounced .md-only Git auto-commit is enabled for this Vault' },
    isOwnRepo: { type: 'boolean', description: 'Whether this Vault directory itself is the root of its own Git repository' },
    entries: {
      type: 'array',
      items: HISTORY_ENTRY_SCHEMA,
      description: 'Reverse-chronological Git commits touching this note',
    },
  },
} as const

export const REVISION_INPUT_SCHEMA = {
  type: 'object',
  required: ['path', 'rev'],
  additionalProperties: false,
  properties: {
    path: { type: 'string', minLength: 1, description: 'Vault-relative POSIX path to the Markdown note' },
    rev: {
      type: 'string',
      minLength: 7,
      maxLength: 40,
      description: 'Hexadecimal Git commit SHA to read via read-only git show',
    },
    vault: VAULT_ID_PARAM_SCHEMA,
  },
} as const

export const REVISION_OUTPUT_SCHEMA = {
  type: 'object',
  required: ['rev', 'path', 'content'],
  additionalProperties: false,
  properties: {
    rev: { type: 'string', description: 'Resolved Git commit SHA' },
    path: { type: 'string', description: 'Vault-relative POSIX path of the note' },
    content: { type: 'string', description: 'Full historical Markdown text at the requested revision' },
  },
} as const

export const INIT_GIT_INPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    vault: VAULT_ID_PARAM_SCHEMA,
  },
} as const

export const INIT_GIT_OUTPUT_SCHEMA = {
  type: 'object',
  required: ['initialized', 'repoRoot'],
  additionalProperties: false,
  properties: {
    initialized: { type: 'boolean', description: 'Always true when Git initialization succeeds' },
    repoRoot: { type: 'string', description: 'Canonical root path of the newly initialized Git repository' },
  },
} as const

export const REWRITE_SELECTION_INPUT_SCHEMA = {
  type: 'object',
  required: ['text'],
  additionalProperties: false,
  properties: {
    text: {
      type: 'string',
      minLength: 1,
      description: 'Selected Markdown passage to rewrite without mutating disk files',
    },
    instruction: {
      type: 'string',
      description: 'Custom rewrite instruction text',
    },
    preset: {
      type: 'string',
      enum: ['concise', 'polish', 'bullets'],
      description: 'Optional built-in rewrite preset identifier',
    },
    notePath: {
      type: 'string',
      description: 'Optional note path providing brief context for the rewrite',
    },
    vault: VAULT_ID_PARAM_SCHEMA,
    conversationId: {
      type: 'integer',
      minimum: 1,
      description: 'Optional conversation ID whose effective model should be used for rewriting',
    },
    model: {
      type: 'string',
      minLength: 1,
      description: 'Optional explicit model or tier reference override',
    },
  },
} as const

export const REWRITE_SELECTION_OUTPUT_SCHEMA = {
  type: 'object',
  required: ['proposedText'],
  additionalProperties: false,
  properties: {
    proposedText: {
      type: 'string',
      description: 'AI-proposed replacement Markdown text for user review before acceptance',
    },
    model: {
      type: 'string',
      description: 'Optional effective model identifier used for the rewrite',
    },
  },
} as const
