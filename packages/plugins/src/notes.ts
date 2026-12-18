/**
 * `builtin:notes`: personal AI-Native Knowledge Hub & Quick Captures assistant,
 * managed `notes` profile/skill bootstrap, cross-node local & remote Vaults,
 * SQLite FTS5 + backlinks index, debounced `.md`-only auto-commit, `/capture`,
 * and `Mod+K` Omnibox note search.
 */
import path from 'node:path'
import {
  s,
  COMPOSER_MENU_SLOT,
  HELMX_CONTEXT_RESOLVER_CAPABILITY_ID,
  HELMX_SEARCH_CAPABILITY_ID,
  HelmxError,
  PREVIEW_TOOLBAR_SLOT,
  parseNavigationTarget,
  type CommandSpec,
  type ComposerCompletionItem,
  type ConversationEntry,
  type ModelCatalog,
  type PluginActionContext,
  type PluginActionSpec,
  type PluginContextResolver,
  type PluginDefinition,
  type PluginSearchItem,
  type PluginSearchProvider,
  type TargetPathRef,
} from '@helmx/protocol'
import { loadManagedSkillAsset, resolvePluginClientAssets } from './asset-paths.js'
import { compactOneLine, descendingSuggestScore, normalizeSearchLimit } from './search-utils.js'
import { getConversationOrUndefined, resolveCatalogExecutionMode, resolveTargetConversationId } from './shared-helpers.js'
import * as C from './notes/contracts.js'
import * as A from './notes/assets.js'
import * as Cap from './notes/capture.js'
import * as Git from './notes/git-history.js'
import * as Idx from './notes/search-index.js'
import * as Src from './notes/sources.js'
import * as V from './notes/vault.js'
import { editVaultNoteWithFs } from './notes/edit.js'
import { grepVaultNoteWithFs } from './notes/grep.js'
import { importVaultNoteWithFs, readImportNoteSource } from './notes/import-note.js'
import { buildMarkdownSections, extractRawMarkdownHeadings, formatRemainingSectionsOutline, truncateLinesToUtf8Budget } from './notes/markdown-headings.js'
import { DEFAULT_AUTO_COMMIT_DEBOUNCE_MS, createVaultAutoCommit } from './notes/auto-commit.js'
import { bootstrapNotesProfile, createVaultRegistry, type ResolvedVaultTarget } from './notes/vault-registry.js'

export interface CreateNotesPluginOptions {
  /** Override auto-commit debounce delay in ms (defaults to 15_000 ms; useful for deterministic unit tests). */
  autoCommitDebounceMs?: number
}

const NOTES_SCREEN_TARGET = `screen:${C.NOTES_PLUGIN_ID}/${C.NOTES_SCREEN_ID}`
/** Upper bound of timeline entries `/capture` walks back from the newest turn (reached only by very long post-`/clear` histories). */
const MAX_CAPTURE_ENTRIES = 5_000
const NOTES_TOOLS_SUFFIX = '(use builtin:notes.grep to locate lines, and read with editable:true before line-based builtin:notes.edit)'

const NOTES_UI_COMMANDS: readonly CommandSpec[] = [
  {
    id: 'capture-conversation',
    title: { en: 'Capture conversation to Notes', 'zh-CN': '沉淀对话到笔记' },
    description: { en: 'Silently distill the current conversation into a Markdown note with source provenance.', 'zh-CN': '将当前对话静默提炼为一篇带来源链接的 Markdown 笔记。' },
    icon: 'notebook-pen', slash: 'capture', acceptsArgs: true, argField: 'hint', surfaces: ['conversation'], actionId: 'capture_conversation',
    keywords: ['capture', 'note', 'notes', 'distill', 'save', '沉淀', '笔记', '提炼'],
  },
  {
    id: 'open-library',
    title: { en: 'Open Notes Library', 'zh-CN': '打开笔记库' },
    description: { en: 'Open the personal Notes Library view to browse and edit Vault notes.', 'zh-CN': '打开个人笔记库视图，浏览与编辑 Vault 中的笔记。' },
    icon: 'book-open', target: NOTES_SCREEN_TARGET, keywords: ['notes', 'vault', '笔记'],
  },
  {
    id: 'create-note',
    title: { en: 'New Note', 'zh-CN': '新建笔记' },
    createLabel: { en: 'Note', 'zh-CN': '笔记' },
    description: { en: 'Create a new Markdown note in the Vault and open it for editing.', 'zh-CN': '在笔记库中新建一篇 Markdown 笔记并立即进入编辑模式。' },
    icon: 'notebook-pen', create: true, target: `${NOTES_SCREEN_TARGET}?create=1`, keywords: ['note', 'notes', 'new', 'create', 'write', 'draft', '笔记', '新建', '新建笔记', '写作'],
  },
  {
    id: 'view-all-notes',
    title: { en: 'View All Notes', 'zh-CN': '查看全部笔记' },
    description: { en: 'Reset folder and tag filters to view the full recent notes stream.', 'zh-CN': '重置目录与标签筛选，查看全部最近笔记流。' },
    icon: 'book-open', target: NOTES_SCREEN_TARGET, keywords: ['notes', 'all', 'recent', 'stream', 'vault', '笔记', '全部', '最近'], screenIds: [C.NOTES_SCREEN_ID],
  },
  {
    id: 'view-inbox',
    title: { en: 'Filter Inbox Folder', 'zh-CN': '筛选收件箱目录' },
    description: { en: 'Filter the Notes Library view to quick captures inside the inbox folder.', 'zh-CN': '将笔记库筛选到 inbox 收件箱目录。' },
    icon: 'notebook-pen', target: `${NOTES_SCREEN_TARGET}?folder=inbox`, keywords: ['notes', 'captures', 'inbox', 'quick', '笔记', '收件箱'], screenIds: [C.NOTES_SCREEN_ID],
  },
  {
    id: 'open-assistant',
    title: { en: 'Open Notes Assistant', 'zh-CN': '打开笔记助手' },
    description: { en: 'Open the Notes Assistant conversation to capture or organize notes.', 'zh-CN': '打开笔记助手会话，随时记录或整理笔记。' },
    icon: 'notebook-pen', target: `conversation:profile:${C.NOTES_PROFILE_ID}`, keywords: ['notes', 'assistant', 'chat', 'capture', '笔记', '笔记助手'], screenIds: [C.NOTES_SCREEN_ID],
  },
  {
    id: 'new-note',
    title: { en: 'New Note', 'zh-CN': '新建笔记' },
    description: { en: 'Create a new Markdown note in the current Notes Library folder.', 'zh-CN': '在当前笔记库目录新建一篇 Markdown 笔记。' },
    icon: 'plus', shortcut: 'N', target: 'command:new-note', keywords: ['note', 'new', 'create', '新建', '笔记'], screenIds: [C.NOTES_SCREEN_ID],
  },
  {
    id: 'edit-note',
    title: { en: 'Edit Current Note', 'zh-CN': '编辑当前笔记' },
    description: { en: 'Enter editing mode for the currently open note.', 'zh-CN': '进入当前打开笔记的编辑模式。' },
    icon: 'edit-3', shortcut: 'E', target: 'command:edit-note', keywords: ['note', 'edit', 'write', '编辑', '笔记'], screenIds: [C.NOTES_SCREEN_ID],
  },
  {
    id: 'ask-ai-note',
    title: { en: 'Ask AI about Note', 'zh-CN': '向 AI 提问当前笔记' },
    description: { en: 'Ask the assistant about the current note or selected passage.', 'zh-CN': '就当前笔记或选中段落向 AI 提问。' },
    icon: 'sparkles', shortcut: 'A', target: 'command:ask-ai-note', keywords: ['note', 'ask', 'ai', 'assistant', '提问', '笔记'], screenIds: [C.NOTES_SCREEN_ID],
  },
  {
    id: 'note-history',
    title: { en: 'Note Version History', 'zh-CN': '笔记版本历史' },
    description: { en: 'Open the Git revision history panel for the currently open note.', 'zh-CN': '打开当前笔记的 Git 版本历史面板。' },
    icon: 'history', shortcut: 'H', target: 'command:note-history', keywords: ['note', 'history', 'git', 'version', 'diff', '历史', '版本', '笔记'], screenIds: [C.NOTES_SCREEN_ID],
  },
]

