/**
 * `builtin:notes`: personal AI-Native Knowledge Hub & Quick Captures assistant,
 * managed `notes` profile and skill bootstrap, cross-node local & remote Vaults,
 * plugin-isolated SQLite FTS5 + backlinks index with offline preservation,
 * per-vault debounced `.md`-only auto-commit, silent `/capture` distillation,
 * stateless transient AI selection rewrite, and `Mod+K` Omnibox note search.
 */
import path from 'node:path'
import {
  COMPOSER_MENU_SLOT,
  HELMX_CONTEXT_RESOLVER_CAPABILITY_ID,
  HELMX_SEARCH_CAPABILITY_ID,
  HelmxError,
  PREVIEW_TOOLBAR_SLOT,
  parseModelTierRef,
  type ComposerCompletionItem,
  type ConversationEntry,
  type ModelCatalog,
  type ModelExecutionMode,
  type PluginActionSpec,
  type CommandSpec,
  type PluginContextResolver,
  type PluginDefinition,
  type PluginSearchItem,
  type PluginSearchProvider,
  type TargetPathRef,
} from '@helmx/protocol'
import { loadManagedSkillAsset, resolvePluginClientAssets } from './asset-paths.js'
import { compactOneLine, descendingSuggestScore, normalizeSearchLimit } from './search-utils.js'
import { getConversationOrUndefined, resolveTargetConversationId } from './shared-helpers.js'
import {
  ADD_VAULT_INPUT_SCHEMA,
  CAPTURE_CONVERSATION_INPUT_SCHEMA,
  CAPTURE_CONVERSATION_OUTPUT_SCHEMA,
  COMPLETE_NOTES_INPUT_SCHEMA,
  COMPLETE_NOTES_OUTPUT_SCHEMA,
  CREATE_FOLDER_INPUT_SCHEMA,
  CREATE_FOLDER_OUTPUT_SCHEMA,
  CREATE_INPUT_SCHEMA,
  DELETE_FOLDER_INPUT_SCHEMA,
  DELETE_FOLDER_OUTPUT_SCHEMA,
  DELETE_INPUT_SCHEMA,
  DELETE_OUTPUT_SCHEMA,
  EDIT_INPUT_SCHEMA,
  EDIT_OUTPUT_SCHEMA,
  GREP_INPUT_SCHEMA,
  GREP_OUTPUT_SCHEMA,
  HISTORY_INPUT_SCHEMA,
  HISTORY_OUTPUT_SCHEMA,
  IMPORT_NOTE_INPUT_SCHEMA,
  IMPORT_NOTE_OUTPUT_SCHEMA,
  INDEX_INPUT_SCHEMA,
  INDEX_OUTPUT_SCHEMA,
  INIT_GIT_INPUT_SCHEMA,
  INIT_GIT_OUTPUT_SCHEMA,
  NOTES_DEFAULT_VAULT_ID,
  NOTES_META_DOC,
  NOTES_PLUGIN_ID,
  NOTES_PROFILE_ID,
  NOTES_SCREEN_ID,
  NOTES_SKILL_ID,
  NOTES_SOURCES_DOC,
  READ_INPUT_SCHEMA,
  READ_OUTPUT_SCHEMA,
  REMOVE_VAULT_INPUT_SCHEMA,
  REMOVE_VAULT_OUTPUT_SCHEMA,
  RENAME_FOLDER_INPUT_SCHEMA,
  RENAME_FOLDER_OUTPUT_SCHEMA,
  RENAME_INPUT_SCHEMA,
  RENAME_OUTPUT_SCHEMA,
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
  type CreateFolderInput,
  type CreateFolderResult,
  type CreateNoteInput,
  type DeleteFolderInput,
  type DeleteFolderResult,
  type DeleteVaultNoteInput,
  type EditNoteInput,
  type EditNoteResult,
  type GrepNoteInput,
  type GrepNoteResult,
  type ImportNoteInput,
  type ImportNoteResult,
  type IndexNotesInput,
  type InitGitInput,
  type InitGitResult,
  type NoteBacklink,
  type NoteDeleteResult,
  type NoteHistoryInput,
  type NoteHistoryResult,
  type NoteReadResult,
  type NoteRenameResult,
  type NoteRevisionInput,
  type NoteRevisionResult,
  type NoteSaveResult,
  type NotesIndexResult,
  type NotesMetaDoc,
  type NotesPluginConfig,
  type NotesSourcesDoc,
  type NotesVaultInfo,
  type NotesVaultSource,
  type NotesVaultsResult,
  type ReadNoteInput,
  type RemoveVaultInput,
  type RemoveVaultResult,
  type RenameFolderInput,
  type RenameFolderResult,
  type RenameNoteInput,
  type RewriteSelectionInput,
  type RewriteSelectionResult,
  type SaveNoteInput,
  type SearchNotesInput,
  type SearchNotesResult,
  type UpdateVaultInput,
} from './notes/contracts.js'
import {
  CAPTURE_DISTILL_SYSTEM_PROMPT,
  CAPTURE_MAX_TOKENS,
  buildCapturedNoteMarkdown,
  formatDefaultInboxFolder,
  parseCaptureArgs,
  parseCaptureModelOutput,
  prepareConversationTranscriptForCapture,
} from './notes/capture.js'
import {
  detectVaultGitRepoViaHost,
  initVaultGitRepoViaHost,
  listNoteGitHistoryViaHost,
  readNoteGitRevisionViaHost,
} from './notes/git-history.js'
import {
  createNotesIndexSync,
  makeNotesIndexReadNoteHook,
  redactSearchHit,
  type UpsertSingleNoteInput,
} from './notes/search-index.js'
import {
  assertNoVaultOverlapOnNode,
  buildNoteDeepLinkTarget,
  buildVaultDeepLinkTarget,
  deriveVaultIdFromPath,
  normalizeNodeIdParam,
  parseNoteReferenceIdWithLines,
  readVaultSources,
  resolveCanonicalPathBestEffort,
  resolveVaultPathShape,
  validateAbsoluteDirPathForNode,
  validateExternalVaultId,
  validateVaultLabel,
} from './notes/sources.js'
import {
  buildVaultTree,
  createVaultFolderWithFs,
  createVaultNoteWithFs,
  deleteVaultFolderWithFs,
  deleteVaultNoteWithFs,
  normalizeNoteFolderRelPath,
  normalizeNoteRelPath,
  readVaultNoteWithFs,
  renameVaultFolderWithFs,
  renameVaultNoteWithFs,
  saveVaultNoteWithFs,
  scanVaultTreeEntriesWithFs,
  splitNoteLines,
  writeUniqueMarkdownNoteWithFs,
} from './notes/vault.js'
import { editVaultNoteWithFs } from './notes/edit.js'
import { grepVaultNoteWithFs } from './notes/grep.js'
import { importVaultNoteWithFs, readImportNoteSource } from './notes/import-note.js'
import {
  extractRawMarkdownHeadings,
  formatRemainingSectionsOutline,
  truncateLinesToUtf8Budget,
} from './notes/markdown-headings.js'
import {
  DELETE_ASSET_INPUT_SCHEMA,
  DELETE_ASSET_OUTPUT_SCHEMA,
  IMPORT_ASSET_INPUT_SCHEMA,
  IMPORT_ASSET_OUTPUT_SCHEMA,
  LIST_ASSETS_INPUT_SCHEMA,
  LIST_ASSETS_OUTPUT_SCHEMA,
  NOTES_MAX_ASSET_BYTES,
  buildAssetStreamDownloadResponse,
  deleteVaultAssetWithFs,
  deleteVaultAssetWithinVaultLockWithFs,
  importVaultAssetWithFs,
  normalizeAssetRelPath,
  openVaultAssetStreamWithFs,
  queryVaultAssetsWithFs,
  readAssetUploadStreamWithLimit,
  sanitizeAssetFilename,
  writeVaultAssetWithFs,
  type DeleteVaultAssetInput,
  type DeleteVaultAssetResult,
  type ImportVaultAssetInput,
  type ListVaultAssetsInput,
  type NotesListAssetsResult,
  type WriteVaultAssetResult,
} from './notes/assets.js'
import { DEFAULT_AUTO_COMMIT_DEBOUNCE_MS, createVaultAutoCommit } from './notes/auto-commit.js'
import { assertConversationCwdGuard } from './notes/cwd-guard.js'
import {
  orderNoteSearchHitsForSuggest,
  rankNoteSearchHits,
  splitOmniboxQuery,
  toCompletionItemFromHit,
  toNoteSearchItem,
} from './notes/omnibox.js'
import { bootstrapNotesProfile } from './notes/profile-bootstrap.js'
import {
  REWRITE_MAX_INPUT_CHARS,
  REWRITE_MAX_TOKENS,
  REWRITE_SYSTEM_PROMPT,
  resolveRewriteInstruction,
  stripAccidentalOuterMarkdownFence,
} from './notes/rewrite.js'
import { createVaultRegistry, type ResolvedVaultTarget } from './notes/vault-registry.js'

