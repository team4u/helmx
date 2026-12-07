/**
 * `builtin:notes`: personal AI-Native Knowledge Hub & Quick Captures assistant,
 * managed `notes` profile and skill bootstrap, full cross-node local & remote
 * Vaults via `ScopedNodeFs` / `scanNodeTree` / `readOnlyGitHistory`, plugin-isolated
 * SQLite FTS5 + backlinks search index with offline preservation, per-vault debounced
 * `.md`-only auto-commit on own-repo vaults, AI-native silent `/capture` distillation,
 * stateless transient AI selection rewrite, and `Mod+K` Omnibox note search.
 */
import path from 'node:path'
import {
  COMPOSER_MENU_SLOT,
  HELMX_CONTEXT_RESOLVER_CAPABILITY_ID,
  HELMX_SEARCH_CAPABILITY_ID,
  HelmxError,
  type ComposerCompletionItem,
  type ConversationEntry,
  type PluginContextResolver,
  type PluginDefinition,
  type PluginSearchItem,
  type PluginSearchProvider,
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
  CREATE_INPUT_SCHEMA,
  DELETE_INPUT_SCHEMA,
  DELETE_OUTPUT_SCHEMA,
  EDIT_INPUT_SCHEMA,
  EDIT_OUTPUT_SCHEMA,
  GREP_INPUT_SCHEMA,
  GREP_OUTPUT_SCHEMA,
  HISTORY_INPUT_SCHEMA,
  HISTORY_OUTPUT_SCHEMA,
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
  type EditNoteInput,
  type EditNoteResult,
  type GrepNoteInput,
  type GrepNoteResult,
  type IndexNotesInput,
  type InitGitInput,
  type InitGitResult,
  type NoteBacklink,
  type NoteDeleteResult,
  type NoteHistoryInput,
  type NoteHistoryResult,
  type NoteReadResult,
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
  extractSourceConversationFromFields,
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
import { createNotesIndexSync, makeNotesIndexReadNoteHook, redactSearchHit } from './notes/search-index.js'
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
  createVaultNoteWithFs,
  deleteVaultNoteWithFs,
  normalizeNoteRelPath,
  readVaultNoteWithFs,
  saveVaultNoteWithFs,
  scanVaultNotesWithFs,
  splitNoteLines,
  writeUniqueMarkdownNoteWithFs,
} from './notes/vault.js'
import { editVaultNoteWithFs } from './notes/edit.js'
import { grepVaultNoteWithFs } from './notes/grep.js'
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
import { createVaultRegistry } from './notes/vault-registry.js'

