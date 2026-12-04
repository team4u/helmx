/**
 * `builtin:notes`: personal AI-Native Knowledge Hub & Quick Captures assistant,
 * managed `notes` profile and skill bootstrap, full cross-node local & remote
 * Vaults via `ScopedNodeFs` / `scanNodeTree` / `readOnlyGitHistory`, plugin-isolated
 * SQLite FTS5 + backlinks search index with offline preservation, debounced `.md`-only
 * auto-commit on default own-repo vaults, AI-native silent `/capture` distillation,
 * AI-native reviewable inbox organizer proposals (including atomic `merge`),
 * stateless transient AI selection rewrite, and `Mod+K` Omnibox note search.
 */
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import {
  COMPOSER_MENU_SLOT,
  HELMX_CONTEXT_RESOLVER_CAPABILITY_ID,
  HELMX_SEARCH_CAPABILITY_ID,
  HelmxError,
  normalizeTargetPath,
  pathRulesForShape,
  type ComposerCompletionItem,
  type ContextReference,
  type ConversationEntry,
  type HelmxHostProfilesPort,
  type PluginContextResolver,
  type PluginDefinition,
  type PluginSearchItem,
  type PluginSearchProvider,
  type ScopedNodeFs,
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
  type PlanInboxMergeSource,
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
  CAPTURE_DISTILL_SYSTEM_PROMPT,
  buildCapturedNoteMarkdown,
  extractDistilledConversationDraft,
  extractSourceConversationFromFields,
  formatSourceConversationUrl,
  parseCaptureArgs,
  parseCaptureModelOutput,
  parseSourceConversationUrl,
  prepareConversationTranscriptForCapture,
  type ParsedCaptureModelOutput,
  type PreparedCaptureTranscript,
} from './notes/capture.js'
import {
  detectVaultGitRepo,
  detectVaultGitRepoViaHost,
  initVaultGitRepo,
  initVaultGitRepoViaHost,
  listNoteGitHistory,
  listNoteGitHistoryViaHost,
  readNoteGitRevision,
  readNoteGitRevisionViaHost,
} from './notes/git-history.js'
import {
  buildRelativeNoteMarkdownLink,
  extractStandardMarkdownNoteLinks,
} from './notes/markdown-links.js'
import {
  APPLY_PROPOSAL_INPUT_SCHEMA,
  APPLY_PROPOSAL_OUTPUT_SCHEMA,
  ORGANIZER_PLAN_SYSTEM_PROMPT,
  applyOrganizerProposalItems,
  computeLineDiff,
  parseOrganizerModelPlan,
  updateNoteFrontmatterPreservingBody,
  type ApplyOrganizerProposalResult,
  type OrganizerMergeSource,
  type OrganizerProposalItem,
} from './notes/organizer.js'
import {
  NOTES_SEARCH_INDEX_FILENAME,
  NotesSearchIndex,
  resolveNotesIndexDbPath,
  type NotesIndexScanCandidate,
  type NotesIndexVaultSyncTarget,
  type NotesSearchHit,
} from './notes/search-index.js'
import {
  assertNoVaultOverlapOnNode,
  buildNoteDeepLinkTarget,
  deriveVaultIdFromPath,
  formatNoteReferenceId,
  isCrossOsPathInsideRoot,
  normalizeNodeIdParam,
  normalizeVaultIdParam,
  parseNoteReferenceId,
  readVaultSources,
  resolveCanonicalPathBestEffort,
  resolveVaultPathShape,
  stripNonRootTrailingSeparator,
  validateAbsoluteDirPathForNode,
  validateExternalVaultId,
  validateVaultLabel,
} from './notes/sources.js'
import {
  createExactPathNoteWithFs,
  createVaultNoteWithFs,
  deleteVaultNoteWithFs,
  normalizeNoteFolderRelPath,
  normalizeNoteRelPath,
  readVaultNoteWithFs,
  saveVaultNoteWithFs,
  scanVaultNotesWithFs,
  writeUniqueMarkdownNoteWithFs,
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
  buildAssetStreamDownloadResponse,
  buildRelativeAssetMarkdownLink,
  computeRelativeAssetPath,
  deleteVaultAssetWithFs,
  deleteVaultAssetWithinVaultLockWithFs,
  importVaultAssetWithFs,
  isInlineSafeMime,
  normalizeAssetRelPath,
  openVaultAssetStreamWithFs,
  queryVaultAssetsWithFs,
  readAssetUploadStreamWithLimit,
  sanitizeAssetFilename,
  sniffAssetMime,
  writeVaultAssetWithFs,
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
  CAPTURE_DISTILL_SYSTEM_PROMPT,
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
  ORGANIZER_PLAN_SYSTEM_PROMPT,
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
  buildAssetStreamDownloadResponse,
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
  normalizeNodeIdParam,
  normalizeVaultIdParam,
  parseCaptureArgs,
  parseCaptureModelOutput,
  parseNoteReferenceId,
  parseOrganizerModelPlan,
  parseSourceConversationUrl,
  prepareConversationTranscriptForCapture,
  readNoteGitRevision,
  resolveNotesIndexDbPath,
  sanitizeAssetFilename,
  sniffAssetMime,
  updateNoteFrontmatterPreservingBody,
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
  type OrganizerMergeSource,
  type OrganizerProposalItem,
  type ParsedCaptureModelOutput,
  type PlanInboxCleanupInput,
  type PlanInboxCleanupResult,
  type PlanInboxMergeSource,
  type PlanInboxProposalItem,
  type PreparedCaptureTranscript,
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

export interface CreateNotesPluginOptions {
  /** Override auto-commit debounce delay in ms (defaults to 15_000 ms; useful for deterministic unit tests). */
  autoCommitDebounceMs?: number
}

const DEFAULT_AUTO_COMMIT_DEBOUNCE_MS = 15_000
const STOP_FLUSH_TIMEOUT_MS = 3_000
const REMOTE_VAULT_SYNC_TTL_MS = 5_000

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
const CAPTURE_MAX_TOKENS = 4_096
const ORGANIZER_MAX_TOKENS = 4_096
const ORGANIZER_MAX_NOTE_PREVIEW_CHARS = 4_000
const ORGANIZER_MAX_CATALOG_ITEMS = 120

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

async function ensureLocalVaultSubdirs(vaultDir: string): Promise<void> {
  await mkdir(vaultDir, { recursive: true })
  await Promise.all(
    NOTES_VAULT_SUBDIRS.map((sub) => mkdir(path.join(vaultDir, sub), { recursive: true })),
  )
}

function formatDefaultInboxFolder(date: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `inbox/${date.getFullYear()}-${pad(date.getMonth() + 1)}`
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

function buildSearchSubtitleFromHit(
  hit: NotesSearchHit,
  vaultInfo: { label: string; isDefault: boolean; nodeId?: string },
  redact: (text: string) => string,
): string | undefined {
  const parts: string[] = []
  if (!vaultInfo.isDefault) {
    parts.push(
      vaultInfo.nodeId !== undefined && vaultInfo.nodeId !== 'local'
        ? `${vaultInfo.label} (${vaultInfo.nodeId})`
        : vaultInfo.label,
    )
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

function formatAutoCommitMessage(paths: readonly string[]): string {
  if (paths.length === 1) {
    return `notes: update ${paths[0]}`
  }
  return `notes: update ${paths.length} notes`
}

interface ResolvedVaultTarget {
  id: string
  label: string
  nodeId: string
  vaultDir: string
  isDefault: boolean
  fs: ScopedNodeFs
}

export function createNotesPlugin(options: CreateNotesPluginOptions = {}): PluginDefinition {
  const autoCommitDebounceMs = Math.max(
    10,
    Math.floor(options.autoCommitDebounceMs ?? DEFAULT_AUTO_COMMIT_DEBOUNCE_MS),
  )
  const assets = resolvePluginClientAssets(NOTES_PLUGIN_ID, 'notes', 'notes_plugin_client_missing')
  return {
    id: NOTES_PLUGIN_ID,
    name: { en: 'Notes', 'zh-CN': '笔记与速记' },
    description: {
      en: 'Built-in personal Notes & Quick Captures assistant with cross-node Markdown Vaults, full-text FTS5 search, backlinks, Git history, and AI-native conversation capture.',
      'zh-CN': '内置个人笔记与速记助手，支持跨节点 Markdown 笔记库、全文 FTS5 检索、反向链接、Git 版本历史与 AI 原生对话沉淀。',
    },
    icon: 'notebook-pen',
    version: '0.3.0',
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
        autoCommit: {
          type: 'boolean',
          default: true,
          label: { en: 'Auto-commit default Vault notes', 'zh-CN': '默认笔记库自动提交版本' },
          description: {
            en: 'Automatically create debounced Git snapshot commits for Markdown (.md) changes in the default Vault when it is its own Git repository (never commits assets or external vaults).',
            'zh-CN': '当默认笔记库自身为独立 Git 仓库时，对 Markdown（.md）改动防抖自动提交版本快照（绝不提交附件或外挂笔记库）。',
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
      let unsubNodeChanged: (() => void) | null = null

      // Per-vault remote sync TTL tracker (zero background polling).
      const lastVaultSyncMs = new Map<string, number>()

      // Debounced default-vault `.md`-only auto-commit state.
      const dirtyDefaultMdPaths = new Set<string>()
      let autoCommitTimer: ReturnType<typeof setTimeout> | null = null
      let activeAutoCommits = 0
      let autoCommitChain: Promise<void> = Promise.resolve()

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

      const isAutoCommitEnabled = (): boolean => {
        const raw = (ctx.getConfig() as NotesPluginConfig).autoCommit
        return raw !== false
      }

      const isNodeOnline = (nodeId: string): boolean => {
        if (nodeId === 'local') return true
        return ctx.host.nodeIpc.isOnline(nodeId)
      }

      const assertNodeOnline = (nodeId: string): void => {
        if (!isNodeOnline(nodeId)) {
          throw new HelmxError(
            'node_offline',
            `Node '${nodeId}' is offline; cannot access Notes Vault`,
            409,
            { nodeId },
          )
        }
      }

      const resolveDefaultVaultCoordinates = async (): Promise<{ nodeId: string; vaultDir: string }> => {
        const profile = await ctx.host.profiles.get(NOTES_PROFILE_ID)
        const nodeId = profile?.nodeId?.trim() || 'local'
        const profileCwd = profile?.cwd?.trim()
        if (nodeId !== 'local') {
          if (profileCwd === undefined || profileCwd === '') {
            throw new HelmxError(
              'validation_error',
              `Notes profile '${NOTES_PROFILE_ID}' on remote node '${nodeId}' has no cwd configured`,
              400,
              { nodeId, profileId: NOTES_PROFILE_ID },
            )
          }
          const nodePlatform = ctx.host.nodeIpc.nodePlatform?.(nodeId)
          const { normalizedPath } = validateAbsoluteDirPathForNode(profileCwd, nodeId, nodePlatform)
          return { nodeId, vaultDir: normalizedPath }
        }
        if (profileCwd !== undefined && profileCwd !== '') {
          return { nodeId: 'local', vaultDir: path.resolve(profileCwd) }
        }
        const fallbackDir = await resolveDefaultVaultDir(
          ctx.dataDir,
          ctx.host.profiles,
          getConfiguredVaultDir(),
        )
        return { nodeId: 'local', vaultDir: fallbackDir }
      }

      /** Lazily ensure the default vault root & subdirs exist when its host node is online. */
      const ensureDefaultVaultSubdirsIfOnline = async (
        nodeId: string,
        vaultDir: string,
        signal?: AbortSignal,
      ): Promise<void> => {
        if (!isNodeOnline(nodeId)) return
        if (nodeId === 'local') {
          await ensureLocalVaultSubdirs(vaultDir)
          return
        }
        const env = ctx.host.executionEnv(nodeId, vaultDir)
        const { BACKGROUND_CONTEXT, withAbortSignal } = await import('@earendil-works/chord/context')
        const execCtx =
          signal !== undefined ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT
        const shape = resolveVaultPathShape(nodeId, vaultDir, ctx.host.nodeIpc.nodePlatform?.(nodeId))
        const rules = pathRulesForShape(shape)
        await env.createDir(vaultDir, { recursive: true }, execCtx)
        await Promise.all(
          NOTES_VAULT_SUBDIRS.map((sub) =>
            env.createDir(rules.join(vaultDir, sub), { recursive: true }, execCtx),
          ),
        )
      }

      const resolveVaultTarget = async (rawVault?: string): Promise<ResolvedVaultTarget> => {
        const vaultId = normalizeVaultIdParam(rawVault)
        if (vaultId === NOTES_DEFAULT_VAULT_ID) {
          const { nodeId, vaultDir } = await resolveDefaultVaultCoordinates()
          assertNodeOnline(nodeId)
          return {
            id: NOTES_DEFAULT_VAULT_ID,
            label: 'Default Vault',
            nodeId,
            vaultDir,
            isDefault: true,
            fs: ctx.host.scopedFs({ nodeId, rootPath: vaultDir }),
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
        assertNodeOnline(external.nodeId)
        return {
          id: external.id,
          label: external.label,
          nodeId: external.nodeId,
          vaultDir: external.path,
          isDefault: false,
          fs: ctx.host.scopedFs({ nodeId: external.nodeId, rootPath: external.path }),
        }
      }

      const probeVaultExistsWhenOnline = async (
        nodeId: string,
        vaultDir: string,
        signal?: AbortSignal,
      ): Promise<{ online: boolean; exists: boolean }> => {
        const online = isNodeOnline(nodeId)
        if (!online || vaultDir.trim() === '') {
          return { online, exists: false }
        }
        try {
          await ctx.host.scopedFs({ nodeId, rootPath: vaultDir }).canonicalRoot(signal)
          return { online: true, exists: true }
        } catch {
          return { online: true, exists: false }
        }
      }

      const listAllVaults = async (signal?: AbortSignal): Promise<NotesVaultInfo[]> => {
        const profile = await ctx.host.profiles.get(NOTES_PROFILE_ID)
        const defaultNodeId = profile?.nodeId?.trim() || 'local'
        let defaultPath = ''
        if (defaultNodeId !== 'local') {
          defaultPath = profile?.cwd?.trim() ?? ''
        } else {
          const coords = await resolveDefaultVaultCoordinates()
          defaultPath = coords.vaultDir
        }
        const defaultProbe = await probeVaultExistsWhenOnline(defaultNodeId, defaultPath, signal)
        const defaultEntry: NotesVaultInfo = {
          id: NOTES_DEFAULT_VAULT_ID,
          label: 'Default Vault',
          nodeId: defaultNodeId,
          path: defaultPath,
          isDefault: true,
          exists: defaultProbe.exists,
          online: defaultProbe.online,
        }

        const externalSources = readVaultSources(sourcesDoc.get())
        const externalEntries = await Promise.all(
          externalSources.map(async (src): Promise<NotesVaultInfo> => {
            const probe = await probeVaultExistsWhenOnline(src.nodeId, src.path, signal)
            return {
              id: src.id,
              label: src.label,
              nodeId: src.nodeId,
              path: src.path,
              isDefault: false,
              exists: probe.exists,
              online: probe.online,
            }
          }),
        )

        return [defaultEntry, ...externalEntries]
      }

      const makeSyncTargetForVault = (
        vault: { id: string; nodeId: string; path: string },
        signal?: AbortSignal,
      ): NotesIndexVaultSyncTarget => {
        const fs = ctx.host.scopedFs({ nodeId: vault.nodeId, rootPath: vault.path })
        return {
          id: vault.id,
          root: vault.path,
          async listCandidates(): Promise<ReadonlyArray<NotesIndexScanCandidate>> {
            let tree
            try {
              tree = await fs.scanTree(
                {
                  ignoreDirs: [...NOTES_IGNORED_DIR_NAMES],
                  ignoreHidden: true,
                  extensions: ['.md'],
                  maxEntries: NOTES_MAX_SCAN_FILES,
                },
                signal,
              )
            } catch (err) {
              if (err instanceof HelmxError && err.code === 'not_found') return []
              throw err
            }
            const out: NotesIndexScanCandidate[] = []
            for (const entry of tree.entries) {
              if (entry.size > NOTES_MAX_FILE_BYTES) continue
              try {
                const relPath = normalizeNoteRelPath(entry.relPath)
                out.push({
                  path: relPath,
                  modifiedAt: Math.round(entry.mtimeMs),
                  mtimeMs: Math.round(entry.mtimeMs),
                  size: entry.size,
                })
              } catch {
                // Ignore invalid/hidden paths.
              }
            }
            return out
          },
          async readNote(relPath: string) {
            try {
              const read = await fs.readText(relPath, { maxBytes: NOTES_MAX_FILE_BYTES, signal })
              return {
                content: read.content,
                size: read.size,
                modifiedAt: Math.round(read.mtimeMs),
                sha256: read.sha256,
              }
            } catch {
              return null
            }
          },
        }
      }

      const syncSearchIndexAllVaults = async (
        signal?: AbortSignal,
        opts: { force?: boolean } = {},
      ): Promise<NotesVaultInfo[]> => {
        if (signal?.aborted || stopped) return []
        const vaults = await listAllVaults(signal)
        if (signal?.aborted || stopped) return vaults

        const now = Date.now()
        const onlineTargets: NotesIndexVaultSyncTarget[] = []
        const preserveVaultIds: string[] = []

        for (const v of vaults) {
          if (!v.online) {
            // Temporarily offline remote vault: NEVER delete cached FTS5/backlink rows!
            preserveVaultIds.push(v.id)
            continue
          }
          if (!v.exists || v.path === '') {
            continue
          }
          if (v.nodeId !== 'local' && opts.force !== true) {
            const lastSync = lastVaultSyncMs.get(v.id)
            if (lastSync !== undefined && now - lastSync < REMOTE_VAULT_SYNC_TTL_MS) {
              preserveVaultIds.push(v.id)
              continue
            }
          }
          onlineTargets.push(makeSyncTargetForVault(v, signal))
        }

        await getSearchIndex().syncAllVaults(onlineTargets, { preserveVaultIds })
        const syncedAt = Date.now()
        for (const t of onlineTargets) {
          lastVaultSyncMs.set(t.id, syncedAt)
        }
        return vaults
      }

      const commitVaultMarkdownBaseline = async (
        nodeId: string,
        vaultDir: string,
        signal?: AbortSignal,
      ): Promise<void> => {
        if (!isNodeOnline(nodeId)) return
        try {
          const fs = ctx.host.scopedFs({ nodeId, rootPath: vaultDir })
          const tree = await fs.scanTree(
            {
              ignoreDirs: [...NOTES_IGNORED_DIR_NAMES],
              ignoreHidden: true,
              extensions: ['.md'],
              maxEntries: NOTES_MAX_SCAN_FILES,
            },
            signal,
          )
          const mdPaths = tree.entries
            .map((e) => e.relPath)
            .filter((relPath) => {
              try {
                normalizeNoteRelPath(relPath)
                return true
              } catch {
                return false
              }
            })
          if (mdPaths.length === 0) return
          await ctx.host.readOnlyGitHistory.commitPaths(
            nodeId,
            vaultDir,
            mdPaths,
            'notes: init vault baseline',
            { signal },
          )
        } catch (err) {
          console.warn(
            `[builtin:notes] baseline git commit skipped for (${nodeId}, ${vaultDir}): ${err instanceof Error ? err.message : String(err)}`,
          )
        }
      }

      const flushDefaultAutoCommit = (signal?: AbortSignal): Promise<void> => {
        if (dirtyDefaultMdPaths.size === 0) return autoCommitChain
        const batch = [...dirtyDefaultMdPaths].sort()
        dirtyDefaultMdPaths.clear()

        const run = async (): Promise<void> => {
          if (!isAutoCommitEnabled()) return
          activeAutoCommits += 1
          try {
            const { nodeId, vaultDir } = await resolveDefaultVaultCoordinates()
            if (!isNodeOnline(nodeId)) return
            const repo = await ctx.host.readOnlyGitHistory.detectRepo(nodeId, vaultDir, signal)
            if (!repo.gitAvailable || !repo.isOwnRepo) return
            await ctx.host.readOnlyGitHistory.commitPaths(
              nodeId,
              vaultDir,
              batch,
              formatAutoCommitMessage(batch),
              { signal },
            )
          } catch (err) {
            if (!stopped) {
              console.warn(
                `[builtin:notes] auto-commit skipped: ${err instanceof Error ? err.message : String(err)}`,
              )
            }
          } finally {
            activeAutoCommits = Math.max(0, activeAutoCommits - 1)
          }
        }

        autoCommitChain = autoCommitChain.then(run, run)
        return autoCommitChain
      }

      const scheduleDefaultVaultAutoCommit = (vaultId: string, relPaths: readonly string[]): void => {
        if (stopped || vaultId !== NOTES_DEFAULT_VAULT_ID || !isAutoCommitEnabled()) return
        let added = false
        for (const rawPath of relPaths) {
          if (!/\.md$/i.test(rawPath)) continue
          try {
            dirtyDefaultMdPaths.add(normalizeNoteRelPath(rawPath))
            added = true
          } catch {
            // Never queue invalid or non-markdown paths.
          }
        }
        if (!added) return

        if (autoCommitTimer !== null) {
          clearTimeout(autoCommitTimer)
        }
        // Idle timer MUST NOT hold liveTasks; only active commitPaths execution is tracked.
        autoCommitTimer = setTimeout(() => {
          autoCommitTimer = null
          if (!stopped) {
            void flushDefaultAutoCommit()
          }
        }, autoCommitDebounceMs)
        autoCommitTimer.unref?.()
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
       * Enforce `Profile.restrictToCwd === true` cross-node + lexical + canonical containment
       * inside the caller's `(conversation.nodeId, conversation.cwd)` BEFORE any filesystem IO.
       * Unrestricted profiles (including default `notes` and `assistant`) pass freely.
       */
      const assertConversationCwdGuard = async (
        targetNodeId: string,
        targetPath: string,
        conversationId: number | undefined,
        signal?: AbortSignal,
      ): Promise<void> => {
        if (conversationId === undefined) return
        const conv = getConversationOrUndefined(ctx.host, conversationId)
        if (conv === undefined) {
          throw new HelmxError(
            'path_outside_workspace',
            `path_outside_workspace: unable to verify workspace boundary for conversation ${conversationId}`,
            403,
            { nodeId: targetNodeId, path: targetPath, conversationId },
          )
        }
        const profile = await ctx.host.profiles.get(conv.profileId)
        if (profile?.restrictToCwd !== true) return

        const convNodeId = conv.nodeId?.trim() || 'local'
        if (targetNodeId !== convNodeId) {
          throw new HelmxError(
            'path_outside_workspace',
            `path_outside_workspace: conversation ${conversationId} is restricted to node '${convNodeId}' and cannot access node '${targetNodeId}' path '${targetPath}' (Profile.restrictToCwd)`,
            403,
            { nodeId: targetNodeId, expectedNodeId: convNodeId, path: targetPath },
          )
        }

        const rawCwd = conv.cwd?.trim()
        const shape = resolveVaultPathShape(
          convNodeId,
          rawCwd ?? targetPath,
          ctx.host.nodeIpc.nodePlatform?.(convNodeId),
        )
        const normCwdRes =
          rawCwd !== undefined && rawCwd !== '' ? normalizeTargetPath(rawCwd, shape) : { ok: false as const, reason: 'empty cwd' }
        const normTargetRes = normalizeTargetPath(targetPath, shape)
        if (!normCwdRes.ok || !normTargetRes.ok) {
          throw new HelmxError(
            'path_outside_workspace',
            `path_outside_workspace: conversation ${conversationId} has no valid working directory on node '${convNodeId}' (Profile.restrictToCwd)`,
            403,
            { nodeId: targetNodeId, path: targetPath },
          )
        }

        const normCwd = stripNonRootTrailingSeparator(normCwdRes.path, shape)
        const normTarget = stripNonRootTrailingSeparator(normTargetRes.path, shape)
        if (!isCrossOsPathInsideRoot(normCwd, normTarget, shape)) {
          throw new HelmxError(
            'path_outside_workspace',
            `path_outside_workspace: '${targetPath}' resolves outside conversation cwd '${normCwd}' on node '${convNodeId}' (Profile.restrictToCwd)`,
            403,
            { nodeId: targetNodeId, path: targetPath, cwd: normCwd },
          )
        }

        // Canonical containment verification (symlink escape protection) without ever running local fs.realpath on remote paths!
        if (convNodeId === 'local') {
          const [realCwd, realTarget] = await Promise.all([
            resolveCanonicalPathBestEffort(normCwd),
            resolveCanonicalPathBestEffort(normTarget),
          ])
          if (!isCrossOsPathInsideRoot(realCwd, realTarget, shape)) {
            throw new HelmxError(
              'path_outside_workspace',
              `path_outside_workspace: '${targetPath}' resolves via symlink to '${realTarget}' outside conversation cwd '${realCwd}' (Profile.restrictToCwd)`,
              403,
              { nodeId: targetNodeId, path: targetPath, cwd: realCwd },
            )
          }
        } else if (isNodeOnline(convNodeId)) {
          const env = ctx.host.executionEnv(convNodeId, normCwd)
          const { BACKGROUND_CONTEXT, withAbortSignal } = await import('@earendil-works/chord/context')
          const execCtx =
            signal !== undefined ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT
          const [cwdCanon, targetCanon] = await Promise.all([
            env.canonicalPath(normCwd, execCtx),
            env.canonicalPath(normTarget, execCtx),
          ])
          if (cwdCanon.ok && targetCanon.ok) {
            const effShape = resolveVaultPathShape(
              convNodeId,
              cwdCanon.value,
              ctx.host.nodeIpc.nodePlatform?.(convNodeId),
            )
            if (!isCrossOsPathInsideRoot(cwdCanon.value, targetCanon.value, effShape)) {
              throw new HelmxError(
                'path_outside_workspace',
                `path_outside_workspace: '${targetPath}' resolves via symlink to '${targetCanon.value}' outside conversation cwd '${cwdCanon.value}' on node '${convNodeId}' (Profile.restrictToCwd)`,
                403,
                { nodeId: targetNodeId, path: targetPath, cwd: cwdCanon.value },
              )
            }
          }
        }
      }

      const verifyNodeRegisteredAndOnline = (nodeId: string): void => {
        if (nodeId === 'local') return
        const listedNodes = ctx.host.nodeIpc.listNodes?.()
        if (listedNodes !== undefined) {
          const found = listedNodes.find((n) => n.id === nodeId)
          if (found === undefined) {
            throw new HelmxError('not_found', `Compute node '${nodeId}' is not registered`, 404, {
              nodeId,
            })
          }
          if (!found.online || !ctx.host.nodeIpc.isOnline(nodeId)) {
            throw new HelmxError(
              'node_offline',
              `Compute node '${nodeId}' is offline; cannot mount Notes Vault`,
              409,
              { nodeId },
            )
          }
          return
        }
        assertNodeOnline(nodeId)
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
            await ensureLocalVaultSubdirs(defaultVaultDir)
            if (isBrandNewDir) {
              try {
                await ctx.host.readOnlyGitHistory.initRepo('local', defaultVaultDir)
                await commitVaultMarkdownBaseline('local', defaultVaultDir)
              } catch {
                // Best-effort only: missing git or init failure must never block plugin startup.
              }
            }
            // Leave restrictToCwd unset/false (same as assistant) for full cross-directory & cross-node parity.
            await ctx.host.profiles.save({
              id: NOTES_PROFILE_ID,
              name: DEFAULT_NOTES_PROFILE_NAME,
              nodeId: 'local',
              cwd: defaultVaultDir,
              managedByPlugin: NOTES_PLUGIN_ID,
              starters: DEFAULT_NOTES_STARTERS.map((s) => ({ ...s })),
              system: DEFAULT_NOTES_SYSTEM_MD,
            })
          } else if (existing.managedByPlugin === NOTES_PLUGIN_ID) {
            const existingNodeId = existing.nodeId?.trim() || 'local'
            const effectiveCwd = existing.cwd?.trim()
            if (existingNodeId === 'local') {
              if (
                effectiveCwd === undefined ||
                effectiveCwd === '' ||
                path.resolve(effectiveCwd) === path.resolve(defaultVaultDir)
              ) {
                await ensureLocalVaultSubdirs(defaultVaultDir)
              }
            } else if (effectiveCwd !== undefined && effectiveCwd !== '' && isNodeOnline(existingNodeId)) {
              // Non-blocking startup: only ensure remote subdirs when the remote node is already online.
              try {
                await ensureDefaultVaultSubdirsIfOnline(existingNodeId, effectiveCwd)
              } catch {
                // Best-effort: never fail Hub boot on remote subdir check.
              }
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

          // Initialize and warm plugin-isolated SQLite FTS5 + backlinks index (skips offline remote vaults cleanly).
          getSearchIndex()
          try {
            await syncSearchIndexAllVaults(undefined, { force: true })
          } catch {
            // Never block plugin startup if a mounted vault is temporarily unreachable.
          }

          // Event-driven reconnect sync (zero background polling): when a remote node comes online,
          // refresh any vaults hosted on that node and notify the UI via meta.rev.
          unsubNodeChanged = ctx.host.onEvent('node.changed', async (event) => {
            if (stopped || event.removed === true || event.node.online !== true) return
            const reconnectedNodeId = event.node.id
            if (reconnectedNodeId === 'local') return

            const profile = await ctx.host.profiles.get(NOTES_PROFILE_ID).catch(() => undefined)
            const defaultNodeId = profile?.nodeId?.trim() || 'local'
            const externalSources = readVaultSources(sourcesDoc.get())
            const affectedIds: string[] = []
            if (defaultNodeId === reconnectedNodeId) {
              affectedIds.push(NOTES_DEFAULT_VAULT_ID)
              const defaultCwd = profile?.cwd?.trim()
              if (defaultCwd !== undefined && defaultCwd !== '') {
                await ensureDefaultVaultSubdirsIfOnline(reconnectedNodeId, defaultCwd).catch(() => undefined)
              }
            }
            for (const src of externalSources) {
              if (src.nodeId === reconnectedNodeId) {
                affectedIds.push(src.id)
              }
            }
            if (affectedIds.length === 0) return

            for (const vid of affectedIds) {
              lastVaultSyncMs.delete(vid)
            }
            try {
              await syncSearchIndexAllVaults(undefined, { force: true })
            } catch {
              // Best-effort sync on reconnect.
            }
            if (!stopped) {
              bumpMetaRev()
            }
          })
        },
        async stop() {
          stopped = true
          if (unsubNodeChanged !== null) {
            unsubNodeChanged()
            unsubNodeChanged = null
          }
          if (autoCommitTimer !== null) {
            clearTimeout(autoCommitTimer)
            autoCommitTimer = null
          }
          if (dirtyDefaultMdPaths.size > 0 || activeAutoCommits > 0) {
            const ac = new AbortController()
            const timer = setTimeout(() => ac.abort(), STOP_FLUSH_TIMEOUT_MS)
            timer.unref?.()
            try {
              const pending = dirtyDefaultMdPaths.size > 0 ? flushDefaultAutoCommit(ac.signal) : autoCommitChain
              await Promise.race([
                pending,
                new Promise<void>((resolve) => {
                  ac.signal.addEventListener('abort', () => resolve(), { once: true })
                }),
              ])
            } catch {
              // Best-effort bounded flush on shutdown.
            } finally {
              clearTimeout(timer)
            }
          }
          if (searchIndex !== null) {
            searchIndex.close()
            searchIndex = null
          }
        },
        liveTasks() {
          const convTasks = ctx.host
            .listConversations({ profileId: NOTES_PROFILE_ID })
            .filter((conv) => conv.status === 'working' || conv.status === 'blocked')
            .map((conv) => `notes:conversation:${conv.id}`)
          if (activeAutoCommits > 0) {
            convTasks.push('notes:auto-commit')
          }
          return convTasks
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
        description: 'List the default Notes Vault and all mounted external local or remote folder vaults',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: true,
        inputSchema: VAULTS_INPUT_SCHEMA,
        outputSchema: VAULTS_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'vaults'],
          description: 'List the default Notes Vault and all mounted external folder vaults',
        },
        async handler(_input, context) {
          return { vaults: await listAllVaults(context.signal) }
        },
      })

      ctx.action<AddVaultInput, NotesVaultInfo>({
        id: 'add_vault',
        description: 'Mount an existing local or remote node directory as an equal-footing external Notes Vault without modifying files on disk',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: false,
        inputSchema: ADD_VAULT_INPUT_SCHEMA,
        outputSchema: VAULT_INFO_SCHEMA,
        cli: {
          command: ['notes', 'add-vault'],
          description: 'Mount an existing local or remote node directory as an external Notes Vault',
          positional: [{ field: 'path', required: true }],
        },
        async handler(input, context) {
          const nodeId = normalizeNodeIdParam(input.nodeId)
          const nodePlatform = ctx.host.nodeIpc.nodePlatform?.(nodeId)
          const { normalizedPath, shape } = validateAbsoluteDirPathForNode(
            input.path,
            nodeId,
            nodePlatform,
          )
          await assertConversationCwdGuard(nodeId, normalizedPath, context.conversationId, context.signal)

          const requestedId =
            input.id !== undefined ? validateExternalVaultId(input.id) : undefined
          const label = validateVaultLabel(input.label, normalizedPath)

          verifyNodeRegisteredAndOnline(nodeId)

          const fs = ctx.host.scopedFs({ nodeId, rootPath: normalizedPath })
          let canonDir: string
          try {
            canonDir = await fs.canonicalRoot(context.signal)
          } catch (err) {
            if (err instanceof HelmxError && err.code === 'not_a_directory') {
              throw new HelmxError(
                'validation_error',
                `Path is not a directory on node '${nodeId}': '${normalizedPath}'`,
                400,
                { nodeId, path: normalizedPath },
              )
            }
            throw err
          }

          const effectiveShape = resolveVaultPathShape(nodeId, canonDir, nodePlatform)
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

          const overlapTargets: Array<{ id: string; nodeId: string; path: string }> =
            existingSources.map((v) => ({
              id: v.id,
              nodeId: v.nodeId,
              path: v.path,
            }))
          const profile = await ctx.host.profiles.get(NOTES_PROFILE_ID)
          const defaultNodeId = profile?.nodeId?.trim() || 'local'
          let defaultPath = ''
          if (defaultNodeId === 'local') {
            const coords = await resolveDefaultVaultCoordinates()
            defaultPath = coords.vaultDir
          } else {
            defaultPath = profile?.cwd?.trim() ?? ''
          }
          if (defaultPath !== '') {
            overlapTargets.unshift({
              id: NOTES_DEFAULT_VAULT_ID,
              nodeId: defaultNodeId,
              path: defaultPath,
            })
          }

          await assertNoVaultOverlapOnNode(
            { nodeId, canonicalPath: canonDir, shape: effectiveShape || shape },
            overlapTargets,
            async (targetNode, dirPath) => {
              if (!isNodeOnline(targetNode)) return undefined
              try {
                return await ctx.host.scopedFs({ nodeId: targetNode, rootPath: dirPath }).canonicalRoot(context.signal)
              } catch {
                return targetNode === 'local' ? resolveCanonicalPathBestEffort(dirPath) : undefined
              }
            },
          )

          const id = requestedId ?? deriveVaultIdFromPath(normalizedPath, existingIds)
          const newSource: NotesVaultSource = { id, label, nodeId, path: canonDir }
          sourcesDoc.update((prev) => ({
            vaults: [...readVaultSources(prev), newSource],
          }))

          const syncTarget = makeSyncTargetForVault(newSource, context.signal)
          await getSearchIndex().syncVault(id, canonDir, undefined, {
            listCandidates: syncTarget.listCandidates,
            readNote: syncTarget.readNote,
          })
          lastVaultSyncMs.set(id, Date.now())
          bumpMetaRev()
          return {
            id,
            label,
            nodeId,
            path: canonDir,
            isDefault: false,
            exists: true,
            online: true,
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
        async handler(input, context) {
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
          const probe = await probeVaultExistsWhenOnline(target.nodeId, target.path, context.signal)
          return {
            id,
            label,
            nodeId: target.nodeId,
            path: target.path,
            isDefault: false,
            exists: probe.exists,
            online: probe.online,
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
          lastVaultSyncMs.delete(id)
          getSearchIndex().removeVault(id)
          bumpMetaRev()
          return { id, removed: true }
        },
      })

      ctx.action<IndexNotesInput, NotesIndexResult>({
        id: 'index',
        description: 'Scan a local or remote Notes Vault and return all visible notes, directory tree, and tag counts',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: true,
        inputSchema: INDEX_INPUT_SCHEMA,
        outputSchema: INDEX_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'index'],
          description: 'Scan a Notes Vault (all visible notes, directory tree, and tag counts)',
        },
        async handler(input, context) {
          const target = await resolveVaultTarget(input?.vault)
          const scanned = await scanVaultNotesWithFs(target.fs, { signal: context.signal })
          // Refresh search index for this vault opportunistically when scanning (zero extra RPCs on remote!).
          if (!context.signal?.aborted) {
            try {
              await getSearchIndex().syncVault(
                target.id,
                target.vaultDir,
                scanned.allNotes.map((n) => ({
                  path: n.path,
                  title: n.title,
                  tags: n.tags,
                  excerpt: n.excerpt,
                  modifiedAt: n.modifiedAt,
                  mtimeMs: n.modifiedAt,
                  size: n.size,
                })),
                {
                  readNote: async (relPath) => {
                    try {
                      const r = await target.fs.readText(relPath, {
                        maxBytes: NOTES_MAX_FILE_BYTES,
                        signal: context.signal,
                      })
                      return {
                        content: r.content,
                        size: r.size,
                        modifiedAt: Math.round(r.mtimeMs),
                        sha256: r.sha256,
                      }
                    } catch {
                      return null
                    }
                  },
                },
              )
              lastVaultSyncMs.set(target.id, Date.now())
            } catch {
              // Never fail index response if background FTS update encounters a transient issue.
            }
          }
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
        description: 'Read and parse a single Markdown note from a local or remote Notes Vault including backlinks and source conversation metadata',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: true,
        inputSchema: READ_INPUT_SCHEMA,
        outputSchema: READ_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'read'],
          description: 'Read and parse a single Markdown note from a Notes Vault',
          positional: [{ field: 'path', required: true }],
        },
        async handler(input, context) {
          const target = await resolveVaultTarget(input.vault)
          const note = await readVaultNoteWithFs(target.fs, input.path, context.signal)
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
        description: 'Create a new Markdown note inside a local or remote Notes Vault without overwriting existing files',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: false,
        inputSchema: CREATE_INPUT_SCHEMA,
        outputSchema: READ_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'create'],
          description: 'Create a new Markdown note inside a Notes Vault',
        },
        async handler(input, context) {
          const target = await resolveVaultTarget(input.vault)
          if (target.isDefault) {
            await ensureDefaultVaultSubdirsIfOnline(target.nodeId, target.vaultDir, context.signal)
          }
          const result = await createVaultNoteWithFs(target.fs, input, {
            redact: (t) => ctx.host.redact(t),
            defaultToRoot: !target.isDefault,
            signal: context.signal,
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
          scheduleDefaultVaultAutoCommit(target.id, [result.path])
          bumpMetaRev()
          return { ...result, backlinks: [] }
        },
      })

      ctx.action<SaveNoteInput, NoteSaveResult>({
        id: 'save',
        description: 'Atomically save a Markdown note inside a local or remote Notes Vault with optional CAS digest check',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: false,
        inputSchema: SAVE_INPUT_SCHEMA,
        outputSchema: SAVE_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'save'],
          description: 'Atomically save a Markdown note inside a Notes Vault with optional CAS digest check',
          positional: [{ field: 'path', required: true }],
        },
        async handler(input, context) {
          const target = await resolveVaultTarget(input.vault)
          if (target.isDefault) {
            await ensureDefaultVaultSubdirsIfOnline(target.nodeId, target.vaultDir, context.signal)
          }
          const result = await saveVaultNoteWithFs(target.fs, input, {
            redact: (t) => ctx.host.redact(t),
            signal: context.signal,
          })
          getSearchIndex().upsertSingleNote(target.id, {
            path: result.path,
            content: ctx.host.redact(input.content),
            sha256: result.sha256,
            modifiedAt: result.modifiedAt,
            size: result.size,
          })
          scheduleDefaultVaultAutoCommit(target.id, [result.path])
          bumpMetaRev()
          return result
        },
      })

      ctx.action<DeleteVaultNoteInput, NoteDeleteResult>({
        id: 'delete',
        description: 'Delete a single Markdown note from a local or remote Notes Vault (optionally removing orphan assets under assets/)',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: false,
        inputSchema: DELETE_INPUT_SCHEMA,
        outputSchema: DELETE_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'delete'],
          description: 'Delete a single Markdown note from a Notes Vault',
          positional: [{ field: 'path', required: true }],
        },
        async handler(input, context) {
          const target = await resolveVaultTarget(input.vault)
          const result = await deleteVaultNoteWithFs(
            target.fs,
            input.path,
            {
              withTargetLock: (ref, fn, opts) => ctx.host.withTargetLock(ref, fn, opts),
              deleteAsset: (assetRelPath) =>
                deleteVaultAssetWithinVaultLockWithFs(target.fs, assetRelPath, context.signal),
              normalizeAssetPath: normalizeAssetRelPath,
              signal: context.signal,
            },
            {
              deleteOrphanAssets: input.deleteOrphanAssets,
              excludeAssets: input.excludeAssets,
            },
          )
          getSearchIndex().removeSingleNote(target.id, result.path)
          scheduleDefaultVaultAutoCommit(target.id, [result.path])
          bumpMetaRev()
          return result
        },
      })

      ctx.action<CaptureConversationInput, CaptureConversationResult>({
        id: 'capture_conversation',
        description: 'Silently distill a conversation into a Markdown note with source conversation provenance using AI completion (--conversation-id or --current)',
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
          const pages: ConversationEntry[][] = []
          let cursor: string | undefined
          let totalFetched = 0
          const maxCaptureEntries = 2_000
          while (totalFetched < maxCaptureEntries) {
            const pageLimit = Math.min(500, maxCaptureEntries - totalFetched)
            const detail = await ctx.host.getConversationDetail(conversationId, {
              limit: pageLimit,
              ...(cursor !== undefined ? { cursor } : {}),
            })
            pages.push(detail.entries)
            totalFetched += detail.entries.length
            if (detail.entries.some((e) => e.kind === 'pi.reset')) break
            if (!detail.nextCursor || detail.entries.length === 0) break
            cursor = detail.nextCursor
          }
          const allEntries = pages.reverse().flat()
          const prepared = prepareConversationTranscriptForCapture(allEntries, {
            redact: (t) => ctx.host.redact(t),
          })
          if (prepared.turnCount === 0) {
            throw new HelmxError(
              'notes_capture_empty',
              `Conversation ${conversationId} has no messages to capture into a note yet`,
              400,
              { conversationId },
            )
          }

          const cleanConvTitle =
            typeof conv.title === 'string' && conv.title.trim() !== ''
              ? ctx.host.redact(conv.title.trim())
              : ''
          const cleanHint =
            parsedArgs.hint !== undefined && parsedArgs.hint.trim() !== ''
              ? ctx.host.redact(parsedArgs.hint.trim())
              : ''

          const userPromptParts: string[] = []
          if (cleanConvTitle !== '') {
            userPromptParts.push(`Conversation title: ${cleanConvTitle}`)
          }
          if (cleanHint !== '') {
            userPromptParts.push(`Focus Hint (prioritize this semantic focus): ${cleanHint}`)
          }
          userPromptParts.push('', 'Conversation transcript:', prepared.transcript)

          const requestedModel = input?.model?.trim() || undefined
          const rawCompletion = await ctx.host.completeText({
            conversationId,
            ...(requestedModel !== undefined ? { model: requestedModel } : {}),
            systemPrompt: CAPTURE_DISTILL_SYSTEM_PROMPT,
            text: userPromptParts.join('\n'),
            maxTokens: CAPTURE_MAX_TOKENS,
            signal: context.signal,
          })

          const distilled = parseCaptureModelOutput(ctx.host.redact(rawCompletion))

          const fullContent = buildCapturedNoteMarkdown({
            title: distilled.title,
            conversationId,
            ...(prepared.lastEntryId !== undefined ? { entryId: prepared.lastEntryId } : {}),
            summaryBody: distilled.summaryBody,
            tags: distilled.tags,
          })

          if (target.isDefault) {
            await ensureDefaultVaultSubdirsIfOnline(target.nodeId, target.vaultDir, context.signal)
          }
          const targetFolder = target.isDefault ? formatDefaultInboxFolder(new Date()) : ''
          const created = await writeUniqueMarkdownNoteWithFs(
            target.fs,
            {
              folder: targetFolder,
              title: distilled.title,
              fullContent,
              emptySlugFallback: 'note',
            },
            {
              redact: (t) => ctx.host.redact(t),
              signal: context.signal,
            },
          )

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
          scheduleDefaultVaultAutoCommit(target.id, [created.path])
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
        async handler(input, context) {
          const target = await resolveVaultTarget(input.vault)
          const [repoInfo, history] = await Promise.all([
            detectVaultGitRepoViaHost(
              ctx.host.readOnlyGitHistory,
              target.nodeId,
              target.vaultDir,
              context.signal,
            ),
            listNoteGitHistoryViaHost(
              ctx.host.readOnlyGitHistory,
              target.nodeId,
              target.vaultDir,
              input.path,
              input.limit,
              context.signal,
            ),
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
        async handler(input, context) {
          const target = await resolveVaultTarget(input.vault)
          return readNoteGitRevisionViaHost(
            ctx.host.readOnlyGitHistory,
            target.nodeId,
            target.vaultDir,
            input.path,
            input.rev,
            context.signal,
          )
        },
      })

      ctx.action<InitGitInput, InitGitResult>({
        id: 'init_git',
        description: 'Initialize a new Git repository in a Notes Vault directory when not already inside a Git repository and commit initial Markdown baseline',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: false,
        inputSchema: INIT_GIT_INPUT_SCHEMA,
        outputSchema: INIT_GIT_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'init-git'],
          description: 'Initialize a Git repository inside a Notes Vault',
        },
        async handler(input, context) {
          const target = await resolveVaultTarget(input?.vault)
          const initRes = await initVaultGitRepoViaHost(
            ctx.host.readOnlyGitHistory,
            target.nodeId,
            target.vaultDir,
            context.signal,
          )
          await commitVaultMarkdownBaseline(target.nodeId, target.vaultDir, context.signal)
          return initRes
        },
      })

      ctx.action<PlanInboxCleanupInput, PlanInboxCleanupResult>({
        id: 'plan_inbox_cleanup',
        description: 'Analyze inbox notes with AI completion and generate reviewable CAS-guarded organizer proposals without mutating disk',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: true,
        inputSchema: PLAN_INBOX_INPUT_SCHEMA,
        outputSchema: PLAN_INBOX_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'plan-inbox'],
          description: 'Generate reviewable AI organizer proposals for inbox notes',
        },
        async handler(input, context) {
          const target = await resolveVaultTarget(input?.vault)
          const limit = Math.min(100, Math.max(1, Math.floor(input?.limit ?? 30)))
          const scanned = await scanVaultNotesWithFs(target.fs, { signal: context.signal })
          const inboxSummaries = scanned.notes
            .filter((n) => n.folder === 'inbox' || n.folder.startsWith('inbox/'))
            .slice(0, limit)

          if (inboxSummaries.length === 0) {
            return {
              vault: target.id,
              scannedCount: 0,
              proposals: [],
            }
          }

          const inboxNotes = new Map<string, NoteReadResult>()
          for (const summary of inboxSummaries) {
            if (context.signal?.aborted) break
            try {
              const note = await readVaultNoteWithFs(target.fs, summary.path, context.signal)
              inboxNotes.set(note.path, note)
            } catch {
              continue
            }
          }

          if (inboxNotes.size === 0) {
            return {
              vault: target.id,
              scannedCount: 0,
              proposals: [],
            }
          }

          const notesProfile = await ctx.host.profiles.get(NOTES_PROFILE_ID)
          const requestedModel = input?.model?.trim() || undefined
          const profileModel = notesProfile?.model?.trim() || undefined
          const effectiveModel = requestedModel ?? profileModel

          const folderSet = new Set<string>()
          const nonInboxCatalog: Array<{
            path: string
            title: string
            tags: string[]
            excerpt: string
          }> = []
          for (const n of scanned.notes) {
            if (n.folder !== '') folderSet.add(n.folder)
            if (n.folder !== 'inbox' && !n.folder.startsWith('inbox/')) {
              if (nonInboxCatalog.length < ORGANIZER_MAX_CATALOG_ITEMS) {
                nonInboxCatalog.push({
                  path: n.path,
                  title: ctx.host.redact(n.title),
                  tags: n.tags.map((t) => ctx.host.redact(t)),
                  excerpt: ctx.host.redact(n.excerpt),
                })
              }
            }
          }

          const topTags = scanned.tags.slice(0, 40).map((t) => `#${ctx.host.redact(t.tag)} (${t.count})`)
          const inboxPayload = [...inboxNotes.values()].map((note) => {
            const redactedBody = ctx.host.redact(note.body)
            const boundedBody =
              redactedBody.length > ORGANIZER_MAX_NOTE_PREVIEW_CHARS
                ? `${redactedBody.slice(0, ORGANIZER_MAX_NOTE_PREVIEW_CHARS)}…`
                : redactedBody
            return {
              path: note.path,
              title: ctx.host.redact(note.title),
              tags: note.tags.map((t) => ctx.host.redact(t)),
              ...(note.capturedAt !== undefined ? { capturedAt: note.capturedAt } : {}),
              body: boundedBody,
            }
          })

          const cleanHint =
            typeof input?.hint === 'string' && input.hint.trim() !== ''
              ? ctx.host.redact(input.hint.trim())
              : ''

          const promptSections = [
            ...(cleanHint !== '' ? [`User organization hint: ${cleanHint}`, ''] : []),
            `Existing folders: ${JSON.stringify([...folderSet].sort())}`,
            `Top tags: ${topTags.length > 0 ? topTags.join(', ') : '(none)'}`,
            '',
            `Existing non-inbox notes catalog (${nonInboxCatalog.length}):`,
            JSON.stringify(nonInboxCatalog, null, 2),
            '',
            `Inbox notes to organize (${inboxPayload.length}):`,
            JSON.stringify(inboxPayload, null, 2),
          ]

          const rawCompletion = await ctx.host.completeText({
            ...(effectiveModel !== undefined ? { model: effectiveModel } : {}),
            systemPrompt: ORGANIZER_PLAN_SYSTEM_PROMPT,
            text: promptSections.join('\n'),
            maxTokens: ORGANIZER_MAX_TOKENS,
            signal: context.signal,
          })

          const proposals = await parseOrganizerModelPlan(ctx.host.redact(rawCompletion), {
            vaultId: target.id,
            inboxNotes,
            readExistingTarget: async (relPath) => {
              try {
                return await readVaultNoteWithFs(target.fs, relPath, context.signal)
              } catch (err) {
                if (err instanceof HelmxError && err.code === 'not_found') return undefined
                throw err
              }
            },
          })

          return {
            vault: target.id,
            scannedCount: inboxNotes.size,
            proposals,
          }
        },
      })

      ctx.action<{ items: OrganizerProposalItem[] }, ApplyOrganizerProposalResult>({
        id: 'apply_proposal',
        description: 'Sequentially apply selected CAS-guarded organizer proposals (including atomic merges), skipping concurrent edit conflicts honestly',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: false,
        inputSchema: APPLY_PROPOSAL_INPUT_SCHEMA,
        outputSchema: APPLY_PROPOSAL_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'apply-proposal'],
          description: 'Apply selected CAS-guarded organizer proposals',
        },
        async handler(input, context) {
          const touchedDefaultMdPaths: string[] = []
          const result = await applyOrganizerProposalItems(input.items, {
            async read(vaultId, relPath) {
              const target = await resolveVaultTarget(vaultId)
              const note = await readVaultNoteWithFs(target.fs, relPath, context.signal)
              return { content: note.content, sha256: note.sha256 }
            },
            async save(saveInput) {
              const target = await resolveVaultTarget(saveInput.vault)
              if (target.isDefault) {
                await ensureDefaultVaultSubdirsIfOnline(target.nodeId, target.vaultDir, context.signal)
              }
              const saved = await saveVaultNoteWithFs(
                target.fs,
                {
                  path: saveInput.path,
                  content: saveInput.content,
                  ...(saveInput.expectedSha256 !== undefined
                    ? { expectedSha256: saveInput.expectedSha256 }
                    : {}),
                },
                {
                  redact: (t) => ctx.host.redact(t),
                  signal: context.signal,
                },
              )
              getSearchIndex().upsertSingleNote(target.id, {
                path: saved.path,
                content: ctx.host.redact(saveInput.content),
                sha256: saved.sha256,
                modifiedAt: saved.modifiedAt,
                size: saved.size,
              })
              if (target.isDefault) touchedDefaultMdPaths.push(saved.path)
              return { path: saved.path, sha256: saved.sha256 }
            },
            async create(createInput) {
              const target = await resolveVaultTarget(createInput.vault)
              if (target.isDefault) {
                await ensureDefaultVaultSubdirsIfOnline(target.nodeId, target.vaultDir, context.signal)
              }
              const created = await createExactPathNoteWithFs(
                target.fs,
                createInput.path,
                createInput.content,
                {
                  redact: (t) => ctx.host.redact(t),
                  signal: context.signal,
                },
              )
              getSearchIndex().upsertSingleNote(target.id, {
                path: created.path,
                content: ctx.host.redact(createInput.content),
                sha256: created.sha256,
                modifiedAt: created.modifiedAt,
                size: created.size,
              })
              if (target.isDefault) touchedDefaultMdPaths.push(created.path)
              return { path: created.path, sha256: created.sha256 }
            },
            async delete(deleteInput) {
              const target = await resolveVaultTarget(deleteInput.vault)
              const deleted = await deleteVaultNoteWithFs(target.fs, deleteInput.path, {
                withTargetLock: (ref, fn, opts) => ctx.host.withTargetLock(ref, fn, opts),
                deleteAsset: (assetRelPath) =>
                  deleteVaultAssetWithinVaultLockWithFs(target.fs, assetRelPath, context.signal),
                normalizeAssetPath: normalizeAssetRelPath,
                signal: context.signal,
              })
              getSearchIndex().removeSingleNote(target.id, deleted.path)
              if (target.isDefault) touchedDefaultMdPaths.push(deleted.path)
              return { path: deleted.path, deleted: true }
            },
          })

          if (touchedDefaultMdPaths.length > 0) {
            scheduleDefaultVaultAutoCommit(NOTES_DEFAULT_VAULT_ID, touchedDefaultMdPaths)
          }
          if (result.applied.length > 0) {
            bumpMetaRev()
          }
          return result
        },
      })

      ctx.action<RewriteSelectionInput, RewriteSelectionResult>({
        id: 'rewrite_selection',
        description: 'Generate an AI rewrite proposal for a selected Markdown passage using stateless host text completion without modifying disk',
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
          const effectiveModel = requestedModel ?? profileModel
          const convId = input.conversationId ?? context.conversationId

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

          const rawCompletion = await ctx.host.completeText({
            ...(convId !== undefined ? { conversationId: convId } : {}),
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
        },
      })

      ctx.action<ListVaultAssetsInput, NotesListAssetsResult>({
        id: 'list_assets',
        description: 'List visible binary assets stored under assets/ in a local or remote Notes Vault',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: true,
        inputSchema: LIST_ASSETS_INPUT_SCHEMA,
        outputSchema: LIST_ASSETS_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'assets'],
          description: 'List binary assets stored under assets/ in a Notes Vault',
        },
        async handler(input, context) {
          const target = await resolveVaultTarget(input.vault)
          return queryVaultAssetsWithFs(
            target.fs,
            (nodeId, rootPath, opts, sig) => ctx.host.scanNodeTree(nodeId, rootPath, opts, sig),
            {
              signal: context.signal,
              notePath: input.notePath,
              includeReferences: input.includeReferences,
            },
          )
        },
      })

      ctx.action<ImportVaultAssetInput, WriteVaultAssetResult>({
        id: 'import_asset',
        description: 'Import a local file into assets/ inside a local or remote Notes Vault',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: false,
        inputSchema: IMPORT_ASSET_INPUT_SCHEMA,
        outputSchema: IMPORT_ASSET_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'import-asset'],
          description: 'Import a local file into assets/ inside a Notes Vault',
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
          await assertConversationCwdGuard(
            'local',
            path.resolve(trimmedSource),
            context.conversationId,
            context.signal,
          )

          const target = await resolveVaultTarget(input.vault)
          if (target.isDefault) {
            await ensureDefaultVaultSubdirsIfOnline(target.nodeId, target.vaultDir, context.signal)
          }
          const result = await importVaultAssetWithFs(target.fs, input, {
            withTargetLock: (ref, fn, opts) => ctx.host.withTargetLock(ref, fn, opts),
            signal: context.signal,
          })
          bumpMetaRev()
          return result
        },
      })

      ctx.action<DeleteVaultAssetInput, DeleteVaultAssetResult>({
        id: 'delete_asset',
        description: 'Delete a single binary asset stored under assets/ in a local or remote Notes Vault',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: false,
        inputSchema: DELETE_ASSET_INPUT_SCHEMA,
        outputSchema: DELETE_ASSET_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'delete-asset'],
          description: 'Delete a single binary asset stored under assets/ in a Notes Vault',
          positional: [{ field: 'path', required: true }],
        },
        async handler(input, context) {
          const target = await resolveVaultTarget(input.vault)
          const result = await deleteVaultAssetWithFs(
            target.fs,
            input.path,
            {
              withTargetLock: (ref, fn, opts) => ctx.host.withTargetLock(ref, fn, opts),
              signal: context.signal,
            },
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

          // Fail fast on offline remote nodes, unknown vaults, or invalid parameters before reading the stream.
          const target = await resolveVaultTarget(rawVault)
          sanitizeAssetFilename(rawName)
          if (notePath !== undefined) {
            normalizeNoteRelPath(notePath)
          }

          const bytes = await readAssetUploadStreamWithLimit(req, NOTES_MAX_ASSET_BYTES)
          if (target.isDefault) {
            await ensureDefaultVaultSubdirsIfOnline(target.nodeId, target.vaultDir, req.signal)
          }
          const result = await writeVaultAssetWithFs(
            target.fs,
            {
              filename: rawName,
              bytes,
              ...(notePath !== undefined ? { notePath } : {}),
            },
            {
              withTargetLock: (ref, fn, opts) => ctx.host.withTargetLock(ref, fn, opts),
              signal: req.signal,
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
          const { relPath, streamRes } = await openVaultAssetStreamWithFs(target.fs, rawPath, {
            allowAnyVaultFolder: !target.isDefault,
            signal: req.signal,
          })
          return buildAssetStreamDownloadResponse(streamRes, relPath, {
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
          nodeId: 'local',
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
          const onlineVaultIds = vaults.filter((v) => v.online).map((v) => v.id)
          if (onlineVaultIds.length === 0) return []
          const vaultMap = new Map(vaults.map((v) => [v.id, v]))

          const tokens = rawQuery.split(/\s+/).filter(Boolean)
          const nonKeywordTokens = tokens.filter((tok) => !NOTE_OMNIBOX_KEYWORDS.has(tok.toLowerCase()))
          const isKeywordOnly = nonKeywordTokens.length === 0
          const effectiveQuery = isKeywordOnly ? '' : nonKeywordTokens.join(' ')
          const overfetch = Math.min(100, Math.max(maxResults * 4, 40))

          const rawHits = getSearchIndex().search({
            query: effectiveQuery,
            vaultIds: onlineVaultIds,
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
          const onlineVaultIds = vaults.filter((v) => v.online).map((v) => v.id)
          if (onlineVaultIds.length === 0) return []
          const vaultMap = new Map(vaults.map((v) => [v.id, v]))

          const allHits = getSearchIndex().search({
            query: '',
            vaultIds: onlineVaultIds,
            limit: 100,
          })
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
        description: 'Query notes across all online Notes Vaults for composer @ reference completion',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: true,
        inputSchema: COMPLETE_NOTES_INPUT_SCHEMA,
        outputSchema: COMPLETE_NOTES_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'complete_notes'],
          description: 'Query notes across all online Notes Vaults for @ reference completion',
        },
        async handler(input, context) {
          const limit = Math.min(50, Math.max(1, Math.floor(input?.limit ?? 50)))
          const query = (input?.query ?? '').trim()
          if (query !== '' && ctx.host.redact(query) !== query) {
            return { items: [] }
          }
          const vaults = await syncSearchIndexAllVaults(context.signal)
          if (context.signal?.aborted) return { items: [] }
          const onlineVaultIds = vaults.filter((v) => v.online).map((v) => v.id)
          if (onlineVaultIds.length === 0) return { items: [] }
          const vaultMap = new Map(vaults.map((v) => [v.id, v]))
          const hits = getSearchIndex().search({
            query,
            vaultIds: onlineVaultIds,
            limit,
          })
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
          const note = await readVaultNoteWithFs(target.fs, relPath, signal)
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
