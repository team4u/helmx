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

export const NOTES_VAULT_SUBDIRS = ['inbox', 'topics', 'projects', 'assets'] as const
export const NOTES_MAX_FILE_BYTES = 1 * 1024 * 1024
export const NOTES_MAX_SCAN_FILES = 2000

export interface NotesPluginConfig {
  vaultDir?: string
}

export interface NotesMetaDoc {
  rev: number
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

export const INDEX_INPUT_SCHEMA = {
  type: 'object',
  properties: {},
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
    folder: {
      type: 'string',
      description: 'Optional Vault-relative POSIX folder path (defaults to inbox/YYYY-MM when omitted or empty)',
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