export interface CreateNotesPluginOptions {
  /** Override auto-commit debounce delay in ms (defaults to 15_000 ms; useful for deterministic unit tests). */
  autoCommitDebounceMs?: number
}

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
      })

      const metaDoc = ctx.doc<NotesMetaDoc>(NOTES_META_DOC, { rev: 0 }, { public: true, durable: false })
      const sourcesDoc = ctx.doc<NotesSourcesDoc>(
        NOTES_SOURCES_DOC,
        { vaults: [] },
        { public: true, durable: true },
      )

      let stopped = false
      let unsubNodeChanged: (() => void) | null = null
      let bootstrapSyncController: AbortController | null = null
      let bootstrapSyncPromise: Promise<void> | null = null

      const getConfig = (): NotesPluginConfig => ctx.getConfig() as NotesPluginConfig
      const redact = (text: string): string => ctx.host.redact(text)

      // Each module owns its own mutable state; the plugin root only wires them together.
      const registry = createVaultRegistry({
        dataDir: ctx.dataDir,
        host: ctx.host,
        sourcesDoc,
        getConfig,
      })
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

      ctx.service({
        id: 'notes-bootstrap',
        async start() {
          stopped = false
          indexSync.start()
          autoCommit.start()
          await ctx.host.skills.ensureSkill(readNotesSkillAsset())
          await bootstrapNotesProfile({ host: ctx.host, registry, autoCommit })

          // Initialize plugin-isolated SQLite FTS5 + backlinks index synchronously, then warm vaults
          // asynchronously so Hub startup does not block on scanning large note trees. Every read/search
          // action still awaits `indexSync.syncAllVaults` on demand (serialized with this warm-up).
          indexSync.get()
          bootstrapSyncController?.abort()
          const controller = new AbortController()
          bootstrapSyncController = controller
          const warmup = indexSync
            .syncAllVaults(controller.signal, { force: true })
            .then(() => undefined)
            .catch(() => undefined)
            .finally(() => {
              if (bootstrapSyncPromise === warmup) {
                bootstrapSyncPromise = null
              }
              if (bootstrapSyncController === controller) {
                bootstrapSyncController = null
              }
            })
          bootstrapSyncPromise = warmup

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
                await registry
                  .ensureDefaultVaultSubdirsIfOnline(reconnectedNodeId, defaultCwd)
                  .catch(() => undefined)
              }
            }
            for (const src of externalSources) {
              if (src.nodeId === reconnectedNodeId) {
                affectedIds.push(src.id)
              }
            }
            if (affectedIds.length === 0) return

            indexSync.invalidateSyncTtl(affectedIds)
            try {
              await indexSync.syncAllVaults(undefined, { force: true })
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
          bootstrapSyncController?.abort()
          bootstrapSyncController = null
          if (bootstrapSyncPromise !== null) {
            await bootstrapSyncPromise
            bootstrapSyncPromise = null
          }
          await autoCommit.stop()
          indexSync.stop()
        },
        liveTasks() {
          const convTasks = ctx.host
            .listConversations({ profileId: NOTES_PROFILE_ID })
            .filter((conv) => conv.status === 'working' || conv.status === 'blocked')
            .map((conv) => `notes:conversation:${conv.id}`)
          if (autoCommit.hasActiveCommits()) {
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
          return { vaults: await registry.listAllVaults(context.signal) }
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
          await assertConversationCwdGuard(
            ctx.host,
            nodeId,
            normalizedPath,
            context.conversationId,
            context.signal,
          )

          const requestedId =
            input.id !== undefined ? validateExternalVaultId(input.id) : undefined
          const label = validateVaultLabel(input.label, normalizedPath)

          registry.verifyNodeRegisteredAndOnline(nodeId)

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
            const coords = await registry.resolveDefaultVaultCoordinates()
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
          const newSource: NotesVaultSource = {
            id,
            label,
            nodeId,
            path: canonDir,
            autoCommit: vaultAutoCommit,
          }
          sourcesDoc.update((prev) => ({
            vaults: [...readVaultSources(prev), newSource],
          }))

          await indexSync.syncVault(newSource, context.signal)
          bumpMetaRev()
          return {
            id,
            label,
            nodeId,
            path: canonDir,
            isDefault: false,
            exists: true,
            online: true,
            autoCommit: vaultAutoCommit,
          }
        },
      })

      ctx.action<UpdateVaultInput, NotesVaultInfo>({
        id: 'update_vault',
        description: 'Update the display label or auto-commit setting of a mounted external Notes Vault',
        visibility: 'public',
        exposeToPrompt: false,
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
          const nextLabel =
            input.label !== undefined ? validateVaultLabel(input.label) : undefined
          if (input.autoCommit !== undefined && typeof input.autoCommit !== 'boolean') {
            throw new HelmxError('validation_error', 'autoCommit must be a boolean', 400, {
              id,
              autoCommit: input.autoCommit,
            })
          }
          const existingSources = readVaultSources(sourcesDoc.get())
          const target = existingSources.find((v) => v.id === id)
          if (target === undefined) {
            throw new HelmxError('not_found', `Notes Vault '${id}' is not registered`, 404, { id })
          }
          const finalLabel = nextLabel ?? target.label
          const finalAutoCommit =
            input.autoCommit !== undefined ? input.autoCommit : target.autoCommit === true
          sourcesDoc.update((prev) => ({
            vaults: readVaultSources(prev).map((v) =>
              v.id === id ? { ...v, label: finalLabel, autoCommit: finalAutoCommit } : v,
            ),
          }))
          if (!finalAutoCommit) {
            autoCommit.cancelVault(id)
          }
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
          autoCommit.cancelVault(id)
          sourcesDoc.update((prev) => ({
            vaults: readVaultSources(prev).filter((v) => v.id !== id),
          }))
          indexSync.invalidateSyncTtl([id])
          indexSync.get().removeVault(id)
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
          const target = await registry.resolveVaultTarget(input?.vault)
          const scanned = await scanVaultNotesWithFs(target.fs, { signal: context.signal })
          // Refresh search index for this vault opportunistically when scanning: unchanged notes are skipped by
          // (mtime, size) and only changed notes are re-read through `readNote`.
          if (!context.signal?.aborted) {
            try {
              await indexSync.get().syncVault(
                target.id,
                { readNote: makeNotesIndexReadNoteHook(target.fs, context.signal) },
                scanned.allNotes.map((n) => ({
                  path: n.path,
                  title: n.title,
                  tags: n.tags,
                  excerpt: n.excerpt,
                  modifiedAt: n.modifiedAt,
                  mtimeMs: n.modifiedAt,
                  size: n.size,
                })),
              )
              indexSync.markSynced(target.id)
            } catch {
              // Never fail index response if background FTS update encounters a transient issue.
            }
          }
          return {
            vault: target.id,
            nodeId: target.nodeId,
            vaultDir: scanned.vaultDir,
            target: buildVaultDeepLinkTarget(target.id),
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
          if (rawQuery !== '' && redact(rawQuery) !== rawQuery) {
            return { hits: [] }
          }
          if (input.vault !== undefined && input.vault.trim() !== '') {
            await registry.resolveVaultTarget(input.vault)
          }
          const vaults = await indexSync.syncAllVaults(context.signal)
          if (context.signal?.aborted) return { hits: [] }
          const vaultNodeMap = new Map(vaults.map((v) => [v.id, v.nodeId]))
          const hits = indexSync.get().search({
            query: rawQuery,
            ...(input.vault !== undefined ? { vault: input.vault } : {}),
            ...(input.tag !== undefined ? { tag: input.tag } : {}),
            ...(input.limit !== undefined ? { limit: input.limit } : {}),
          })
          return {
            hits: hits.map((hit) => redactSearchHit(hit, redact, vaultNodeMap.get(hit.vault) ?? 'local')),
          }
        },
      })

      ctx.action<ReadNoteInput, NoteReadResult>({
        id: 'read',
        description: 'Read and parse a single Markdown note from a local or remote Notes Vault with optional 1-based line pagination (offset/limit), backlinks, and source conversation metadata',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: true,
        inputSchema: READ_INPUT_SCHEMA,
        outputSchema: READ_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'read'],
          description: 'Read and parse a single Markdown note from a Notes Vault (supports --offset and --limit)',
          positional: [{ field: 'path', required: true }],
        },
        async handler(input, context) {
          const target = await registry.resolveVaultTarget(input.vault)
          const note = await readVaultNoteWithFs(target.fs, input.path, {
            ...(input.offset !== undefined ? { offset: input.offset } : {}),
            ...(input.limit !== undefined ? { limit: input.limit } : {}),
            ...(context.signal !== undefined ? { signal: context.signal } : {}),
          })
          let backlinks: NoteBacklink[] = []
          try {
            await indexSync.syncAllVaults(context.signal)
            backlinks = indexSync.get()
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
          const sourceConversation = extractSourceConversationFromFields(note.extraFields)
          return {
            vault: target.id,
            nodeId: target.nodeId,
            ...note,
            target: buildNoteDeepLinkTarget(note.path, target.id),
            backlinks,
            ...(sourceConversation !== undefined ? { sourceConversation } : {}),
          }
        },
      })

      ctx.action<GrepNoteInput, GrepNoteResult>({
        id: 'grep',
        description: 'Search literal keyword(s) inside a single Markdown note and return exact 1-based line numbers with optional context lines',
        visibility: 'public',
        exposeToPrompt: false,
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
        async handler(input, context) {
          const target = await registry.resolveVaultTarget(input.vault)
          return grepVaultNoteWithFs(target.fs, input, {
            redact,
            ...(context.signal !== undefined ? { signal: context.signal } : {}),
          })
        },
      })

      ctx.action<EditNoteInput, EditNoteResult>({
        id: 'edit',
        description: 'Apply targeted exact unique replacement(s) or three-segment-aware body-end append to a Markdown note with optimistic CAS protection',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: false,
        inputSchema: EDIT_INPUT_SCHEMA,
        outputSchema: EDIT_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'edit'],
          description: 'Apply targeted replacement(s) or body-end append to a Markdown note',
          positional: [{ field: 'path', required: true }],
        },
        async handler(input, context) {
          const target = await registry.resolveVaultTarget(input.vault)
          const result = await editVaultNoteWithFs(target.fs, input, {
            redact,
            withTargetLock: (ref, fn, opts) => ctx.host.withTargetLock(ref, fn, opts),
            ...(context.signal !== undefined ? { signal: context.signal } : {}),
          })
          indexSync.get().upsertSingleNote(target.id, {
            path: result.path,
            content: result.content,
            sha256: result.sha256,
            modifiedAt: result.modifiedAt,
            size: result.size,
          })
          autoCommit.schedule(target.id, [result.path])
          bumpMetaRev()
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
          const target = await registry.resolveVaultTarget(input.vault)
          if (target.isDefault) {
            await registry.ensureDefaultVaultSubdirsIfOnline(target.nodeId, target.vaultDir, context.signal)
          }
          const result = await createVaultNoteWithFs(target.fs, input, {
            redact: redact,
            defaultToRoot: !target.isDefault,
            signal: context.signal,
          })
          indexSync.get().upsertSingleNote(target.id, {
            path: result.path,
            title: result.title,
            tags: result.tags,
            content: result.content,
            sha256: result.sha256,
            modifiedAt: result.modifiedAt,
            size: result.size,
          })
          autoCommit.schedule(target.id, [result.path])
          bumpMetaRev()
          return {
            vault: target.id,
            nodeId: target.nodeId,
            ...result,
            target: buildNoteDeepLinkTarget(result.path, target.id),
            backlinks: [],
          }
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
          const target = await registry.resolveVaultTarget(input.vault)
          if (target.isDefault) {
            await registry.ensureDefaultVaultSubdirsIfOnline(target.nodeId, target.vaultDir, context.signal)
          }
          const result = await saveVaultNoteWithFs(target.fs, input, {
            redact: redact,
            signal: context.signal,
          })
          indexSync.get().upsertSingleNote(target.id, {
            path: result.path,
            content: result.content,
            sha256: result.sha256,
            modifiedAt: result.modifiedAt,
            size: result.size,
          })
          autoCommit.schedule(target.id, [result.path])
          bumpMetaRev()
          return {
            vault: target.id,
            nodeId: target.nodeId,
            ...result,
            target: buildNoteDeepLinkTarget(result.path, target.id),
          }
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
          const target = await registry.resolveVaultTarget(input.vault)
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
          indexSync.get().removeSingleNote(target.id, result.path)
          autoCommit.schedule(target.id, [result.path])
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
          const target = await registry.resolveVaultTarget(effectiveVault)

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
            redact: redact,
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
              ? redact(conv.title.trim())
              : ''
          const cleanHint =
            parsedArgs.hint !== undefined && parsedArgs.hint.trim() !== ''
              ? redact(parsedArgs.hint.trim())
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

          const distilled = parseCaptureModelOutput(redact(rawCompletion))

          const fullContent = buildCapturedNoteMarkdown({
            title: distilled.title,
            conversationId,
            ...(prepared.lastEntryId !== undefined ? { entryId: prepared.lastEntryId } : {}),
            summaryBody: distilled.summaryBody,
            tags: distilled.tags,
          })

          if (target.isDefault) {
            await registry.ensureDefaultVaultSubdirsIfOnline(target.nodeId, target.vaultDir, context.signal)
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
              redact: redact,
              signal: context.signal,
            },
          )

          indexSync.get().upsertSingleNote(target.id, {
            path: created.path,
            title: created.title,
            tags: created.tags,
            content: created.content,
            sha256: created.sha256,
            modifiedAt: created.modifiedAt,
            size: created.size,
          })
          autoCommit.schedule(target.id, [created.path])
          bumpMetaRev()

          return {
            vault: target.id,
            nodeId: target.nodeId,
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
          const target = await registry.resolveVaultTarget(input.vault)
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
          const gitAvailable = repoInfo.gitAvailable && repoInfo.repoRoot !== undefined
          return {
            gitAvailable,
            canInitGit: repoInfo.canInitGit,
            autoCommit: target.autoCommit,
            isOwnRepo: gitAvailable && repoInfo.isVaultOwnRepo,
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
          const target = await registry.resolveVaultTarget(input.vault)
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
          const target = await registry.resolveVaultTarget(input?.vault)
          const initRes = await initVaultGitRepoViaHost(
            ctx.host.readOnlyGitHistory,
            target.nodeId,
            target.vaultDir,
            context.signal,
          )
          await autoCommit.commitBaseline(target.nodeId, target.vaultDir, context.signal)
          return initRes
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
          const proposedText = stripAccidentalOuterMarkdownFence(redact(rawCompletion))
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
          const target = await registry.resolveVaultTarget(input.vault)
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
          await assertConversationCwdGuard(ctx.host,
            'local',
            path.resolve(trimmedSource),
            context.conversationId,
            context.signal,
          )

          const target = await registry.resolveVaultTarget(input.vault)
          if (target.isDefault) {
            await registry.ensureDefaultVaultSubdirsIfOnline(target.nodeId, target.vaultDir, context.signal)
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
          const target = await registry.resolveVaultTarget(input.vault)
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
          const target = await registry.resolveVaultTarget(rawVault)
          sanitizeAssetFilename(rawName)
          if (notePath !== undefined) {
            normalizeNoteRelPath(notePath)
          }

          const bytes = await readAssetUploadStreamWithLimit(req, NOTES_MAX_ASSET_BYTES)
          if (target.isDefault) {
            await registry.ensureDefaultVaultSubdirsIfOnline(target.nodeId, target.vaultDir, req.signal)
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
          const target = await registry.resolveVaultTarget(rawVault)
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
          if (redact(rawQuery) !== rawQuery) return []

          const vaults = await indexSync.syncAllVaults(signal)
          if (signal.aborted) return []
          const onlineVaultIds = vaults.filter((v) => v.online).map((v) => v.id)
          if (onlineVaultIds.length === 0) return []
          const vaultMap = new Map(vaults.map((v) => [v.id, v]))

          const { effectiveQuery, isKeywordOnly } = splitOmniboxQuery(rawQuery)
          const overfetch = Math.min(100, Math.max(maxResults * 4, 40))

          const rawHits = indexSync.get().search({
            query: effectiveQuery,
            vaultIds: onlineVaultIds,
            limit: overfetch,
          })
          if (signal.aborted) return []

          const ranked = rankNoteSearchHits(rawHits, isKeywordOnly, input.surface?.params)
          const results: PluginSearchItem[] = []
          for (let i = 0; i < ranked.length && results.length < maxResults; i += 1) {
            if (signal.aborted) return []
            const entry = ranked[i]!
            results.push(toNoteSearchItem(entry.hit, vaultMap, entry.finalScore, redact))
          }
          return results
        },
        async suggest(input, signal) {
          if (signal.aborted) return []
          const maxResults = normalizeSearchLimit(input.limit)
          if (maxResults === 0) return []
          const vaults = await indexSync.syncAllVaults(signal)
          if (signal.aborted) return []
          const onlineVaultIds = vaults.filter((v) => v.online).map((v) => v.id)
          if (onlineVaultIds.length === 0) return []
          const vaultMap = new Map(vaults.map((v) => [v.id, v]))

          const allHits = indexSync.get().search({
            query: '',
            vaultIds: onlineVaultIds,
            limit: 100,
          })
          if (signal.aborted) return []

          const ordered = orderNoteSearchHitsForSuggest(allHits, input.surface.params)
          const results: PluginSearchItem[] = []
          for (let i = 0; i < ordered.length && results.length < maxResults; i += 1) {
            if (signal.aborted) return []
            results.push(toNoteSearchItem(ordered[i]!, vaultMap, descendingSuggestScore(results.length), redact))
          }
          return results
        },
      })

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
          if (query !== '' && redact(query) !== query) {
            return { items: [] }
          }
          const vaults = await indexSync.syncAllVaults(context.signal)
          if (context.signal?.aborted) return { items: [] }
          const onlineVaultIds = vaults.filter((v) => v.online).map((v) => v.id)
          if (onlineVaultIds.length === 0) return { items: [] }
          const vaultMap = new Map(vaults.map((v) => [v.id, v]))
          const hits = indexSync.get().search({
            query,
            vaultIds: onlineVaultIds,
            limit,
          })
          return {
            items: hits.map((hit) => toCompletionItemFromHit(hit, vaultMap, redact)),
          }
        },
      })

      ctx.provide<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID, {
        async resolve({ reference, maxBytes, signal }) {
          if (signal?.aborted) {
            throw new HelmxError('aborted', 'Context reference resolution aborted', 499)
          }
          const { vaultId, relPath, lineRange } = parseNoteReferenceIdWithLines(reference.id)
          const target = await registry.resolveVaultTarget(vaultId)
          const note = await readVaultNoteWithFs(target.fs, relPath, { signal })
          const rawLines = splitNoteLines(note.content)
          const totalLines = rawLines.length
          const toolsSuffix = '(also builtin:notes.grep to locate lines, builtin:notes.edit for targeted edits)'

          if (lineRange === undefined) {
            const fallbackReadMoreHint = `Use run_action with builtin:notes.read ${JSON.stringify({ vault: vaultId, path: relPath })} to read the full note.`
            const contentBytes = Buffer.byteLength(note.content, 'utf-8')
            if (contentBytes <= maxBytes) {
              return {
                content: note.content,
                totalBytes: note.size,
                readMoreHint: fallbackReadMoreHint,
              }
            }
            const truncated = truncateLinesToUtf8Budget(rawLines, maxBytes, 1)
            if (truncated.fittedAll && !truncated.partialFirstLine) {
              return {
                content: truncated.content,
                totalBytes: Buffer.byteLength(truncated.content, 'utf-8'),
                readMoreHint: fallbackReadMoreHint,
              }
            }
            const headings = extractRawMarkdownHeadings(note.content, { minLevel: 1, maxLevel: 3 })
            const outline = formatRemainingSectionsOutline(headings, truncated.endLine)
            const readCmd = JSON.stringify({
              vault: vaultId,
              path: relPath,
              offset: truncated.nextOffset,
              limit: 200,
            })
            const intro = truncated.partialFirstLine
              ? `Injected partial line 1 of ${totalLines}.`
              : `Injected lines 1-${truncated.endLine} of ${totalLines}.`
            const baseHint = `${intro} Use run_action with builtin:notes.read ${readCmd} to continue reading ${toolsSuffix}.`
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
            const readCmd = JSON.stringify({
              vault: vaultId,
              path: relPath,
              offset: truncated.nextOffset,
              limit: 200,
            })
            const intro = truncated.partialFirstLine
              ? `Injected partial line ${actualStart} of excerpt ${rangeTag} (${totalLines} total lines).`
              : `Injected lines ${actualStart}-${truncated.endLine} of excerpt ${rangeTag} (${totalLines} total lines).`
            return {
              content: truncated.content,
              totalBytes: fullExcerptBytes,
              readMoreHint: `${intro} Use run_action with builtin:notes.read ${readCmd} to continue reading ${toolsSuffix}.`,
            }
          }

          const isProperSubset =
            totalLines > 0 && (actualStart === 0 || actualStart > 1 || actualEnd < totalLines)
          const suggestedOffset =
            actualStart === 0
              ? 1
              : actualStart > 1
                ? Math.max(1, actualStart - 20)
                : Math.min(totalLines, actualEnd + 1)
          const readCmd = JSON.stringify({
            vault: vaultId,
            path: relPath,
            offset: suggestedOffset,
            limit: 200,
          })

          return {
            content: sliced,
            totalBytes: fullExcerptBytes,
            readMoreHint: `Excerpt ${rangeTag} of ${totalLines} lines from ${relPath}. Use run_action with builtin:notes.read ${readCmd} to read more ${toolsSuffix}.`,
            ...(isProperSubset
              ? {
                  contextHint: `Excerpt ${rangeTag} of ${totalLines} lines from ${relPath}. Call run_action with builtin:notes.read ${readCmd} only if surrounding context is needed ${toolsSuffix}.`,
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
