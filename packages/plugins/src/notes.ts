/**
 * `builtin:notes`: personal AI-Native Knowledge Hub & Quick Captures assistant,
 * managed `notes` profile and skill bootstrap, plugin-isolated SQLite FTS5 +
 * backlinks search index, read-only Git history & CAS restore, silent `/capture`
 * conversation distillation, reviewable inbox organizer proposals, transient
 * AI selection rewrite, and `Mod+K` Omnibox note search.
 */
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { lstat, mkdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import {
  COMPOSER_MENU_SLOT,
  HELMX_CONTEXT_RESOLVER_CAPABILITY_ID,
  HELMX_SEARCH_CAPABILITY_ID,
  HelmxError,
  type ComposerCompletionItem,
  type ContextReference,
  type HelmxHostProfilesPort,
  type PluginContextResolver,
  type PluginDefinition,
  type PluginSearchItem,
  type PluginSearchProvider,
} from '@helmx/protocol'
import { loadManagedSkillAsset, resolvePluginClientAssets } from './asset-paths.js'
import {
  compactOneLine,
  descendingSuggestScore,
  normalizeSearchLimit,
} from './search-utils.js'
import {
  getConversationOrUndefined,
  resolveTargetConversationId,
} from './shared-helpers.js'
import {
  ADD_VAULT_INPUT_SCHEMA,
  CAPTURE_CONVERSATION_INPUT_SCHEMA,
  CAPTURE_CONVERSATION_OUTPUT_SCHEMA,
  COMPLETE_NOTES_INPUT_SCHEMA,
  COMPLETE_NOTES_OUTPUT_SCHEMA,
  CREATE_INPUT_SCHEMA,
  DELETE_INPUT_SCHEMA,
  DELETE_OUTPUT_SCHEMA,
  HISTORY_INPUT_SCHEMA,
  HISTORY_OUTPUT_SCHEMA,
  INDEX_INPUT_SCHEMA,
  INDEX_OUTPUT_SCHEMA,
  INIT_GIT_INPUT_SCHEMA,
  INIT_GIT_OUTPUT_SCHEMA,
  NOTES_DEFAULT_VAULT_ID,
  NOTES_IGNORED_DIR_NAMES,
  NOTES_MAX_FILE_BYTES,
  NOTES_MAX_SCAN_FILES,
  NOTES_META_DOC,
  NOTES_PLUGIN_ID,
  NOTES_PROFILE_ID,
  NOTES_SCREEN_ID,
  NOTES_SKILL_ID,
  NOTES_SOURCES_DOC,
  NOTES_VAULT_ID_RE,
  NOTES_VAULT_LABEL_MAX_LENGTH,
  NOTES_VAULT_SUBDIRS,
  PLAN_INBOX_INPUT_SCHEMA,
  PLAN_INBOX_OUTPUT_SCHEMA,
  READ_INPUT_SCHEMA,
  READ_OUTPUT_SCHEMA,
  REMOVE_VAULT_INPUT_SCHEMA,
  REMOVE_VAULT_OUTPUT_SCHEMA,
  REVISION_INPUT_SCHEMA,
  REVISION_OUTPUT_SCHEMA,
  REWRITE_SELECTION_INPUT_SCHEMA,
  REWRITE_SELECTION_OUTPUT_SCHEMA,
  SAVE_INPUT_SCHEMA,
  SAVE_OUTPUT_SCHEMA,
  SEARCH_INPUT_SCHEMA,
  SEARCH_OUTPUT_SCHEMA,
  UPDATE_VAULT_INPUT_SCHEMA,
  VAULT_INFO_SCHEMA,
  VAULTS_INPUT_SCHEMA,
  VAULTS_OUTPUT_SCHEMA,
  type AddVaultInput,
  type CaptureConversationInput,
  type CaptureConversationResult,
  type CompleteNotesInput,
  type CreateNoteInput,
  type DeleteVaultNoteInput,
  type IndexNotesInput,
  type InitGitInput,
  type InitGitResult,
  type NoteBacklink,
  type NoteDeleteResult,
  type NoteHistoryEntryItem,
  type NoteHistoryInput,
  type NoteHistoryResult,
  type NoteMetadataField,
  type NoteReadResult,
  type NoteRevisionInput,
  type NoteRevisionResult,
  type NoteSaveResult,
  type NoteSourceConversation,
  type NotesIndexResult,
  type NotesMetaDoc,
  type NotesPluginConfig,
  type NotesSourcesDoc,
  type NotesVaultInfo,
  type NotesVaultSource,
  type NotesVaultsResult,
  type NoteSummary,
  type NoteTagCount,
  type NoteTreeNode,
  type PlanInboxCleanupInput,
  type PlanInboxCleanupResult,
  type PlanInboxProposalItem,
  type ReadNoteInput,
  type RemoveVaultInput,
  type RemoveVaultResult,
  type RewriteSelectionInput,
  type RewriteSelectionPreset,
  type RewriteSelectionResult,
  type SaveNoteInput,
  type SearchNoteHit,
  type SearchNotesInput,
  type SearchNotesResult,
  type UpdateVaultInput,
} from './notes/contracts.js'
import {
  DEFAULT_NOTES_PROFILE_NAME,
  DEFAULT_NOTES_STARTERS,
  DEFAULT_NOTES_SYSTEM_MD,
} from './notes/defaults.js'
import {
  buildCapturedNoteMarkdown,
  extractDistilledConversationDraft,
  extractSourceConversationFromFields,
  formatSourceConversationUrl,
  parseCaptureArgs,
  parseSourceConversationUrl,
} from './notes/capture.js'
import {
  detectVaultGitRepo,
  initVaultGitRepo,
  listNoteGitHistory,
  readNoteGitRevision,
} from './notes/git-history.js'
import {
  buildRelativeNoteMarkdownLink,
  extractStandardMarkdownNoteLinks,
} from './notes/markdown-links.js'
import {
  APPLY_PROPOSAL_INPUT_SCHEMA,
  APPLY_PROPOSAL_OUTPUT_SCHEMA,
  applyOrganizerProposalItems,
  computeLineDiff,
  type ApplyOrganizerProposalResult,
  type OrganizerProposalItem,
} from './notes/organizer.js'
import {
  NOTES_SEARCH_INDEX_FILENAME,
  NotesSearchIndex,
  resolveNotesIndexDbPath,
  type NotesSearchHit,
} from './notes/search-index.js'
import {
  assertNoVaultOverlap,
  buildNoteDeepLinkTarget,
  deriveVaultIdFromPath,
  formatNoteReferenceId,
  normalizeVaultIdParam,
  parseNoteReferenceId,
  readVaultSources,
  resolveCanonicalPathBestEffort,
  resolveExistingVaultDirectory,
  validateAbsoluteLocalDirPath,
  validateExternalVaultId,
  validateVaultLabel,
} from './notes/sources.js'
import {
  createVaultNote,
  deleteVaultNote,
  isPathInsideRoot,
  normalizeNoteFolderRelPath,
  normalizeNoteRelPath,
  readVaultNote,
  resolveVaultRealRoot,
  resolveWritableVaultFile,
  saveVaultNote,
  scanVaultNotes,
  sha256Hex,
} from './notes/vault.js'
import {
  DELETE_ASSET_INPUT_SCHEMA,
  DELETE_ASSET_OUTPUT_SCHEMA,
  IMPORT_ASSET_INPUT_SCHEMA,
  IMPORT_ASSET_OUTPUT_SCHEMA,
  LIST_ASSETS_INPUT_SCHEMA,
  LIST_ASSETS_OUTPUT_SCHEMA,
  NOTES_ASSET_DIR,
  NOTES_MAX_ASSET_BYTES,
  NOTES_MAX_SCAN_ASSETS,
  buildAssetContentDisposition,
  buildAssetDownloadResponse,
  buildRelativeAssetMarkdownLink,
  computeRelativeAssetPath,
  deleteVaultAsset,
  deleteVaultAssetWithinVaultLock,
  importVaultAsset,
  isInlineSafeMime,
  normalizeAssetRelPath,
  queryVaultAssets,
  readAssetUploadStreamWithLimit,
  readVaultAsset,
  sanitizeAssetFilename,
  sniffAssetMime,
  writeVaultAsset,
  type DeleteVaultAssetInput,
  type DeleteVaultAssetResult,
  type ImportVaultAssetInput,
  type ListVaultAssetsInput,
  type NoteAssetSummary,
  type NotesListAssetsResult,
  type ReadVaultAssetResult,
  type SniffedAssetMime,
  type WriteVaultAssetInput,
  type WriteVaultAssetResult,
} from './notes/assets.js'

export {
  ADD_VAULT_INPUT_SCHEMA,
  APPLY_PROPOSAL_INPUT_SCHEMA,
  APPLY_PROPOSAL_OUTPUT_SCHEMA,
  CAPTURE_CONVERSATION_INPUT_SCHEMA,
  CAPTURE_CONVERSATION_OUTPUT_SCHEMA,
  CREATE_INPUT_SCHEMA,
  DEFAULT_NOTES_PROFILE_NAME,
  DEFAULT_NOTES_STARTERS,
  DEFAULT_NOTES_SYSTEM_MD,
  HISTORY_INPUT_SCHEMA,
  HISTORY_OUTPUT_SCHEMA,
  INIT_GIT_INPUT_SCHEMA,
  INIT_GIT_OUTPUT_SCHEMA,
  NOTES_ASSET_DIR,
  NOTES_DEFAULT_VAULT_ID,
  NOTES_IGNORED_DIR_NAMES,
  NOTES_MAX_ASSET_BYTES,
  NOTES_MAX_FILE_BYTES,
  NOTES_MAX_SCAN_ASSETS,
  NOTES_MAX_SCAN_FILES,
  NOTES_META_DOC,
  NOTES_PLUGIN_ID,
  NOTES_PROFILE_ID,
  NOTES_SCREEN_ID,
  NOTES_SEARCH_INDEX_FILENAME,
  NOTES_SKILL_ID,
  NOTES_SOURCES_DOC,
  NOTES_VAULT_ID_RE,
  NOTES_VAULT_LABEL_MAX_LENGTH,
  NOTES_VAULT_SUBDIRS,
  PLAN_INBOX_INPUT_SCHEMA,
  PLAN_INBOX_OUTPUT_SCHEMA,
  REVISION_INPUT_SCHEMA,
  REVISION_OUTPUT_SCHEMA,
  REWRITE_SELECTION_INPUT_SCHEMA,
  REWRITE_SELECTION_OUTPUT_SCHEMA,
  SEARCH_INPUT_SCHEMA,
  SEARCH_OUTPUT_SCHEMA,
  NotesSearchIndex,
  applyOrganizerProposalItems,
  buildAssetContentDisposition,
  buildAssetDownloadResponse,
  buildCapturedNoteMarkdown,
  buildNoteDeepLinkTarget,
  buildRelativeAssetMarkdownLink,
  buildRelativeNoteMarkdownLink,
  computeLineDiff,
  computeRelativeAssetPath,
  detectVaultGitRepo,
  extractDistilledConversationDraft,
  extractSourceConversationFromFields,
  extractStandardMarkdownNoteLinks,
  formatNoteReferenceId,
  formatSourceConversationUrl,
  initVaultGitRepo,
  isInlineSafeMime,
  listNoteGitHistory,
  normalizeAssetRelPath,
  normalizeVaultIdParam,
  parseCaptureArgs,
  parseNoteReferenceId,
  parseSourceConversationUrl,
  readNoteGitRevision,
  resolveNotesIndexDbPath,
  sanitizeAssetFilename,
  sniffAssetMime,
  type AddVaultInput,
  type ApplyOrganizerProposalResult,
  type CaptureConversationInput,
  type CaptureConversationResult,
  type CreateNoteInput,
  type DeleteVaultAssetInput,
  type DeleteVaultAssetResult,
  type DeleteVaultNoteInput,
  type ImportVaultAssetInput,
  type IndexNotesInput,
  type InitGitInput,
  type InitGitResult,
  type ListVaultAssetsInput,
  type NoteAssetSummary,
  type NoteBacklink,
  type NoteDeleteResult,
  type NoteHistoryEntryItem,
  type NoteHistoryInput,
  type NoteHistoryResult,
  type NoteMetadataField,
  type NoteReadResult,
  type NoteRevisionInput,
  type NoteRevisionResult,
  type NoteSaveResult,
  type NoteSourceConversation,
  type NotesIndexResult,
  type NotesListAssetsResult,
  type NotesMetaDoc,
  type NotesPluginConfig,
  type NotesSourcesDoc,
  type NotesVaultInfo,
  type NotesVaultSource,
  type NotesVaultsResult,
  type NoteSummary,
  type NoteTagCount,
  type NoteTreeNode,
  type OrganizerProposalItem,
  type PlanInboxCleanupInput,
  type PlanInboxCleanupResult,
  type PlanInboxProposalItem,
  type ReadNoteInput,
  type ReadVaultAssetResult,
  type RemoveVaultInput,
  type RemoveVaultResult,
  type RewriteSelectionInput,
  type RewriteSelectionPreset,
  type RewriteSelectionResult,
  type SaveNoteInput,
  type SearchNoteHit,
  type SearchNotesInput,
  type SearchNotesResult,
  type SniffedAssetMime,
  type UpdateVaultInput,
  type WriteVaultAssetInput,
  type WriteVaultAssetResult,
}
export { parseNoteMarkdown, type ParsedNoteMarkdown } from './notes/frontmatter.js'
export { normalizeNoteFolderRelPath, normalizeNoteRelPath }

const execFileAsync = promisify(execFile)

const NOTE_OMNIBOX_KEYWORDS: ReadonlySet<string> = new Set([
  'note',
  'notes',
  'vault',
  'markdown',
  'capture',
  'inbox',
  '笔记',
  '速记',
  '笔记库',
])

const NOTE_LINE_FRAGMENT_RE = /^L([1-9]\d*)(?:-L?([1-9]\d*))?$/
const REWRITE_MAX_INPUT_CHARS = 32_000
const REWRITE_MAX_TOKENS = 2_048
const REWRITE_SYSTEM_PROMPT = [
  'You are a precise Markdown editor helping a user revise a selected passage inside their personal notes.',
  'Return ONLY the rewritten Markdown replacement text for the selected passage.',
  'Do NOT wrap the response in outer code fences, greetings, commentary, or explanations.',
  'Preserve existing Markdown links, code spans, factual accuracy, and the language of the original text unless explicitly asked to change it.',
].join('\n')

const REWRITE_PRESET_INSTRUCTIONS: Readonly<Record<RewriteSelectionPreset, string>> = {
  concise: 'Make this passage significantly more concise by removing filler and redundancy while keeping every key fact.',
  polish: 'Polish this passage into clear, natural, direct prose with zero AI cliches or marketing fluff.',
  bullets: 'Restructure this passage into a clean, scannable Markdown bullet list preserving all key points.',
}

const PROJECT_HINT_TAGS: ReadonlySet<string> = new Set([
  'project',
  'projects',
  'adr',
  'spec',
  'rfc',
  'design',
  'roadmap',
  'plan',
  '项目',
  '方案',
  '设计',
  '决策',
])

export interface ParsedNoteReferenceWithLines {
  vaultId: string
  relPath: string
  lineRange?: {
    startLine: number
    endLine: number
  }
}

/**
 * Parse a note context reference ID with optional `#L<start>(-L?<end>)?` line range
 * (e.g. `topics/overview.md#L10-L25` or `work-docs:specs/api.md#L10-25`).
 */
export function parseNoteReferenceIdWithLines(rawRefId: string): ParsedNoteReferenceWithLines {
  if (typeof rawRefId !== 'string' || rawRefId.trim() === '') {
    throw new HelmxError('validation_error', 'Note reference ID must be a non-empty string', 400)
  }
  const trimmed = rawRefId.trim()
  const hashIdx = trimmed.indexOf('#')
  if (hashIdx === -1) {
    return parseNoteReferenceId(trimmed)
  }

  const baseId = trimmed.slice(0, hashIdx)
  const fragment = trimmed.slice(hashIdx + 1)
  const match = NOTE_LINE_FRAGMENT_RE.exec(fragment)
  if (match === null) {
    throw new HelmxError(
      'validation_error',
      `Invalid note line range fragment '#${fragment}': expected #L<start> or #L<start>-L<end>`,
      400,
      { referenceId: rawRefId },
    )
  }

  const startLine = Number(match[1])
  const endLine = match[2] !== undefined ? Number(match[2]) : startLine
  if (
    !Number.isSafeInteger(startLine) ||
    !Number.isSafeInteger(endLine) ||
    startLine < 1 ||
    endLine < startLine
  ) {
    throw new HelmxError(
      'validation_error',
      `Invalid note line range '#${fragment}': end line must be >= start line`,
      400,
      { referenceId: rawRefId, startLine, endLine },
    )
  }

  const parsedBase = parseNoteReferenceId(baseId)
  return {
    ...parsedBase,
    lineRange: { startLine, endLine },
  }
}

function readNotesSkillAsset() {
  return loadManagedSkillAsset({
    pluginId: NOTES_PLUGIN_ID,
    skillId: NOTES_SKILL_ID,
    relativeDir: 'notes/skill',
    missingErrorCode: 'notes_skill_missing',
  })
}

async function resolveDefaultVaultDir(
  ctxDataDir: string,
  profiles: HelmxHostProfilesPort,
  configuredVaultDir: string | undefined,
): Promise<string> {
  const configured = typeof configuredVaultDir === 'string' ? configuredVaultDir.trim() : ''
  if (configured !== '') {
    if (!path.isAbsolute(configured)) {
      throw new HelmxError(
        'validation_error',
        `Configured vaultDir must be an absolute path: '${configured}'`,
        400,
        { vaultDir: configured },
      )
    }
    return path.resolve(configured)
  }

  // Standard Hub layout: ctx.dataDir = <dataDir>/plugins/<encodedPluginId> -> <dataDir>/notes
  if (path.basename(path.dirname(ctxDataDir)) === 'plugins') {
    return path.resolve(ctxDataDir, '..', '..', 'notes')
  }

  // Secondary check: derive <dataDir>/notes from profiles.directory('notes') = <dataDir>/profiles/notes
  try {
    const profileDir = await profiles.directory(NOTES_PROFILE_ID)
    if (path.basename(path.dirname(profileDir)) === 'profiles') {
      return path.resolve(profileDir, '..', '..', 'notes')
    }
  } catch {
    // Ignore when profiles.directory is unwired in isolated unit harnesses.
  }

  // Safe isolated fallback inside ctx.dataDir (never writes outside temp test roots).
  return path.join(ctxDataDir, 'notes')
}

async function ensureVaultSubdirs(vaultDir: string): Promise<void> {
  await mkdir(vaultDir, { recursive: true })
  await Promise.all(
    NOTES_VAULT_SUBDIRS.map((sub) => mkdir(path.join(vaultDir, sub), { recursive: true })),
  )
}

async function trySilentGitInit(vaultDir: string): Promise<void> {
  if (existsSync(path.join(vaultDir, '.git'))) return
  try {
    await execFileAsync('git', ['init'], {
      cwd: vaultDir,
      timeout: 5_000,
      windowsHide: true,
    })
  } catch {
    // Best-effort only: missing git or init failure must never block plugin startup.
  }
}

function isErrnoCode(err: unknown, code: string): boolean {
  return typeof err === 'object' && err !== null && (err as NodeJS.ErrnoException).code === code
}

function formatDefaultInboxFolder(date: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `inbox/${date.getFullYear()}-${pad(date.getMonth() + 1)}`
}

function formatTimestampPrefix(date: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}`
  )
}

function slugifyFilenameBase(rawTitle: string): string {
  const cleaned = rawTitle
    .trim()
    .replace(/[\s<>:"/\\|?*\x00-\x1f]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[\-.]+|-+$/g, '')
  if (cleaned === '') return 'note'
  const chars = Array.from(cleaned)
  const bounded = chars.length > 48 ? chars.slice(0, 48).join('').replace(/-+$/, '') : cleaned
  return bounded === '' || bounded.startsWith('.') ? 'note' : bounded
}

function parentFolderOf(relPath: string): string {
  const slashIdx = relPath.lastIndexOf('/')
  return slashIdx === -1 ? '' : relPath.slice(0, slashIdx)
}

function mapIndexScoreToOmniboxScore(rawScore: number, isKeywordOnly: boolean): number {
  if (isKeywordOnly) return 50
  if (rawScore >= 1000) return 96
  if (rawScore >= 900) return 88
  if (rawScore >= 700) return 78
  if (rawScore >= 500) return 68
  if (rawScore >= 350) return 60
  return Math.min(58, Math.max(25, 40 + Math.round((rawScore - 200) / 6)))
}

function stripAccidentalOuterMarkdownFence(raw: string): string {
  const trimmed = raw.trim()
  const fenceMatch = /^```(?:markdown|md)?\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed)
  if (fenceMatch !== null) {
    return fenceMatch[1]!.trim()
  }
  return trimmed
}

