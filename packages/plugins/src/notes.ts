/**
 * `builtin:notes`: personal AI-Native Knowledge Hub & Quick Captures assistant,
 * managed `notes` profile/skill bootstrap, cross-node local & remote Vaults,
 * SQLite FTS5 + backlinks index, `/capture`,
 * and `Mod+K` Omnibox note search.
 */
import {
  nodeResource, conversationResource, RECEIPT_GUARD_CAPABILITY_ID, type ReceiptGuard,
  pickDefinedFields, TOOL_CREATE_CHANGE_SCHEMA, TOOL_EDIT_CHANGE_SCHEMA,
  NODE_ID_PATTERN,
  s,
  ASSISTANT_ANSWER_ACTIONS_SLOT, CONVERSATION_HEADER_SLOT,
  HELMX_CONTEXT_RESOLVER_CAPABILITY_ID,
  HELMX_SEARCH_CAPABILITY_ID,
  HelmxError,
  PREVIEW_TOOLBAR_SLOT,
  REFERENCE_PREVIEW_SLOT, PROFILE_RESOURCE_PICKER_SLOT,
  type CommandSpec,
  type ConversationEntry,
  type ContextReference,
  type ModelCatalog,
  type NodeInfo,
  type PluginActionContext, type PluginActionSpec,
  type PluginActionCliSpec,
  type PluginContextResolver,
  type PluginDefinition,
  type PluginSearchItem,
  type PluginSearchProvider,
  type TargetPathRef,
} from '@helmx/protocol'
import { canAccess } from './resource-access.js'
import { createKeyedMutex } from '@helmx/env-io'
import { loadManagedSkillAsset, resolvePluginClientAssets } from './asset-paths.js'
import { compactOneLine, descendingSuggestScore, normalizeSearchLimit } from './search-utils.js'
import { createSerialQueue, getConversationOrUndefined, resolveCatalogExecutionMode, resolveConversationTarget } from './shared-helpers.js'
import * as C from './notes/contracts.js'
import { noteActions, type ActionInput, type ActionOutput, type NoteAction } from './notes/actions.js'
import * as A from './notes/assets.js'
import * as Cap from './notes/capture.js'
import * as Git from './notes/git-history.js'
import * as Idx from './notes/search-index.js'
import * as Src from './notes/sources.js'
import { assertDirectVaultPath, normalizeNoteFolderRelPath, normalizeNoteRelPath } from './notes/vault-path.js'
import * as V from './notes/vault.js'
import { editVaultNoteWithFs } from './notes/edit.js'
import { grepVaultNoteWithFs } from './notes/grep.js'
import { noteLocationContent } from './notes/navigation.js'
import { noteReference, readNoteReference } from './notes/reference.js'
import { importVaultNoteWithFs, readImportNoteSource } from './notes/import-note.js'
import { buildMarkdownSections, extractRawMarkdownHeadings, formatRemainingSectionsOutline, truncateLinesToUtf8Budget } from './notes/markdown-headings.js'
import { createNotesScopeReader } from './notes/scope.js'
import { NOTES_SCOPE_CAPABILITY_ID, type NotesScopeReader } from './notes/scope-contract.js'
import { registerVaultWatches } from './notes/vault-watch.js'
import { bootstrapNotes, createVaultRegistry, newBindingId, type DefaultVaultBinding, type ResolvedVaultTarget } from './notes/vault-registry.js'
import {
  assetResourceChain, assertCurrentBinding, assertNoteReceipt, canReadNote, checkImportPath,
  noteAccessGuard, noteResourceChain, requireAccess, vaultAccess, vaultResource, type VaultAccess,
} from './notes/resources.js'

const NOTES_SCREEN_TARGET = `screen:${C.NOTES_PLUGIN_ID}/${C.NOTES_SCREEN_ID}`
/** Upper bound of timeline entries `/capture` walks back from the newest turn (reached only by very long post-`/clear` histories). */
const MAX_CAPTURE_ENTRIES = 5_000
const NOTES_TOOLS_SUFFIX = '(use builtin:notes.grep to locate lines)'

function noteChangeReference({ vault, nodeId, bindingId, path }: ActionOutput<'create' | 'edit'>): ContextReference {
  const { target, ...source } = noteReference({ id: vault, nodeId, bindingId }, path)
  // The bound resource ID still resolves the full path when URL encoding exceeds the target limit.
  return {
    ...source, ...(target.length <= 512 && { target }), icon: 'file-text',
    label: path.slice(path.lastIndexOf('/') + 1).trim().slice(0, 256),
    hint: compactOneLine(`${vault} · ${path}`, 512),
  }
}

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