export interface CreateNotesPluginOptions {
  /** Override auto-commit debounce delay in ms (defaults to 15_000 ms; useful for deterministic unit tests). */
  autoCommitDebounceMs?: number
}

const NOTES_SCREEN_TARGET = `screen:${NOTES_PLUGIN_ID}/${NOTES_SCREEN_ID}`
const NOTES_TOOLS_SUFFIX = '(also builtin:notes.grep to locate lines, builtin:notes.edit for targeted edits)'

const NOTES_UI_COMMANDS: readonly CommandSpec[] = [
  {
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
    keywords: ['capture', 'note', 'notes', 'distill', 'save', '沉淀', '笔记', '提炼'],
  },
  {
    id: 'open-library',
    title: { en: 'Open Notes Library', 'zh-CN': '打开笔记库' },
    description: {
      en: 'Open the personal Notes Library view to browse and edit Vault notes.',
      'zh-CN': '打开个人笔记库视图，浏览与编辑 Vault 中的笔记。',
    },
    icon: 'book-open',
    target: NOTES_SCREEN_TARGET,
    keywords: ['notes', 'vault', '笔记'],
  },
  {
    id: 'create-note',
    title: { en: 'New Note', 'zh-CN': '新建笔记' },
    description: {
      en: 'Create a new Markdown note in the Vault and open it for editing.',
      'zh-CN': '在笔记库中新建一篇 Markdown 笔记并立即进入编辑模式。',
    },
    icon: 'plus',
    target: `${NOTES_SCREEN_TARGET}?create=1`,
    keywords: ['note', 'notes', 'new', 'create', 'write', 'draft', '笔记', '新建', '新建笔记', '写作'],
  },
  {
    id: 'view-all-notes',
    title: { en: 'View All Notes', 'zh-CN': '查看全部笔记' },
    description: {
      en: 'Reset folder and tag filters to view the full recent notes stream.',
      'zh-CN': '重置目录与标签筛选，查看全部最近笔记流。',
    },
    icon: 'book-open',
    target: NOTES_SCREEN_TARGET,
    keywords: ['notes', 'all', 'recent', 'stream', 'vault', '笔记', '全部', '最近'],
    screenIds: [NOTES_SCREEN_ID],
  },
  {
    id: 'view-inbox',
    title: { en: 'Filter Inbox Folder', 'zh-CN': '筛选收件箱目录' },
    description: {
      en: 'Filter the Notes Library view to quick captures inside the inbox folder.',
      'zh-CN': '将笔记库筛选到 inbox 收件箱目录。',
    },
    icon: 'notebook-pen',
    target: `${NOTES_SCREEN_TARGET}?folder=inbox`,
    keywords: ['notes', 'captures', 'inbox', 'quick', '笔记', '收件箱'],
    screenIds: [NOTES_SCREEN_ID],
  },
  {
    id: 'open-assistant',
    title: { en: 'Open Notes Assistant', 'zh-CN': '打开笔记助手' },
    description: {
      en: 'Open the Notes Assistant conversation to capture or organize notes.',
      'zh-CN': '打开笔记助手会话，随时记录或整理笔记。',
    },
    icon: 'notebook-pen',
    target: `conversation:profile:${NOTES_PROFILE_ID}`,
    keywords: ['notes', 'assistant', 'chat', 'capture', '笔记', '笔记助手'],
    screenIds: [NOTES_SCREEN_ID],
  },
  {
    id: 'new-note',
    title: { en: 'New Note', 'zh-CN': '新建笔记' },
    description: {
      en: 'Create a new Markdown note in the current Notes Library folder.',
      'zh-CN': '在当前笔记库目录新建一篇 Markdown 笔记。',
    },
    icon: 'plus',
    shortcut: 'N',
    target: 'command:new-note',
    keywords: ['note', 'new', 'create', '新建', '笔记'],
    screenIds: [NOTES_SCREEN_ID],
  },
  {
    id: 'edit-note',
    title: { en: 'Edit Current Note', 'zh-CN': '编辑当前笔记' },
    description: {
      en: 'Enter editing mode for the currently open note.',
      'zh-CN': '进入当前打开笔记的编辑模式。',
    },
    icon: 'edit-3',
    shortcut: 'E',
    target: 'command:edit-note',
    keywords: ['note', 'edit', 'write', '编辑', '笔记'],
    screenIds: [NOTES_SCREEN_ID],
  },
  {
    id: 'ask-ai-note',
    title: { en: 'Ask AI about Note', 'zh-CN': '向 AI 提问当前笔记' },
    description: {
      en: 'Ask the assistant about the current note or selected passage.',
      'zh-CN': '就当前笔记或选中段落向 AI 提问。',
    },
    icon: 'sparkles',
    shortcut: 'A',
    target: 'command:ask-ai-note',
    keywords: ['note', 'ask', 'ai', 'assistant', '提问', '笔记'],
    screenIds: [NOTES_SCREEN_ID],
  },
]

function readNotesSkillAsset() {
  return loadManagedSkillAsset({
    pluginId: NOTES_PLUGIN_ID,
    skillId: NOTES_SKILL_ID,
    relativeDir: 'notes/skill',
    missingErrorCode: 'notes_skill_missing',
  })
}

