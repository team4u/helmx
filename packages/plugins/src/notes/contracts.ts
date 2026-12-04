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

export interface NotesPluginConfig {
  vaultDir?: string
}

export interface NotesMetaDoc {
  rev: number
}

export interface NotesVaultSource {
  id: string
  label: string
  path: string
}

export interface NotesSourcesDoc {
  vaults: NotesVaultSource[]
}

export interface NotesVaultInfo {
  id: string
  label: string
  path: string
  isDefault: boolean
  exists: boolean
}

export interface NotesVaultsResult {
  vaults: NotesVaultInfo[]
}

export interface AddVaultInput {
  path: string
  id?: string
  label?: string
}

export interface UpdateVaultInput {
  id: string
  label: string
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
  vaultDir: string
  notes: NoteSummary[]
  tree: NoteTreeNode[]
  tags: NoteTagCount[]
}

export interface NoteMetadataField {
  key: string
  value?: string
  items?: string[]
}

export interface NoteReadResult {
  path: string
  title: string
  content: string
  body: string
  rawRecord?: string
  tags: string[]
  capturedAt?: string
  extraFields?: NoteMetadataField[]
  modifiedAt: number
  size: number
  sha256: string
}

export interface NoteSaveResult {
  path: string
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
  required: ['id', 'label', 'path', 'isDefault', 'exists'],
  additionalProperties: false,
  properties: {
    id: { type: 'string', description: 'Unique Vault identifier ("default" or external vault ID)' },
    label: { type: 'string', description: 'Display name of the Vault' },
    path: { type: 'string', description: 'Local absolute root directory path of the Vault' },
    isDefault: { type: 'boolean', description: 'Whether this entry is the built-in primary Vault' },
    exists: { type: 'boolean', description: 'Whether the local directory currently exists on disk' },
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
      description: 'Default Vault followed by all registered external local folder vaults',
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
      description: 'Local absolute directory path to mount as an external Notes Vault',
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
  },
} as const

export const UPDATE_VAULT_INPUT_SCHEMA = {
  type: 'object',
  required: ['id', 'label'],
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
      description: 'New display name for the external Vault',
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
  required: ['vaultDir', 'notes', 'tree', 'tags'],
  additionalProperties: false,
  properties: {
    vaultDir: { type: 'string', description: 'Effective local Vault root directory path' },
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

export const READ_OUTPUT_SCHEMA = {
  type: 'object',
  required: ['path', 'title', 'content', 'body', 'tags', 'modifiedAt', 'size', 'sha256'],
  additionalProperties: false,
  properties: {
    path: { type: 'string', description: 'Vault-relative POSIX path' },
    title: { type: 'string', description: 'Resolved note display title' },
    content: { type: 'string', description: 'Full raw Markdown source including frontmatter' },
    body: { type: 'string', description: 'Markdown body without frontmatter or trailing raw record' },
    rawRecord: { type: 'string', description: 'Optional preserved raw record section extracted from the trailing block' },
    tags: { type: 'array', items: { type: 'string' }, description: 'Normalized frontmatter tags' },
    capturedAt: { type: 'string', description: 'Optional ISO capture timestamp from frontmatter' },
    extraFields: {
      type: 'array',
      items: NOTE_METADATA_FIELD_SCHEMA,
      description: 'Optional custom frontmatter metadata fields beyond title, tags, and capturedAt',
    },
    modifiedAt: { type: 'number', description: 'Last modified timestamp in epoch milliseconds' },
    size: { type: 'integer', description: 'File size in UTF-8 bytes' },
    sha256: { type: 'string', description: 'SHA-256 content digest for optimistic CAS saving' },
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

export const SAVE_OUTPUT_SCHEMA = {
  type: 'object',
  required: ['path', 'sha256', 'modifiedAt', 'size'],
  additionalProperties: false,
  properties: {
    path: { type: 'string', description: 'Saved Vault-relative POSIX path' },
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