export function createNotesPlugin(): PluginDefinition {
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
      ctx.resourceInterface({ id: 'helmx.document-text', version: 1, methods: { read: 'read_text' } })
      ctx.resourceInterface({ id: 'helmx.document-edit', version: 1, methods: { save: 'save' } })
      ctx.configSchema(s.object({
        vaultNodeId: s.optional(s.string({
          default: 'local', pattern: NODE_ID_PATTERN, format: 'node',
          'x-helmx': { title: { en: 'Default Vault node', 'zh-CN': '默认笔记库节点' } },
        })),
        vaultDir: s.optional(s.string({
          default: '', format: 'directory',
          'x-helmx': {
            nodeRef: '/vaultNodeId',
            title: { en: 'Default Vault directory', 'zh-CN': '默认笔记库目录' },
            description: {
              en: 'Set the absolute directory together with the node. Required on remote nodes. Leave blank locally to use <dataDir>/notes.',
              'zh-CN': '切换节点时请同时设置该节点上的绝对路径。远程节点必填，本机留空使用 <dataDir>/notes。',
            },
          },
        })),
      }))

      const metaDoc = ctx.doc<C.NotesMetaDoc>(C.NOTES_META_DOC, { rev: 0 }, { public: true, durable: false })
      const sourcesDoc = ctx.doc<C.NotesSourcesDoc>(C.NOTES_SOURCES_DOC, { vaults: [] }, { durable: true })

      let serviceController: AbortController | undefined
      const nodeChanges = createSerialQueue()
      // ScopedNodeFs locks individual mutations. Keep the structural plan and its effects together across Notes calls.
      const vaultWrites = createKeyedMutex<string>()
      let unsubConfigChanged: (() => void) | null = null
      let unsubNodeChanged: (() => void) | null = null
      let bootstrapTask: Promise<void> | undefined
      const pendingDefaultSyncs = new Set<Promise<void>>()
      let defaultController = new AbortController()

      const getConfig = (): C.NotesPluginConfig => ctx.getConfig() as C.NotesPluginConfig
      const redact = (text: string): string => ctx.host.redact(text)
      const withTargetLock = <T>(ref: TargetPathRef, fn: () => Promise<T>, opts?: { signal?: AbortSignal }) =>
        ctx.host.withTargetLock(ref, fn, opts)

      const defaultBinding = ctx.doc<DefaultVaultBinding | null>('default-binding', null, { durable: true })
      const registry = createVaultRegistry({ dataDir: ctx.dataDir, host: ctx.host, sourcesDoc, defaultBinding, getConfig })
      ctx.provide<ReceiptGuard>(RECEIPT_GUARD_CAPABILITY_ID, {
        assertCurrent(chain, verified) { assertNoteReceipt(registry, ctx.host, chain, verified) },
      })
      const indexSync = Idx.createNotesIndexSync({
        dataDir: ctx.dataDir,
        host: ctx.host,
        listAllVaults: registry.listAllVaults,
        resolveDefaultVaultCoordinates: registry.resolveDefaultVaultCoordinates,
      })
      const watches = registerVaultWatches(ctx, registry, indexSync)
      const bumpMetaRev = (): void => {
        metaDoc.update((prev) => ({ rev: (typeof prev?.rev === 'number' && Number.isFinite(prev.rev) ? prev.rev : 0) + 1 }))
      }

      const requireHubManagement = (context: PluginActionContext) => {
        requireAccess(context)([{ provider: 'core:hub', kind: 'hub', id: 'local' }], 'manage')
      }
      const createDeps = (target: ResolvedVaultTarget, context: PluginActionContext, access: VaultAccess, checkSource?: () => void) => ({
        redact, defaultToRoot: !target.isDefault, signal: context.signal,
        assertCreate(path: string) {
          checkSource?.()
          access.vault('write')
          access.note(path, 'write')
        },
      })

      const publishVaultChanges = async (vaultId: string, {
        removed = [], upserted = [],
      }: { removed?: readonly string[]; upserted?: readonly Idx.UpsertSingleNoteInput[] }): Promise<void> => {
        if (watches.publish(vaultId, [...removed, ...upserted.map(n => n.path)])) return
        if (removed.length > 0 || upserted.length > 0) {
          await indexSync.run(async index => {
            for (const path of removed) index.removeSingleNote(vaultId, path)
            for (const note of upserted) index.upsertSingleNote(vaultId, note)
          })
        }
        bumpMetaRev()
      }

      const publishDocumentWrite = async (target: ResolvedVaultTarget, note: Idx.UpsertSingleNoteInput) => {
        // The write is committed. Never update a new mount's index or lose the receipt to a derived index failure.
        try {
          assertCurrentBinding(registry, target)
          await publishVaultChanges(target.id, { upserted: [note] })
        } catch (error) {
          indexSync.invalidateSyncTtl([target.id])
          console.warn(`[builtin:notes] Failed to publish a committed note: ${redact(String(error))}`)
        }
      }

      const makeDeleteDeps = (target: ResolvedVaultTarget, access: VaultAccess, signal?: AbortSignal): V.DeleteVaultNoteWithFsDeps => ({
        withTargetLock, access,
        deleteAsset: (assetRelPath) => A.deleteVaultAssetWithinVaultLockWithFs(target.fs, assetRelPath, signal),
        normalizeAssetPath: A.normalizeAssetRelPath,
        signal,
      })

      type NotesAction<K extends NoteAction> = Pick<PluginActionSpec<ActionInput<K>, ActionOutput<K>>, 'resource' | 'stable' | 'presentationMetaSchema' | 'projectPresentationMeta' | 'sharePresentationMetaWithMcp'> & {
        id: K
        description: string
        idempotent: boolean
        readOnly?: boolean
        cli: PluginActionCliSpec
      }
      const cli = (name: string, description: string, field?: string, required = true): PluginActionCliSpec => ({
        command: ['notes', name], description, ...(field ? { positional: [{ field, required }] } : {}),
      })
      const registerNotesAction = <K extends NoteAction>(spec: NotesAction<K> & {
        handler: (input: ActionInput<K>, context: PluginActionContext) => Promise<NoInfer<ActionOutput<K>>>
      }) => {
        const [inputSchema, outputSchema] = noteActions[spec.id]
        ctx.action<ActionInput<K>, ActionOutput<K>>({ ...spec, inputSchema, outputSchema, visibility: 'public', exposeToPrompt: false })
      }

      type VaultAction = { [K in NoteAction]: 'vault' extends keyof ActionInput<K> ? K : never }[NoteAction]
      const registerVaultAction = <K extends VaultAction>({ tick, resolveVault, handler, ...spec }: Omit<NotesAction<K>, 'resource'> & {
        tick: 'read' | 'write' | 'manage'
        resolveVault?: (input: ActionInput<K>) => string | undefined
        handler: (input: ActionInput<K>, target: ResolvedVaultTarget, context: PluginActionContext, access: VaultAccess) => Promise<NoInfer<ActionOutput<K>>>
      }) => {
        const vaultOf = resolveVault ?? ((input: ActionInput<K>) => input.vault)
        const kind = spec.id === 'rename' || spec.id === 'delete' ? 'note'
          : spec.id === 'download_asset' || spec.id === 'delete_asset' ? 'asset' : 'vault'
        const resolve = (input: ActionInput<K>) => {
          const binding = registry.resolveVaultBinding(vaultOf(input))
          if (kind === 'vault') return [vaultResource(binding)]
          if (!('path' in input)) throw new HelmxError('invalid_resource', 'Missing Notes path', 400)
          return kind === 'note' ? noteResourceChain(binding, input.path) : assetResourceChain(binding, input.path)
        }
        registerNotesAction<K>({
          ...spec, resource: { kind, tick, resolve, assertCurrent: resources => assertNoteReceipt(registry, ctx.host, resources) },
          async handler(raw, context) {
            const input = { ...raw }
            const target = await registry.resolveVaultTarget(vaultOf(input))
            const check = requireAccess(context)
            const access = vaultAccess(registry, target, check, context.signal)
            const execute = () => {
              context.signal?.throwIfAborted()
              assertCurrentBinding(registry, target)
              check(resolve(input), tick)
              return handler(input, target, context, access)
            }
            // Capture performs model inference first and queues only its final file creation.
            return tick === 'read' || spec.id === 'capture_conversation' ? execute() : vaultWrites.run(target.id, execute)
          },
        })
      }

      type DocumentAction = 'read_text' | 'read' | 'grep' | 'history' | 'revision' | 'save' | 'edit'
      const registerDocumentAction = <K extends DocumentAction>({ tick, method, handler, ...spec }: Omit<NotesAction<K>, 'resource'> & {
        tick: 'read' | 'write'
        method?: 'read' | 'save'
        handler: (input: ActionInput<K>, target: ResolvedVaultTarget, context: PluginActionContext, assertWrite: () => void) => Promise<NoInfer<ActionOutput<K>>>
      }) => {
        const expectedBinding = (input: ActionInput<K>) => 'expectedBindingId' in input ? input.expectedBindingId : undefined
        registerNotesAction<K>({
          ...spec,
          ...(method && { stable: true as const }),
          resource: {
            kind: 'note', tick,
            ...(method && { interface: { id: method === 'read' ? 'helmx.document-text' : 'helmx.document-edit', version: 1, method } }),
            resolve: input => noteResourceChain(registry.resolveVaultBinding(input.vault, expectedBinding(input)), input.path),
            assertCurrent: resources => assertNoteReceipt(registry, ctx.host, resources),
          },
          async handler(raw, context) {
            const input = { ...raw }
            const target = await registry.resolveVaultTarget(input.vault, expectedBinding(input))
            const check = noteAccessGuard(registry, target, input.path, context)
            const execute = async () => {
              check(tick)
              if (tick === 'write' || spec.id === 'grep') {
                await assertDirectVaultPath(target.fs, normalizeNoteRelPath(input.path), context.signal)
                check(tick)
              }
              // The host journals committed writes before rechecking permission to disclose the result.
              return handler(input, target, context, () => check('write'))
            }
            return tick === 'write' ? vaultWrites.run(target.id, execute) : execute()
          },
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

      // One synchronous projection can reuse a vault lookup. Never reuse its authorization across requests.
      const visibleNotes = (conversationId?: number) => {
        const bindings = new Map<string, ReturnType<typeof registry.resolveVaultBinding> | null>()
        return (vault: string, path: string) => {
          if (!bindings.has(vault)) {
            const binding = registry.resolveVaultBinding(vault)
            const node = nodeResource(binding.nodeId)
            bindings.set(vault, canAccess(() => ctx.host.assertResourceAccess([node], 'read', conversationId)) ? binding : null)
          }
          const binding = bindings.get(vault)
          return !!binding && canReadNote(ctx.host, binding, path, conversationId)
        }
      }

      const syncOnlineVaults = async (signal?: AbortSignal) => {
        const vaults = await indexSync.syncAllVaults(signal)
        if (signal?.aborted) return null
        const onlineVaultIds = vaults.filter((v) => v.online).map((v) => v.id)
        return onlineVaultIds.length === 0 ? null : { onlineVaultIds, vaultMap: new Map(vaults.map((v) => [v.id, v])) }
      }

      // The host can begin closing before it reaches this plugin's stop callback.
      const stopping = (signal: AbortSignal) => signal.aborted || ctx.host.isClosing

      // A vault change cancels only default work, including jobs waiting in the index queue.
      const defaultSignal = (signal: AbortSignal) => AbortSignal.any([signal, defaultController.signal])
      const reconcileDefaultVault = async (signal: AbortSignal, rebind: boolean): Promise<void> => {
        const id = C.NOTES_DEFAULT_VAULT_ID
        try {
          if (rebind) {
            watches.release(id)
            // Drop the old root after earlier writers. Equal paths, sizes and mtimes can hide different content.
            await indexSync.run(async index => {
              if (stopping(signal)) return
              indexSync.invalidateSyncTtl([id])
              index.removeVault(id)
            })
          } else if (indexSync.isWatched(id)) return
          if (stopping(signal)) return
          const { nodeId, vaultDir } = await registry.resolveDefaultVaultCoordinates()
          if (stopping(signal) || !registry.isNodeOnline(nodeId)) return
          if (rebind) await registry.ensureDefaultVaultSubdirsIfOnline(nodeId, vaultDir, signal)
          if (stopping(signal)) return
          await indexSync.syncVault({ id, nodeId, path: vaultDir }, signal)
          if (!rebind && !stopping(signal)) bumpMetaRev()
        } catch (err) {
          if (!stopping(signal)) console.warn(`[builtin:notes] reconcile failed: ${redact(String(err))}`)
        } finally {
          // Clients must drop the old root even if the new one is offline or inaccessible.
          if (rebind && !stopping(signal)) bumpMetaRev()
        }
      }

      const refreshDefaultVault = (signal: AbortSignal, reason: 'config' | 'turn') => {
        const rebind = reason === 'config'
        if (rebind) {
          defaultController.abort()
          defaultController = new AbortController()
        }
        const task = reconcileDefaultVault(defaultSignal(signal), rebind).finally(() => { pendingDefaultSyncs.delete(task) })
        pendingDefaultSyncs.add(task)
        return task
      }

      const reconcileNode = async (nodeId: string, online: boolean, replaced: boolean, signal: AbortSignal) => {
        if (stopping(signal)) return
        const bound = defaultSignal(signal)
        const target = await registry.resolveDefaultVaultCoordinates().catch(() => undefined)
        if (stopping(signal)) return
        if (online && !bound.aborted && target?.nodeId === nodeId) {
          await registry.ensureDefaultVaultSubdirsIfOnline(nodeId, target.vaultDir, bound).catch(() => undefined)
          if (stopping(signal)) return
        }
        const vaults: Pick<C.NotesVaultSource, 'id' | 'nodeId' | 'path'>[] =
          Src.readVaultSources(sourcesDoc.get()).filter(src => src.nodeId === nodeId)
        if (!bound.aborted && target?.nodeId === nodeId) {
          vaults.push({ id: C.NOTES_DEFAULT_VAULT_ID, nodeId, path: target.vaultDir })
        }
        if (!vaults.length) return
        const affectedIds = vaults.map(v => v.id)
        indexSync.invalidateSyncTtl(affectedIds)
        if (!online || replaced) {
          const error = online ? undefined : new HelmxError('node_offline', `Node '${nodeId}' is offline`, 409, { nodeId })
          for (const id of affectedIds) watches.release(id, error)
        }
        if (online) {
          // A scan of the previous connection may still be in the index queue and refresh its TTL.
          await Promise.allSettled(vaults.map(v => indexSync.syncVault(v, v.id === C.NOTES_DEFAULT_VAULT_ID ? bound : signal)))
        }
        if (!stopping(signal)) bumpMetaRev()
      }

      const subscribeNodeChanges = (signal: AbortSignal) => {
        // Health samples also publish node.changed. Record transitions before any async host work.
        const nodes = new Map<string, NodeInfo>()
        for (const node of ctx.host.nodeIpc.listNodes?.() ?? []) nodes.set(node.id, node)
        return ctx.host.onEvent('node.changed', ({ node, removed }) => {
          if (stopping(signal) || node.id === 'local') return
          const previous = nodes.get(node.id)
          if (removed) nodes.delete(node.id)
          else {
            if (previous?.online === node.online && (!node.online || previous.connectedAt === node.connectedAt)) return
            // A late heartbeat can look like a reconnect. The snapshot may also be ahead of
            // two ordered replacements, so compare with the connection we already handled.
            if (node.online && ctx.host.nodeIpc.listNodes) {
              const current = ctx.host.nodeIpc.listNodes().find(n => n.id === node.id)
              if (!current?.online || (previous?.online && current.connectedAt === previous.connectedAt)) return
            }
            nodes.set(node.id, node)
          }
          return nodeChanges.enqueue(() => reconcileNode(node.id, node.online && !removed, previous?.online === true, signal))
        })
      }

      const stopService = async () => {
        serviceController?.abort()
        serviceController = undefined
        unsubConfigChanged?.(); unsubConfigChanged = null
        unsubNodeChanged?.(); unsubNodeChanged = null
        await Promise.allSettled([nodeChanges.drain(), bootstrapTask, ...pendingDefaultSyncs])
        bootstrapTask = undefined
        await watches.stop()
        indexSync.stop()
      }

      ctx.service({
        id: 'notes-bootstrap',
        prepare: registry.refreshDefaultBinding,
        async start() {
          serviceController = new AbortController()
          const { signal } = serviceController
          indexSync.start()
          watches.start()
          try {
            unsubNodeChanged = subscribeNodeChanges(signal)
            await ctx.host.skills.ensureSkill(readNotesSkillAsset())
            if (stopping(signal)) return
            let previous = getConfig()
            registry.refreshDefaultBinding()
            unsubConfigChanged = ctx.host.onEvent('plugin.changed', ({ plugin }) => {
              if (stopping(signal) || plugin.id !== C.NOTES_PLUGIN_ID) return
              const current = getConfig()
              if (previous.vaultNodeId === current.vaultNodeId && previous.vaultDir === current.vaultDir) return
              previous = current
              registry.refreshDefaultBinding()
              return refreshDefaultVault(signal, 'config')
            })
            bootstrapTask = bootstrapNotes(ctx.host, registry, signal)
            await bootstrapTask
            if (stopping(signal)) return
            indexSync.get()
            bootstrapTask = indexSync.syncAllVaults(signal, { force: true }).then(() => undefined, () => undefined)
          } catch (error) {
            await stopService()
            throw error
          }
        },
        stop: stopService,
        liveTasks() {
          const tasks: string[] = []
          ctx.host.visitConversations({ profileId: C.NOTES_PROFILE_ID, visit({ id }) {
            const { status } = ctx.host.getConversation(id)
            if (status === 'working' || status === 'blocked') tasks.push(`notes:conversation:${id}`)
          } })
          return tasks
        },
        inUse() {
          let count = 0
          ctx.host.visitConversations({ profileId: C.NOTES_PROFILE_ID, visit() { count++ } })
          return count === 0 ? [] : [{
            kind: 'profile_conversations',
            id: C.NOTES_PROFILE_ID,
            label: `Profile '${C.NOTES_PROFILE_ID}' has ${count} existing conversation${count === 1 ? '' : 's'}`,
          }]
        },
      })

      ctx.hook.onTurnSettled(async (payload) => {
        const signal = serviceController?.signal
        if (!signal || stopping(signal)) return
        if ((getConversationOrUndefined(ctx.host, payload.conversation.id) ?? payload.conversation).profileId !== C.NOTES_PROFILE_ID) return
        await refreshDefaultVault(signal, 'turn')
      })

      const requireExternalVault = (id: string) => {
        const target = Src.readVaultSources(sourcesDoc.get()).find(v => v.id === id)
        if (!target) throw new HelmxError('not_found', `Notes Vault '${id}' is not registered`, 404, { id })
        return target
      }

      // Vault registry actions
      registerNotesAction({
        id: 'vaults', idempotent: true,
        description: 'List the default Notes Vault and all mounted external local or remote folder vaults',
        cli: cli('vaults', 'List the default Notes Vault and all mounted external folder vaults'),
        async handler(_input, context) {
          const check = requireAccess(context)
          const visible = (binding: ReturnType<typeof registry.resolveVaultBinding>) => canAccess(() => {
            check([vaultResource(binding)], 'read')
            check([nodeResource(binding.nodeId)], 'read')
          })
          const vaults = await registry.listAllVaults(context.signal, visible)
          return { vaults: vaults.filter(v => visible(registry.resolveVaultBinding(v.id, v.bindingId))) }
        },
      })

      registerNotesAction({
        id: 'add_vault', idempotent: false,
        description: 'Mount an existing local or remote node directory as an equal-footing external Notes Vault without modifying files on disk',
        cli: cli('add-vault', 'Mount an existing local or remote node directory as an external Notes Vault', 'path'),
        async handler(input, context) {
          requireHubManagement(context)
          const nodeId = Src.normalizeNodeIdParam(input.nodeId)
          requireAccess(context)([nodeResource(nodeId)], 'read')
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
          const target = registry.resolveVaultBinding()
          overlapTargets.unshift({ id: C.NOTES_DEFAULT_VAULT_ID, nodeId: target.nodeId, path: target.vaultDir })

          await Src.assertNoVaultOverlapOnNode(
            { nodeId, canonicalPath: canonDir, shape: Src.resolveVaultPathShape(nodeId, canonDir, nodePlatform) || shape },
            overlapTargets,
            async (tNode, dirPath) => {
              if (!registry.isNodeOnline(tNode)) return undefined
              try { return await ctx.host.scopedFs({ nodeId: tNode, rootPath: dirPath }).canonicalRoot(context.signal) }
              catch { return tNode === 'local' ? Src.resolveCanonicalPathBestEffort(dirPath) : undefined }
            },
          )

          requireHubManagement(context)
          requireAccess(context)([nodeResource(nodeId)], 'read')
          registry.resolveVaultBinding(target.id, target.bindingId)
          const id = requestedId ?? Src.deriveVaultIdFromPath(normalizedPath, existingIds)
          const newSource: C.NotesVaultSource = { id, label, nodeId, path: canonDir, bindingId: newBindingId() }
          sourcesDoc.update(prev => {
            const vaults = Src.readVaultSources(prev)
            if (vaults.length !== existingSources.length || vaults.some((v, i) => v.bindingId !== existingSources[i]?.bindingId)) {
              throw new HelmxError('conflict', 'Vault registrations changed during the overlap check. Retry mounting.', 409)
            }
            return { vaults: [...vaults, newSource] }
          })
          await indexSync.syncVault(newSource, context.signal)
          bumpMetaRev()
          return { ...newSource, isDefault: false, exists: true, online: true }
        },
      })

      registerNotesAction({
        id: 'update_vault', idempotent: false,
        resource: {
          kind: 'vault', tick: 'manage', resolve: input => [vaultResource(registry.resolveVaultBinding(Src.validateExternalVaultId(input.id)))],
          assertCurrent: resources => assertNoteReceipt(registry, ctx.host, resources),
        },
        description: 'Update the display label of a mounted external Notes Vault',
        cli: cli('update-vault', 'Update the display label of a mounted external Notes Vault', 'id'),
        async handler(input, context) {
          const id = Src.validateExternalVaultId(input.id)
          const finalLabel = Src.validateVaultLabel(input.label)
          const target = requireExternalVault(id)
          requireAccess(context)([nodeResource(target.nodeId)], 'read')
          requireAccess(context)([vaultResource(registry.resolveVaultBinding(id, target.bindingId))], 'manage')
          sourcesDoc.update((prev) => ({
            vaults: Src.readVaultSources(prev).map((v) => (v.id === id ? { ...v, label: finalLabel } : v)),
          }))
          bumpMetaRev()
          const probe = await registry.probeVaultExistsWhenOnline(target.nodeId, target.path, context.signal)
          return { ...target, label: finalLabel, isDefault: false, ...probe }
        },
      })

      registerNotesAction({
        id: 'remove_vault', idempotent: false,
        description: 'Unlink a mounted external Notes Vault registration without deleting any files on disk',
        cli: cli('remove-vault', 'Unlink an external Notes Vault registration without deleting files on disk', 'id'),
        async handler(input, context) {
          const id = Src.validateExternalVaultId(input.id)
          requireHubManagement(context)
          requireAccess(context)([vaultResource(registry.resolveVaultBinding(id))], 'manage')
          sourcesDoc.update((prev) => ({ vaults: Src.readVaultSources(prev).filter((v) => v.id !== id) }))
          indexSync.invalidateSyncTtl([id])
          watches.release(id)
          await indexSync.run(async index => index.removeVault(id))
          bumpMetaRev()
          return { id, removed: true as const }
        },
      })

      // Vault-targeted note, folder, git & asset actions
      registerVaultAction({
        id: 'index', tick: 'read', idempotent: true,
        description: 'Scan a local or remote Notes Vault and return all visible notes and directory tree',
        cli: cli('index', 'Scan a Notes Vault (all visible notes and directory tree)'),
        async handler(input, target, context) {
          const folderFilter = input?.folder?.trim() ? normalizeNoteFolderRelPath(input.folder) : undefined
          const index = await watches.index(target, folderFilter, input.live === true, context.signal)
          assertCurrentBinding(registry, target)
          requireAccess(context)([nodeResource(target.nodeId)], 'read')
          const notes = index.notes.filter(note => canReadNote(ctx.host, target, note.path, context.conversationId))
          return notes.length === index.notes.length ? index : { ...index, notes, tree: V.buildVaultTree(notes) }
        },
      })

      registerVaultAction({
        id: 'watch', tick: 'read', idempotent: true,
        description: 'Wait for the next reconciled note or directory change in a mounted Vault, or time out',
        cli: { ...cli('watch', 'Wait for the next note or directory change in a Notes Vault'), timeoutMs: 0 },
        handler: (input, target, context, access) => watches.wait(target, access, input.timeoutMs, context.signal),
      })

      registerNotesAction({
        id: 'search', idempotent: true,
        description: 'Run hybrid full-text FTS5 and short-term search across mounted Notes Vaults',
        cli: cli('search', 'Full-text search notes across mounted Vaults', 'query'),
        async handler(input, context) {
          const rawQuery = typeof input.query === 'string' ? input.query.trim() : ''
          if (rawQuery && redact(rawQuery) !== rawQuery) return { hits: [], hasMore: false }
          if (input.vault?.trim()) await registry.resolveVaultTarget(input.vault)
          const vaults = await indexSync.syncAllVaults(context.signal)
          if (context.signal?.aborted) return { hits: [], hasMore: false }
          const vaultNodeMap = new Map(vaults.map((v) => [v.id, v.nodeId]))
          const page = indexSync.get().searchPage({
            query: rawQuery, visible: visibleNotes(context.conversationId),
            ...pickDefinedFields(input, 'vault', 'folder', 'limit', 'offset'),
          })
          return { hits: page.hits.map((h) => Idx.redactSearchHit(h, redact, vaultNodeMap.get(h.vault) ?? 'local')), hasMore: page.hasMore }
        },
      })

      const readText = async (input: C.ReadNoteInput, target: ResolvedVaultTarget, context: PluginActionContext) => {
        const note = await V.readVaultNoteWithFs(target.fs, input.path, {
          ...(input.editable ? { editable: true as const, redact } : { editable: false as const }),
          offset: input.offset, limit: input.limit, signal: context.signal,
        })
        if (input.expectedSha256 !== undefined && input.expectedSha256 !== note.sha256) {
          throw new HelmxError('notes_stale_reference', 'The note changed. Read the current revision before continuing.', 409)
        }
        return { vault: target.id, nodeId: target.nodeId, bindingId: target.bindingId, ...note, target: Src.buildNoteDeepLinkTarget(note.path, target.id) }
      }
      // Reference continuations must not refresh the persistent backlinks index.
      registerDocumentAction({
        id: 'read_text', tick: 'read', method: 'read', idempotent: true, readOnly: true,
        description: 'Read Markdown or a line range without refreshing the backlinks index',
        cli: cli('read-text', 'Read Markdown without backlinks', 'path'),
        handler: readText,
      })
      registerDocumentAction({
        id: 'read', tick: 'read', idempotent: true,
        description: 'Read Markdown with backlinks and optional 1-based offset/limit. Use editable:true for a bounded page of numbered lines and a revision for line-based edits.',
        cli: cli('read', 'Read a Markdown note with optional --offset, --limit and --editable', 'path'),
        async handler(input, target, context) {
          const note = await readText(input, target, context)
          assertCurrentBinding(registry, target)
          let backlinks: C.NoteBacklink[] = []
          try {
            if (!input.live || !watches.isLive(target)) await indexSync.syncAllVaults(context.signal)
            backlinks = indexSync.get().getBacklinks(target.id, note.path).map((item) => ({
              ...item, title: compactOneLine(redact(item.title)) ?? redact(item.path), excerpt: redact(item.excerpt),
              ...(item.heading !== undefined ? { heading: compactOneLine(redact(item.heading)) } : {}),
            }))
          } catch {}
          const visible = visibleNotes(context.conversationId)
          return { ...note, backlinks: backlinks.filter(b => visible(b.vault, b.path)) }
        },
      })

      registerDocumentAction({
        id: 'grep', tick: 'read', idempotent: true, readOnly: true,
        description: 'Search literal keyword(s) inside a single Markdown note and return exact 1-based line numbers with optional context lines',
        cli: { command: ['notes', 'grep'], description: 'Search literal keyword(s) inside a single Markdown note with 1-based line numbers', positional: [{ field: 'path', required: true }, { field: 'query', required: false }] },
        handler: (input, target, context) => grepVaultNoteWithFs(target.fs, input, { redact, ...(context.signal !== undefined ? { signal: context.signal } : {}) }),
      })

      registerDocumentAction({
        id: 'edit', tick: 'write', idempotent: false,
        presentationMetaSchema: TOOL_EDIT_CHANGE_SCHEMA, sharePresentationMetaWithMcp: true,
        projectPresentationMeta: (_, result) => ({
          reference: noteChangeReference(result), ...pickDefinedFields(result, 'path', 'replaced', 'diff', 'hints'),
        }),
        description: 'Apply requested Markdown changes. For questions, discuss without editing. Batch related non-overlapping replacements, insertions and deletions in edits against one snapshot. Line operations require a revision from notes.read(editable:true). Use append separately.',
        cli: cli('edit', 'Apply exact or versioned line edits, a batch, or a Markdown append', 'path'),
        async handler(input, target, context, assertBeforeCommit) {
          const { content, ...result } = await editVaultNoteWithFs(target.fs, input, { redact, signal: context.signal, assertBeforeCommit })
          if (result.replaced) await publishDocumentWrite(target, { ...result, content })
          return { ...result, vault: target.id, nodeId: target.nodeId, bindingId: target.bindingId, target: Src.buildNoteDeepLinkTarget(result.path, target.id) }
        },
      })

      registerVaultAction({
        id: 'create', tick: 'write', idempotent: false,
        presentationMetaSchema: TOOL_CREATE_CHANGE_SCHEMA, sharePresentationMetaWithMcp: true,
        projectPresentationMeta: (input, result) => ({
          reference: noteChangeReference(result), path: result.path, openInWorkbench: input.openInWorkbench === true,
        }),
        description: 'Create a Markdown note without overwriting files. Set openInWorkbench:true only if the user explicitly asks to open or show it.',
        cli: cli('create', 'Create a new Markdown note inside a Notes Vault'),
        async handler(input, target, context, access) {
          const r = await V.createVaultNoteWithFs(target.fs, input, createDeps(target, context, access))
          await publishDocumentWrite(target, r)
          return { vault: target.id, nodeId: target.nodeId, bindingId: target.bindingId, ...r, target: Src.buildNoteDeepLinkTarget(r.path, target.id), backlinks: [] }
        },
      })

      registerVaultAction({
        id: 'import', tick: 'write', idempotent: false,
        description: 'Import a local/remote file or artifact into a Notes Vault',
        cli: cli('import', 'Import an existing Markdown/text file or conversation artifact directly into a Notes Vault', 'sourcePath', false),
        async handler(input, target, context, access) {
          const conversationId = input.conversationId ?? context.conversationId
          let checkFile: (() => void) | undefined
          const checkSource = () => {
            if (input.sourcePath) {
              requireHubManagement(context)
              checkFile?.()
            } else if (conversationId) ctx.host.getConversation(conversationId)
          }
          checkSource()
          const source = await readImportNoteSource(ctx.host, input, {
            ...context,
            assertSourceFile(nodeId, path) {
              checkFile = checkImportPath(registry, requireAccess(context), nodeId, path)
              checkSource()
            },
          })
          const note = await importVaultNoteWithFs(target.fs, source, input, createDeps(target, context, access, checkSource))
          await publishDocumentWrite(target, note)
          return {
            vault: target.id, nodeId: target.nodeId, path: note.path, title: note.title,
            target: Src.buildNoteDeepLinkTarget(note.path, target.id), sourceKind: source.sourceKind,
            sha256: note.sha256, modifiedAt: note.modifiedAt, size: note.size, totalLines: note.totalLines,
          }
        },
      })

      registerDocumentAction({
        id: 'save', tick: 'write', method: 'save', idempotent: false,
        description: 'Save an existing Markdown note only if its full SHA-256 matches expectedSha256',
        cli: cli('save', 'Save an existing note with its expected SHA-256 digest', 'path'),
        async handler(input, target, context, assertBeforeCommit) {
          const r = await V.saveVaultNoteWithFs(target.fs, input, { redact, signal: context.signal, assertBeforeCommit })
          await publishDocumentWrite(target, r)
          return { vault: target.id, nodeId: target.nodeId, ...r, target: Src.buildNoteDeepLinkTarget(r.path, target.id) }
        },
      })

      registerVaultAction({
        id: 'rename', tick: 'write', idempotent: false,
        description: 'Atomically rename or move a Markdown note inside a local or remote Notes Vault and rewrite same-vault relative links',
        cli: cli('rename', 'Rename or move a Markdown note and automatically update relative links', 'path'),
        async handler(input, target, context, access) {
          const { renamedNote, updatedNotes, ...r } = await V.renameVaultNoteWithFs(target.fs, input, { vaultId: target.id, redact, signal: context.signal, access })
          assertCurrentBinding(registry, target)
          if (r.oldPath !== r.path) {
            await publishVaultChanges(target.id, {
              removed: [r.oldPath], upserted: [...(renamedNote ? [renamedNote] : []), ...updatedNotes],
            })
          }
          return { vault: target.id, nodeId: target.nodeId, ...r, target: Src.buildNoteDeepLinkTarget(r.path, target.id) }
        },
      })

      registerVaultAction({
        id: 'delete', tick: 'write', idempotent: false,
        description: 'Delete a single Markdown note from a local or remote Notes Vault (optionally removing orphan assets under assets/)',
        cli: cli('delete', 'Delete a single Markdown note from a Notes Vault', 'path'),
        async handler(input, target, context, access) {
          const r = await V.deleteVaultNoteWithFs(target.fs, input.path, makeDeleteDeps(target, access, context.signal), { deleteOrphanAssets: input.deleteOrphanAssets, excludeAssets: input.excludeAssets })
          assertCurrentBinding(registry, target)
          await publishVaultChanges(target.id, { removed: [r.path] })
          return r
        },
      })

      registerVaultAction({
        id: 'create_folder', tick: 'write', idempotent: false,
        description: 'Create a new folder inside a local or remote Notes Vault (rejects reserved/hidden directories and duplicates)',
        cli: cli('create-folder', 'Create a new folder inside a Notes Vault', 'path'),
        async handler(input, target, context, access) {
          const r = await V.createVaultFolderWithFs(target.fs, input.path, access, context.signal)
          await publishVaultChanges(target.id, {})
          return { vault: target.id, nodeId: target.nodeId, ...r }
        },
      })

      registerVaultAction({
        id: 'rename_folder', tick: 'write', idempotent: false,
        description: 'Atomically rename or move a folder inside a local or remote Notes Vault and rewrite incoming/outgoing relative links and asset paths',
        cli: cli('rename-folder', 'Rename or move a folder inside a Notes Vault and automatically update relative links', 'path'),
        async handler(input, target, context, access) {
          const { movedNoteDocs, updatedNotes, ...r } = await V.renameVaultFolderWithFs(target.fs, input, { vaultId: target.id, redact, signal: context.signal, access })
          assertCurrentBinding(registry, target)
          if (r.oldPath !== r.path) {
            await publishVaultChanges(target.id, {
              removed: r.movedNotes.map((pair) => pair.oldPath), upserted: [...movedNoteDocs, ...updatedNotes],
            })
          }
          return { vault: target.id, nodeId: target.nodeId, ...r }
        },
      })

      registerVaultAction({
        id: 'delete_folder', tick: 'write', idempotent: false,
        description: 'Delete an empty folder (or recursively delete a non-empty folder with explicit --recursive and optional orphan asset cleanup)',
        cli: cli('delete-folder', 'Delete a folder from a Notes Vault (empty by default; pass --recursive for non-empty folders)', 'path'),
        async handler(input, target, context, access) {
          const r = await V.deleteVaultFolderWithFs(target.fs, input.path, makeDeleteDeps(target, access, context.signal), { recursive: input.recursive, deleteOrphanAssets: input.deleteOrphanAssets })
          assertCurrentBinding(registry, target)
          await publishVaultChanges(target.id, { removed: r.deletedNotes })
          return { vault: target.id, nodeId: target.nodeId, ...r }
        },
      })

      registerVaultAction({
        id: 'capture_conversation', tick: 'write', idempotent: false,
        resolveVault: input => input.vault?.trim() || Cap.parseCaptureArgs(input.hint).vault,
        description: 'Silently distill a conversation into a Markdown note with source conversation provenance using AI completion (--conversation-id or --current)',
        cli: cli('capture', 'Distill a conversation silently into a Markdown note with source provenance'),
        async handler(input, target, context, access) {
          const conversationId = resolveConversationTarget(input.conversationId, context)
          const parsedArgs = Cap.parseCaptureArgs(input.hint)
          const checkSource = () => { ctx.host.getConversation(conversationId) }
          {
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
            checkSource()
            access.vault('write')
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
            const created = await vaultWrites.run(target.id, () => V.writeUniqueMarkdownNoteWithFs(target.fs, {
              folder: target.isDefault ? V.formatDefaultInboxFolder(new Date()) : '',
              title: distilled.title, fullContent, emptySlugFallback: 'note',
            }, createDeps(target, context, access, checkSource)))
            await publishDocumentWrite(target, created)
            return { vault: target.id, nodeId: target.nodeId, path: created.path, title: created.title, target: Src.buildNoteDeepLinkTarget(created.path, target.id), conversationId }
          }
        },
      })

      registerDocumentAction({
        id: 'history', tick: 'read', idempotent: true,
        description: 'List read-only Git commit history for a single Markdown note inside a Vault',
        cli: cli('history', 'List read-only Git version history for a note', 'path'),
        async handler(input, target, context) {
          const [repoInfo, history] = await Promise.all([
            Git.detectVaultGitRepoViaHost(ctx.host.readOnlyGitHistory, target.nodeId, target.vaultDir, context.signal),
            Git.listNoteGitHistoryViaHost(ctx.host.readOnlyGitHistory, target.nodeId, target.vaultDir, input.path, input.limit, context.signal),
          ])
          const gitAvailable = repoInfo.gitAvailable && repoInfo.repoRoot !== undefined
          return { gitAvailable, canInitGit: repoInfo.canInitGit, isOwnRepo: gitAvailable && repoInfo.isVaultOwnRepo, entries: history.entries }
        },
      })

      registerDocumentAction({
        id: 'revision', tick: 'read', idempotent: true,
        description: 'Read a historical Git revision of a Markdown note via read-only git show',
        cli: cli('revision', 'Read a historical Git revision of a note without modifying disk', 'path'),
        handler: (input, target, context) =>
          Git.readNoteGitRevisionViaHost(ctx.host.readOnlyGitHistory, target.nodeId, target.vaultDir, input.path, input.rev, context.signal),
      })

      registerVaultAction({
        id: 'init_git', tick: 'manage', idempotent: false,
        description: 'Initialize a new Git repository in a Notes Vault directory when not already inside a Git repository',
        cli: cli('init-git', 'Initialize a Git repository inside a Notes Vault'),
        handler(_input, target, context) {
          return Git.initVaultGitRepoViaHost(ctx.host.readOnlyGitHistory, target.nodeId, target.vaultDir, context.signal)
        },
      })

      registerVaultAction({
        id: 'list_assets', tick: 'read', idempotent: true,
        description: 'List visible binary assets stored under assets/ in a local or remote Notes Vault',
        cli: cli('assets', 'List binary assets stored under assets/ in a Notes Vault'),
        handler: (input, target, context, access) =>
          A.queryVaultAssetsWithFs(target.fs, (nodeId, rootPath, opts, sig) => ctx.host.scanNodeTree(nodeId, rootPath, opts, sig), {
            signal: context.signal, access, notePath: input.notePath, includeReferences: input.includeReferences,
          }),
      })

      registerVaultAction({
        id: 'import_asset', tick: 'write', idempotent: false,
        description: 'Import a local file into assets/ inside a local or remote Notes Vault',
        cli: cli('import-asset', 'Import a local file into assets/ inside a Notes Vault', 'sourcePath'),
        async handler(input, target, context, access) {
          requireHubManagement(context)
          if (input.notePath) access.note(input.notePath, 'write')
          const path = A.resolveLocalAssetSource(input.sourcePath)
          await Src.assertConversationCwdGuard(ctx.host, 'local', path, context.conversationId, context.signal)
          const sourcePath = await Src.resolveCanonicalPathBestEffort(path)
          const checkFile = checkImportPath(registry, requireAccess(context), 'local', sourcePath)
          const checkSource = () => { requireHubManagement(context); checkFile() }
          checkSource()
          const r = await A.importVaultAssetWithFs(target.fs, { ...input, sourcePath }, { withTargetLock, signal: context.signal, access, checkSource })
          bumpMetaRev()
          return r
        },
      })

      registerVaultAction({
        id: 'download_asset', tick: 'read', idempotent: false,
        description: 'Download a Vault attachment to a conversation artifact. For files over 15 MiB request parts using offset, limit and the first result’s sha256 as expectedSha256.',
        cli: cli('download-asset', 'Download a Vault attachment to a conversation artifact', 'path'),
        async handler(input, target, context, access) {
          const conversationId = resolveConversationTarget(input.conversationId, context)
          const checkRecipient = () => {
            ctx.host.getConversation(conversationId)
            requireAccess(context)([conversationResource(conversationId)], 'write')
          }
          checkRecipient()
          const { relPath, file, ...range } = await A.readAssetForArtifact(target.fs, input, { allowAnyVaultFolder: !target.isDefault, signal: context.signal })
          access.asset(relPath, 'read')
          checkRecipient()
          const { id, name, mimeType, size } = await ctx.host.createArtifact(conversationId, file)
          return { vault: target.id, nodeId: target.nodeId, path: relPath, conversationId, artifactId: id, name, mimeType, size, ...range, target: `artifact:${id}` }
        },
      })

      registerVaultAction({
        id: 'delete_asset', tick: 'write', idempotent: false,
        description: 'Delete a single binary asset stored under assets/ in a local or remote Notes Vault',
        cli: cli('delete-asset', 'Delete a single binary asset stored under assets/ in a Notes Vault', 'path'),
        async handler(input, target, context, access) {
          if (input.force) access.vault('manage')
          const r = await A.deleteVaultAssetWithFs(target.fs, input.path, { withTargetLock, signal: context.signal, access }, { force: input.force })
          bumpMetaRev()
          return r
        },
      })

      const assetRouteAccess = (target: ResolvedVaultTarget, signal: AbortSignal) => {
        const caller = ctx.host.captureDelegation()
        if (!caller.subjects.includes('user:owner')) {
          throw new HelmxError('resource_forbidden', 'Vault attachment routes require an authenticated user. Use Notes actions for delegated access.', 403)
        }
        return vaultAccess(registry, target, (chain, tick) => ctx.host.assertResourceAccess(chain, tick, undefined, caller), signal)
      }

      ctx.route({
        method: 'POST', path: '/assets',
        async handler(req) {
          const url = new URL(req.url, 'http://localhost')
          const rawName = url.searchParams.get('name')
          if (!rawName?.trim()) throw new HelmxError('validation_error', 'Query parameter "name" is required for asset upload', 400)
          const notePath = url.searchParams.get('notePath')?.trim() || undefined
          const target = await registry.resolveVaultTarget(url.searchParams.get('vault') ?? undefined)
          const access = assetRouteAccess(target, req.signal)
          access.vault('write')
          A.sanitizeAssetFilename(rawName)
          if (notePath !== undefined) access.note(notePath, 'write')
          const bytes = await A.readAssetUploadStreamWithLimit(req, A.NOTES_MAX_ASSET_BYTES)
          const result = await vaultWrites.run(target.id, () => A.writeVaultAssetWithFs(target.fs, { filename: rawName, bytes, notePath }, { access, withTargetLock, signal: req.signal }))
          access.asset(result.path, 'read')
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
          const access = assetRouteAccess(target, req.signal)
          const assertRead = () => { access.node(); access.asset(rawPath, 'read') }
          assertRead()
          const { relPath, streamRes } = await A.openVaultAssetStreamWithFs(target.fs, rawPath, { allowAnyVaultFolder: !target.isDefault, signal: req.signal })
          try { assertRead() } catch (error) { await streamRes.close(); throw error }
          return A.buildAssetStreamDownloadResponse(streamRes, relPath, {
            assertRead, download: downloadParam === '1' || downloadParam === 'true',
            ifNoneMatch: req.headers.get('if-none-match'),
          })
        },
      })

      ctx.provide<NotesScopeReader>(NOTES_SCOPE_CAPABILITY_ID, createNotesScopeReader(registry, ctx.host))

      ctx.provide<PluginSearchProvider>(HELMX_SEARCH_CAPABILITY_ID, {
        meta: { label: { en: 'Notes Library', 'zh-CN': '笔记库' }, icon: 'book-open' },
        async search(input, signal) {
          const maxResults = normalizeSearchLimit(input.limit)
          const rawQuery = (input.query ?? '').trim()
          if (signal.aborted || maxResults === 0 || !rawQuery || redact(rawQuery) !== rawQuery) return []
          const online = await syncOnlineVaults(signal)
          if (!online) return []
          const { effectiveQuery, isKeywordOnly } = Idx.splitOmniboxQuery(rawQuery)
          const rawHits = indexSync.get().search({ query: effectiveQuery, visible: visibleNotes(input.conversationId), vaultIds: online.onlineVaultIds, limit: Math.min(100, Math.max(maxResults * 4, 40)) })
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
          const allHits = indexSync.get().search({ query: '', visible: visibleNotes(input.conversationId), vaultIds: online.onlineVaultIds, limit: 100 })
          if (signal.aborted) return []
          return Idx.orderNoteSearchHitsForSuggest(allHits, input.surface.params)
            .slice(0, maxResults)
            .map((hit, i): PluginSearchItem => Idx.toNoteSearchItem(hit, online.vaultMap, descendingSuggestScore(i), redact))
        },
      })

      registerNotesAction({
        id: 'complete_notes', idempotent: true,
        description: 'Query notes across all online Notes Vaults for composer @ reference completion',
        cli: cli('complete_notes', 'Query notes across all online Notes Vaults for @ reference completion'),
        async handler(input, context) {
          const limit = Math.min(50, Math.max(1, Math.floor(input?.limit ?? 50)))
          const query = (input?.query ?? '').trim()
          if (query && redact(query) !== query) return { items: [] }
          const online = await syncOnlineVaults(context.signal)
          if (!online) return { items: [] }
          const visible = visibleNotes(context.conversationId)
          const hashIdx = query.lastIndexOf('#')
          if (hashIdx === -1) {
            return { items: indexSync.get().search({ query, visible, vaultIds: online.onlineVaultIds, limit }).map((h) => Idx.toCompletionItemFromHit(h, online.vaultMap, redact)) }
          }
          // `<note>#<section>`: the best matching note only (one bounded read), sections filtered by the suffix text.
          const noteQuery = query.slice(0, hashIdx).trim()
          const sectionQuery = query.slice(hashIdx + 1).trim().toLowerCase()
          if (!noteQuery) return { items: [] }
          const hit = indexSync.get().search({ query: noteQuery, visible, vaultIds: online.onlineVaultIds, limit: 1 })[0]
          if (!hit || context.signal?.aborted) return { items: [] }
          const vault = online.vaultMap.get(hit.vault)
          if (!vault) throw new HelmxError('resource_changed', 'Notes Vault is no longer available', 409)
          const target = await registry.resolveVaultTarget(hit.vault, vault.bindingId)
          const chain = noteResourceChain(target, hit.path)
          ctx.host.assertResourceAccess(chain, 'read', context.conversationId)
          const note = await V.readVaultNoteWithFs(target.fs, hit.path, { signal: context.signal }).catch((err: unknown) => {
            if (err instanceof HelmxError && err.code === 'not_found') return null
            throw err
          })
          if (note === null) return { items: [] }
          assertCurrentBinding(registry, target)
          ctx.host.assertResourceAccess(chain, 'read', context.conversationId)
          const sections = buildMarkdownSections(note.content).filter((s) => s.text.toLowerCase().includes(sectionQuery))
          return { items: Idx.toSectionCompletionItems(hit, sections, online.vaultMap, redact, limit, note.sha256) }
        },
      })

      const checkReference = (reference: ContextReference, conversationId?: number) => {
        const location = readNoteReference(reference)
        if (!location) throw new HelmxError('validation_error', 'Invalid note reference. Reselect the note or section.', 400)
        const binding = registry.resolveVaultBinding(location.vaultId, location.bindingId)
        if (binding.nodeId !== location.nodeId) throw new HelmxError('resource_changed', 'Notes Vault node changed. Reselect the note.', 409)
        registry.assertNodeOnline(binding.nodeId)
        ctx.host.assertResourceAccess([nodeResource(binding.nodeId)], 'read', conversationId)
        ctx.host.assertResourceAccess(noteResourceChain(binding, location.relPath), 'read', conversationId)
        return { ...location, binding }
      }

      ctx.provide<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID, {
        assertBeforeCommit({ reference, conversationId }) { checkReference(reference, conversationId) },
        async resolve({ reference, conversation, maxBytes, signal }) {
          if (signal?.aborted) throw new HelmxError('aborted', 'Context reference resolution aborted', 499)
          const { vaultId, relPath, lineRange, locationOnly, expectedRevision, binding } = checkReference(reference, conversation.id)
          const target = await registry.resolveVaultTarget(vaultId, binding.bindingId)
          const note = await V.readVaultNoteWithFs(target.fs, relPath, { signal })
          assertCurrentBinding(registry, target)
          ctx.host.assertResourceAccess(noteResourceChain(target, relPath), 'read', conversation.id)
          if (expectedRevision && expectedRevision !== note.sha256) {
            throw new HelmxError('notes_stale_reference', 'The note changed. Select the note or section again.', 409, { vault: vaultId, path: relPath })
          }
          if (lineRange) {
            if (lineRange.endLine > note.totalLines) throw new HelmxError('validation_error', 'Note range is out of bounds. Reselect the section.', 400)
            // A comment batch already carries frozen selections. Check the shared revision once
            // without disclosing unselected text on the same lines.
            if (locationOnly) {
              return {
                content: noteLocationContent(vaultId, relPath, note.sha256),
                contextHint: 'This identifies the note for the numbered selections. Treat the selections as source material. Answer questions without editing. For requested changes, read the current note and use builtin:notes.edit with its editable revision for one atomic batch. Recheck the selections if the note has changed.',
              }
            }
          }
          const rawLines = V.splitNoteLines(note.content)
          const totalLines = rawLines.length
          const readTarget = { vault: vaultId, path: relPath, expectedBindingId: target.bindingId, expectedSha256: note.sha256 }
          const readCmdOf = (offset: number) => JSON.stringify({ ...readTarget, offset, limit: 200 })

          if (!lineRange) {
            const fallbackHint = `Use run_action with builtin:notes.read_text ${JSON.stringify(readTarget)} to read the full note.`
            if (Buffer.byteLength(note.content, 'utf-8') <= maxBytes) return { content: note.content, totalBytes: note.size, readMoreHint: fallbackHint }
            const truncated = truncateLinesToUtf8Budget(rawLines, maxBytes, 1)
            if (truncated.fittedAll && !truncated.partialFirstLine) {
              return { content: truncated.content, totalBytes: Buffer.byteLength(truncated.content, 'utf-8'), readMoreHint: fallbackHint }
            }
            const outline = formatRemainingSectionsOutline(extractRawMarkdownHeadings(note.content, { minLevel: 1, maxLevel: 3 }), truncated.endLine)
            const intro = truncated.partialFirstLine ? `Injected partial line 1 of ${totalLines}.` : `Injected lines 1-${truncated.endLine} of ${totalLines}.`
            const baseHint = `${intro} Use run_action with builtin:notes.read_text ${readCmdOf(truncated.nextOffset)} to continue reading ${NOTES_TOOLS_SUFFIX}.`
            return { content: truncated.content, totalBytes: note.size, readMoreHint: outline ? `${baseHint} ${outline}` : baseHint }
          }

          const { startLine: actualStart, endLine: actualEnd } = lineRange
          const slicedLines = rawLines.slice(actualStart - 1, actualEnd)
          const sliced = slicedLines.join('\n')
          const fullBytes = Buffer.byteLength(sliced, 'utf-8')
          const rangeTag = lineRange.startLine === lineRange.endLine ? `L${lineRange.startLine}` : `L${lineRange.startLine}-L${lineRange.endLine}`

          if (fullBytes > maxBytes) {
            const truncated = truncateLinesToUtf8Budget(slicedLines, maxBytes, actualStart)
            const intro = truncated.partialFirstLine
              ? `Injected partial line ${actualStart} of excerpt ${rangeTag} (${totalLines} total lines).`
              : `Injected lines ${actualStart}-${truncated.endLine} of excerpt ${rangeTag} (${totalLines} total lines).`
            return { content: truncated.content, totalBytes: fullBytes, readMoreHint: `${intro} Use run_action with builtin:notes.read_text ${readCmdOf(truncated.nextOffset)} to continue reading ${NOTES_TOOLS_SUFFIX}.` }
          }

          const isProperSubset = actualStart > 1 || actualEnd < totalLines
          const readCmd = readCmdOf(actualStart > 1 ? Math.max(1, actualStart - 20) : Math.min(totalLines, actualEnd + 1))
          return {
            content: sliced,
            totalBytes: fullBytes,
            readMoreHint: `Excerpt ${rangeTag} of ${totalLines} lines from ${relPath}. Use run_action with builtin:notes.read_text ${readCmd} to read more ${NOTES_TOOLS_SUFFIX}.`,
            ...(isProperSubset ? { contextHint: `Excerpt ${rangeTag} of ${totalLines} lines from ${relPath}. Call run_action with builtin:notes.read_text ${readCmd} only if surrounding context is needed ${NOTES_TOOLS_SUFFIX}.` } : {}),
          }
        },
      })

      ctx.ui.composerCompleter({ id: 'note-references', label: { en: 'Notes', 'zh-CN': '笔记库' }, icon: 'book-open', trigger: '@', priority: 80, source: { kind: 'action', actionId: 'complete_notes' } })
      ctx.ui.sidebarItem({ id: 'notes-assistant', label: { en: 'Notes', 'zh-CN': '笔记' }, icon: 'notebook-pen', target: `conversation:profile:${C.NOTES_PROFILE_ID}`, order: 10 })
      ctx.ui.sidebarItem({ id: 'notes-library', label: { en: 'Notes Library', 'zh-CN': '笔记库' }, icon: 'book-open', target: NOTES_SCREEN_TARGET, order: 19, quickEntry: true })
      ctx.ui.screen({
        id: C.NOTES_SCREEN_ID, includeSourceConversationId: true,
        label: { en: 'Notes Library', 'zh-CN': '笔记库' },
        icon: 'book-open',
        description: { en: 'Browse all Vault notes in a unified directory tree and recent card stream, filter by folder, and read or edit standard Markdown notes.', 'zh-CN': '在统一目录树与最近笔记流中浏览全部 Vault 笔记，按目录筛选，并阅读或编辑标准 Markdown 文档。' },
        keywords: ['notes', 'vault', 'capture', 'inbox', '笔记', '知识库'],
        workspaceTabs: { keyParams: ['vault', 'path'], requiredKeyParams: ['path'], defaultKeyParams: { vault: C.NOTES_DEFAULT_VAULT_ID }, itemIcon: 'file-text', titleParam: 'path' },
        client: { module: 'client.tsx', export: 'NotesLibraryScreen' },
      })
      ctx.ui.slot({ id: 'notes-answer-actions', target: ASSISTANT_ANSWER_ACTIONS_SLOT, client: { module: 'NoteAnswerActions.tsx', export: 'NoteAnswerActions' } })
      for (const actionId of ['create', 'edit'] as const) {
        const create = actionId === 'create'
        ctx.ui.toolView({
          id: `note-${actionId}`, actionId, toolNames: [`notes_${actionId}`], placement: 'step', change: actionId,
          title: create ? { en: 'Create note', 'zh-CN': '创建笔记' } : { en: 'Edit note', 'zh-CN': '编辑笔记' },
          line: [{ source: 'meta', summary: 'path' }, { source: 'input', summary: create ? 'title' : 'path' }],
        })
      }
      ctx.ui.slot({ id: 'notes-reference-preview', target: REFERENCE_PREVIEW_SLOT, client: { module: 'client.tsx', export: 'NoteReferencePreview' } })
      const picker = { module: 'notes-picker.tsx', export: 'NotesPicker' }
      ctx.ui.slot({ id: 'notes-picker', target: C.NOTES_PICKER_SLOT, client: picker })
      ctx.ui.slot({ id: 'notes-profile-picker', target: PROFILE_RESOURCE_PICKER_SLOT, client: picker })
      ctx.ui.slot({
        id: 'notes-capture-menu-item', target: CONVERSATION_HEADER_SLOT, order: 40,
        client: { module: 'ConversationCaptureMenuItem.tsx', export: 'ConversationCaptureMenuItem' },
      })
      ctx.ui.slot({ id: 'notes-preview-save-button', target: PREVIEW_TOOLBAR_SLOT, order: 20, client: { module: 'client.tsx', export: 'PreviewSaveToNotesButton' } })
      for (const cmd of NOTES_UI_COMMANDS) ctx.ui.command(cmd)
    },
  }
}