export function createNotesPlugin(options: CreateNotesPluginOptions = {}): PluginDefinition {
  const autoCommitDebounceMs = Math.max(
    10,
    Math.floor(options.autoCommitDebounceMs ?? DEFAULT_AUTO_COMMIT_DEBOUNCE_MS),
  )
  const assets = resolvePluginClientAssets(NOTES_PLUGIN_ID, 'notes', 'notes_plugin_client_missing')
  return {
    id: NOTES_PLUGIN_ID,
    name: { en: 'Notes', 'zh-CN': '笔记' },
    description: {
      en: 'Built-in personal Notes assistant with cross-node Markdown Vaults, full-text FTS5 search, backlinks, Git history, and AI-native conversation capture.',
      'zh-CN': '内置个人笔记助手，支持跨节点 Markdown 笔记库、全文 FTS5 检索、反向链接、Git 版本历史与 AI 原生对话沉淀。',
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
      })

      const metaDoc = ctx.doc<NotesMetaDoc>(NOTES_META_DOC, { rev: 0 }, { public: true, durable: false })
      const sourcesDoc = ctx.doc<NotesSourcesDoc>(NOTES_SOURCES_DOC, { vaults: [] }, { public: true, durable: true })

      let stopped = false
      let unsubNodeChanged: (() => void) | null = null
      let bootstrapSyncController: AbortController | null = null
      let bootstrapSyncPromise: Promise<void> | null = null
      let turnSettledController: AbortController | null = null
      const pendingTurnSettledSyncs = new Set<Promise<void>>()

      const getConfig = (): NotesPluginConfig => ctx.getConfig() as NotesPluginConfig
      const redact = (text: string): string => ctx.host.redact(text)
      const withTargetLock = <T>(ref: TargetPathRef, fn: () => Promise<T>, opts?: { signal?: AbortSignal }) =>
        ctx.host.withTargetLock(ref, fn, opts)

      const registry = createVaultRegistry({ dataDir: ctx.dataDir, host: ctx.host, sourcesDoc, getConfig })
      const indexSync = createNotesIndexSync({
        dataDir: ctx.dataDir,
        host: ctx.host,
        listAllVaults: (signal) => registry.listAllVaults(signal),
      })
      const autoCommit = createVaultAutoCommit({
        debounceMs: autoCommitDebounceMs,
        isVaultEnabled: (vaultId) => registry.isVaultAutoCommitEnabled(vaultId),
        resolveVault: (vaultId) => registry.resolveVaultAutoCommitTarget(vaultId),
        isNodeOnline: (nodeId) => registry.isNodeOnline(nodeId),
        host: ctx.host,
      })

      const bumpMetaRev = (): void => {
        metaDoc.update((prev) => ({
          rev: (typeof prev?.rev === 'number' && Number.isFinite(prev.rev) ? prev.rev : 0) + 1,
        }))
      }

      const withResolvedVault = async <T>(
        rawVault: string | undefined,
        fn: (target: ResolvedVaultTarget) => Promise<T>,
        opts?: { ensureDefaultSubdirs?: boolean; signal?: AbortSignal },
      ): Promise<T> => {
        const target = await registry.resolveVaultTarget(rawVault)
        if (opts?.ensureDefaultSubdirs && target.isDefault) {
          await registry.ensureDefaultVaultSubdirsIfOnline(target.nodeId, target.vaultDir, opts.signal)
        }
        return fn(target)
      }

      const syncIndexAfterUpsert = (vaultId: string, note: UpsertSingleNoteInput): void => {
        indexSync.get().upsertSingleNote(vaultId, note)
        autoCommit.schedule(vaultId, [note.path])
        bumpMetaRev()
      }

      const registerNotesAction = <TInput, TOutput>(
        spec: Omit<PluginActionSpec<TInput, TOutput>, 'visibility' | 'exposeToPrompt'>,
      ): void => {
        ctx.action<TInput, TOutput>({
          ...spec,
          visibility: 'public',
          exposeToPrompt: false,
        })
      }

      const resolveNotesCatalogExecutionMode = (
        catalog: ModelCatalog,
        modelRef: string | undefined,
      ): ModelExecutionMode => {
        const trimmed = modelRef?.trim()
        if (!trimmed) return 'llm'
        const tierId = parseModelTierRef(trimmed)
        if (tierId !== undefined) {
          const tier = catalog.modelTiers?.find((entry) => entry.id === tierId)
          if (tier === undefined) return 'llm'
          if (tier.executionMode !== undefined) return tier.executionMode
          const target = catalog.models.find((m) => `${m.provider}/${m.modelId}` === tier.model)
          return target?.executionMode ?? 'llm'
        }
        const entry = catalog.models.find((m) => `${m.provider}/${m.modelId}` === trimmed)
        return entry?.executionMode ?? 'llm'
      }

      const assertNotesStatelessLlmModel = async (
        requestedModel: string | undefined,
        conversationId: number | undefined,
      ): Promise<void> => {
        if (typeof ctx.host.listModels !== 'function') return
        let catalog: ModelCatalog
        try {
          catalog = await ctx.host.listModels()
        } catch (err) {
          if (err instanceof HelmxError && err.status === 501 && (err.code === 'unsupported' || err.code === 'not_supported')) return
          throw err
        }
        let candidateModel = requestedModel?.trim() || undefined
        if (candidateModel === undefined && conversationId !== undefined) {
          const conv = getConversationOrUndefined(ctx.host, conversationId)
          candidateModel = conv?.model?.trim() || undefined
          if (candidateModel === undefined && conv?.profileId) {
            try {
              candidateModel = (await ctx.host.profiles.get(conv.profileId))?.model?.trim() || undefined
            } catch (err) {
              if (!(err instanceof HelmxError && err.status === 501 && (err.code === 'unsupported' || err.code === 'not_supported'))) throw err
            }
          }
        }
        if (candidateModel === undefined) {
          candidateModel = catalog.defaultModel?.trim() || undefined
        }
        if (
          candidateModel !== undefined &&
          resolveNotesCatalogExecutionMode(catalog, candidateModel) === 'agent_turn'
        ) {
          throw new HelmxError(
            'acp_stateless_completion_unsupported',
            `Model '${candidateModel}' is an external agent_turn model and cannot perform stateless text completion; specify an LLM model explicitly or configure an LLM model for Notes`,
            409,
            { model: candidateModel },
          )
        }
      }

      const syncOnlineVaults = async (
        signal?: AbortSignal,
      ): Promise<{ onlineVaultIds: string[]; vaultMap: Map<string, NotesVaultInfo> } | null> => {
        const vaults = await indexSync.syncAllVaults(signal)
        if (signal?.aborted) return null
        const onlineVaultIds = vaults.filter((v) => v.online).map((v) => v.id)
        if (onlineVaultIds.length === 0) return null
        return { onlineVaultIds, vaultMap: new Map(vaults.map((v) => [v.id, v])) }
      }

      const reconcileDefaultVaultOnTurnSettled = async (): Promise<void> => {
        if (stopped) return
        const signal = turnSettledController?.signal
        if (signal?.aborted) return
        try {
          const { nodeId, vaultDir } = await registry.resolveDefaultVaultCoordinates()
          if (stopped || signal?.aborted || !registry.isNodeOnline(nodeId)) return
          const diff = await indexSync.syncVault(
            { id: NOTES_DEFAULT_VAULT_ID, nodeId, path: vaultDir },
            signal,
          )
          if (stopped || signal?.aborted) return
          const changedPaths = [...diff.updatedPaths, ...diff.removedPaths]
          if (changedPaths.length > 0) {
            autoCommit.schedule(NOTES_DEFAULT_VAULT_ID, changedPaths)
          }
        } catch {
          // Best-effort reconcile on turn settlement: never disrupt turn completion.
        } finally {
          if (!stopped) bumpMetaRev()
        }
      }

      ctx.service({
        id: 'notes-bootstrap',
        async start() {
          stopped = false
          turnSettledController?.abort()
          turnSettledController = new AbortController()
          indexSync.start()
          autoCommit.start()
          await ctx.host.skills.ensureSkill(readNotesSkillAsset())
          await bootstrapNotesProfile({ host: ctx.host, registry, autoCommit })

          indexSync.get()
          bootstrapSyncController?.abort()
          const controller = new AbortController()
          bootstrapSyncController = controller
          const warmup = indexSync
            .syncAllVaults(controller.signal, { force: true })
            .then(() => undefined)
            .catch(() => undefined)
            .finally(() => {
              if (bootstrapSyncPromise === warmup) bootstrapSyncPromise = null
              if (bootstrapSyncController === controller) bootstrapSyncController = null
            })
          bootstrapSyncPromise = warmup

          unsubNodeChanged = ctx.host.onEvent('node.changed', async (event) => {
            if (stopped || event.removed === true || event.node.online !== true) return
            const reconnectedNodeId = event.node.id
            if (reconnectedNodeId === 'local') return

            const profile = await ctx.host.profiles.get(NOTES_PROFILE_ID).catch(() => undefined)
            const defaultNodeId = profile?.nodeId?.trim() || 'local'
            const affectedIds: string[] = []
            if (defaultNodeId === reconnectedNodeId) {
              affectedIds.push(NOTES_DEFAULT_VAULT_ID)
              const defaultCwd = profile?.cwd?.trim()
              if (defaultCwd) {
                await registry.ensureDefaultVaultSubdirsIfOnline(reconnectedNodeId, defaultCwd).catch(() => undefined)
              }
            }
            for (const src of readVaultSources(sourcesDoc.get())) {
              if (src.nodeId === reconnectedNodeId) affectedIds.push(src.id)
            }
            if (affectedIds.length === 0) return

            indexSync.invalidateSyncTtl(affectedIds)
            await indexSync.syncAllVaults(undefined, { force: true }).catch(() => undefined)
            if (!stopped) bumpMetaRev()
          })
        },
        async stop() {
          stopped = true
          unsubNodeChanged?.()
          unsubNodeChanged = null
          bootstrapSyncController?.abort()
          bootstrapSyncController = null
          turnSettledController?.abort()
          turnSettledController = null
          if (bootstrapSyncPromise !== null) {
            await bootstrapSyncPromise
            bootstrapSyncPromise = null
          }
          if (pendingTurnSettledSyncs.size > 0) {
            await Promise.allSettled([...pendingTurnSettledSyncs])
            pendingTurnSettledSyncs.clear()
          }
          await autoCommit.stop()
          indexSync.stop()
        },
        liveTasks() {
          const convTasks = ctx.host
            .listConversations({ profileId: NOTES_PROFILE_ID })
            .filter((conv) => conv.status === 'working' || conv.status === 'blocked')
            .map((conv) => `notes:conversation:${conv.id}`)
          if (autoCommit.hasActiveCommits()) convTasks.push('notes:auto-commit')
          return convTasks
        },
        inUse() {
          const conversations = ctx.host.listConversations({ profileId: NOTES_PROFILE_ID })
          return conversations.length === 0
            ? []
            : [
                {
                  kind: 'profile_conversations',
                  id: NOTES_PROFILE_ID,
                  label: `Profile '${NOTES_PROFILE_ID}' has ${conversations.length} existing conversation${conversations.length === 1 ? '' : 's'}`,
                },
              ]
        },
      })

      ctx.hook.onTurnSettled(async (payload) => {
        if (stopped) return
        const liveConv = getConversationOrUndefined(ctx.host, payload.conversation.id)
        if ((liveConv ?? payload.conversation).profileId !== NOTES_PROFILE_ID) return
        const task = reconcileDefaultVaultOnTurnSettled().finally(() => {
          pendingTurnSettledSyncs.delete(task)
        })
        pendingTurnSettledSyncs.add(task)
        await task
      })

      registerNotesAction<Record<string, never>, NotesVaultsResult>({
        id: 'vaults',
        description: 'List the default Notes Vault and all mounted external local or remote folder vaults',
        idempotent: true,
        inputSchema: VAULTS_INPUT_SCHEMA,
        outputSchema: VAULTS_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'vaults'],
          description: 'List the default Notes Vault and all mounted external folder vaults',
        },
        async handler(_input, context) {
          return { vaults: await registry.listAllVaults(context.signal) }
        },
      })

      registerNotesAction<AddVaultInput, NotesVaultInfo>({
        id: 'add_vault',
        description: 'Mount an existing local or remote node directory as an equal-footing external Notes Vault without modifying files on disk',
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
          const { normalizedPath, shape } = validateAbsoluteDirPathForNode(input.path, nodeId, nodePlatform)
          await assertConversationCwdGuard(ctx.host, nodeId, normalizedPath, context.conversationId, context.signal)

          const requestedId = input.id !== undefined ? validateExternalVaultId(input.id) : undefined
          const label = validateVaultLabel(input.label, normalizedPath)
          registry.verifyNodeRegisteredAndOnline(nodeId)

          let canonDir: string
          try {
            canonDir = await ctx.host.scopedFs({ nodeId, rootPath: normalizedPath }).canonicalRoot(context.signal)
          } catch (err) {
            if (err instanceof HelmxError && err.code === 'not_a_directory') {
              throw new HelmxError('validation_error', `Path is not a directory on node '${nodeId}': '${normalizedPath}'`, 400, {
                nodeId,
                path: normalizedPath,
              })
            }
            throw err
          }

          const effectiveShape = resolveVaultPathShape(nodeId, canonDir, nodePlatform)
          const existingSources = readVaultSources(sourcesDoc.get())
          const existingIds = new Set(existingSources.map((v) => v.id))
          if (requestedId !== undefined && existingIds.has(requestedId)) {
            throw new HelmxError('conflict', `Notes Vault ID '${requestedId}' is already registered`, 409, {
              id: requestedId,
            })
          }

          const overlapTargets = existingSources.map((v) => ({ id: v.id, nodeId: v.nodeId, path: v.path }))
          const profile = await ctx.host.profiles.get(NOTES_PROFILE_ID)
          const defaultNodeId = profile?.nodeId?.trim() || 'local'
          const defaultPath =
            defaultNodeId === 'local'
              ? (await registry.resolveDefaultVaultCoordinates()).vaultDir
              : (profile?.cwd?.trim() ?? '')
          if (defaultPath !== '') {
            overlapTargets.unshift({ id: NOTES_DEFAULT_VAULT_ID, nodeId: defaultNodeId, path: defaultPath })
          }

          await assertNoVaultOverlapOnNode(
            { nodeId, canonicalPath: canonDir, shape: effectiveShape || shape },
            overlapTargets,
            async (targetNode, dirPath) => {
              if (!registry.isNodeOnline(targetNode)) return undefined
              try {
                return await ctx.host.scopedFs({ nodeId: targetNode, rootPath: dirPath }).canonicalRoot(context.signal)
              } catch {
                return targetNode === 'local' ? resolveCanonicalPathBestEffort(dirPath) : undefined
              }
            },
          )

          if (input.autoCommit !== undefined && typeof input.autoCommit !== 'boolean') {
            throw new HelmxError('validation_error', 'autoCommit must be a boolean', 400, {
              autoCommit: input.autoCommit,
            })
          }
          const vaultAutoCommit = input.autoCommit === true
          const id = requestedId ?? deriveVaultIdFromPath(normalizedPath, existingIds)
          const newSource: NotesVaultSource = { id, label, nodeId, path: canonDir, autoCommit: vaultAutoCommit }
          sourcesDoc.update((prev) => ({ vaults: [...readVaultSources(prev), newSource] }))
          await indexSync.syncVault(newSource, context.signal)
          bumpMetaRev()
          return { id, label, nodeId, path: canonDir, isDefault: false, exists: true, online: true, autoCommit: vaultAutoCommit }
        },
      })

      registerNotesAction<UpdateVaultInput, NotesVaultInfo>({
        id: 'update_vault',
        description: 'Update the display label or auto-commit setting of a mounted external Notes Vault',
        idempotent: false,
        inputSchema: UPDATE_VAULT_INPUT_SCHEMA,
        outputSchema: VAULT_INFO_SCHEMA,
        cli: {
          command: ['notes', 'update-vault'],
          description: 'Update the display label or auto-commit setting of a mounted external Notes Vault',
          positional: [{ field: 'id', required: true }],
        },
        async handler(input, context) {
          const id = validateExternalVaultId(input.id)
          if (input.label === undefined && input.autoCommit === undefined) {
            throw new HelmxError(
              'validation_error',
              'At least one of "label" or "autoCommit" must be provided to update a Notes Vault',
              400,
              { id },
            )
          }
          const nextLabel = input.label !== undefined ? validateVaultLabel(input.label) : undefined
          if (input.autoCommit !== undefined && typeof input.autoCommit !== 'boolean') {
            throw new HelmxError('validation_error', 'autoCommit must be a boolean', 400, {
              id,
              autoCommit: input.autoCommit,
            })
          }
          const target = readVaultSources(sourcesDoc.get()).find((v) => v.id === id)
          if (target === undefined) {
            throw new HelmxError('not_found', `Notes Vault '${id}' is not registered`, 404, { id })
          }
          const finalLabel = nextLabel ?? target.label
          const finalAutoCommit = input.autoCommit ?? target.autoCommit === true
          sourcesDoc.update((prev) => ({
            vaults: readVaultSources(prev).map((v) =>
              v.id === id ? { ...v, label: finalLabel, autoCommit: finalAutoCommit } : v,
            ),
          }))
          if (!finalAutoCommit) autoCommit.cancelVault(id)
          bumpMetaRev()
          const probe = await registry.probeVaultExistsWhenOnline(target.nodeId, target.path, context.signal)
          return {
            id,
            label: finalLabel,
            nodeId: target.nodeId,
            path: target.path,
            isDefault: false,
            exists: probe.exists,
            online: probe.online,
            autoCommit: finalAutoCommit,
          }
        },
      })

      registerNotesAction<RemoveVaultInput, RemoveVaultResult>({
        id: 'remove_vault',
        description: 'Unlink a mounted external Notes Vault registration without deleting any files on disk',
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
          if (!readVaultSources(sourcesDoc.get()).some((v) => v.id === id)) {
            throw new HelmxError('not_found', `Notes Vault '${id}' is not registered`, 404, { id })
          }
          autoCommit.cancelVault(id)
          sourcesDoc.update((prev) => ({ vaults: readVaultSources(prev).filter((v) => v.id !== id) }))
          indexSync.invalidateSyncTtl([id])
          indexSync.get().removeVault(id)
          bumpMetaRev()
          return { id, removed: true }
        },
      })

      registerNotesAction<IndexNotesInput, NotesIndexResult>({
        id: 'index',
        description: 'Scan a local or remote Notes Vault and return all visible notes and directory tree',
        idempotent: true,
        inputSchema: INDEX_INPUT_SCHEMA,
        outputSchema: INDEX_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'index'],
          description: 'Scan a Notes Vault (all visible notes and directory tree)',
        },
        handler: (input, context) =>
          withResolvedVault(input?.vault, async (target) => {
            const folderFilter =
              input?.folder !== undefined && input.folder.trim() !== ''
                ? normalizeNoteFolderRelPath(input.folder)
                : undefined
            const treeSnap = await scanVaultTreeEntriesWithFs(target.fs, { signal: context.signal })
            if (context.signal?.aborted) {
              return {
                vault: target.id,
                nodeId: target.nodeId,
                vaultDir: treeSnap.vaultDir,
                target: buildVaultDeepLinkTarget(target.id),
                notes: [],
                tree: [],
              }
            }
            const candidates = treeSnap.entries.map((entry) => ({
              path: entry.relPath,
              modifiedAt: entry.mtimeMs,
              mtimeMs: entry.mtimeMs,
              size: entry.size,
            }))
            await indexSync.get().syncVault(
              target.id,
              { readNote: makeNotesIndexReadNoteHook(target.fs, context.signal) },
              candidates,
            )
            indexSync.markSynced(target.id)
            const allNotes = indexSync.get().listVaultSummaries(target.id)
            const notes =
              folderFilter !== undefined && folderFilter !== ''
                ? allNotes.filter((n) => n.folder === folderFilter || n.folder.startsWith(`${folderFilter}/`))
                : allNotes
            const dirs =
              folderFilter !== undefined && folderFilter !== ''
                ? treeSnap.dirs.filter((d) => d === folderFilter || d.startsWith(`${folderFilter}/`))
                : treeSnap.dirs
            return {
              vault: target.id,
              nodeId: target.nodeId,
              vaultDir: treeSnap.vaultDir,
              target: buildVaultDeepLinkTarget(target.id),
              notes,
              tree: buildVaultTree(notes, dirs),
            }
          }),
      })

      registerNotesAction<SearchNotesInput, SearchNotesResult>({
        id: 'search',
        description: 'Run hybrid full-text FTS5 and short-term search across mounted Notes Vaults',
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
          if (rawQuery !== '' && redact(rawQuery) !== rawQuery) return { hits: [], hasMore: false }
          if (input.vault !== undefined && input.vault.trim() !== '') {
            await registry.resolveVaultTarget(input.vault)
          }
          const vaults = await indexSync.syncAllVaults(context.signal)
          if (context.signal?.aborted) return { hits: [], hasMore: false }
          const vaultNodeMap = new Map(vaults.map((v) => [v.id, v.nodeId]))
          const page = indexSync.get().searchPage({
            query: rawQuery,
            ...(input.vault !== undefined ? { vault: input.vault } : {}),
            ...(input.folder !== undefined ? { folder: input.folder } : {}),
            ...(input.limit !== undefined ? { limit: input.limit } : {}),
            ...(input.offset !== undefined ? { offset: input.offset } : {}),
          })
          return {
            hits: page.hits.map((hit) => redactSearchHit(hit, redact, vaultNodeMap.get(hit.vault) ?? 'local')),
            hasMore: page.hasMore,
          }
        },
      })

      registerNotesAction<ReadNoteInput, NoteReadResult>({
        id: 'read',
        description: 'Read a single standard Markdown note from a local or remote Notes Vault with optional 1-based line pagination (offset/limit) and backlinks',
        idempotent: true,
        inputSchema: READ_INPUT_SCHEMA,
        outputSchema: READ_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'read'],
          description: 'Read a single Markdown note from a Notes Vault (supports --offset and --limit)',
          positional: [{ field: 'path', required: true }],
        },
        handler: (input, context) =>
          withResolvedVault(input.vault, async (target) => {
            const note = await readVaultNoteWithFs(target.fs, input.path, {
              ...(input.offset !== undefined ? { offset: input.offset } : {}),
              ...(input.limit !== undefined ? { limit: input.limit } : {}),
              ...(context.signal !== undefined ? { signal: context.signal } : {}),
            })
            let backlinks: NoteBacklink[] = []
            try {
              await indexSync.syncAllVaults(context.signal)
              backlinks = indexSync
                .get()
                .getBacklinks(target.id, note.path)
                .map((item) => ({
                  vault: item.vault,
                  path: item.path,
                  title: compactOneLine(redact(item.title)) ?? redact(item.path),
                  ...(item.excerpt !== undefined ? { excerpt: redact(item.excerpt) } : {}),
                }))
            } catch {
              // Backlinks are derived metadata; never fail a valid note read if index sync errs.
            }
            return {
              vault: target.id,
              nodeId: target.nodeId,
              ...note,
              target: buildNoteDeepLinkTarget(note.path, target.id),
              backlinks,
            }
          }),
      })

      registerNotesAction<GrepNoteInput, GrepNoteResult>({
        id: 'grep',
        description: 'Search literal keyword(s) inside a single Markdown note and return exact 1-based line numbers with optional context lines',
        idempotent: true,
        inputSchema: GREP_INPUT_SCHEMA,
        outputSchema: GREP_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'grep'],
          description: 'Search literal keyword(s) inside a single Markdown note with 1-based line numbers',
          positional: [
            { field: 'path', required: true },
            { field: 'query', required: false },
          ],
        },
        handler: (input, context) =>
          withResolvedVault(input.vault, (target) =>
            grepVaultNoteWithFs(target.fs, input, {
              redact,
              ...(context.signal !== undefined ? { signal: context.signal } : {}),
            }),
          ),
      })

      registerNotesAction<EditNoteInput, EditNoteResult>({
        id: 'edit',
        description: 'Apply targeted exact unique replacement(s) or end-of-note append to a Markdown note with optimistic CAS protection',
        idempotent: false,
        inputSchema: EDIT_INPUT_SCHEMA,
        outputSchema: EDIT_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'edit'],
          description: 'Apply targeted replacement(s) or body-end append to a Markdown note',
          positional: [{ field: 'path', required: true }],
        },
        handler: (input, context) =>
          withResolvedVault(input.vault, async (target) => {
            const result = await editVaultNoteWithFs(target.fs, input, {
              redact,
              ...(context.signal !== undefined ? { signal: context.signal } : {}),
            })
            syncIndexAfterUpsert(target.id, {
              path: result.path,
              content: result.content,
              sha256: result.sha256,
              modifiedAt: result.modifiedAt,
              size: result.size,
            })
            return {
              vault: target.id,
              nodeId: target.nodeId,
              path: result.path,
              target: buildNoteDeepLinkTarget(result.path, target.id),
              sha256: result.sha256,
              modifiedAt: result.modifiedAt,
              size: result.size,
              totalLines: result.totalLines,
              appliedEdits: result.appliedEdits,
            }
          }),
      })

      registerNotesAction<CreateNoteInput, NoteReadResult>({
        id: 'create',
        description: 'Create a new Markdown note inside a local or remote Notes Vault without overwriting existing files',
        idempotent: false,
        inputSchema: CREATE_INPUT_SCHEMA,
        outputSchema: READ_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'create'],
          description: 'Create a new Markdown note inside a Notes Vault',
        },
        handler: (input, context) =>
          withResolvedVault(
            input.vault,
            async (target) => {
              const result = await createVaultNoteWithFs(target.fs, input, {
                redact,
                defaultToRoot: !target.isDefault,
                signal: context.signal,
              })
              syncIndexAfterUpsert(target.id, {
                path: result.path,
                title: result.title,
                content: result.content,
                sha256: result.sha256,
                modifiedAt: result.modifiedAt,
                size: result.size,
              })
              return {
                vault: target.id,
                nodeId: target.nodeId,
                ...result,
                target: buildNoteDeepLinkTarget(result.path, target.id),
                backlinks: [],
              }
            },
            { ensureDefaultSubdirs: true, signal: context.signal },
          ),
      })

      registerNotesAction<ImportNoteInput, ImportNoteResult>({
        id: 'import',
        description: 'Import a local/remote file or artifact into a Notes Vault',
        idempotent: false,
        inputSchema: IMPORT_NOTE_INPUT_SCHEMA,
        outputSchema: IMPORT_NOTE_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'import'],
          description: 'Import an existing Markdown/text file or conversation artifact directly into a Notes Vault',
          positional: [{ field: 'sourcePath', required: false }],
        },
        async handler(input, context) {
          const source = await readImportNoteSource(ctx.host, input, {
            ...(context.conversationId !== undefined ? { conversationId: context.conversationId } : {}),
            ...(context.signal !== undefined ? { signal: context.signal } : {}),
          })
          return withResolvedVault(
            input.vault,
            async (target) => {
              const note = await importVaultNoteWithFs(target.fs, source, input, {
                redact,
                defaultToRoot: !target.isDefault,
                signal: context.signal,
              })
              syncIndexAfterUpsert(target.id, {
                path: note.path,
                title: note.title,
                content: note.content,
                sha256: note.sha256,
                modifiedAt: note.modifiedAt,
                size: note.size,
              })
              return {
                vault: target.id,
                nodeId: target.nodeId,
                path: note.path,
                title: note.title,
                target: buildNoteDeepLinkTarget(note.path, target.id),
                sourceKind: source.sourceKind,
                sha256: note.sha256,
                modifiedAt: note.modifiedAt,
                size: note.size,
                totalLines: note.totalLines,
              }
            },
            { ensureDefaultSubdirs: true, signal: context.signal },
          )
        },
      })

      registerNotesAction<SaveNoteInput, NoteSaveResult>({
        id: 'save',
        description: 'Atomically save a Markdown note inside a local or remote Notes Vault with optional CAS digest check',
        idempotent: false,
        inputSchema: SAVE_INPUT_SCHEMA,
        outputSchema: SAVE_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'save'],
          description: 'Atomically save a Markdown note inside a Notes Vault with optional CAS digest check',
          positional: [{ field: 'path', required: true }],
        },
        handler: (input, context) =>
          withResolvedVault(
            input.vault,
            async (target) => {
              const result = await saveVaultNoteWithFs(target.fs, input, { redact, signal: context.signal })
              syncIndexAfterUpsert(target.id, {
                path: result.path,
                content: result.content,
                sha256: result.sha256,
                modifiedAt: result.modifiedAt,
                size: result.size,
              })
              return {
                vault: target.id,
                nodeId: target.nodeId,
                ...result,
                target: buildNoteDeepLinkTarget(result.path, target.id),
              }
            },
            { ensureDefaultSubdirs: true, signal: context.signal },
          ),
      })

      registerNotesAction<RenameNoteInput, NoteRenameResult>({
        id: 'rename',
        description: 'Atomically rename or move a Markdown note inside a local or remote Notes Vault and rewrite same-vault relative links',
        idempotent: false,
        inputSchema: RENAME_INPUT_SCHEMA,
        outputSchema: RENAME_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'rename'],
          description: 'Rename or move a Markdown note and automatically update relative links',
          positional: [{ field: 'path', required: true }],
        },
        handler: (input, context) =>
          withResolvedVault(input.vault, async (target) => {
            const result = await renameVaultNoteWithFs(target.fs, input, {
              vaultId: target.id,
              redact,
              signal: context.signal,
            })
            if (result.oldPath !== result.path) {
              indexSync.get().removeSingleNote(target.id, result.oldPath)
              if (result.renamedNote !== undefined) {
                indexSync.get().upsertSingleNote(target.id, result.renamedNote)
              }
              for (const updated of result.updatedNotes) {
                indexSync.get().upsertSingleNote(target.id, updated)
              }
              autoCommit.schedule(target.id, [result.oldPath, result.path, ...result.updatedLinks])
              bumpMetaRev()
            }
            return {
              vault: target.id,
              nodeId: target.nodeId,
              oldPath: result.oldPath,
              path: result.path,
              title: result.title,
              target: buildNoteDeepLinkTarget(result.path, target.id),
              modifiedAt: result.modifiedAt,
              size: result.size,
              updatedLinks: result.updatedLinks,
            }
          }),
      })

      registerNotesAction<DeleteVaultNoteInput, NoteDeleteResult>({
        id: 'delete',
        description: 'Delete a single Markdown note from a local or remote Notes Vault (optionally removing orphan assets under assets/)',
        idempotent: false,
        inputSchema: DELETE_INPUT_SCHEMA,
        outputSchema: DELETE_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'delete'],
          description: 'Delete a single Markdown note from a Notes Vault',
          positional: [{ field: 'path', required: true }],
        },
        handler: (input, context) =>
          withResolvedVault(input.vault, async (target) => {
            const result = await deleteVaultNoteWithFs(
              target.fs,
              input.path,
              {
                withTargetLock,
                deleteAsset: (assetRelPath) =>
                  deleteVaultAssetWithinVaultLockWithFs(target.fs, assetRelPath, context.signal),
                normalizeAssetPath: normalizeAssetRelPath,
                signal: context.signal,
              },
              { deleteOrphanAssets: input.deleteOrphanAssets, excludeAssets: input.excludeAssets },
            )
            indexSync.get().removeSingleNote(target.id, result.path)
            autoCommit.schedule(target.id, [result.path])
            bumpMetaRev()
            return result
          }),
      })

      registerNotesAction<CreateFolderInput, CreateFolderResult>({
        id: 'create_folder',
        description: 'Create a new folder inside a local or remote Notes Vault (rejects reserved/hidden directories and duplicates)',
        idempotent: false,
        inputSchema: CREATE_FOLDER_INPUT_SCHEMA,
        outputSchema: CREATE_FOLDER_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'create-folder'],
          description: 'Create a new folder inside a Notes Vault',
          positional: [{ field: 'path', required: true }],
        },
        handler: (input, context) =>
          withResolvedVault(input.vault, async (target) => {
            const result = await createVaultFolderWithFs(target.fs, input.path, context.signal)
            bumpMetaRev()
            return {
              vault: target.id,
              nodeId: target.nodeId,
              path: result.path,
              created: true as const,
            }
          }),
      })

      registerNotesAction<RenameFolderInput, RenameFolderResult>({
        id: 'rename_folder',
        description: 'Atomically rename or move a folder inside a local or remote Notes Vault and rewrite incoming/outgoing relative links and asset paths',
        idempotent: false,
        inputSchema: RENAME_FOLDER_INPUT_SCHEMA,
        outputSchema: RENAME_FOLDER_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'rename-folder'],
          description: 'Rename or move a folder inside a Notes Vault and automatically update relative links',
          positional: [{ field: 'path', required: true }],
        },
        handler: (input, context) =>
          withResolvedVault(input.vault, async (target) => {
            const result = await renameVaultFolderWithFs(target.fs, input, {
              vaultId: target.id,
              redact,
              signal: context.signal,
            })
            if (result.oldPath !== result.path) {
              for (const pair of result.movedNotes) {
                indexSync.get().removeSingleNote(target.id, pair.oldPath)
              }
              for (const doc of result.movedNoteDocs) {
                indexSync.get().upsertSingleNote(target.id, doc)
              }
              for (const updated of result.updatedNotes) {
                indexSync.get().upsertSingleNote(target.id, updated)
              }
              const commitPaths = [
                ...result.movedNotes.flatMap((pair) => [pair.oldPath, pair.path]),
                ...result.updatedLinks,
              ]
              if (commitPaths.length > 0) {
                autoCommit.schedule(target.id, commitPaths)
              }
              bumpMetaRev()
            }
            return {
              vault: target.id,
              nodeId: target.nodeId,
              oldPath: result.oldPath,
              path: result.path,
              movedNotes: result.movedNotes,
              updatedLinks: result.updatedLinks,
            }
          }),
      })

      registerNotesAction<DeleteFolderInput, DeleteFolderResult>({
        id: 'delete_folder',
        description: 'Delete an empty folder (or recursively delete a non-empty folder with explicit --recursive and optional orphan asset cleanup)',
        idempotent: false,
        inputSchema: DELETE_FOLDER_INPUT_SCHEMA,
        outputSchema: DELETE_FOLDER_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'delete-folder'],
          description: 'Delete a folder from a Notes Vault (empty by default; pass --recursive for non-empty folders)',
          positional: [{ field: 'path', required: true }],
        },
        handler: (input, context) =>
          withResolvedVault(input.vault, async (target) => {
            const result = await deleteVaultFolderWithFs(
              target.fs,
              input.path,
              {
                withTargetLock,
                deleteAsset: (assetRelPath) =>
                  deleteVaultAssetWithinVaultLockWithFs(target.fs, assetRelPath, context.signal),
                normalizeAssetPath: normalizeAssetRelPath,
                signal: context.signal,
              },
              {
                recursive: input.recursive,
                deleteOrphanAssets: input.deleteOrphanAssets,
              },
            )
            for (const deletedPath of result.deletedNotes) {
              indexSync.get().removeSingleNote(target.id, deletedPath)
            }
            if (result.deletedNotes.length > 0) {
              autoCommit.schedule(target.id, result.deletedNotes)
            }
            bumpMetaRev()
            return {
              vault: target.id,
              nodeId: target.nodeId,
              path: result.path,
              deleted: true as const,
              deletedNotes: result.deletedNotes,
              deletedOtherFiles: result.deletedOtherFiles,
              deletedAssets: result.deletedAssets,
              retainedAssets: result.retainedAssets,
            }
          }),
      })

      registerNotesAction<CaptureConversationInput, CaptureConversationResult>({
        id: 'capture_conversation',
        description: 'Silently distill a conversation into a Markdown note with source conversation provenance using AI completion (--conversation-id or --current)',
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
          const effectiveVault = input?.vault?.trim() || parsedArgs.vault

          return withResolvedVault(effectiveVault, async (target) => {
            const conv = ctx.host.getConversation(conversationId)
            const pages: ConversationEntry[][] = []
            let cursor: string | undefined
            let totalFetched = 0
            while (totalFetched < 2_000) {
              const detail = await ctx.host.getConversationDetail(conversationId, {
                limit: Math.min(500, 2_000 - totalFetched),
                ...(cursor !== undefined ? { cursor } : {}),
              })
              pages.push(detail.entries)
              totalFetched += detail.entries.length
              if (detail.entries.some((e) => e.kind === 'pi.reset') || !detail.nextCursor || detail.entries.length === 0) {
                break
              }
              cursor = detail.nextCursor
            }

            const prepared = prepareConversationTranscriptForCapture(pages.reverse().flat(), { redact })
            if (prepared.turnCount === 0) {
              throw new HelmxError(
                'notes_capture_empty',
                `Conversation ${conversationId} has no messages to capture into a note yet`,
                400,
                { conversationId },
              )
            }

            const cleanConvTitle = typeof conv.title === 'string' && conv.title.trim() !== '' ? redact(conv.title.trim()) : ''
            const cleanHint = parsedArgs.hint?.trim() ? redact(parsedArgs.hint.trim()) : ''
            const userPromptParts: string[] = []
            if (cleanConvTitle !== '') userPromptParts.push(`Conversation title: ${cleanConvTitle}`)
            if (cleanHint !== '') userPromptParts.push(`Focus Hint (prioritize this semantic focus): ${cleanHint}`)
            userPromptParts.push('', 'Conversation transcript:', prepared.transcript)

            const requestedModel = input?.model?.trim() || undefined
            await assertNotesStatelessLlmModel(requestedModel, conversationId)
            const rawCompletion = await ctx.host.completeText({
              conversationId,
              ...(requestedModel !== undefined ? { model: requestedModel } : {}),
              systemPrompt: CAPTURE_DISTILL_SYSTEM_PROMPT,
              text: userPromptParts.join('\n'),
              maxTokens: CAPTURE_MAX_TOKENS,
              signal: context.signal,
            })

            const distilled = parseCaptureModelOutput(redact(rawCompletion))
            const fullContent = buildCapturedNoteMarkdown({
              title: distilled.title,
              conversationId,
              summaryBody: distilled.summaryBody,
            })

            if (target.isDefault) {
              await registry.ensureDefaultVaultSubdirsIfOnline(target.nodeId, target.vaultDir, context.signal)
            }
            const created = await writeUniqueMarkdownNoteWithFs(
              target.fs,
              {
                folder: target.isDefault ? formatDefaultInboxFolder(new Date()) : '',
                title: distilled.title,
                fullContent,
                emptySlugFallback: 'note',
              },
              { redact, signal: context.signal },
            )
            syncIndexAfterUpsert(target.id, {
              path: created.path,
              title: created.title,
              content: created.content,
              sha256: created.sha256,
              modifiedAt: created.modifiedAt,
              size: created.size,
            })
            return {
              vault: target.id,
              nodeId: target.nodeId,
              path: created.path,
              title: created.title,
              target: buildNoteDeepLinkTarget(created.path, target.id),
              conversationId,
            }
          })
        },
      })

      registerNotesAction<NoteHistoryInput, NoteHistoryResult>({
        id: 'history',
        description: 'List read-only Git commit history for a single Markdown note inside a Vault',
        idempotent: true,
        inputSchema: HISTORY_INPUT_SCHEMA,
        outputSchema: HISTORY_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'history'],
          description: 'List read-only Git version history for a note',
          positional: [{ field: 'path', required: true }],
        },
        handler: (input, context) =>
          withResolvedVault(input.vault, async (target) => {
            const [repoInfo, history] = await Promise.all([
              detectVaultGitRepoViaHost(ctx.host.readOnlyGitHistory, target.nodeId, target.vaultDir, context.signal),
              listNoteGitHistoryViaHost(ctx.host.readOnlyGitHistory, target.nodeId, target.vaultDir, input.path, input.limit, context.signal),
            ])
            const gitAvailable = repoInfo.gitAvailable && repoInfo.repoRoot !== undefined
            return {
              gitAvailable,
              canInitGit: repoInfo.canInitGit,
              autoCommit: target.autoCommit,
              isOwnRepo: gitAvailable && repoInfo.isVaultOwnRepo,
              entries: history.entries,
            }
          }),
      })

      registerNotesAction<NoteRevisionInput, NoteRevisionResult>({
        id: 'revision',
        description: 'Read a historical Git revision of a Markdown note via read-only git show',
        idempotent: true,
        inputSchema: REVISION_INPUT_SCHEMA,
        outputSchema: REVISION_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'revision'],
          description: 'Read a historical Git revision of a note without modifying disk',
          positional: [{ field: 'path', required: true }],
        },
        handler: (input, context) =>
          withResolvedVault(input.vault, (target) =>
            readNoteGitRevisionViaHost(
              ctx.host.readOnlyGitHistory,
              target.nodeId,
              target.vaultDir,
              input.path,
              input.rev,
              context.signal,
            ),
          ),
      })

      registerNotesAction<InitGitInput, InitGitResult>({
        id: 'init_git',
        description: 'Initialize a new Git repository in a Notes Vault directory when not already inside a Git repository and commit initial Markdown baseline',
        idempotent: false,
        inputSchema: INIT_GIT_INPUT_SCHEMA,
        outputSchema: INIT_GIT_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'init-git'],
          description: 'Initialize a Git repository inside a Notes Vault',
        },
        handler: (input, context) =>
          withResolvedVault(input?.vault, async (target) => {
            const initRes = await initVaultGitRepoViaHost(
              ctx.host.readOnlyGitHistory,
              target.nodeId,
              target.vaultDir,
              context.signal,
            )
            await autoCommit.commitBaseline(target.nodeId, target.vaultDir, context.signal)
            return initRes
          }),
      })

      registerNotesAction<RewriteSelectionInput, RewriteSelectionResult>({
        id: 'rewrite_selection',
        description: 'Generate an AI rewrite proposal for a selected Markdown passage using stateless host text completion without modifying disk',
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
          const effectiveModel = input.model?.trim() || notesProfile?.model?.trim() || undefined
          const convId = input.conversationId ?? context.conversationId
          await assertNotesStatelessLlmModel(effectiveModel, convId)
          const userPrompt = [
            typeof input.notePath === 'string' && input.notePath.trim() !== '' ? `Note path: ${input.notePath.trim()}\n` : '',
            `Instruction: ${instruction}`,
            '',
            'Selected Markdown passage:',
            rawText,
          ]
            .filter(Boolean)
            .join('\n')

          const rawCompletion = await ctx.host.completeText({
            ...(convId !== undefined ? { conversationId: convId } : {}),
            ...(effectiveModel !== undefined ? { model: effectiveModel } : {}),
            systemPrompt: REWRITE_SYSTEM_PROMPT,
            text: userPrompt,
            maxTokens: REWRITE_MAX_TOKENS,
            signal: context.signal,
          })
          const proposedText = stripAccidentalOuterMarkdownFence(redact(rawCompletion))
          if (proposedText === '') {
            throw new HelmxError('model_completion_unavailable', 'Model returned an empty rewrite proposal', 502)
          }
          return { proposedText, ...(effectiveModel !== undefined ? { model: effectiveModel } : {}) }
        },
      })

      registerNotesAction<ListVaultAssetsInput, NotesListAssetsResult>({
        id: 'list_assets',
        description: 'List visible binary assets stored under assets/ in a local or remote Notes Vault',
        idempotent: true,
        inputSchema: LIST_ASSETS_INPUT_SCHEMA,
        outputSchema: LIST_ASSETS_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'assets'],
          description: 'List binary assets stored under assets/ in a Notes Vault',
        },
        handler: (input, context) =>
          withResolvedVault(input.vault, (target) =>
            queryVaultAssetsWithFs(
              target.fs,
              (nodeId, rootPath, opts, sig) => ctx.host.scanNodeTree(nodeId, rootPath, opts, sig),
              { signal: context.signal, notePath: input.notePath, includeReferences: input.includeReferences },
            ),
          ),
      })

      registerNotesAction<ImportVaultAssetInput, WriteVaultAssetResult>({
        id: 'import_asset',
        description: 'Import a local file into assets/ inside a local or remote Notes Vault',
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
            throw new HelmxError('validation_error', `sourcePath must be an absolute local file path: '${input.sourcePath}'`, 400, {
              sourcePath: input.sourcePath,
            })
          }
          await assertConversationCwdGuard(ctx.host, 'local', path.resolve(trimmedSource), context.conversationId, context.signal)
          return withResolvedVault(
            input.vault,
            async (target) => {
              const result = await importVaultAssetWithFs(target.fs, input, { withTargetLock, signal: context.signal })
              bumpMetaRev()
              return result
            },
            { ensureDefaultSubdirs: true, signal: context.signal },
          )
        },
      })

      registerNotesAction<DeleteVaultAssetInput, DeleteVaultAssetResult>({
        id: 'delete_asset',
        description: 'Delete a single binary asset stored under assets/ in a local or remote Notes Vault',
        idempotent: false,
        inputSchema: DELETE_ASSET_INPUT_SCHEMA,
        outputSchema: DELETE_ASSET_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'delete-asset'],
          description: 'Delete a single binary asset stored under assets/ in a Notes Vault',
          positional: [{ field: 'path', required: true }],
        },
        handler: (input, context) =>
          withResolvedVault(input.vault, async (target) => {
            const result = await deleteVaultAssetWithFs(
              target.fs,
              input.path,
              { withTargetLock, signal: context.signal },
              { force: input.force },
            )
            bumpMetaRev()
            return result
          }),
      })

      ctx.route({
        method: 'POST',
        path: '/assets',
        async handler(req) {
          const url = new URL(req.url, 'http://localhost')
          const rawName = url.searchParams.get('name')
          if (!rawName?.trim()) {
            throw new HelmxError('validation_error', 'Query parameter "name" is required for asset upload', 400)
          }
          const notePath = url.searchParams.get('notePath')?.trim() || undefined
          const target = await registry.resolveVaultTarget(url.searchParams.get('vault') ?? undefined)
          sanitizeAssetFilename(rawName)
          if (notePath !== undefined) normalizeNoteRelPath(notePath)

          const bytes = await readAssetUploadStreamWithLimit(req, NOTES_MAX_ASSET_BYTES)
          if (target.isDefault) {
            await registry.ensureDefaultVaultSubdirsIfOnline(target.nodeId, target.vaultDir, req.signal)
          }
          const result = await writeVaultAssetWithFs(
            target.fs,
            { filename: rawName, bytes, ...(notePath !== undefined ? { notePath } : {}) },
            { withTargetLock, signal: req.signal },
          )
          bumpMetaRev()
          return new Response(JSON.stringify(result), {
            status: 201,
            headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
          })
        },
      })

      ctx.route({
        method: 'GET',
        path: '/assets',
        async handler(req) {
          const url = new URL(req.url, 'http://localhost')
          const rawPath = url.searchParams.get('path')
          if (!rawPath?.trim()) {
            throw new HelmxError('validation_error', 'Query parameter "path" is required to read an asset', 400)
          }
          const downloadParam = url.searchParams.get('download')
          const target = await registry.resolveVaultTarget(url.searchParams.get('vault') ?? undefined)
          const { relPath, streamRes } = await openVaultAssetStreamWithFs(target.fs, rawPath, {
            allowAnyVaultFolder: !target.isDefault,
            signal: req.signal,
          })
          return buildAssetStreamDownloadResponse(streamRes, relPath, {
            download: downloadParam === '1' || downloadParam === 'true',
            ifNoneMatch: req.headers.get('if-none-match'),
          })
        },
      })

      ctx.provide<PluginSearchProvider>(HELMX_SEARCH_CAPABILITY_ID, {
        meta: { label: { en: 'Notes Library', 'zh-CN': '笔记库' }, icon: 'book-open' },
        async search(input, signal) {
          if (signal.aborted) return []
          const maxResults = normalizeSearchLimit(input.limit)
          const rawQuery = (input.query ?? '').trim()
          if (maxResults === 0 || rawQuery === '' || redact(rawQuery) !== rawQuery) return []

          const online = await syncOnlineVaults(signal)
          if (online === null) return []
          const { effectiveQuery, isKeywordOnly } = splitOmniboxQuery(rawQuery)
          const rawHits = indexSync.get().search({
            query: effectiveQuery,
            vaultIds: online.onlineVaultIds,
            limit: Math.min(100, Math.max(maxResults * 4, 40)),
          })
          if (signal.aborted) return []

          const ranked = rankNoteSearchHits(rawHits, isKeywordOnly, input.surface?.params)
          const results: PluginSearchItem[] = []
          for (let i = 0; i < ranked.length && results.length < maxResults; i += 1) {
            if (signal.aborted) return []
            const entry = ranked[i]!
            results.push(toNoteSearchItem(entry.hit, online.vaultMap, entry.finalScore, redact))
          }
          return results
        },
        async suggest(input, signal) {
          if (signal.aborted) return []
          const maxResults = normalizeSearchLimit(input.limit)
          if (maxResults === 0) return []
          const online = await syncOnlineVaults(signal)
          if (online === null) return []
          const allHits = indexSync.get().search({ query: '', vaultIds: online.onlineVaultIds, limit: 100 })
          if (signal.aborted) return []
          const ordered = orderNoteSearchHitsForSuggest(allHits, input.surface.params)
          const results: PluginSearchItem[] = []
          for (let i = 0; i < ordered.length && results.length < maxResults; i += 1) {
            if (signal.aborted) return []
            results.push(toNoteSearchItem(ordered[i]!, online.vaultMap, descendingSuggestScore(results.length), redact))
          }
          return results
        },
      })

      registerNotesAction<CompleteNotesInput, { items: ComposerCompletionItem[] }>({
        id: 'complete_notes',
        description: 'Query notes across all online Notes Vaults for composer @ reference completion',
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
          if (query !== '' && redact(query) !== query) return { items: [] }
          const online = await syncOnlineVaults(context.signal)
          if (online === null) return { items: [] }
          const hits = indexSync.get().search({ query, vaultIds: online.onlineVaultIds, limit })
          return { items: hits.map((hit) => toCompletionItemFromHit(hit, online.vaultMap, redact)) }
        },
      })

      ctx.provide<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID, {
        async resolve({ reference, maxBytes, signal }) {
          if (signal?.aborted) throw new HelmxError('aborted', 'Context reference resolution aborted', 499)
          const { vaultId, relPath, lineRange } = parseNoteReferenceIdWithLines(reference.id)
          const target = await registry.resolveVaultTarget(vaultId)
          const note = await readVaultNoteWithFs(target.fs, relPath, { signal })
          const rawLines = splitNoteLines(note.content)
          const totalLines = rawLines.length
          const readCmdOf = (offset: number) => JSON.stringify({ vault: vaultId, path: relPath, offset, limit: 200 })

          if (lineRange === undefined) {
            const fallbackHint = `Use run_action with builtin:notes.read ${JSON.stringify({ vault: vaultId, path: relPath })} to read the full note.`
            if (Buffer.byteLength(note.content, 'utf-8') <= maxBytes) {
              return { content: note.content, totalBytes: note.size, readMoreHint: fallbackHint }
            }
            const truncated = truncateLinesToUtf8Budget(rawLines, maxBytes, 1)
            if (truncated.fittedAll && !truncated.partialFirstLine) {
              return {
                content: truncated.content,
                totalBytes: Buffer.byteLength(truncated.content, 'utf-8'),
                readMoreHint: fallbackHint,
              }
            }
            const outline = formatRemainingSectionsOutline(
              extractRawMarkdownHeadings(note.content, { minLevel: 1, maxLevel: 3 }),
              truncated.endLine,
            )
            const intro = truncated.partialFirstLine
              ? `Injected partial line 1 of ${totalLines}.`
              : `Injected lines 1-${truncated.endLine} of ${totalLines}.`
            const baseHint = `${intro} Use run_action with builtin:notes.read ${readCmdOf(truncated.nextOffset)} to continue reading ${NOTES_TOOLS_SUFFIX}.`
            return {
              content: truncated.content,
              totalBytes: note.size,
              readMoreHint: outline !== '' ? `${baseHint} ${outline}` : baseHint,
            }
          }

          const startIdx = Math.max(0, lineRange.startLine - 1)
          const endIdx = Math.min(totalLines, lineRange.endLine)
          const slicedLines = startIdx >= totalLines ? [] : rawLines.slice(startIdx, endIdx)
          const sliced = slicedLines.join('\n')
          const actualStart = slicedLines.length > 0 ? lineRange.startLine : 0
          const actualEnd = slicedLines.length > 0 ? endIdx : 0
          const fullExcerptBytes = Buffer.byteLength(sliced, 'utf-8')
          const rangeTag =
            lineRange.startLine === lineRange.endLine
              ? `L${lineRange.startLine}`
              : `L${lineRange.startLine}-L${lineRange.endLine}`

          if (fullExcerptBytes > maxBytes) {
            const truncated = truncateLinesToUtf8Budget(slicedLines, maxBytes, actualStart)
            const intro = truncated.partialFirstLine
              ? `Injected partial line ${actualStart} of excerpt ${rangeTag} (${totalLines} total lines).`
              : `Injected lines ${actualStart}-${truncated.endLine} of excerpt ${rangeTag} (${totalLines} total lines).`
            return {
              content: truncated.content,
              totalBytes: fullExcerptBytes,
              readMoreHint: `${intro} Use run_action with builtin:notes.read ${readCmdOf(truncated.nextOffset)} to continue reading ${NOTES_TOOLS_SUFFIX}.`,
            }
          }

          const isProperSubset = totalLines > 0 && (actualStart === 0 || actualStart > 1 || actualEnd < totalLines)
          const suggestedOffset =
            actualStart === 0 ? 1 : actualStart > 1 ? Math.max(1, actualStart - 20) : Math.min(totalLines, actualEnd + 1)
          const readCmd = readCmdOf(suggestedOffset)
          return {
            content: sliced,
            totalBytes: fullExcerptBytes,
            readMoreHint: `Excerpt ${rangeTag} of ${totalLines} lines from ${relPath}. Use run_action with builtin:notes.read ${readCmd} to read more ${NOTES_TOOLS_SUFFIX}.`,
            ...(isProperSubset
              ? {
                  contextHint: `Excerpt ${rangeTag} of ${totalLines} lines from ${relPath}. Call run_action with builtin:notes.read ${readCmd} only if surrounding context is needed ${NOTES_TOOLS_SUFFIX}.`,
                }
              : {}),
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
        label: { en: 'Notes', 'zh-CN': '笔记' },
        icon: 'notebook-pen',
        target: `conversation:profile:${NOTES_PROFILE_ID}`,
        order: 10,
      })
      ctx.ui.sidebarItem({
        id: 'notes-library',
        label: { en: 'Notes Library', 'zh-CN': '笔记库' },
        icon: 'book-open',
        target: NOTES_SCREEN_TARGET,
        order: 19,
        quickEntry: true,
      })
      ctx.ui.screen({
        id: NOTES_SCREEN_ID,
        label: { en: 'Notes Library', 'zh-CN': '笔记库' },
        icon: 'book-open',
        description: {
          en: 'Browse all Vault notes in a unified directory tree and recent card stream, filter by folder, and read or edit standard Markdown notes.',
          'zh-CN': '在统一目录树与最近笔记流中浏览全部 Vault 笔记，按目录筛选，并阅读或编辑标准 Markdown 文档。',
        },
        keywords: ['notes', 'vault', 'capture', 'inbox', '笔记', '知识库'],
        workspaceTabs: {
          keyParams: ['vault', 'path'],
          requiredKeyParams: ['path'],
          itemIcon: 'file-text',
          titleParam: 'path',
        },
        client: { module: 'client.tsx', export: 'NotesLibraryScreen' },
      })
      ctx.ui.slot({
        id: 'notes-capture-menu-item',
        target: COMPOSER_MENU_SLOT,
        order: 25,
        client: { module: 'client.tsx', export: 'ComposerCaptureMenuItem' },
      })
      ctx.ui.slot({
        id: 'notes-preview-save-button',
        target: PREVIEW_TOOLBAR_SLOT,
        order: 20,
        client: { module: 'client.tsx', export: 'PreviewSaveToNotesButton' },
      })
      for (const cmd of NOTES_UI_COMMANDS) ctx.ui.command(cmd)
    },
  }
}