function resolveRewriteInstruction(input: RewriteSelectionInput): string {
  const presetText =
    input.preset !== undefined ? REWRITE_PRESET_INSTRUCTIONS[input.preset] : undefined
  const customText = typeof input.instruction === 'string' ? input.instruction.trim() : ''
  if (presetText !== undefined && customText !== '') {
    return `${presetText}\nAdditional instruction: ${customText}`
  }
  if (presetText !== undefined) return presetText
  if (customText !== '') return customText
  throw new HelmxError(
    'validation_error',
    'Either "preset" or a non-empty "instruction" is required for rewrite_selection',
    400,
  )
}

function ensureFrontmatterTag(rawContent: string, title: string, fallbackTag: string): string {
  const normalized = rawContent.replace(/\r\n?/g, '\n')
  if (!normalized.startsWith('---\n')) {
    const fm = [
      '---',
      `title: ${JSON.stringify(title)}`,
      `tags: ${JSON.stringify([fallbackTag])}`,
      '---',
    ].join('\n')
    return `${fm}\n\n${normalized.trimStart()}`
  }
  const closeIdx = normalized.indexOf('\n---', 4)
  if (closeIdx === -1) return rawContent
  const fmBody = normalized.slice(4, closeIdx)
  if (/^tags\s*:/im.test(fmBody)) return rawContent
  const updatedFm = `${fmBody}\ntags: ${JSON.stringify([fallbackTag])}`
  return `---\n${updatedFm}${normalized.slice(closeIdx)}`
}