const readNotesSkillAsset = () =>
  loadManagedSkillAsset({
    pluginId: C.NOTES_PLUGIN_ID,
    skillId: C.NOTES_SKILL_ID,
    relativeDir: 'notes/skill',
    missingErrorCode: 'notes_skill_missing',
  })

export function createNotesPlugin(options: CreateNotesPluginOptions = {}): PluginDefinition {
  const autoCommitDebounceMs = Math.max(10, Math.floor(options.autoCommitDebounceMs ?? DEFAULT_AUTO_COMMIT_DEBOUNCE_MS))
  const assets = resolvePluginClientAssets(C.NOTES_PLUGIN_ID, 'notes', 'notes_plugin_client_missing')

  return {
    id: C.NOTES_PLUGIN_ID,
    name: { en: 'Notes', 'zh-CN': '笔记' },
    description: {
      en: 'Built-in personal Notes assistant with cross-node Markdown Vaults, full-text FTS5 search, backlinks, Git history, and AI-native conversation capture.',
      'zh-CN': '内置个人笔记助手，支持跨节点 Markdown 笔记库、全文 FTS5 检索、反向链接、Git 版本历史与 AI 原生对话沉淀。',
    },
    icon: 'notebook-pen',
    version: '0.3.0',
    ...assets,
    definePlugin(ctx) {
      ctx.configSchema(s.object({
        vaultDir: s.optional(s.string({
          default: '',
          'x-helmx': {
            title: { en: 'Notes Vault Directory', 'zh-CN': '笔记库目录' },
            description: {
              en: 'Optional absolute path override for the default local Notes Vault directory (leave empty to use <dataDir>/notes; an existing Notes profile cwd takes precedence).',
              'zh-CN': '默认本地笔记库目录的可选绝对路径覆写（留空使用 <dataDir>/notes；若 Notes 角色已配置自定义 cwd，则以角色目录为准）。',
            },
          },
        })),
      }))

      const metaDoc = ctx.doc<C.NotesMetaDoc>(C.NOTES_META_DOC, { rev: 0 }, { public: true, durable: false })
      const sourcesDoc = ctx.doc<C.NotesSourcesDoc>(C.NOTES_SOURCES_DOC, { vaults: [] }, { public: true, durable: true })

      let stopped = false
      let unsubNodeChanged: (() => void) | null = null
      let bootstrapSyncController: AbortController | null = null
      let bootstrapSyncPromise: Promise<void> | null = null
      let turnSettledController: AbortController | null = null
      const pendingTurnSettledSyncs = new Set<Promise<void>>()

      const getConfig = (): C.NotesPluginConfig => ctx.getConfig() as C.NotesPluginConfig
      const redact = (text: string): string => ctx.host.redact(text)
      const withTargetLock = <T>(ref: TargetPathRef, fn: () => Promise<T>, opts?: { signal?: AbortSignal }) =>
        ctx.host.withTargetLock(ref, fn, opts)

      const registry = createVaultRegistry({ dataDir: ctx.dataDir, host: ctx.host, sourcesDoc, getConfig })
      const indexSync = Idx.createNotesIndexSync({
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
        metaDoc.update((prev) => ({ rev: (typeof prev?.rev === 'number' && Number.isFinite(prev.rev) ? prev.rev : 0) + 1 }))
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

      const syncIndexAfterUpsert = (vaultId: string, note: Idx.UpsertSingleNoteInput): void => {
        indexSync.get().upsertSingleNote(vaultId, note)
        autoCommit.schedule(vaultId, [note.path])
        bumpMetaRev()
      }

      const makeDeleteDeps = (target: ResolvedVaultTarget, signal?: AbortSignal): V.DeleteVaultNoteWithFsDeps => ({
        withTargetLock,
        deleteAsset: (assetRelPath) => A.deleteVaultAssetWithinVaultLockWithFs(target.fs, assetRelPath, signal),
        normalizeAssetPath: A.normalizeAssetRelPath,
        signal,
      })

      const registerNotesAction = <TInput, TOutput>(
        spec: Omit<PluginActionSpec<TInput, TOutput>, 'visibility' | 'exposeToPrompt'>,
      ): void => {
        ctx.action<TInput, TOutput>({ ...spec, visibility: 'public', exposeToPrompt: false })
      }

      const registerVaultAction = <TInput extends { vault?: string }, TOutput>(
        spec: Omit<PluginActionSpec<TInput, TOutput>, 'visibility' | 'exposeToPrompt' | 'handler'> & {
          ensureDefaultSubdirs?: boolean
          handler: (input: TInput, target: ResolvedVaultTarget, context: PluginActionContext) => Promise<TOutput>
        },
      ): void => {
        const { ensureDefaultSubdirs, handler, ...rest } = spec
        registerNotesAction<TInput, TOutput>({
          ...rest,
          handler: (input, context) =>
            withResolvedVault(input?.vault, (target) => handler(input, target, context), {
              ensureDefaultSubdirs,
              signal: context.signal,
            }),
        })
      }

      const assertStatelessLlmModel = async (requestedModel: string | undefined, conversationId: number | undefined): Promise<void> => {
        if (typeof ctx.host.listModels !== 'function') return
        let catalog: ModelCatalog
        try {
          catalog = await ctx.host.listModels()
        } catch (err) {
          if (err instanceof HelmxError && err.status === 501 && (err.code === 'unsupported' || err.code === 'not_supported')) return
          throw err
        }
        let candidate = requestedModel?.trim() || undefined
        if (!candidate && conversationId !== undefined) {
          const conv = getConversationOrUndefined(ctx.host, conversationId)
          candidate = conv?.model?.trim() || undefined
          if (!candidate && conv?.profileId) {
            try {
              candidate = (await ctx.host.profiles.get(conv.profileId))?.model?.trim() || undefined
            } catch (err) {
              if (!(err instanceof HelmxError && err.status === 501 && (err.code === 'unsupported' || err.code === 'not_supported'))) throw err
            }
          }
        }
        candidate ??= catalog.defaultModel?.trim() || undefined
        if (candidate && resolveCatalogExecutionMode(catalog, candidate) === 'agent_turn') {
          throw new HelmxError(
            'acp_stateless_completion_unsupported',
            `Model '${candidate}' is an external agent_turn model and cannot perform stateless text completion; specify an LLM model explicitly or configure an LLM model for Notes`,
            409,
            { model: candidate },
          )
        }
      }

      const syncOnlineVaults = async (signal?: AbortSignal) => {
        const vaults = await indexSync.syncAllVaults(signal)
        if (signal?.aborted) return null
        const onlineVaultIds = vaults.filter((v) => v.online).map((v) => v.id)
        return onlineVaultIds.length === 0 ? null : { onlineVaultIds, vaultMap: new Map(vaults.map((v) => [v.id, v])) }
      }

      const reconcileDefaultVaultOnTurnSettled = async (): Promise<void> => {
        if (stopped || turnSettledController?.signal.aborted) return
        const signal = turnSettledController?.signal
        try {
          const { nodeId, vaultDir } = await registry.resolveDefaultVaultCoordinates()
          if (stopped || signal?.aborted || !registry.isNodeOnline(nodeId)) return
          const diff = await indexSync.syncVault({ id: C.NOTES_DEFAULT_VAULT_ID, nodeId, path: vaultDir }, signal)
          if (stopped || signal?.aborted) return
          const changed = [...diff.updatedPaths, ...diff.removedPaths]
          if (changed.length > 0) autoCommit.schedule(C.NOTES_DEFAULT_VAULT_ID, changed)
        } catch {} finally {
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
            .then(() => undefined, () => undefined)
            .finally(() => {
              if (bootstrapSyncPromise === warmup) bootstrapSyncPromise = null
              if (bootstrapSyncController === controller) bootstrapSyncController = null
            })
          bootstrapSyncPromise = warmup

          unsubNodeChanged = ctx.host.onEvent('node.changed', async (event) => {
            if (stopped || event.removed === true || event.node.online !== true || event.node.id === 'local') return
            const nodeId = event.node.id
            const profile = await ctx.host.profiles.get(C.NOTES_PROFILE_ID).catch(() => undefined)
            const affectedIds: string[] = []
            if ((profile?.nodeId?.trim() || 'local') === nodeId) {
              affectedIds.push(C.NOTES_DEFAULT_VAULT_ID)
              if (profile?.cwd?.trim()) await registry.ensureDefaultVaultSubdirsIfOnline(nodeId, profile.cwd.trim()).catch(() => undefined)
            }
            for (const src of Src.readVaultSources(sourcesDoc.get())) {
              if (src.nodeId === nodeId) affectedIds.push(src.id)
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
          bootstrapSyncController?.abort(); bootstrapSyncController = null
          turnSettledController?.abort(); turnSettledController = null
          if (bootstrapSyncPromise) { await bootstrapSyncPromise; bootstrapSyncPromise = null }
          if (pendingTurnSettledSyncs.size > 0) {
            await Promise.allSettled([...pendingTurnSettledSyncs])
            pendingTurnSettledSyncs.clear()
          }
          await autoCommit.stop()
          indexSync.stop()
        },
        liveTasks() {
          const tasks = ctx.host
            .listConversations({ profileId: C.NOTES_PROFILE_ID })
            .filter((conv) => conv.status === 'working' || conv.status === 'blocked')
            .map((conv) => `notes:conversation:${conv.id}`)
          if (autoCommit.hasActiveCommits()) tasks.push('notes:auto-commit')
          return tasks
        },
        inUse() {
          const convs = ctx.host.listConversations({ profileId: C.NOTES_PROFILE_ID })
          return convs.length === 0 ? [] : [{
            kind: 'profile_conversations',
            id: C.NOTES_PROFILE_ID,
            label: `Profile '${C.NOTES_PROFILE_ID}' has ${convs.length} existing conversation${convs.length === 1 ? '' : 's'}`,
          }]
        },
      })

      ctx.hook.onTurnSettled(async (payload) => {
        if (stopped) return
        if ((getConversationOrUndefined(ctx.host, payload.conversation.id) ?? payload.conversation).profileId !== C.NOTES_PROFILE_ID) return
        const task = reconcileDefaultVaultOnTurnSettled().finally(() => { pendingTurnSettledSyncs.delete(task) })
        pendingTurnSettledSyncs.add(task)
        await task
      })

      // Vault registry actions
      registerNotesAction<Record<string, never>, C.NotesVaultsResult>({
        id: 'vaults', idempotent: true, inputSchema: C.VAULTS_INPUT_SCHEMA, outputSchema: C.VAULTS_OUTPUT_SCHEMA,
        description: 'List the default Notes Vault and all mounted external local or remote folder vaults',
        cli: { command: ['notes', 'vaults'], description: 'List the default Notes Vault and all mounted external folder vaults' },
        handler: async (_input, context) => ({ vaults: await registry.listAllVaults(context.signal) }),
      })

      registerNotesAction<C.AddVaultInput, C.NotesVaultInfo>({
        id: 'add_vault', idempotent: false, inputSchema: C.ADD_VAULT_INPUT_SCHEMA, outputSchema: C.VAULT_INFO_SCHEMA,
        description: 'Mount an existing local or remote node directory as an equal-footing external Notes Vault without modifying files on disk',
        cli: { command: ['notes', 'add-vault'], description: 'Mount an existing local or remote node directory as an external Notes Vault', positional: [{ field: 'path', required: true }] },
        async handler(input, context) {
          const nodeId = Src.normalizeNodeIdParam(input.nodeId)
          const nodePlatform = ctx.host.nodeIpc.nodePlatform?.(nodeId)
          const { normalizedPath, shape } = Src.validateAbsoluteDirPathForNode(input.path, nodeId, nodePlatform)
          await Src.assertConversationCwdGuard(ctx.host, nodeId, normalizedPath, context.conversationId, context.signal)
          const requestedId = input.id !== undefined ? Src.validateExternalVaultId(input.id) : undefined
          const label = Src.validateVaultLabel(input.label, normalizedPath)
          registry.verifyNodeRegisteredAndOnline(nodeId)

          let canonDir: string
          try {
            canonDir = await ctx.host.scopedFs({ nodeId, rootPath: normalizedPath }).canonicalRoot(context.signal)
          } catch (err) {
            if (err instanceof HelmxError && err.code === 'not_a_directory') {
              throw new HelmxError('validation_error', `Path is not a directory on node '${nodeId}': '${normalizedPath}'`, 400, { nodeId, path: normalizedPath })
            }
            throw err
          }

          const existingSources = Src.readVaultSources(sourcesDoc.get())
          const existingIds = new Set(existingSources.map((v) => v.id))
          if (requestedId !== undefined && existingIds.has(requestedId)) {
            throw new HelmxError('conflict', `Notes Vault ID '${requestedId}' is already registered`, 409, { id: requestedId })
          }

          const overlapTargets = existingSources.map((v) => ({ id: v.id, nodeId: v.nodeId, path: v.path }))
          const profile = await ctx.host.profiles.get(C.NOTES_PROFILE_ID)
          const defaultNodeId = profile?.nodeId?.trim() || 'local'
          const defaultPath = defaultNodeId === 'local' ? (await registry.resolveDefaultVaultCoordinates()).vaultDir : (profile?.cwd?.trim() ?? '')
          if (defaultPath) overlapTargets.unshift({ id: C.NOTES_DEFAULT_VAULT_ID, nodeId: defaultNodeId, path: defaultPath })

          await Src.assertNoVaultOverlapOnNode(
            { nodeId, canonicalPath: canonDir, shape: Src.resolveVaultPathShape(nodeId, canonDir, nodePlatform) || shape },
            overlapTargets,
            async (tNode, dirPath) => {
              if (!registry.isNodeOnline(tNode)) return undefined
              try { return await ctx.host.scopedFs({ nodeId: tNode, rootPath: dirPath }).canonicalRoot(context.signal) }
              catch { return tNode === 'local' ? Src.resolveCanonicalPathBestEffort(dirPath) : undefined }
            },
          )

          if (input.autoCommit !== undefined && typeof input.autoCommit !== 'boolean') {
            throw new HelmxError('validation_error', 'autoCommit must be a boolean', 400, { autoCommit: input.autoCommit })
          }
          const vaultAutoCommit = input.autoCommit === true
          const id = requestedId ?? Src.deriveVaultIdFromPath(normalizedPath, existingIds)
          const newSource: C.NotesVaultSource = { id, label, nodeId, path: canonDir, autoCommit: vaultAutoCommit }
          sourcesDoc.update((prev) => ({ vaults: [...Src.readVaultSources(prev), newSource] }))
          await indexSync.syncVault(newSource, context.signal)
          bumpMetaRev()
          return { id, label, nodeId, path: canonDir, isDefault: false, exists: true, online: true, autoCommit: vaultAutoCommit }
        },
      })

      registerNotesAction<C.UpdateVaultInput, C.NotesVaultInfo>({
        id: 'update_vault', idempotent: false, inputSchema: C.UPDATE_VAULT_INPUT_SCHEMA, outputSchema: C.VAULT_INFO_SCHEMA,
        description: 'Update the display label or auto-commit setting of a mounted external Notes Vault',
        cli: { command: ['notes', 'update-vault'], description: 'Update the display label or auto-commit setting of a mounted external Notes Vault', positional: [{ field: 'id', required: true }] },
        async handler(input, context) {
          const id = Src.validateExternalVaultId(input.id)
          if (input.label === undefined && input.autoCommit === undefined) {
            throw new HelmxError('validation_error', 'At least one of "label" or "autoCommit" must be provided to update a Notes Vault', 400, { id })
          }
          const nextLabel = input.label !== undefined ? Src.validateVaultLabel(input.label) : undefined
          if (input.autoCommit !== undefined && typeof input.autoCommit !== 'boolean') {
            throw new HelmxError('validation_error', 'autoCommit must be a boolean', 400, { id, autoCommit: input.autoCommit })
          }
          const target = Src.readVaultSources(sourcesDoc.get()).find((v) => v.id === id)
          if (!target) throw new HelmxError('not_found', `Notes Vault '${id}' is not registered`, 404, { id })
          const finalLabel = nextLabel ?? target.label
          const finalAutoCommit = input.autoCommit ?? target.autoCommit === true
          sourcesDoc.update((prev) => ({
            vaults: Src.readVaultSources(prev).map((v) => (v.id === id ? { ...v, label: finalLabel, autoCommit: finalAutoCommit } : v)),
          }))
          if (!finalAutoCommit) autoCommit.cancelVault(id)
          bumpMetaRev()
          const probe = await registry.probeVaultExistsWhenOnline(target.nodeId, target.path, context.signal)
          return { id, label: finalLabel, nodeId: target.nodeId, path: target.path, isDefault: false, exists: probe.exists, online: probe.online, autoCommit: finalAutoCommit }
        },
      })

      registerNotesAction<C.RemoveVaultInput, C.RemoveVaultResult>({
        id: 'remove_vault', idempotent: false, inputSchema: C.REMOVE_VAULT_INPUT_SCHEMA, outputSchema: C.REMOVE_VAULT_OUTPUT_SCHEMA,
        description: 'Unlink a mounted external Notes Vault registration without deleting any files on disk',
        cli: { command: ['notes', 'remove-vault'], description: 'Unlink an external Notes Vault registration without deleting files on disk', positional: [{ field: 'id', required: true }] },
        async handler(input) {
          const id = Src.validateExternalVaultId(input.id)
          if (!Src.readVaultSources(sourcesDoc.get()).some((v) => v.id === id)) {
            throw new HelmxError('not_found', `Notes Vault '${id}' is not registered`, 404, { id })
          }
          autoCommit.cancelVault(id)
          sourcesDoc.update((prev) => ({ vaults: Src.readVaultSources(prev).filter((v) => v.id !== id) }))
          indexSync.invalidateSyncTtl([id])
          indexSync.get().removeVault(id)
          bumpMetaRev()
          return { id, removed: true }
        },
      })

      // Vault-targeted note, folder, git & asset actions
      registerVaultAction<C.IndexNotesInput, C.NotesIndexResult>({
        id: 'index', idempotent: true, inputSchema: C.INDEX_INPUT_SCHEMA, outputSchema: C.INDEX_OUTPUT_SCHEMA,
        description: 'Scan a local or remote Notes Vault and return all visible notes and directory tree',
        cli: { command: ['notes', 'index'], description: 'Scan a Notes Vault (all visible notes and directory tree)' },
        async handler(input, target, context) {
          const folderFilter = input?.folder?.trim() ? V.normalizeNoteFolderRelPath(input.folder) : undefined
          const treeSnap = await V.scanVaultTreeEntriesWithFs(target.fs, { signal: context.signal })
          const base = { vault: target.id, nodeId: target.nodeId, vaultDir: treeSnap.vaultDir, target: Src.buildVaultDeepLinkTarget(target.id) }
          if (context.signal?.aborted) return { ...base, notes: [], tree: [] }
          const candidates = treeSnap.entries.map((e) => ({ path: e.relPath, modifiedAt: e.mtimeMs, mtimeMs: e.mtimeMs, size: e.size }))
          await indexSync.get().syncVault(target.id, { readNote: Idx.makeNotesIndexReadNoteHook(target.fs, context.signal) }, candidates)
          indexSync.markSynced(target.id)
          const allNotes = indexSync.get().listVaultSummaries(target.id)
          const inFolder = (p: string): boolean => !folderFilter || p === folderFilter || p.startsWith(`${folderFilter}/`)
          const notes = folderFilter ? allNotes.filter((n) => inFolder(n.folder)) : allNotes
          const dirs = folderFilter ? treeSnap.dirs.filter(inFolder) : treeSnap.dirs
          return { ...base, notes, tree: V.buildVaultTree(notes, dirs) }
        },
      })

      registerNotesAction<C.SearchNotesInput, C.SearchNotesResult>({
        id: 'search', idempotent: true, inputSchema: C.SEARCH_INPUT_SCHEMA, outputSchema: C.SEARCH_OUTPUT_SCHEMA,
        description: 'Run hybrid full-text FTS5 and short-term search across mounted Notes Vaults',
        cli: { command: ['notes', 'search'], description: 'Full-text search notes across mounted Vaults', positional: [{ field: 'query', required: true }] },
        async handler(input, context) {
          const rawQuery = typeof input.query === 'string' ? input.query.trim() : ''
          if (rawQuery && redact(rawQuery) !== rawQuery) return { hits: [], hasMore: false }
          if (input.vault?.trim()) await registry.resolveVaultTarget(input.vault)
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
          return { hits: page.hits.map((h) => Idx.redactSearchHit(h, redact, vaultNodeMap.get(h.vault) ?? 'local')), hasMore: page.hasMore }
        },
      })

      registerVaultAction<C.ReadNoteInput, C.NoteReadResult>({
        id: 'read', idempotent: true, inputSchema: C.READ_INPUT_SCHEMA, outputSchema: C.READ_OUTPUT_SCHEMA,
        description: 'Read Markdown with backlinks and optional 1-based offset/limit. Use editable:true for a bounded page of numbered lines and a revision for line-based edits.',
        cli: { command: ['notes', 'read'], description: 'Read a Markdown note with optional --offset, --limit and --editable', positional: [{ field: 'path', required: true }] },
        async handler(input, target, context) {
          const note = await V.readVaultNoteWithFs(target.fs, input.path, {
            ...(input.editable ? { editable: true as const, redact } : { editable: false as const }),
            ...(input.offset !== undefined ? { offset: input.offset } : {}),
            ...(input.limit !== undefined ? { limit: input.limit } : {}),
            ...(context.signal !== undefined ? { signal: context.signal } : {}),
          })
          let backlinks: C.NoteBacklink[] = []
          try {
            await indexSync.syncAllVaults(context.signal)
            backlinks = indexSync.get().getBacklinks(target.id, note.path).map((item) => ({
              vault: item.vault, path: item.path, title: compactOneLine(redact(item.title)) ?? redact(item.path),
              line: item.line, excerpt: redact(item.excerpt),
              ...(item.endLine !== undefined ? { endLine: item.endLine } : {}),
              ...(item.heading !== undefined ? { heading: compactOneLine(redact(item.heading)) } : {}),
              ...(item.revision !== undefined ? { revision: item.revision } : {}),
            }))
          } catch {}
          return { vault: target.id, nodeId: target.nodeId, ...note, target: Src.buildNoteDeepLinkTarget(note.path, target.id), backlinks }
        },
      })

      registerVaultAction<C.GrepNoteInput, C.GrepNoteResult>({
        id: 'grep', idempotent: true, inputSchema: C.GREP_INPUT_SCHEMA, outputSchema: C.GREP_OUTPUT_SCHEMA,
        description: 'Search literal keyword(s) inside a single Markdown note and return exact 1-based line numbers with optional context lines',
        cli: { command: ['notes', 'grep'], description: 'Search literal keyword(s) inside a single Markdown note with 1-based line numbers', positional: [{ field: 'path', required: true }, { field: 'query', required: false }] },
        handler: (input, target, context) => grepVaultNoteWithFs(target.fs, input, { redact, ...(context.signal !== undefined ? { signal: context.signal } : {}) }),
      })

      registerVaultAction<C.EditNoteInput, C.EditNoteResult>({
        id: 'edit', idempotent: false, inputSchema: C.EDIT_INPUT_SCHEMA, outputSchema: C.EDIT_OUTPUT_SCHEMA,
        description: 'Apply exact replacement, line range replacement, directed insertion, range-scoped search, or append. Line operations require a revision from notes.read(editable:true). A mixed edits batch uses one original snapshot.',
        cli: { command: ['notes', 'edit'], description: 'Apply exact or versioned line edits, a batch, or a Markdown append', positional: [{ field: 'path', required: true }] },
        async handler(input, target, context) {
          const { content, ...result } = await editVaultNoteWithFs(target.fs, input, { redact, signal: context.signal })
          if (result.replaced) syncIndexAfterUpsert(target.id, { ...result, content })
          return { ...result, vault: target.id, nodeId: target.nodeId, target: Src.buildNoteDeepLinkTarget(result.path, target.id) }
        },
      })

      registerVaultAction<C.CreateNoteInput, C.NoteReadResult>({
        id: 'create', idempotent: false, ensureDefaultSubdirs: true, inputSchema: C.CREATE_INPUT_SCHEMA, outputSchema: C.READ_OUTPUT_SCHEMA,
        description: 'Create a new Markdown note inside a local or remote Notes Vault without overwriting existing files',
        cli: { command: ['notes', 'create'], description: 'Create a new Markdown note inside a Notes Vault' },
        async handler(input, target, context) {
          const r = await V.createVaultNoteWithFs(target.fs, input, { redact, defaultToRoot: !target.isDefault, signal: context.signal })
          syncIndexAfterUpsert(target.id, { path: r.path, title: r.title, content: r.content, sha256: r.sha256, modifiedAt: r.modifiedAt, size: r.size })
          return { vault: target.id, nodeId: target.nodeId, ...r, target: Src.buildNoteDeepLinkTarget(r.path, target.id), backlinks: [] }
        },
      })

      registerNotesAction<C.ImportNoteInput, C.ImportNoteResult>({
        id: 'import', idempotent: false, inputSchema: C.IMPORT_NOTE_INPUT_SCHEMA, outputSchema: C.IMPORT_NOTE_OUTPUT_SCHEMA,
        description: 'Import a local/remote file or artifact into a Notes Vault',
        cli: { command: ['notes', 'import'], description: 'Import an existing Markdown/text file or conversation artifact directly into a Notes Vault', positional: [{ field: 'sourcePath', required: false }] },
        async handler(input, context) {
          const source = await readImportNoteSource(ctx.host, input, {
            ...(context.conversationId !== undefined ? { conversationId: context.conversationId } : {}),
            ...(context.signal !== undefined ? { signal: context.signal } : {}),
          })
          return withResolvedVault(input.vault, async (target) => {
            const note = await importVaultNoteWithFs(target.fs, source, input, { redact, defaultToRoot: !target.isDefault, signal: context.signal })
            syncIndexAfterUpsert(target.id, { path: note.path, title: note.title, content: note.content, sha256: note.sha256, modifiedAt: note.modifiedAt, size: note.size })
            return {
              vault: target.id, nodeId: target.nodeId, path: note.path, title: note.title,
              target: Src.buildNoteDeepLinkTarget(note.path, target.id), sourceKind: source.sourceKind,
              sha256: note.sha256, modifiedAt: note.modifiedAt, size: note.size, totalLines: note.totalLines,
            }
          }, { ensureDefaultSubdirs: true, signal: context.signal })
        },
      })

      registerVaultAction<C.SaveNoteInput, C.NoteSaveResult>({
        id: 'save', idempotent: false, ensureDefaultSubdirs: true, inputSchema: C.SAVE_INPUT_SCHEMA, outputSchema: C.SAVE_OUTPUT_SCHEMA,
        description: 'Atomically save a Markdown note inside a local or remote Notes Vault with optional CAS digest check',
        cli: { command: ['notes', 'save'], description: 'Atomically save a Markdown note inside a Notes Vault with optional CAS digest check', positional: [{ field: 'path', required: true }] },
        async handler(input, target, context) {
          const r = await V.saveVaultNoteWithFs(target.fs, input, { redact, signal: context.signal })
          syncIndexAfterUpsert(target.id, { path: r.path, content: r.content, sha256: r.sha256, modifiedAt: r.modifiedAt, size: r.size })
          return { vault: target.id, nodeId: target.nodeId, ...r, target: Src.buildNoteDeepLinkTarget(r.path, target.id) }
        },
      })

      registerVaultAction<C.RenameNoteInput, C.NoteRenameResult>({
        id: 'rename', idempotent: false, inputSchema: C.RENAME_INPUT_SCHEMA, outputSchema: C.RENAME_OUTPUT_SCHEMA,
        description: 'Atomically rename or move a Markdown note inside a local or remote Notes Vault and rewrite same-vault relative links',
        cli: { command: ['notes', 'rename'], description: 'Rename or move a Markdown note and automatically update relative links', positional: [{ field: 'path', required: true }] },
        async handler(input, target, context) {
          const r = await V.renameVaultNoteWithFs(target.fs, input, { vaultId: target.id, redact, signal: context.signal })
          if (r.oldPath !== r.path) {
            indexSync.get().removeSingleNote(target.id, r.oldPath)
            if (r.renamedNote) indexSync.get().upsertSingleNote(target.id, r.renamedNote)
            for (const u of r.updatedNotes) indexSync.get().upsertSingleNote(target.id, u)
            autoCommit.schedule(target.id, [r.oldPath, r.path, ...r.updatedLinks])
            bumpMetaRev()
          }
          return { vault: target.id, nodeId: target.nodeId, oldPath: r.oldPath, path: r.path, title: r.title, target: Src.buildNoteDeepLinkTarget(r.path, target.id), modifiedAt: r.modifiedAt, size: r.size, updatedLinks: r.updatedLinks }
        },
      })

      registerVaultAction<C.DeleteVaultNoteInput, C.NoteDeleteResult>({
        id: 'delete', idempotent: false, inputSchema: C.DELETE_INPUT_SCHEMA, outputSchema: C.DELETE_OUTPUT_SCHEMA,
        description: 'Delete a single Markdown note from a local or remote Notes Vault (optionally removing orphan assets under assets/)',
        cli: { command: ['notes', 'delete'], description: 'Delete a single Markdown note from a Notes Vault', positional: [{ field: 'path', required: true }] },
        async handler(input, target, context) {
          const r = await V.deleteVaultNoteWithFs(target.fs, input.path, makeDeleteDeps(target, context.signal), { deleteOrphanAssets: input.deleteOrphanAssets, excludeAssets: input.excludeAssets })
          indexSync.get().removeSingleNote(target.id, r.path)
          autoCommit.schedule(target.id, [r.path])
          bumpMetaRev()
          return r
        },
      })

      registerVaultAction<C.CreateFolderInput, C.CreateFolderResult>({
        id: 'create_folder', idempotent: false, inputSchema: C.CREATE_FOLDER_INPUT_SCHEMA, outputSchema: C.CREATE_FOLDER_OUTPUT_SCHEMA,
        description: 'Create a new folder inside a local or remote Notes Vault (rejects reserved/hidden directories and duplicates)',
        cli: { command: ['notes', 'create-folder'], description: 'Create a new folder inside a Notes Vault', positional: [{ field: 'path', required: true }] },
        async handler(input, target, context) {
          const r = await V.createVaultFolderWithFs(target.fs, input.path, context.signal)
          bumpMetaRev()
          return { vault: target.id, nodeId: target.nodeId, path: r.path, created: true as const }
        },
      })

      registerVaultAction<C.RenameFolderInput, C.RenameFolderResult>({
        id: 'rename_folder', idempotent: false, inputSchema: C.RENAME_FOLDER_INPUT_SCHEMA, outputSchema: C.RENAME_FOLDER_OUTPUT_SCHEMA,
        description: 'Atomically rename or move a folder inside a local or remote Notes Vault and rewrite incoming/outgoing relative links and asset paths',
        cli: { command: ['notes', 'rename-folder'], description: 'Rename or move a folder inside a Notes Vault and automatically update relative links', positional: [{ field: 'path', required: true }] },
        async handler(input, target, context) {
          const r = await V.renameVaultFolderWithFs(target.fs, input, { vaultId: target.id, redact, signal: context.signal })
          if (r.oldPath !== r.path) {
            for (const pair of r.movedNotes) indexSync.get().removeSingleNote(target.id, pair.oldPath)
            for (const doc of [...r.movedNoteDocs, ...r.updatedNotes]) indexSync.get().upsertSingleNote(target.id, doc)
            const commitPaths = [...r.movedNotes.flatMap((p) => [p.oldPath, p.path]), ...r.updatedLinks]
            if (commitPaths.length > 0) autoCommit.schedule(target.id, commitPaths)
            bumpMetaRev()
          }
          return { vault: target.id, nodeId: target.nodeId, oldPath: r.oldPath, path: r.path, movedNotes: r.movedNotes, updatedLinks: r.updatedLinks }
        },
      })

      registerVaultAction<C.DeleteFolderInput, C.DeleteFolderResult>({
        id: 'delete_folder', idempotent: false, inputSchema: C.DELETE_FOLDER_INPUT_SCHEMA, outputSchema: C.DELETE_FOLDER_OUTPUT_SCHEMA,
        description: 'Delete an empty folder (or recursively delete a non-empty folder with explicit --recursive and optional orphan asset cleanup)',
        cli: { command: ['notes', 'delete-folder'], description: 'Delete a folder from a Notes Vault (empty by default; pass --recursive for non-empty folders)', positional: [{ field: 'path', required: true }] },
        async handler(input, target, context) {
          const r = await V.deleteVaultFolderWithFs(target.fs, input.path, makeDeleteDeps(target, context.signal), { recursive: input.recursive, deleteOrphanAssets: input.deleteOrphanAssets })
          for (const p of r.deletedNotes) indexSync.get().removeSingleNote(target.id, p)
          if (r.deletedNotes.length > 0) autoCommit.schedule(target.id, r.deletedNotes)
          bumpMetaRev()
          return { vault: target.id, nodeId: target.nodeId, path: r.path, deleted: true as const, deletedNotes: r.deletedNotes, deletedOtherFiles: r.deletedOtherFiles, deletedAssets: r.deletedAssets, retainedAssets: r.retainedAssets }
        },
      })

      registerNotesAction<C.CaptureConversationInput, C.CaptureConversationResult>({
        id: 'capture_conversation', idempotent: false, inputSchema: C.CAPTURE_CONVERSATION_INPUT_SCHEMA, outputSchema: C.CAPTURE_CONVERSATION_OUTPUT_SCHEMA,
        description: 'Silently distill a conversation into a Markdown note with source conversation provenance using AI completion (--conversation-id or --current)',
        cli: { command: ['notes', 'capture'], description: 'Distill a conversation silently into a Markdown note with source provenance' },
        async handler(input, context) {
          const conversationId = resolveTargetConversationId(input?.conversationId, context)
          const parsedArgs = Cap.parseCaptureArgs(input?.hint)
          return withResolvedVault(input?.vault?.trim() || parsedArgs.vault, async (target) => {
            const conv = ctx.host.getConversation(conversationId)
            // Newest-first pages until the latest `/clear`; rewound turns are already hidden by the kernel, the rest
            // (reset cut, thinking, tool clipping, budget) is handled by the shared evidence selection.
            const pages: ConversationEntry[][] = []
            let cursor: string | undefined
            let totalFetched = 0
            let olderEntriesNotLoaded = false
            for (;;) {
              const detail = await ctx.host.getConversationDetail(conversationId, { limit: Math.min(500, MAX_CAPTURE_ENTRIES - totalFetched), ...(cursor !== undefined ? { cursor } : {}) })
              pages.push(detail.entries)
              totalFetched += detail.entries.length
              if (detail.entries.some((e) => e.kind === 'pi.reset') || !detail.nextCursor || detail.entries.length === 0) break
              if (totalFetched >= MAX_CAPTURE_ENTRIES) { olderEntriesNotLoaded = true; break }
              cursor = detail.nextCursor
            }
            const prepared = Cap.prepareConversationTranscriptForCapture(pages.reverse().flat(), { redact, olderEntriesNotLoaded })
            if (prepared.turnCount === 0) {
              throw new HelmxError('notes_capture_empty', `Conversation ${conversationId} has no messages to capture into a note yet`, 400, { conversationId })
            }
            const cleanTitle = typeof conv.title === 'string' && conv.title.trim() ? redact(conv.title.trim()) : ''
            const cleanHint = parsedArgs.hint?.trim() ? redact(parsedArgs.hint.trim()) : ''
            const requestedModel = input?.model?.trim() || undefined
            await assertStatelessLlmModel(requestedModel, conversationId)
            const rawCompletion = await ctx.host.completeText({
              conversationId, ...(requestedModel !== undefined ? { model: requestedModel } : {}),
              systemPrompt: Cap.CAPTURE_DISTILL_SYSTEM_PROMPT,
              text: Cap.buildCapturePromptText({ ...(cleanTitle ? { title: cleanTitle } : {}), ...(cleanHint ? { hint: cleanHint } : {}), prepared }),
              maxTokens: Cap.CAPTURE_MAX_TOKENS, signal: context.signal,
            })
            const distilled = Cap.parseCaptureModelOutput(redact(rawCompletion), { allowedEntryIds: new Set(prepared.evidenceEntryIds) })
            const fullContent = Cap.buildCapturedNoteMarkdown({
              title: distilled.title, conversationId, summaryBody: distilled.summaryBody, evidence: distilled.evidence,
              ...(prepared.lastEntryId !== undefined ? { lastEntryId: prepared.lastEntryId } : {}),
            })
            if (target.isDefault) await registry.ensureDefaultVaultSubdirsIfOnline(target.nodeId, target.vaultDir, context.signal)
            const created = await V.writeUniqueMarkdownNoteWithFs(target.fs, {
              folder: target.isDefault ? Cap.formatDefaultInboxFolder(new Date()) : '',
              title: distilled.title, fullContent, emptySlugFallback: 'note',
            }, { redact, signal: context.signal })
            syncIndexAfterUpsert(target.id, { path: created.path, title: created.title, content: created.content, sha256: created.sha256, modifiedAt: created.modifiedAt, size: created.size })
            return { vault: target.id, nodeId: target.nodeId, path: created.path, title: created.title, target: Src.buildNoteDeepLinkTarget(created.path, target.id), conversationId }
          })
        },
      })

      registerVaultAction<C.NoteHistoryInput, C.NoteHistoryResult>({
        id: 'history', idempotent: true, inputSchema: C.HISTORY_INPUT_SCHEMA, outputSchema: C.HISTORY_OUTPUT_SCHEMA,
        description: 'List read-only Git commit history for a single Markdown note inside a Vault',
        cli: { command: ['notes', 'history'], description: 'List read-only Git version history for a note', positional: [{ field: 'path', required: true }] },
        async handler(input, target, context) {
          const [repoInfo, history] = await Promise.all([
            Git.detectVaultGitRepoViaHost(ctx.host.readOnlyGitHistory, target.nodeId, target.vaultDir, context.signal),
            Git.listNoteGitHistoryViaHost(ctx.host.readOnlyGitHistory, target.nodeId, target.vaultDir, input.path, input.limit, context.signal),
          ])
          const gitAvailable = repoInfo.gitAvailable && repoInfo.repoRoot !== undefined
          return { gitAvailable, canInitGit: repoInfo.canInitGit, autoCommit: target.autoCommit, isOwnRepo: gitAvailable && repoInfo.isVaultOwnRepo, entries: history.entries }
        },
      })

      registerVaultAction<C.NoteRevisionInput, C.NoteRevisionResult>({
        id: 'revision', idempotent: true, inputSchema: C.REVISION_INPUT_SCHEMA, outputSchema: C.REVISION_OUTPUT_SCHEMA,
        description: 'Read a historical Git revision of a Markdown note via read-only git show',
        cli: { command: ['notes', 'revision'], description: 'Read a historical Git revision of a note without modifying disk', positional: [{ field: 'path', required: true }] },
        handler: (input, target, context) =>
          Git.readNoteGitRevisionViaHost(ctx.host.readOnlyGitHistory, target.nodeId, target.vaultDir, input.path, input.rev, context.signal),
      })

      registerVaultAction<C.InitGitInput, C.InitGitResult>({
        id: 'init_git', idempotent: false, inputSchema: C.INIT_GIT_INPUT_SCHEMA, outputSchema: C.INIT_GIT_OUTPUT_SCHEMA,
        description: 'Initialize a new Git repository in a Notes Vault directory when not already inside a Git repository and commit initial Markdown baseline',
        cli: { command: ['notes', 'init-git'], description: 'Initialize a Git repository inside a Notes Vault' },
        async handler(_input, target, context) {
          const initRes = await Git.initVaultGitRepoViaHost(ctx.host.readOnlyGitHistory, target.nodeId, target.vaultDir, context.signal)
          await autoCommit.commitBaseline(target.nodeId, target.vaultDir, context.signal)
          return initRes
        },
      })

      registerVaultAction<A.ListVaultAssetsInput, A.NotesListAssetsResult>({
        id: 'list_assets', idempotent: true, inputSchema: A.LIST_ASSETS_INPUT_SCHEMA, outputSchema: A.LIST_ASSETS_OUTPUT_SCHEMA,
        description: 'List visible binary assets stored under assets/ in a local or remote Notes Vault',
        cli: { command: ['notes', 'assets'], description: 'List binary assets stored under assets/ in a Notes Vault' },
        handler: (input, target, context) =>
          A.queryVaultAssetsWithFs(target.fs, (nodeId, rootPath, opts, sig) => ctx.host.scanNodeTree(nodeId, rootPath, opts, sig), {
            signal: context.signal, notePath: input.notePath, includeReferences: input.includeReferences,
          }),
      })

      registerNotesAction<A.ImportVaultAssetInput, A.WriteVaultAssetResult>({
        id: 'import_asset', idempotent: false, inputSchema: A.IMPORT_ASSET_INPUT_SCHEMA, outputSchema: A.IMPORT_ASSET_OUTPUT_SCHEMA,
        description: 'Import a local file into assets/ inside a local or remote Notes Vault',
        cli: { command: ['notes', 'import-asset'], description: 'Import a local file into assets/ inside a Notes Vault', positional: [{ field: 'sourcePath', required: true }] },
        async handler(input, context) {
          const trimmedSource = typeof input.sourcePath === 'string' ? input.sourcePath.trim() : ''
          if (!trimmedSource || trimmedSource.includes('\0') || !path.isAbsolute(trimmedSource)) {
            throw new HelmxError('validation_error', `sourcePath must be an absolute local file path: '${input.sourcePath}'`, 400, { sourcePath: input.sourcePath })
          }
          await Src.assertConversationCwdGuard(ctx.host, 'local', path.resolve(trimmedSource), context.conversationId, context.signal)
          return withResolvedVault(input.vault, async (target) => {
            const r = await A.importVaultAssetWithFs(target.fs, input, { withTargetLock, signal: context.signal })
            bumpMetaRev()
            return r
          }, { ensureDefaultSubdirs: true, signal: context.signal })
        },
      })

      registerVaultAction<A.DeleteVaultAssetInput, A.DeleteVaultAssetResult>({
        id: 'delete_asset', idempotent: false, inputSchema: A.DELETE_ASSET_INPUT_SCHEMA, outputSchema: A.DELETE_ASSET_OUTPUT_SCHEMA,
        description: 'Delete a single binary asset stored under assets/ in a local or remote Notes Vault',
        cli: { command: ['notes', 'delete-asset'], description: 'Delete a single binary asset stored under assets/ in a Notes Vault', positional: [{ field: 'path', required: true }] },
        async handler(input, target, context) {
          const r = await A.deleteVaultAssetWithFs(target.fs, input.path, { withTargetLock, signal: context.signal }, { force: input.force })
          bumpMetaRev()
          return r
        },
      })

      ctx.route({
        method: 'POST', path: '/assets',
        async handler(req) {
          const url = new URL(req.url, 'http://localhost')
          const rawName = url.searchParams.get('name')
          if (!rawName?.trim()) throw new HelmxError('validation_error', 'Query parameter "name" is required for asset upload', 400)
          const notePath = url.searchParams.get('notePath')?.trim() || undefined
          const target = await registry.resolveVaultTarget(url.searchParams.get('vault') ?? undefined)
          A.sanitizeAssetFilename(rawName)
          if (notePath !== undefined) V.normalizeNoteRelPath(notePath)
          const bytes = await A.readAssetUploadStreamWithLimit(req, A.NOTES_MAX_ASSET_BYTES)
          if (target.isDefault) await registry.ensureDefaultVaultSubdirsIfOnline(target.nodeId, target.vaultDir, req.signal)
          const result = await A.writeVaultAssetWithFs(target.fs, { filename: rawName, bytes, ...(notePath !== undefined ? { notePath } : {}) }, { withTargetLock, signal: req.signal })
          bumpMetaRev()
          return new Response(JSON.stringify(result), { status: 201, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } })
        },
      })

      ctx.route({
        method: 'GET', path: '/assets',
        async handler(req) {
          const url = new URL(req.url, 'http://localhost')
          const rawPath = url.searchParams.get('path')
          if (!rawPath?.trim()) throw new HelmxError('validation_error', 'Query parameter "path" is required to read an asset', 400)
          const downloadParam = url.searchParams.get('download')
          const target = await registry.resolveVaultTarget(url.searchParams.get('vault') ?? undefined)
          const { relPath, streamRes } = await A.openVaultAssetStreamWithFs(target.fs, rawPath, { allowAnyVaultFolder: !target.isDefault, signal: req.signal })
          return A.buildAssetStreamDownloadResponse(streamRes, relPath, {
            download: downloadParam === '1' || downloadParam === 'true',
            ifNoneMatch: req.headers.get('if-none-match'),
          })
        },
      })

      ctx.provide<PluginSearchProvider>(HELMX_SEARCH_CAPABILITY_ID, {
        meta: { label: { en: 'Notes Library', 'zh-CN': '笔记库' }, icon: 'book-open' },
        async search(input, signal) {
          const maxResults = normalizeSearchLimit(input.limit)
          const rawQuery = (input.query ?? '').trim()
          if (signal.aborted || maxResults === 0 || !rawQuery || redact(rawQuery) !== rawQuery) return []
          const online = await syncOnlineVaults(signal)
          if (!online) return []
          const { effectiveQuery, isKeywordOnly } = Idx.splitOmniboxQuery(rawQuery)
          const rawHits = indexSync.get().search({ query: effectiveQuery, vaultIds: online.onlineVaultIds, limit: Math.min(100, Math.max(maxResults * 4, 40)) })
          if (signal.aborted) return []
          return Idx.rankNoteSearchHits(rawHits, isKeywordOnly, input.surface?.params)
            .slice(0, maxResults)
            .map((e): PluginSearchItem => Idx.toNoteSearchItem(e.hit, online.vaultMap, e.finalScore, redact))
        },
        async suggest(input, signal) {
          const maxResults = normalizeSearchLimit(input.limit)
          if (signal.aborted || maxResults === 0) return []
          const online = await syncOnlineVaults(signal)
          if (!online) return []
          const allHits = indexSync.get().search({ query: '', vaultIds: online.onlineVaultIds, limit: 100 })
          if (signal.aborted) return []
          return Idx.orderNoteSearchHitsForSuggest(allHits, input.surface.params)
            .slice(0, maxResults)
            .map((hit, i): PluginSearchItem => Idx.toNoteSearchItem(hit, online.vaultMap, descendingSuggestScore(i), redact))
        },
      })

      registerNotesAction<C.CompleteNotesInput, { items: ComposerCompletionItem[] }>({
        id: 'complete_notes', idempotent: true, inputSchema: C.COMPLETE_NOTES_INPUT_SCHEMA, outputSchema: C.COMPLETE_NOTES_OUTPUT_SCHEMA,
        description: 'Query notes across all online Notes Vaults for composer @ reference completion',
        cli: { command: ['notes', 'complete_notes'], description: 'Query notes across all online Notes Vaults for @ reference completion' },
        async handler(input, context) {
          const limit = Math.min(50, Math.max(1, Math.floor(input?.limit ?? 50)))
          const query = (input?.query ?? '').trim()
          if (query && redact(query) !== query) return { items: [] }
          const online = await syncOnlineVaults(context.signal)
          if (!online) return { items: [] }
          const hashIdx = query.lastIndexOf('#')
          if (hashIdx === -1) {
            return { items: indexSync.get().search({ query, vaultIds: online.onlineVaultIds, limit }).map((h) => Idx.toCompletionItemFromHit(h, online.vaultMap, redact)) }
          }
          // `<note>#<section>`: the best matching note only (one bounded read), sections filtered by the suffix text.
          const noteQuery = query.slice(0, hashIdx).trim()
          const sectionQuery = query.slice(hashIdx + 1).trim().toLowerCase()
          if (!noteQuery) return { items: [] }
          const hit = indexSync.get().search({ query: noteQuery, vaultIds: online.onlineVaultIds, limit: 1 })[0]
          if (!hit || context.signal?.aborted) return { items: [] }
          const target = await registry.resolveVaultTarget(hit.vault)
          const note = await V.readVaultNoteWithFs(target.fs, hit.path, { signal: context.signal }).catch((err: unknown) => {
            if (err instanceof HelmxError && err.code === 'not_found') return null
            throw err
          })
          if (note === null) return { items: [] }
          const sections = buildMarkdownSections(note.content).filter((s) => s.text.toLowerCase().includes(sectionQuery))
          return { items: Idx.toSectionCompletionItems(hit, sections, online.vaultMap, redact, limit, note.sha256) }
        },
      })

      ctx.provide<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID, {
        async resolve({ reference, maxBytes, signal }) {
          if (signal?.aborted) throw new HelmxError('aborted', 'Context reference resolution aborted', 499)
          const { vaultId, relPath, lineRange } = Src.parseNoteReferenceIdWithLines(reference.id)
          const target = await registry.resolveVaultTarget(vaultId)
          const note = await V.readVaultNoteWithFs(target.fs, relPath, { signal })
          const link = lineRange ? parseNavigationTarget(reference.target) : null
          if (link?.kind === 'screen' && link.pluginId === C.NOTES_PLUGIN_ID && link.screenId === 'library'
            && link.params?.['path'] === relPath && (link.params['vault'] ?? C.NOTES_DEFAULT_VAULT_ID) === vaultId) {
            const reviewedRevision = link.params['revision']
            if (reviewedRevision && /^[a-f0-9]{64}$/.test(reviewedRevision) && reviewedRevision !== note.sha256) {
              throw new HelmxError('notes_stale_reference', 'The note changed after this section was referenced. Select the section again to attach its current contents.', 409, { vault: vaultId, path: relPath })
            }
          }
          const rawLines = V.splitNoteLines(note.content)
          const totalLines = rawLines.length
          const readCmdOf = (offset: number) => JSON.stringify({ vault: vaultId, path: relPath, offset, limit: 200 })

          if (!lineRange) {
            const fallbackHint = `Use run_action with builtin:notes.read ${JSON.stringify({ vault: vaultId, path: relPath })} to read the full note.`
            if (Buffer.byteLength(note.content, 'utf-8') <= maxBytes) return { content: note.content, totalBytes: note.size, readMoreHint: fallbackHint }
            const truncated = truncateLinesToUtf8Budget(rawLines, maxBytes, 1)
            if (truncated.fittedAll && !truncated.partialFirstLine) {
              return { content: truncated.content, totalBytes: Buffer.byteLength(truncated.content, 'utf-8'), readMoreHint: fallbackHint }
            }
            const outline = formatRemainingSectionsOutline(extractRawMarkdownHeadings(note.content, { minLevel: 1, maxLevel: 3 }), truncated.endLine)
            const intro = truncated.partialFirstLine ? `Injected partial line 1 of ${totalLines}.` : `Injected lines 1-${truncated.endLine} of ${totalLines}.`
            const baseHint = `${intro} Use run_action with builtin:notes.read ${readCmdOf(truncated.nextOffset)} to continue reading ${NOTES_TOOLS_SUFFIX}.`
            return { content: truncated.content, totalBytes: note.size, readMoreHint: outline ? `${baseHint} ${outline}` : baseHint }
          }

          const startIdx = Math.max(0, lineRange.startLine - 1)
          const endIdx = Math.min(totalLines, lineRange.endLine)
          const slicedLines = startIdx >= totalLines ? [] : rawLines.slice(startIdx, endIdx)
          const sliced = slicedLines.join('\n')
          const actualStart = slicedLines.length > 0 ? lineRange.startLine : 0
          const actualEnd = slicedLines.length > 0 ? endIdx : 0
          const fullBytes = Buffer.byteLength(sliced, 'utf-8')
          const rangeTag = lineRange.startLine === lineRange.endLine ? `L${lineRange.startLine}` : `L${lineRange.startLine}-L${lineRange.endLine}`

          if (fullBytes > maxBytes) {
            const truncated = truncateLinesToUtf8Budget(slicedLines, maxBytes, actualStart)
            const intro = truncated.partialFirstLine
              ? `Injected partial line ${actualStart} of excerpt ${rangeTag} (${totalLines} total lines).`
              : `Injected lines ${actualStart}-${truncated.endLine} of excerpt ${rangeTag} (${totalLines} total lines).`
            return { content: truncated.content, totalBytes: fullBytes, readMoreHint: `${intro} Use run_action with builtin:notes.read ${readCmdOf(truncated.nextOffset)} to continue reading ${NOTES_TOOLS_SUFFIX}.` }
          }

          const isProperSubset = totalLines > 0 && (actualStart === 0 || actualStart > 1 || actualEnd < totalLines)
          const readCmd = readCmdOf(actualStart === 0 ? 1 : actualStart > 1 ? Math.max(1, actualStart - 20) : Math.min(totalLines, actualEnd + 1))
          return {
            content: sliced,
            totalBytes: fullBytes,
            readMoreHint: `Excerpt ${rangeTag} of ${totalLines} lines from ${relPath}. Use run_action with builtin:notes.read ${readCmd} to read more ${NOTES_TOOLS_SUFFIX}.`,
            ...(isProperSubset ? { contextHint: `Excerpt ${rangeTag} of ${totalLines} lines from ${relPath}. Call run_action with builtin:notes.read ${readCmd} only if surrounding context is needed ${NOTES_TOOLS_SUFFIX}.` } : {}),
          }
        },
      })

      ctx.ui.composerCompleter({ id: 'note-references', label: { en: 'Notes', 'zh-CN': '笔记库' }, icon: 'book-open', trigger: '@', priority: 80, source: { kind: 'action', actionId: 'complete_notes' } })
      ctx.ui.sidebarItem({ id: 'notes-assistant', label: { en: 'Notes', 'zh-CN': '笔记' }, icon: 'notebook-pen', target: `conversation:profile:${C.NOTES_PROFILE_ID}`, order: 10 })
      ctx.ui.sidebarItem({ id: 'notes-library', label: { en: 'Notes Library', 'zh-CN': '笔记库' }, icon: 'book-open', target: NOTES_SCREEN_TARGET, order: 19, quickEntry: true })
      ctx.ui.screen({
        id: C.NOTES_SCREEN_ID,
        label: { en: 'Notes Library', 'zh-CN': '笔记库' },
        icon: 'book-open',
        description: { en: 'Browse all Vault notes in a unified directory tree and recent card stream, filter by folder, and read or edit standard Markdown notes.', 'zh-CN': '在统一目录树与最近笔记流中浏览全部 Vault 笔记，按目录筛选，并阅读或编辑标准 Markdown 文档。' },
        keywords: ['notes', 'vault', 'capture', 'inbox', '笔记', '知识库'],
        workspaceTabs: { keyParams: ['vault', 'path'], requiredKeyParams: ['path'], itemIcon: 'file-text', titleParam: 'path' },
        client: { module: 'client.tsx', export: 'NotesLibraryScreen' },
      })
      ctx.ui.slot({ id: 'notes-capture-menu-item', target: COMPOSER_MENU_SLOT, order: 25, client: { module: 'client.tsx', export: 'ComposerCaptureMenuItem' } })
      ctx.ui.slot({ id: 'notes-preview-save-button', target: PREVIEW_TOOLBAR_SLOT, order: 20, client: { module: 'client.tsx', export: 'PreviewSaveToNotesButton' } })
      for (const cmd of NOTES_UI_COMMANDS) ctx.ui.command(cmd)
    },
  }
}