function buildSearchSubtitleFromHit(
  hit: NotesSearchHit,
  vaultInfo: { label: string; isDefault: boolean },
  redact: (text: string) => string,
): string | undefined {
  const parts: string[] = []
  if (!vaultInfo.isDefault) {
    parts.push(vaultInfo.label)
  }
  parts.push(hit.path)
  if (hit.tags.length > 0) {
    parts.push(hit.tags.slice(0, 4).map((tag) => `#${tag}`).join(' '))
  }
  const preview = hit.snippet !== '' ? hit.snippet : hit.excerpt
  if (preview !== '') {
    parts.push(preview)
  }
  return compactOneLine(redact(parts.join(' · ')), 160)
}

export function createNotesPlugin(): PluginDefinition {
  const assets = resolvePluginClientAssets(NOTES_PLUGIN_ID, 'notes', 'notes_plugin_client_missing')
  return {
    id: NOTES_PLUGIN_ID,
    name: { en: 'Notes', 'zh-CN': '笔记与速记' },
    description: {
      en: 'Built-in personal Notes & Quick Captures assistant with a Markdown Vault library view, full-text FTS5 search, backlinks, Git history, and silent conversation capture.',
      'zh-CN': '内置个人笔记与速记助手，配套 Markdown 笔记库视图、全文 FTS5 检索、反向链接、Git 版本历史与静默对话沉淀。',
    },
    icon: 'notebook-pen',
    version: '0.2.0',
    ...assets,
    definePlugin(ctx) {
      ctx.configSchema({
        vaultDir: {
          type: 'string',
          default: '',
          label: { en: 'Notes Vault Directory', 'zh-CN': '笔记库目录' },
          description: {
            en: 'Optional absolute path override for the default local Notes Vault directory (leave empty to use <dataDir>/notes; an existing Notes profile cwd takes precedence).',
            'zh-CN': '默认本地笔记库目录的可选绝对路径覆写（留空使用 <dataDir>/notes；若 Notes 角色已配置自定义 cwd，则以角色目录为准）。',
          },
        },
      })

      const metaDoc = ctx.doc<NotesMetaDoc>(NOTES_META_DOC, { rev: 0 }, { public: true, durable: false })
      const sourcesDoc = ctx.doc<NotesSourcesDoc>(
        NOTES_SOURCES_DOC,
        { vaults: [] },
        { public: true, durable: true },
      )

      let searchIndex: NotesSearchIndex | null = null
      let stopped = false

      const getSearchIndex = (): NotesSearchIndex => {
        if (searchIndex === null) {
          searchIndex = new NotesSearchIndex(resolveNotesIndexDbPath(ctx.dataDir))
        }
        return searchIndex
      }

      const bumpMetaRev = (): void => {
        metaDoc.update((prev) => ({
          rev: (typeof prev?.rev === 'number' && Number.isFinite(prev.rev) ? prev.rev : 0) + 1,
        }))
      }

      const getConfiguredVaultDir = (): string | undefined => {
        const raw = (ctx.getConfig() as NotesPluginConfig).vaultDir
        return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : undefined
      }

      const resolveEffectiveDefaultVaultDir = async (): Promise<string> => {
        const profile = await ctx.host.profiles.get(NOTES_PROFILE_ID)
        const nodeId = profile?.nodeId?.trim() || 'local'
        if (nodeId !== 'local') {
          throw new HelmxError(
            'notes_remote_node_unsupported',
            `Notes profile '${NOTES_PROFILE_ID}' is bound to remote node '${nodeId}'; browsing or editing a remote Vault from the Notes Library is not supported yet`,
            501,
            { nodeId, profileId: NOTES_PROFILE_ID },
          )
        }
        const profileCwd = profile?.cwd?.trim()
        if (profileCwd !== undefined && profileCwd !== '') {
          return path.resolve(profileCwd)
        }
        return resolveDefaultVaultDir(ctx.dataDir, ctx.host.profiles, getConfiguredVaultDir())
      }

      const resolveVaultTarget = async (
        rawVault?: string,
      ): Promise<{ id: string; label: string; vaultDir: string; isDefault: boolean }> => {
        const vaultId = normalizeVaultIdParam(rawVault)
        if (vaultId === NOTES_DEFAULT_VAULT_ID) {
          const vaultDir = await resolveEffectiveDefaultVaultDir()
          return {
            id: NOTES_DEFAULT_VAULT_ID,
            label: 'Default Vault',
            vaultDir,
            isDefault: true,
          }
        }
        const external = readVaultSources(sourcesDoc.get()).find((v) => v.id === vaultId)
        if (external === undefined) {
          throw new HelmxError(
            'not_found',
            `Notes Vault '${vaultId}' is not registered`,
            404,
            { vault: vaultId },
          )
        }
        return {
          id: external.id,
          label: external.label,
          vaultDir: external.path,
          isDefault: false,
        }
      }

      const listAllVaults = async (): Promise<NotesVaultInfo[]> => {
        const profile = await ctx.host.profiles.get(NOTES_PROFILE_ID)
        const nodeId = profile?.nodeId?.trim() || 'local'
        let defaultEntry: NotesVaultInfo
        if (nodeId !== 'local') {
          defaultEntry = {
            id: NOTES_DEFAULT_VAULT_ID,
            label: 'Default Vault',
            path: profile?.cwd?.trim() ?? '',
            isDefault: true,
            exists: false,
          }
        } else {
          const defaultDir = await resolveEffectiveDefaultVaultDir()
          const exists = (await resolveVaultRealRoot(defaultDir)) !== undefined
          defaultEntry = {
            id: NOTES_DEFAULT_VAULT_ID,
            label: 'Default Vault',
            path: defaultDir,
            isDefault: true,
            exists,
          }
        }

        const externalSources = readVaultSources(sourcesDoc.get())
        const externalEntries = await Promise.all(
          externalSources.map(async (src): Promise<NotesVaultInfo> => {
            let exists = false
            try {
              exists = (await resolveVaultRealRoot(src.path)) !== undefined
            } catch {
              exists = false
            }
            return {
              id: src.id,
              label: src.label,
              path: src.path,
              isDefault: false,
              exists,
            }
          }),
        )

        return [defaultEntry, ...externalEntries]
      }

      const syncSearchIndexAllVaults = async (
        signal?: AbortSignal,
      ): Promise<NotesVaultInfo[]> => {
        if (signal?.aborted || stopped) return []
        const vaults = await listAllVaults()
        if (signal?.aborted || stopped) return vaults
        const targets = vaults
          .filter((v) => v.exists && v.path !== '')
          .map((v) => ({ id: v.id, root: v.path }))
        await getSearchIndex().syncAllVaults(targets)
        return vaults
      }

      const redactSearchHit = (hit: NotesSearchHit): SearchNoteHit => ({
        vault: hit.vault,
        path: hit.path,
        title: compactOneLine(ctx.host.redact(hit.title)) ?? ctx.host.redact(hit.path),
        tags: hit.tags.map((tag) => ctx.host.redact(tag)),
        excerpt: ctx.host.redact(hit.excerpt),
        snippet: ctx.host.redact(hit.snippet),
        modifiedAt: hit.modifiedAt,
        score: hit.score,
        ...(hit.sourceConversationId !== undefined
          ? { sourceConversationId: hit.sourceConversationId }
          : {}),
      })

      /**
       * Enforce `Profile.restrictToCwd === true` lexical + canonical containment inside
       * the caller's `(local, conversation.cwd)` BEFORE any filesystem IO on `add_vault`
       * and `import_asset`.
       */
      const assertConversationCwdGuard = async (
        targetHostPath: string,
        conversationId: number | undefined,
      ): Promise<void> => {
        if (conversationId === undefined) return
        const conv = getConversationOrUndefined(ctx.host, conversationId)
        if (conv === undefined) {
          throw new HelmxError(
            'path_outside_workspace',
            `path_outside_workspace: unable to verify workspace boundary for conversation ${conversationId}`,
            403,
            { path: targetHostPath, conversationId },
          )
        }
        const profile = await ctx.host.profiles.get(conv.profileId)
        if (profile?.restrictToCwd !== true) return

        const effectiveNodeId = conv.nodeId?.trim() || 'local'
        if (effectiveNodeId !== 'local') {
          throw new HelmxError(
            'path_outside_workspace',
            `path_outside_workspace: conversation ${conversationId} is bound to node '${effectiveNodeId}' and cannot access local host path '${targetHostPath}' (Profile.restrictToCwd)`,
            403,
            { path: targetHostPath, nodeId: effectiveNodeId },
          )
        }

        const rawCwd = conv.cwd?.trim()
        if (rawCwd === undefined || rawCwd === '' || !path.isAbsolute(rawCwd)) {
          throw new HelmxError(
            'path_outside_workspace',
            `path_outside_workspace: conversation ${conversationId} has no valid local working directory (Profile.restrictToCwd)`,
            403,
            { path: targetHostPath },
          )
        }

        const normCwd = path.resolve(rawCwd)
        const normTarget = path.resolve(targetHostPath)
        if (!isPathInsideRoot(normCwd, normTarget)) {
          throw new HelmxError(
            'path_outside_workspace',
            `path_outside_workspace: '${targetHostPath}' resolves outside conversation cwd '${normCwd}' (Profile.restrictToCwd)`,
            403,
            { path: targetHostPath, cwd: normCwd },
          )
        }

        const [realCwd, realTarget] = await Promise.all([
          resolveCanonicalPathBestEffort(normCwd),
          resolveCanonicalPathBestEffort(normTarget),
        ])
        if (!isPathInsideRoot(realCwd, realTarget)) {
          throw new HelmxError(
            'path_outside_workspace',
            `path_outside_workspace: '${targetHostPath}' resolves via symlink to '${realTarget}' outside conversation cwd '${realCwd}' (Profile.restrictToCwd)`,
            403,
            { path: targetHostPath, cwd: realCwd },
          )
        }
      }

      /**
       * Atomically write a newly distilled full-Markdown note (preserving custom frontmatter
       * such as `source: helmx://conversation/<id>`) without overwriting existing files.
       * Enforces `NOTES_MAX_FILE_BYTES` and pre-/in-lock `resolveWritableVaultFile` symlink
       * containment matching `createVaultNote`.
       */
      const writeUniqueMarkdownNote = async (
        vaultDir: string,
        options: {
          folder: string
          title: string
          fullContent: string
        },
      ): Promise<NoteReadResult> => {
        const byteSize = Buffer.byteLength(options.fullContent, 'utf-8')
        if (byteSize > NOTES_MAX_FILE_BYTES) {
          throw new HelmxError(
            'notes_file_too_large',
            `Note content exceeds the ${NOTES_MAX_FILE_BYTES}-byte limit (${byteSize} bytes)`,
            413,
            { size: byteSize, maxBytes: NOTES_MAX_FILE_BYTES },
          )
        }

        const now = new Date()
        const baseName = `${formatTimestampPrefix(now)}-${slugifyFilenameBase(options.title)}`
        const candidateRelPath = (attempt: number): string => {
          const fileName = attempt === 1 ? `${baseName}.md` : `${baseName}-${attempt}.md`
          return options.folder === '' ? fileName : `${options.folder}/${fileName}`
        }
        const initialCandidate = await resolveWritableVaultFile(vaultDir, candidateRelPath(1))

        return ctx.host.withFileLock(initialCandidate.vaultReal, async () => {
          for (let attempt = 1; attempt <= 1000; attempt += 1) {
            const { relPath, absPath } =
              attempt === 1
                ? initialCandidate
                : await resolveWritableVaultFile(vaultDir, candidateRelPath(attempt))

            const created = await ctx.host.withFileLock<NoteReadResult | null>(absPath, async () => {
              // Re-verify ancestor & leaf symlink containment inside the lock to prevent TOCTOU swaps.
              await resolveWritableVaultFile(vaultDir, relPath)
              let exists = true
              try {
                await lstat(absPath)
              } catch (err) {
                if (isErrnoCode(err, 'ENOENT')) {
                  exists = false
                } else {
                  throw err
                }
              }
              if (exists) return null

              const safeContent = ctx.host.redact(options.fullContent)
              await mkdir(path.dirname(absPath), { recursive: true })
              await ctx.host.atomicWriteFile(absPath, safeContent)
              return readVaultNote(vaultDir, relPath)
            })
            if (created !== null) {
              return created
            }
          }
          throw new HelmxError('conflict', 'Unable to allocate a unique note filename', 409)
        })
      }

      /**
       * Create a note at an exact Vault-relative path for organizer `create`/`move` items,
       * enforcing `NOTES_MAX_FILE_BYTES` and pre-/in-lock `resolveWritableVaultFile` symlink
       * containment, and throwing `409 conflict` if the destination already exists.
       */
      const createExactPathNote = async (
        vaultDir: string,
        rawPath: string,
        content: string,
      ): Promise<{ path: string; sha256: string; modifiedAt: number; size: number }> => {
        const byteSize = Buffer.byteLength(content, 'utf-8')
        if (byteSize > NOTES_MAX_FILE_BYTES) {
          throw new HelmxError(
            'notes_file_too_large',
            `Note content exceeds the ${NOTES_MAX_FILE_BYTES}-byte limit (${byteSize} bytes)`,
            413,
            { path: rawPath, size: byteSize, maxBytes: NOTES_MAX_FILE_BYTES },
          )
        }

        const { relPath, absPath, vaultReal } = await resolveWritableVaultFile(vaultDir, rawPath)
        return ctx.host.withFileLock(vaultReal, () =>
          ctx.host.withFileLock(absPath, async () => {
            // Re-verify ancestor & leaf symlink containment inside the lock to prevent TOCTOU swaps.
            await resolveWritableVaultFile(vaultDir, relPath)
            let exists = true
            try {
              await lstat(absPath)
            } catch (err) {
              if (isErrnoCode(err, 'ENOENT')) {
                exists = false
              } else {
                throw err
              }
            }
            if (exists) {
              throw new HelmxError(
                'conflict',
                `Destination note '${relPath}' already exists; skipped to avoid overwriting`,
                409,
                { path: relPath },
              )
            }
            const safeContent = ctx.host.redact(content)
            await mkdir(path.dirname(absPath), { recursive: true })
            await ctx.host.atomicWriteFile(absPath, safeContent)
            const info = await stat(absPath)
            return {
              path: relPath,
              sha256: sha256Hex(Buffer.from(safeContent, 'utf-8')),
              modifiedAt: Math.round(info.mtimeMs),
              size: info.size,
            }
          }),
        )
      }

      ctx.service({
        id: 'notes-bootstrap',
        async start() {
          stopped = false
          await ctx.host.skills.ensureSkill(readNotesSkillAsset())

          const defaultVaultDir = await resolveDefaultVaultDir(
            ctx.dataDir,
            ctx.host.profiles,
            getConfiguredVaultDir(),
          )
          const existing = await ctx.host.profiles.get(NOTES_PROFILE_ID)

          if (existing === undefined) {
            const isBrandNewDir = !existsSync(defaultVaultDir)
            await ensureVaultSubdirs(defaultVaultDir)
            if (isBrandNewDir) {
              await trySilentGitInit(defaultVaultDir)
            }
            await ctx.host.profiles.save({
              id: NOTES_PROFILE_ID,
              name: DEFAULT_NOTES_PROFILE_NAME,
              nodeId: 'local',
              cwd: defaultVaultDir,
              restrictToCwd: true,
              managedByPlugin: NOTES_PLUGIN_ID,
              starters: DEFAULT_NOTES_STARTERS.map((s) => ({ ...s })),
              system: DEFAULT_NOTES_SYSTEM_MD,
            })
          } else if (existing.managedByPlugin === NOTES_PLUGIN_ID) {
            const effectiveCwd = existing.cwd?.trim()
            if (
              effectiveCwd === undefined ||
              effectiveCwd === '' ||
              path.resolve(effectiveCwd) === path.resolve(defaultVaultDir)
            ) {
              await ensureVaultSubdirs(defaultVaultDir)
            }
          } else {
            // Anti-preemption guard: never overwrite a user-created custom profile named 'notes'.
            const warningTitle = 'Notes profile bootstrap skipped'
            const warningBody = `A custom profile named '${NOTES_PROFILE_ID}' already exists (not managed by ${NOTES_PLUGIN_ID}); builtin:notes kept your existing profile untouched.`
            console.warn(`[builtin:notes] ${warningBody}`)
            try {
              await ctx.host.emitEvent('notification', {
                type: 'notification',
                level: 'warning',
                title: warningTitle,
                body: warningBody,
              })
            } catch {
              // Notification delivery failure must never fail plugin startup.
            }
          }

          // Initialize and warm plugin-isolated SQLite FTS5 + backlinks index.
          getSearchIndex()
          try {
            await syncSearchIndexAllVaults()
          } catch {
            // Never block plugin startup if a mounted vault is temporarily unreachable.
          }
        },
        stop() {
          stopped = true
          if (searchIndex !== null) {
            searchIndex.close()
            searchIndex = null
          }
        },
        liveTasks() {
          return ctx.host
            .listConversations({ profileId: NOTES_PROFILE_ID })
            .filter((conv) => conv.status === 'working' || conv.status === 'blocked')
            .map((conv) => `notes:conversation:${conv.id}`)
        },
        inUse() {
          const conversations = ctx.host.listConversations({ profileId: NOTES_PROFILE_ID })
          if (conversations.length === 0) return []
          return [
            {
              kind: 'profile_conversations',
              id: NOTES_PROFILE_ID,
              label: `Profile '${NOTES_PROFILE_ID}' has ${conversations.length} existing conversation${conversations.length === 1 ? '' : 's'}`,
            },
          ]
        },
      })

      ctx.hook.onTurnSettled((payload) => {
        const liveConv = getConversationOrUndefined(ctx.host, payload.conversation.id)
        if ((liveConv ?? payload.conversation).profileId === NOTES_PROFILE_ID) {
          bumpMetaRev()
        }
      })

      ctx.action<Record<string, never>, NotesVaultsResult>({
        id: 'vaults',
        description: 'List the default Notes Vault and all mounted external local folder vaults',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: true,
        inputSchema: VAULTS_INPUT_SCHEMA,
        outputSchema: VAULTS_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'vaults'],
          description: 'List the default Notes Vault and all mounted external local folder vaults',
        },
        async handler() {
          return { vaults: await listAllVaults() }
        },
      })

      ctx.action<AddVaultInput, NotesVaultInfo>({
        id: 'add_vault',
        description: 'Mount an existing local directory as an equal-footing external Notes Vault without modifying files on disk',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: false,
        inputSchema: ADD_VAULT_INPUT_SCHEMA,
        outputSchema: VAULT_INFO_SCHEMA,
        cli: {
          command: ['notes', 'add-vault'],
          description: 'Mount an existing local directory as an external Notes Vault',
          positional: [{ field: 'path', required: true }],
        },
        async handler(input, context) {
          const absPath = validateAbsoluteLocalDirPath(input.path)
          await assertConversationCwdGuard(absPath, context.conversationId)

          const requestedId =
            input.id !== undefined ? validateExternalVaultId(input.id) : undefined
          const label = validateVaultLabel(input.label, absPath)
          const realDir = await resolveExistingVaultDirectory(absPath)

          const existingSources = readVaultSources(sourcesDoc.get())
          const existingIds = new Set(existingSources.map((v) => v.id))
          if (requestedId !== undefined && existingIds.has(requestedId)) {
            throw new HelmxError(
              'conflict',
              `Notes Vault ID '${requestedId}' is already registered`,
              409,
              { id: requestedId },
            )
          }

          const overlapTargets: Array<{ id: string; path: string }> = existingSources.map((v) => ({
            id: v.id,
            path: v.path,
          }))
          const profile = await ctx.host.profiles.get(NOTES_PROFILE_ID)
          const defaultNodeId = profile?.nodeId?.trim() || 'local'
          if (defaultNodeId === 'local') {
            const defaultDir = await resolveEffectiveDefaultVaultDir()
            overlapTargets.unshift({ id: NOTES_DEFAULT_VAULT_ID, path: defaultDir })
          }
          await assertNoVaultOverlap(realDir, overlapTargets)

          const id = requestedId ?? deriveVaultIdFromPath(absPath, existingIds)
          const newSource: NotesVaultSource = { id, label, path: realDir }
          sourcesDoc.update((prev) => ({
            vaults: [...readVaultSources(prev), newSource],
          }))
          await getSearchIndex().syncVault(id, realDir)
          bumpMetaRev()
          return {
            id,
            label,
            path: realDir,
            isDefault: false,
            exists: true,
          }
        },
      })

      ctx.action<UpdateVaultInput, NotesVaultInfo>({
        id: 'update_vault',
        description: 'Rename the display label of a mounted external Notes Vault',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: false,
        inputSchema: UPDATE_VAULT_INPUT_SCHEMA,
        outputSchema: VAULT_INFO_SCHEMA,
        cli: {
          command: ['notes', 'update-vault'],
          description: 'Rename the display label of a mounted external Notes Vault',
          positional: [{ field: 'id', required: true }],
        },
        async handler(input) {
          const id = validateExternalVaultId(input.id)
          const label = validateVaultLabel(input.label)
          const existingSources = readVaultSources(sourcesDoc.get())
          const target = existingSources.find((v) => v.id === id)
          if (target === undefined) {
            throw new HelmxError('not_found', `Notes Vault '${id}' is not registered`, 404, { id })
          }
          sourcesDoc.update((prev) => ({
            vaults: readVaultSources(prev).map((v) => (v.id === id ? { ...v, label } : v)),
          }))
          bumpMetaRev()
          let exists = false
          try {
            exists = (await resolveVaultRealRoot(target.path)) !== undefined
          } catch {
            exists = false
          }
          return {
            id,
            label,
            path: target.path,
            isDefault: false,
            exists,
          }
        },
      })

      ctx.action<RemoveVaultInput, RemoveVaultResult>({
        id: 'remove_vault',
        description: 'Unlink a mounted external Notes Vault registration without deleting any files on disk',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: false,
        inputSchema: REMOVE_VAULT_INPUT_SCHEMA,
        outputSchema: REMOVE_VAULT_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'remove-vault'],
          description: 'Unlink an external Notes Vault registration without deleting files on disk',
          positional: [{ field: 'id', required: true }],
        },
        async handler(input) {
          const id = validateExternalVaultId(input.id)
          const existingSources = readVaultSources(sourcesDoc.get())
          if (!existingSources.some((v) => v.id === id)) {
            throw new HelmxError('not_found', `Notes Vault '${id}' is not registered`, 404, { id })
          }
          sourcesDoc.update((prev) => ({
            vaults: readVaultSources(prev).filter((v) => v.id !== id),
          }))
          getSearchIndex().removeVault(id)
          bumpMetaRev()
          return { id, removed: true }
        },
      })

      ctx.action<IndexNotesInput, NotesIndexResult>({
        id: 'index',
        description: 'Scan a local Notes Vault and return all visible notes, directory tree, and tag counts',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: true,
        inputSchema: INDEX_INPUT_SCHEMA,
        outputSchema: INDEX_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'index'],
          description: 'Scan a local Notes Vault (all visible notes, directory tree, and tag counts)',
        },
        async handler(input, context) {
          const target = await resolveVaultTarget(input?.vault)
          const scanned = await scanVaultNotes(target.vaultDir, { signal: context.signal })
          return {
            vaultDir: scanned.vaultDir,
            notes: scanned.notes,
            tree: scanned.tree,
            tags: scanned.tags,
          }
        },
      })

      ctx.action<SearchNotesInput, SearchNotesResult>({
        id: 'search',
        description: 'Run hybrid full-text FTS5 and short-term search across mounted Notes Vaults',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: true,
        inputSchema: SEARCH_INPUT_SCHEMA,
        outputSchema: SEARCH_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'search'],
          description: 'Full-text search notes across mounted Vaults',
          positional: [{ field: 'query', required: true }],
        },
        async handler(input, context) {
          const rawQuery = typeof input.query === 'string' ? input.query.trim() : ''
          if (rawQuery !== '' && ctx.host.redact(rawQuery) !== rawQuery) {
            return { hits: [] }
          }
          if (input.vault !== undefined && input.vault.trim() !== '') {
            await resolveVaultTarget(input.vault)
          }
          await syncSearchIndexAllVaults(context.signal)
          if (context.signal?.aborted) return { hits: [] }
          const hits = getSearchIndex().search({
            query: rawQuery,
            ...(input.vault !== undefined ? { vault: input.vault } : {}),
            ...(input.tag !== undefined ? { tag: input.tag } : {}),
            ...(input.limit !== undefined ? { limit: input.limit } : {}),
          })
          return { hits: hits.map(redactSearchHit) }
        },
      })

      ctx.action<ReadNoteInput, NoteReadResult>({
        id: 'read',
        description: 'Read and parse a single Markdown note from a local Notes Vault including backlinks and source conversation metadata',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: true,
        inputSchema: READ_INPUT_SCHEMA,
        outputSchema: READ_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'read'],
          description: 'Read and parse a single Markdown note from a local Notes Vault',
          positional: [{ field: 'path', required: true }],
        },
        async handler(input, context) {
          const target = await resolveVaultTarget(input.vault)
          const note = await readVaultNote(target.vaultDir, input.path)
          let backlinks: NoteBacklink[] = []
          try {
            await syncSearchIndexAllVaults(context.signal)
            backlinks = getSearchIndex()
              .getBacklinks(target.id, note.path)
              .map((item) => ({
                vault: item.vault,
                path: item.path,
                title: compactOneLine(ctx.host.redact(item.title)) ?? ctx.host.redact(item.path),
                ...(item.excerpt !== undefined ? { excerpt: ctx.host.redact(item.excerpt) } : {}),
              }))
          } catch {
            // Backlinks are derived metadata; never fail a valid note read if index sync errs.
          }
          const sourceConversation = extractSourceConversationFromFields(note.extraFields)
          return {
            ...note,
            backlinks,
            ...(sourceConversation !== undefined ? { sourceConversation } : {}),
          }
        },
      })

      ctx.action<CreateNoteInput, NoteReadResult>({
        id: 'create',
        description: 'Create a new Markdown note inside a local Notes Vault without overwriting existing files',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: false,
        inputSchema: CREATE_INPUT_SCHEMA,
        outputSchema: READ_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'create'],
          description: 'Create a new Markdown note inside a local Notes Vault',
        },
        async handler(input) {
          const target = await resolveVaultTarget(input.vault)
          const result = await createVaultNote(target.vaultDir, input, {
            withFileLock: (p, fn) => ctx.host.withFileLock(p, fn),
            atomicWriteFile: (p, c) => ctx.host.atomicWriteFile(p, c),
            redact: (t) => ctx.host.redact(t),
            defaultToRoot: !target.isDefault,
          })
          getSearchIndex().upsertSingleNote(target.id, {
            path: result.path,
            title: result.title,
            tags: result.tags,
            body: result.body,
            content: result.content,
            sha256: result.sha256,
            modifiedAt: result.modifiedAt,
            size: result.size,
          })
          bumpMetaRev()
          return { ...result, backlinks: [] }
        },
      })

      ctx.action<SaveNoteInput, NoteSaveResult>({
        id: 'save',
        description: 'Atomically save a Markdown note inside a local Notes Vault with optional CAS digest check',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: false,
        inputSchema: SAVE_INPUT_SCHEMA,
        outputSchema: SAVE_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'save'],
          description: 'Atomically save a Markdown note inside a local Notes Vault with optional CAS digest check',
          positional: [{ field: 'path', required: true }],
        },
        async handler(input) {
          const target = await resolveVaultTarget(input.vault)
          const result = await saveVaultNote(target.vaultDir, input, {
            withFileLock: (p, fn) => ctx.host.withFileLock(p, fn),
            atomicWriteFile: (p, c) => ctx.host.atomicWriteFile(p, c),
            redact: (t) => ctx.host.redact(t),
          })
          getSearchIndex().upsertSingleNote(target.id, {
            path: result.path,
            content: ctx.host.redact(input.content),
            sha256: result.sha256,
            modifiedAt: result.modifiedAt,
            size: result.size,
          })
          bumpMetaRev()
          return result
        },
      })

      ctx.action<DeleteVaultNoteInput, NoteDeleteResult>({
        id: 'delete',
        description: 'Delete a single Markdown note from a local Notes Vault (optionally removing orphan assets under assets/)',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: false,
        inputSchema: DELETE_INPUT_SCHEMA,
        outputSchema: DELETE_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'delete'],
          description: 'Delete a single Markdown note from a local Notes Vault',
          positional: [{ field: 'path', required: true }],
        },
        async handler(input) {
          const target = await resolveVaultTarget(input.vault)
          const result = await deleteVaultNote(
            target.vaultDir,
            input.path,
            {
              withFileLock: (p, fn) => ctx.host.withFileLock(p, fn),
              deleteAsset: deleteVaultAssetWithinVaultLock,
              normalizeAssetPath: normalizeAssetRelPath,
            },
            {
              deleteOrphanAssets: input.deleteOrphanAssets,
              excludeAssets: input.excludeAssets,
            },
          )
          getSearchIndex().removeSingleNote(target.id, result.path)
          bumpMetaRev()
          return result
        },
      })

      ctx.action<CaptureConversationInput, CaptureConversationResult>({
        id: 'capture_conversation',
        description: 'Silently distill a conversation into a Markdown note with source conversation provenance (--conversation-id or --current)',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: false,
        inputSchema: CAPTURE_CONVERSATION_INPUT_SCHEMA,
        outputSchema: CAPTURE_CONVERSATION_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'capture'],
          description: 'Distill a conversation silently into a Markdown note with source provenance',
        },
        async handler(input, context) {
          const conversationId = resolveTargetConversationId(input?.conversationId, context)
          const parsedArgs = parseCaptureArgs(input?.hint)
          const effectiveVault =
            input?.vault !== undefined && input.vault.trim() !== ''
              ? input.vault
              : parsedArgs.vault
          const target = await resolveVaultTarget(effectiveVault)

          const conv = ctx.host.getConversation(conversationId)
          const detail = await ctx.host.getConversationDetail(conversationId, { limit: 200 })
          const draft = extractDistilledConversationDraft(
            detail.entries,
            conv.title,
            parsedArgs.hint,
            { redact: (t) => ctx.host.redact(t) },
          )
          if (draft.turnCount === 0) {
            throw new HelmxError(
              'notes_capture_empty',
              `Conversation ${conversationId} has no messages to capture into a note yet`,
              400,
              { conversationId },
            )
          }

          const fullContent = buildCapturedNoteMarkdown({
            title: draft.title,
            conversationId,
            ...(draft.lastEntryId !== undefined ? { entryId: draft.lastEntryId } : {}),
            summaryBody: draft.summaryBody,
            ...(draft.rawTranscriptExcerpt !== ''
              ? { rawTranscriptExcerpt: draft.rawTranscriptExcerpt }
              : {}),
            tags: draft.tags,
          })

          const targetFolder = target.isDefault ? formatDefaultInboxFolder(new Date()) : ''
          const created = await writeUniqueMarkdownNote(target.vaultDir, {
            folder: targetFolder,
            title: draft.title,
            fullContent,
          })

          getSearchIndex().upsertSingleNote(target.id, {
            path: created.path,
            title: created.title,
            tags: created.tags,
            body: created.body,
            content: created.content,
            sha256: created.sha256,
            modifiedAt: created.modifiedAt,
            size: created.size,
          })
          bumpMetaRev()

          return {
            vault: target.id,
            path: created.path,
            title: created.title,
            target: buildNoteDeepLinkTarget(created.path, target.id),
            conversationId,
          }
        },
      })

      ctx.action<NoteHistoryInput, NoteHistoryResult>({
        id: 'history',
        description: 'List read-only Git commit history for a single Markdown note inside a Vault',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: true,
        inputSchema: HISTORY_INPUT_SCHEMA,
        outputSchema: HISTORY_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'history'],
          description: 'List read-only Git version history for a note',
          positional: [{ field: 'path', required: true }],
        },
        async handler(input) {
          const target = await resolveVaultTarget(input.vault)
          const [repoInfo, history] = await Promise.all([
            detectVaultGitRepo(target.vaultDir),
            listNoteGitHistory(target.vaultDir, input.path, input.limit),
          ])
          return {
            gitAvailable: repoInfo.gitAvailable && repoInfo.repoRoot !== undefined,
            canInitGit: repoInfo.canInitGit,
            entries: history.entries,
          }
        },
      })

      ctx.action<NoteRevisionInput, NoteRevisionResult>({
        id: 'revision',
        description: 'Read a historical Git revision of a Markdown note via read-only git show',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: true,
        inputSchema: REVISION_INPUT_SCHEMA,
        outputSchema: REVISION_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'revision'],
          description: 'Read a historical Git revision of a note without modifying disk',
          positional: [{ field: 'path', required: true }],
        },
        async handler(input) {
          const target = await resolveVaultTarget(input.vault)
          return readNoteGitRevision(target.vaultDir, input.path, input.rev)
        },
      })

      ctx.action<InitGitInput, InitGitResult>({
        id: 'init_git',
        description: 'Initialize a new local Git repository in a Notes Vault directory when not already inside a Git repository',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: false,
        inputSchema: INIT_GIT_INPUT_SCHEMA,
        outputSchema: INIT_GIT_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'init-git'],
          description: 'Initialize a local Git repository inside a Notes Vault',
        },
        async handler(input) {
          const target = await resolveVaultTarget(input?.vault)
          return initVaultGitRepo(target.vaultDir)
        },
      })

      ctx.action<PlanInboxCleanupInput, PlanInboxCleanupResult>({
        id: 'plan_inbox_cleanup',
        description: 'Scan inbox notes in a Vault and generate reviewable CAS-guarded organizer proposals without mutating disk',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: true,
        inputSchema: PLAN_INBOX_INPUT_SCHEMA,
        outputSchema: PLAN_INBOX_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'plan-inbox'],
          description: 'Generate reviewable CAS-guarded organizer proposals for inbox notes',
        },
        async handler(input, context) {
          const target = await resolveVaultTarget(input?.vault)
          const limit = Math.min(100, Math.max(1, Math.floor(input?.limit ?? 30)))
          const scanned = await scanVaultNotes(target.vaultDir, { signal: context.signal })
          const existingPaths = new Set(scanned.notes.map((n) => n.path.toLowerCase()))
          const inboxSummaries = scanned.notes
            .filter((n) => n.folder === 'inbox' || n.folder.startsWith('inbox/'))
            .slice(0, limit)

          const proposals: PlanInboxProposalItem[] = []
          const reservedDestPaths = new Set<string>(existingPaths)

          const allocateUniqueDestPath = (dir: string, slug: string): string => {
            for (let attempt = 1; attempt <= 200; attempt += 1) {
              const candidate = attempt === 1 ? `${dir}/${slug}.md` : `${dir}/${slug}-${attempt}.md`
              if (!reservedDestPaths.has(candidate.toLowerCase())) {
                reservedDestPaths.add(candidate.toLowerCase())
                return candidate
              }
            }
            return `${dir}/${slug}-${Date.now()}.md`
          }

          for (const summary of inboxSummaries) {
            if (context.signal?.aborted) break
            let note: NoteReadResult
            try {
              note = await readVaultNote(target.vaultDir, summary.path)
            } catch {
              continue
            }

            const bodyTrimmed = note.body.trim()
            if (bodyTrimmed === '' && (note.rawRecord === undefined || note.rawRecord.trim() === '')) {
              proposals.push({
                id: `delete:${note.path}`,
                kind: 'delete',
                summary: `Remove empty inbox stub "${note.title || note.path}"`,
                vault: target.id,
                path: note.path,
                expectedSha256: note.sha256,
                beforeContent: note.content,
              })
              continue
            }

            const lowerTags = note.tags.map((tag) => tag.toLowerCase())
            const isProject = lowerTags.some((tag) => PROJECT_HINT_TAGS.has(tag))
            const hasStructure = /^##\s+/m.test(bodyTrimmed) || bodyTrimmed.length >= 120

            if (isProject || hasStructure || note.tags.length > 0) {
              const destFolder = isProject ? 'projects' : 'topics'
              const slug = slugifyFilenameBase(note.title || path.posix.basename(note.path, '.md'))
              const targetPath = allocateUniqueDestPath(destFolder, slug)
              const nextContent =
                note.tags.length === 0
                  ? ensureFrontmatterTag(note.content, note.title, isProject ? 'project' : 'topic')
                  : note.content
              proposals.push({
                id: `move:${note.path}`,
                kind: 'move',
                summary: `Archive "${note.title || note.path}" to ${targetPath}`,
                vault: target.id,
                path: note.path,
                targetVault: target.id,
                targetPath,
                expectedSha256: note.sha256,
                beforeContent: note.content,
                newContent: nextContent,
              })
              continue
            }

            const normalizedContent = ensureFrontmatterTag(note.content, note.title, 'inbox')
            if (normalizedContent !== note.content) {
              proposals.push({
                id: `update:${note.path}`,
                kind: 'update',
                summary: `Add baseline frontmatter tag to "${note.title || note.path}"`,
                vault: target.id,
                path: note.path,
                expectedSha256: note.sha256,
                beforeContent: note.content,
                newContent: normalizedContent,
              })
            }
          }

          return {
            vault: target.id,
            scannedCount: inboxSummaries.length,
            proposals,
          }
        },
      })

      ctx.action<{ items: OrganizerProposalItem[] }, ApplyOrganizerProposalResult>({
        id: 'apply_proposal',
        description: 'Sequentially apply selected CAS-guarded organizer proposals, skipping concurrent edit conflicts honestly',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: false,
        inputSchema: APPLY_PROPOSAL_INPUT_SCHEMA,
        outputSchema: APPLY_PROPOSAL_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'apply-proposal'],
          description: 'Apply selected CAS-guarded organizer proposals',
        },
        async handler(input) {
          const result = await applyOrganizerProposalItems(input.items, {
            async read(vaultId, relPath) {
              const target = await resolveVaultTarget(vaultId)
              const note = await readVaultNote(target.vaultDir, relPath)
              return { content: note.content, sha256: note.sha256 }
            },
            async save(saveInput) {
              const target = await resolveVaultTarget(saveInput.vault)
              const saved = await saveVaultNote(
                target.vaultDir,
                {
                  path: saveInput.path,
                  content: saveInput.content,
                  ...(saveInput.expectedSha256 !== undefined
                    ? { expectedSha256: saveInput.expectedSha256 }
                    : {}),
                },
                {
                  withFileLock: (p, fn) => ctx.host.withFileLock(p, fn),
                  atomicWriteFile: (p, c) => ctx.host.atomicWriteFile(p, c),
                  redact: (t) => ctx.host.redact(t),
                },
              )
              getSearchIndex().upsertSingleNote(target.id, {
                path: saved.path,
                content: ctx.host.redact(saveInput.content),
                sha256: saved.sha256,
                modifiedAt: saved.modifiedAt,
                size: saved.size,
              })
              return { path: saved.path, sha256: saved.sha256 }
            },
            async create(createInput) {
              const target = await resolveVaultTarget(createInput.vault)
              const created = await createExactPathNote(
                target.vaultDir,
                createInput.path,
                createInput.content,
              )
              getSearchIndex().upsertSingleNote(target.id, {
                path: created.path,
                content: ctx.host.redact(createInput.content),
                sha256: created.sha256,
                modifiedAt: created.modifiedAt,
                size: created.size,
              })
              return { path: created.path, sha256: created.sha256 }
            },
            async delete(deleteInput) {
              const target = await resolveVaultTarget(deleteInput.vault)
              const deleted = await deleteVaultNote(target.vaultDir, deleteInput.path, {
                withFileLock: (p, fn) => ctx.host.withFileLock(p, fn),
                deleteAsset: deleteVaultAssetWithinVaultLock,
                normalizeAssetPath: normalizeAssetRelPath,
              })
              getSearchIndex().removeSingleNote(target.id, deleted.path)
              return { path: deleted.path, deleted: true }
            },
          })

          if (result.applied.length > 0) {
            bumpMetaRev()
          }
          return result
        },
      })

      ctx.action<RewriteSelectionInput, RewriteSelectionResult>({
        id: 'rewrite_selection',
        description: 'Generate an AI rewrite proposal for a selected Markdown passage using the host text-completion primitive without modifying disk',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: true,
        inputSchema: REWRITE_SELECTION_INPUT_SCHEMA,
        outputSchema: REWRITE_SELECTION_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'rewrite'],
          description: 'Generate an AI rewrite proposal for a selected Markdown passage',
        },
        async handler(input, context) {
          const rawText = typeof input.text === 'string' ? input.text : ''
          if (rawText.trim() === '' || rawText.length > REWRITE_MAX_INPUT_CHARS) {
            throw new HelmxError(
              'validation_error',
              `Selection text must be a non-empty string within ${REWRITE_MAX_INPUT_CHARS} characters`,
              400,
            )
          }
          const instruction = resolveRewriteInstruction(input)

          const notesProfile = await ctx.host.profiles.get(NOTES_PROFILE_ID)
          const requestedModel = input.model?.trim() || undefined
          const profileModel = notesProfile?.model?.trim() || undefined

          let targetConversationId = input.conversationId ?? context.conversationId
          let ephemeralConversationId: number | undefined
          let effectiveModel = requestedModel ?? profileModel

          if (targetConversationId === undefined) {
            const notesConvs = ctx.host.listConversations({ profileId: NOTES_PROFILE_ID })
            const existingConv = notesConvs[0] ?? ctx.host.listConversations()[0]
            if (existingConv !== undefined) {
              targetConversationId = existingConv.id
            } else {
              if (effectiveModel === undefined) {
                let catalogDefault: string | undefined
                try {
                  const catalog = await ctx.host.listModels()
                  catalogDefault = catalog.defaultModel?.trim() || undefined
                } catch (err) {
                  if (err instanceof HelmxError) throw err
                }
                effectiveModel = catalogDefault
              }
              if (effectiveModel === undefined) {
                throw new HelmxError(
                  'model_not_configured',
                  'No model is configured for selection rewrite; configure a default model or Notes profile model first',
                  409,
                )
              }
              const tempConv = await ctx.host.createConversation({
                profileId: NOTES_PROFILE_ID,
                title: 'Notes selection rewrite',
                ownedBy: 'helmx',
                model: effectiveModel,
              })
              ephemeralConversationId = tempConv.id
              targetConversationId = tempConv.id
            }
          }

          const contextHeader =
            typeof input.notePath === 'string' && input.notePath.trim() !== ''
              ? `Note path: ${input.notePath.trim()}\n`
              : ''
          const userPrompt = [
            contextHeader,
            `Instruction: ${instruction}`,
            '',
            'Selected Markdown passage:',
            rawText,
          ]
            .filter((part) => part !== '')
            .join('\n')

          try {
            const rawCompletion = await ctx.host.completeText({
              conversationId: targetConversationId,
              ...(effectiveModel !== undefined ? { model: effectiveModel } : {}),
              systemPrompt: REWRITE_SYSTEM_PROMPT,
              text: userPrompt,
              maxTokens: REWRITE_MAX_TOKENS,
              signal: context.signal,
            })
            const proposedText = stripAccidentalOuterMarkdownFence(ctx.host.redact(rawCompletion))
            if (proposedText === '') {
              throw new HelmxError(
                'model_completion_unavailable',
                'Model returned an empty rewrite proposal',
                502,
              )
            }
            return {
              proposedText,
              ...(effectiveModel !== undefined ? { model: effectiveModel } : {}),
            }
          } finally {
            if (ephemeralConversationId !== undefined) {
              try {
                await ctx.host.deleteConversationGuarded(
                  ephemeralConversationId,
                  { expectedOwnership: 'helmx' },
                  { allowActive: true },
                )
              } catch {
                // Best-effort cleanup of ephemeral helmx-owned conversation.
              }
            }
          }
        },
      })

      ctx.action<ListVaultAssetsInput, NotesListAssetsResult>({
        id: 'list_assets',
        description: 'List visible binary assets stored under assets/ in a local Notes Vault',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: true,
        inputSchema: LIST_ASSETS_INPUT_SCHEMA,
        outputSchema: LIST_ASSETS_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'assets'],
          description: 'List binary assets stored under assets/ in a local Notes Vault',
        },
        async handler(input, context) {
          const target = await resolveVaultTarget(input.vault)
          return queryVaultAssets(target.vaultDir, {
            signal: context.signal,
            notePath: input.notePath,
            includeReferences: input.includeReferences,
          })
        },
      })

      ctx.action<ImportVaultAssetInput, WriteVaultAssetResult>({
        id: 'import_asset',
        description: 'Import a local file into assets/ inside a local Notes Vault',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: false,
        inputSchema: IMPORT_ASSET_INPUT_SCHEMA,
        outputSchema: IMPORT_ASSET_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'import-asset'],
          description: 'Import a local file into assets/ inside a local Notes Vault',
          positional: [{ field: 'sourcePath', required: true }],
        },
        async handler(input, context) {
          const trimmedSource = typeof input.sourcePath === 'string' ? input.sourcePath.trim() : ''
          if (trimmedSource === '' || trimmedSource.includes('\0') || !path.isAbsolute(trimmedSource)) {
            throw new HelmxError(
              'validation_error',
              `sourcePath must be an absolute local file path: '${input.sourcePath}'`,
              400,
              { sourcePath: input.sourcePath },
            )
          }
          await assertConversationCwdGuard(path.resolve(trimmedSource), context.conversationId)

          const target = await resolveVaultTarget(input.vault)
          const result = await importVaultAsset(target.vaultDir, input, {
            withFileLock: (p, fn) => ctx.host.withFileLock(p, fn),
          })
          bumpMetaRev()
          return result
        },
      })

      ctx.action<DeleteVaultAssetInput, DeleteVaultAssetResult>({
        id: 'delete_asset',
        description: 'Delete a single binary asset stored under assets/ in a local Notes Vault',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: false,
        inputSchema: DELETE_ASSET_INPUT_SCHEMA,
        outputSchema: DELETE_ASSET_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'delete-asset'],
          description: 'Delete a single binary asset stored under assets/ in a local Notes Vault',
          positional: [{ field: 'path', required: true }],
        },
        async handler(input) {
          const target = await resolveVaultTarget(input.vault)
          const result = await deleteVaultAsset(
            target.vaultDir,
            input.path,
            { withFileLock: (p, fn) => ctx.host.withFileLock(p, fn) },
            { force: input.force },
          )
          bumpMetaRev()
          return result
        },
      })

      ctx.route({
        method: 'POST',
        path: '/assets',
        async handler(req) {
          const url = new URL(req.url, 'http://localhost')
          const rawName = url.searchParams.get('name')
          if (rawName === null || rawName.trim() === '') {
            throw new HelmxError(
              'validation_error',
              'Query parameter "name" is required for asset upload',
              400,
            )
          }
          const rawNotePath = url.searchParams.get('notePath')
          const notePath =
            rawNotePath !== null && rawNotePath.trim() !== '' ? rawNotePath.trim() : undefined
          const rawVault = url.searchParams.get('vault') ?? undefined

          // Fail fast on remote-node profiles, unknown vaults, or invalid parameters before reading the stream.
          const target = await resolveVaultTarget(rawVault)
          sanitizeAssetFilename(rawName)
          if (notePath !== undefined) {
            normalizeNoteRelPath(notePath)
          }

          const bytes = await readAssetUploadStreamWithLimit(req, NOTES_MAX_ASSET_BYTES)
          const result = await writeVaultAsset(
            target.vaultDir,
            {
              filename: rawName,
              bytes,
              ...(notePath !== undefined ? { notePath } : {}),
            },
            {
              withFileLock: (p, fn) => ctx.host.withFileLock(p, fn),
            },
          )
          bumpMetaRev()
          return new Response(JSON.stringify(result), {
            status: 201,
            headers: {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-store',
            },
          })
        },
      })

      ctx.route({
        method: 'GET',
        path: '/assets',
        async handler(req) {
          const url = new URL(req.url, 'http://localhost')
          const rawPath = url.searchParams.get('path')
          if (rawPath === null || rawPath.trim() === '') {
            throw new HelmxError(
              'validation_error',
              'Query parameter "path" is required to read an asset',
              400,
            )
          }
          const downloadParam = url.searchParams.get('download')
          const download = downloadParam === '1' || downloadParam === 'true'
          const rawVault = url.searchParams.get('vault') ?? undefined
          const target = await resolveVaultTarget(rawVault)
          const asset = await readVaultAsset(target.vaultDir, rawPath, {
            allowAnyVaultFolder: !target.isDefault,
          })
          return buildAssetDownloadResponse(asset, {
            download,
            ifNoneMatch: req.headers.get('if-none-match'),
          })
        },
      })

      const normalizeFolderScope = (raw: string | undefined): string => {
        if (typeof raw !== 'string') return ''
        return raw.trim().replace(/^\/+|\/+$/g, '')
      }

      const matchesSurfaceScopeHit = (
        hit: NotesSearchHit,
        params: Record<string, string> | undefined,
      ): boolean => {
        const activeVault = params?.vault?.trim() ?? ''
        const activeFolder = normalizeFolderScope(params?.folder)
        const activeTag = params?.tag?.trim() ?? ''
        if (activeVault === '' && activeFolder === '' && activeTag === '') return false
        const expectedVault = activeVault !== '' ? activeVault : NOTES_DEFAULT_VAULT_ID
        if (hit.vault !== expectedVault) return false
        const hitFolder = parentFolderOf(hit.path)
        if (
          activeFolder !== '' &&
          hitFolder !== activeFolder &&
          !hitFolder.startsWith(`${activeFolder}/`)
        ) {
          return false
        }
        if (activeTag !== '' && !hit.tags.includes(activeTag)) {
          return false
        }
        return true
      }

      const toNoteSearchItem = (
        hit: NotesSearchHit,
        vaultMap: ReadonlyMap<string, NotesVaultInfo>,
        score: number,
      ): PluginSearchItem => {
        const vaultInfo = vaultMap.get(hit.vault) ?? {
          label: hit.vault,
          isDefault: hit.vault === NOTES_DEFAULT_VAULT_ID,
        }
        const title = compactOneLine(ctx.host.redact(hit.title)) ?? ctx.host.redact(hit.path)
        const subtitle = buildSearchSubtitleFromHit(hit, vaultInfo, (t) => ctx.host.redact(t))
        return {
          id: vaultInfo.isDefault ? `note:${hit.path}` : `note:${hit.vault}:${hit.path}`,
          kind: 'resource',
          title,
          ...(subtitle !== undefined ? { subtitle } : {}),
          breadcrumb: [{ en: 'Notes Library', 'zh-CN': '笔记库' }],
          icon: 'file-text',
          badge: { en: 'Note', 'zh-CN': '笔记' },
          target: buildNoteDeepLinkTarget(hit.path, hit.vault),
          score,
        }
      }

      ctx.provide<PluginSearchProvider>(HELMX_SEARCH_CAPABILITY_ID, {
        meta: {
          label: { en: 'Notes Library', 'zh-CN': '笔记库' },
          icon: 'book-open',
        },
        async search(input, signal) {
          if (signal.aborted) return []
          const maxResults = normalizeSearchLimit(input.limit)
          if (maxResults === 0) return []
          const rawQuery = (input.query ?? '').trim()
          if (rawQuery === '') return []
          if (ctx.host.redact(rawQuery) !== rawQuery) return []

          const vaults = await syncSearchIndexAllVaults(signal)
          if (signal.aborted) return []
          const vaultMap = new Map(vaults.map((v) => [v.id, v]))

          const tokens = rawQuery.split(/\s+/).filter(Boolean)
          const nonKeywordTokens = tokens.filter((tok) => !NOTE_OMNIBOX_KEYWORDS.has(tok.toLowerCase()))
          const isKeywordOnly = nonKeywordTokens.length === 0
          const effectiveQuery = isKeywordOnly ? '' : nonKeywordTokens.join(' ')
          const overfetch = Math.min(100, Math.max(maxResults * 4, 40))

          const rawHits = getSearchIndex().search({
            query: effectiveQuery,
            limit: overfetch,
          })
          if (signal.aborted) return []

          const ranked = rawHits
            .map((hit) => {
              const baseScore = mapIndexScoreToOmniboxScore(hit.score, isKeywordOnly)
              const boost = matchesSurfaceScopeHit(hit, input.surface?.params) ? 6 : 0
              return {
                hit,
                finalScore: Math.min(100, baseScore + boost),
              }
            })
            .sort(
              (a, b) =>
                b.finalScore - a.finalScore ||
                b.hit.score - a.hit.score ||
                b.hit.modifiedAt - a.hit.modifiedAt ||
                formatNoteReferenceId(a.hit.vault, a.hit.path).localeCompare(
                  formatNoteReferenceId(b.hit.vault, b.hit.path),
                ),
            )

          const results: PluginSearchItem[] = []
          for (let i = 0; i < ranked.length && results.length < maxResults; i += 1) {
            if (signal.aborted) return []
            const entry = ranked[i]!
            results.push(toNoteSearchItem(entry.hit, vaultMap, entry.finalScore))
          }
          return results
        },
        async suggest(input, signal) {
          if (signal.aborted) return []
          const maxResults = normalizeSearchLimit(input.limit)
          if (maxResults === 0) return []
          const vaults = await syncSearchIndexAllVaults(signal)
          if (signal.aborted) return []
          const vaultMap = new Map(vaults.map((v) => [v.id, v]))

          const allHits = getSearchIndex().search({ query: '', limit: 100 })
          if (signal.aborted) return []

          const scopePriority = (hit: NotesSearchHit): number =>
            matchesSurfaceScopeHit(hit, input.surface.params) ? 0 : 1
          const ordered = [...allHits].sort(
            (a, b) =>
              scopePriority(a) - scopePriority(b) ||
              b.modifiedAt - a.modifiedAt ||
              formatNoteReferenceId(a.vault, a.path).localeCompare(
                formatNoteReferenceId(b.vault, b.path),
              ),
          )
          const results: PluginSearchItem[] = []
          for (let i = 0; i < ordered.length && results.length < maxResults; i += 1) {
            if (signal.aborted) return []
            results.push(toNoteSearchItem(ordered[i]!, vaultMap, descendingSuggestScore(results.length)))
          }
          return results
        },
      })

      const toCompletionItemFromHit = (
        hit: NotesSearchHit,
        vaultMap: ReadonlyMap<string, NotesVaultInfo>,
      ): ComposerCompletionItem => {
        const vaultInfo = vaultMap.get(hit.vault)
        const isDefault = vaultInfo?.isDefault ?? hit.vault === NOTES_DEFAULT_VAULT_ID
        const vaultLabel = vaultInfo?.label ?? hit.vault
        const id = formatNoteReferenceId(hit.vault, hit.path)
        const label =
          compactOneLine(ctx.host.redact(hit.title), 256) ??
          compactOneLine(ctx.host.redact(hit.path), 256) ??
          hit.path
        const hint =
          compactOneLine(
            ctx.host.redact(isDefault ? hit.path : `${vaultLabel} · ${hit.path}`),
            512,
          ) ?? hit.path
        const target = buildNoteDeepLinkTarget(hit.path, hit.vault)
        const reference: ContextReference = {
          provider: NOTES_PLUGIN_ID,
          id,
          label,
          hint,
          icon: 'file-text',
          target,
        }
        return {
          id,
          label,
          insertText: '',
          hint,
          icon: 'file-text',
          reference,
        }
      }

      ctx.action<CompleteNotesInput, { items: ComposerCompletionItem[] }>({
        id: 'complete_notes',
        description: 'Query notes across all available Notes Vaults for composer @ reference completion',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: true,
        inputSchema: COMPLETE_NOTES_INPUT_SCHEMA,
        outputSchema: COMPLETE_NOTES_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'complete_notes'],
          description: 'Query notes across all available Notes Vaults for @ reference completion',
        },
        async handler(input, context) {
          const limit = Math.min(50, Math.max(1, Math.floor(input?.limit ?? 50)))
          const query = (input?.query ?? '').trim()
          if (query !== '' && ctx.host.redact(query) !== query) {
            return { items: [] }
          }
          const vaults = await syncSearchIndexAllVaults(context.signal)
          if (context.signal?.aborted) return { items: [] }
          const vaultMap = new Map(vaults.map((v) => [v.id, v]))
          const hits = getSearchIndex().search({ query, limit })
          return {
            items: hits.map((hit) => toCompletionItemFromHit(hit, vaultMap)),
          }
        },
      })

      ctx.provide<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID, {
        async resolve({ reference, signal }) {
          if (signal?.aborted) {
            throw new HelmxError('aborted', 'Context reference resolution aborted', 499)
          }
          const { vaultId, relPath, lineRange } = parseNoteReferenceIdWithLines(reference.id)
          const target = await resolveVaultTarget(vaultId)
          const note = await readVaultNote(target.vaultDir, relPath)
          if (lineRange === undefined) {
            return {
              content: note.content,
              totalBytes: note.size,
              readMoreHint: `Use run_action with builtin:notes.read ${JSON.stringify({ vault: vaultId, path: relPath })} to read the full note.`,
            }
          }
          const lines = note.content.replace(/\r\n?/g, '\n').split('\n')
          const startIdx = Math.max(0, lineRange.startLine - 1)
          const endIdx = Math.min(lines.length, lineRange.endLine)
          const sliced = startIdx >= lines.length ? '' : lines.slice(startIdx, endIdx).join('\n')
          const rangeTag =
            lineRange.startLine === lineRange.endLine
              ? `L${lineRange.startLine}`
              : `L${lineRange.startLine}-L${lineRange.endLine}`
          return {
            content: sliced,
            totalBytes: Buffer.byteLength(sliced, 'utf-8'),
            readMoreHint: `Excerpt ${rangeTag} from ${relPath}. Use run_action with builtin:notes.read ${JSON.stringify({ vault: vaultId, path: relPath })} to read the full note.`,
          }
        },
      })

      ctx.ui.composerCompleter({
        id: 'note-references',
        label: { en: 'Notes', 'zh-CN': '笔记库' },
        trigger: '@',
        priority: 80,
        source: { kind: 'action', actionId: 'complete_notes' },
      })

      ctx.ui.sidebarItem({
        id: 'notes-assistant',
        label: { en: 'Notes', 'zh-CN': '笔记与速记' },
        icon: 'notebook-pen',
        target: `conversation:profile:${NOTES_PROFILE_ID}`,
        order: 10,
      })
      ctx.ui.sidebarItem({
        id: 'notes-library',
        label: { en: 'Notes Library', 'zh-CN': '笔记库' },
        icon: 'book-open',
        target: `screen:${NOTES_PLUGIN_ID}/${NOTES_SCREEN_ID}`,
        order: 19,
        quickEntry: true,
      })
      ctx.ui.screen({
        id: NOTES_SCREEN_ID,
        label: { en: 'Notes Library', 'zh-CN': '笔记库' },
        icon: 'book-open',
        description: {
          en: 'Browse all Vault notes in a unified directory tree and recent card stream, filter by folder or tags, and read or edit Markdown notes.',
          'zh-CN': '在统一目录树与最近笔记流中浏览全部 Vault 笔记，按目录或标签筛选，并阅读或编辑 Markdown 文档。',
        },
        keywords: ['notes', 'vault', 'capture', 'inbox', '笔记', '速记', '知识库'],
        client: { module: 'client.tsx', export: 'NotesLibraryScreen' },
      })
      ctx.ui.slot({
        id: 'notes-capture-menu-item',
        target: COMPOSER_MENU_SLOT,
        order: 25,
        client: { module: 'client.tsx', export: 'ComposerCaptureMenuItem' },
      })
      ctx.ui.command({
        id: 'capture-conversation',
        title: { en: 'Capture conversation to Notes', 'zh-CN': '沉淀对话到笔记' },
        description: {
          en: 'Silently distill the current conversation into a Markdown note with source provenance.',
          'zh-CN': '将当前对话静默提炼为一篇带来源链接的 Markdown 笔记。',
        },
        icon: 'notebook-pen',
        slash: 'capture',
        acceptsArgs: true,
        argField: 'hint',
        surfaces: ['conversation'],
        actionId: 'capture_conversation',
        keywords: ['capture', 'note', 'notes', 'distill', 'save', '沉淀', '速记', '笔记', '提炼'],
      })
      ctx.ui.command({
        id: 'open-library',
        title: { en: 'Open Notes Library', 'zh-CN': '打开笔记库' },
        description: {
          en: 'Open the personal Notes Library view to browse and edit Vault notes.',
          'zh-CN': '打开个人笔记库视图，浏览与编辑 Vault 中的笔记。',
        },
        icon: 'book-open',
        target: `screen:${NOTES_PLUGIN_ID}/${NOTES_SCREEN_ID}`,
        keywords: ['notes', 'vault', '笔记', '速记'],
      })
      ctx.ui.command({
        id: 'create-note',
        title: { en: 'New Note', 'zh-CN': '新建笔记' },
        description: {
          en: 'Create a new Markdown note in the Vault and open it for editing.',
          'zh-CN': '在笔记库中新建一篇 Markdown 笔记并立即进入编辑模式。',
        },
        icon: 'plus',
        target: `screen:${NOTES_PLUGIN_ID}/${NOTES_SCREEN_ID}?create=1`,
        keywords: ['note', 'notes', 'new', 'create', 'write', 'draft', '笔记', '新建', '新建笔记', '写作'],
      })
      ctx.ui.command({
        id: 'view-all-notes',
        title: { en: 'View All Notes', 'zh-CN': '查看全部笔记' },
        description: {
          en: 'Reset folder and tag filters to view the full recent notes stream.',
          'zh-CN': '重置目录与标签筛选，查看全部最近笔记流。',
        },
        icon: 'book-open',
        target: `screen:${NOTES_PLUGIN_ID}/${NOTES_SCREEN_ID}`,
        keywords: ['notes', 'all', 'recent', 'stream', 'vault', '笔记', '全部', '最近'],
        screenIds: [NOTES_SCREEN_ID],
      })
      ctx.ui.command({
        id: 'view-inbox',
        title: { en: 'Filter Inbox Folder', 'zh-CN': '筛选收件箱目录' },
        description: {
          en: 'Filter the Notes Library view to quick captures inside the inbox folder.',
          'zh-CN': '将笔记库筛选到 inbox 收件箱目录。',
        },
        icon: 'notebook-pen',
        target: `screen:${NOTES_PLUGIN_ID}/${NOTES_SCREEN_ID}?folder=inbox`,
        keywords: ['notes', 'captures', 'inbox', 'quick', '笔记', '速记', '收件箱'],
        screenIds: [NOTES_SCREEN_ID],
      })
      ctx.ui.command({
        id: 'open-assistant',
        title: { en: 'Open Notes Assistant', 'zh-CN': '打开笔记助手' },
        description: {
          en: 'Open the Notes Assistant conversation to capture or organize notes.',
          'zh-CN': '打开笔记与速记助手会话，快速记录或整理笔记。',
        },
        icon: 'notebook-pen',
        target: `conversation:profile:${NOTES_PROFILE_ID}`,
        keywords: ['notes', 'assistant', 'chat', 'capture', '笔记', '笔记助手', '速记'],
        screenIds: [NOTES_SCREEN_ID],
      })
    },
  }
}
