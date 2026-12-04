/**
 * `builtin:notes`: personal Notes & Quick Captures assistant, managed `notes`
 * profile and skill bootstrap, public Vault browser/editor actions (HTTP / CLI / Action / Web),
 * live `onTurnSettled` refresh signal, and `Mod+K` Omnibox note search.
 */
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import {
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
  rankSearchCandidates,
} from './search-utils.js'
import { getConversationOrUndefined } from './shared-helpers.js'
import {
  ADD_VAULT_INPUT_SCHEMA,
  COMPLETE_NOTES_INPUT_SCHEMA,
  COMPLETE_NOTES_OUTPUT_SCHEMA,
  CREATE_INPUT_SCHEMA,
  DELETE_INPUT_SCHEMA,
  DELETE_OUTPUT_SCHEMA,
  INDEX_INPUT_SCHEMA,
  INDEX_OUTPUT_SCHEMA,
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
  READ_INPUT_SCHEMA,
  READ_OUTPUT_SCHEMA,
  REMOVE_VAULT_INPUT_SCHEMA,
  REMOVE_VAULT_OUTPUT_SCHEMA,
  SAVE_INPUT_SCHEMA,
  SAVE_OUTPUT_SCHEMA,
  UPDATE_VAULT_INPUT_SCHEMA,
  VAULT_INFO_SCHEMA,
  VAULTS_INPUT_SCHEMA,
  VAULTS_OUTPUT_SCHEMA,
  type AddVaultInput,
  type CompleteNotesInput,
  type CreateNoteInput,
  type DeleteVaultNoteInput,
  type IndexNotesInput,
  type NoteDeleteResult,
  type NoteMetadataField,
  type NoteReadResult,
  type NoteSaveResult,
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
  type ReadNoteInput,
  type RemoveVaultInput,
  type RemoveVaultResult,
  type SaveNoteInput,
  type UpdateVaultInput,
} from './notes/contracts.js'
import {
  DEFAULT_NOTES_PROFILE_NAME,
  DEFAULT_NOTES_STARTERS,
  DEFAULT_NOTES_SYSTEM_MD,
} from './notes/defaults.js'
import {
  VaultScanCache,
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
  saveVaultNote,
  scanVaultNotes,
  type ScannedNoteRecord,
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
  CREATE_INPUT_SCHEMA,
  DEFAULT_NOTES_PROFILE_NAME,
  DEFAULT_NOTES_STARTERS,
  DEFAULT_NOTES_SYSTEM_MD,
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
  NOTES_SKILL_ID,
  NOTES_SOURCES_DOC,
  NOTES_VAULT_ID_RE,
  NOTES_VAULT_LABEL_MAX_LENGTH,
  NOTES_VAULT_SUBDIRS,
  buildAssetContentDisposition,
  buildAssetDownloadResponse,
  buildNoteDeepLinkTarget,
  buildRelativeAssetMarkdownLink,
  computeRelativeAssetPath,
  formatNoteReferenceId,
  isInlineSafeMime,
  normalizeAssetRelPath,
  normalizeVaultIdParam,
  parseNoteReferenceId,
  sanitizeAssetFilename,
  sniffAssetMime,
  type AddVaultInput,
  type CreateNoteInput,
  type DeleteVaultAssetInput,
  type DeleteVaultAssetResult,
  type ImportVaultAssetInput,
  type IndexNotesInput,
  type ListVaultAssetsInput,
  type NoteAssetSummary,
  type DeleteVaultNoteInput,
  type NoteDeleteResult,
  type NoteMetadataField,
  type NoteReadResult,
  type NoteSaveResult,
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
  type ReadNoteInput,
  type ReadVaultAssetResult,
  type RemoveVaultInput,
  type RemoveVaultResult,
  type SaveNoteInput,
  type SniffedAssetMime,
  type UpdateVaultInput,
  type WriteVaultAssetInput,
  type WriteVaultAssetResult,
}
export { parseNoteMarkdown, type ParsedNoteMarkdown } from './notes/frontmatter.js'
export { normalizeNoteFolderRelPath, normalizeNoteRelPath }

const execFileAsync = promisify(execFile)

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

interface MultiVaultNoteCandidate {
  vaultId: string
  vaultLabel: string
  isDefault: boolean
  note: ScannedNoteRecord
}

function buildSearchSubtitle(
  entry: MultiVaultNoteCandidate,
  redact: (text: string) => string,
): string | undefined {
  const parts: string[] = []
  if (!entry.isDefault) {
    parts.push(entry.vaultLabel)
  }
  parts.push(entry.note.path)
  if (entry.note.tags.length > 0) {
    parts.push(entry.note.tags.slice(0, 4).map((tag) => `#${tag}`).join(' '))
  }
  if (entry.note.excerpt !== '') {
    parts.push(entry.note.excerpt)
  }
  return compactOneLine(redact(parts.join(' · ')), 160)
}

export function createNotesPlugin(): PluginDefinition {
  const assets = resolvePluginClientAssets(NOTES_PLUGIN_ID, 'notes', 'notes_plugin_client_missing')
  return {
    id: NOTES_PLUGIN_ID,
    name: { en: 'Notes', 'zh-CN': '笔记与速记' },
    description: {
      en: 'Built-in personal Notes & Quick Captures assistant with a Markdown Vault library view and Mod+K global search.',
      'zh-CN': '内置个人笔记与速记助手，配套 Markdown 笔记库浏览编辑视图与 Mod+K 全局秒搜。',
    },
    icon: 'notebook-pen',
    version: '0.1.0',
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
      const scanCache = new VaultScanCache()

      const getMetaRev = (): number => {
        const rev = metaDoc.get()?.rev
        return typeof rev === 'number' && Number.isFinite(rev) ? rev : 0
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

      /**
       * Enforce `Profile.restrictToCwd === true` lexical containment inside the caller's
       * `(local, conversation.cwd)` BEFORE any filesystem IO on `add_vault` and `import_asset`.
       * Human Web/CLI calls (`conversationId === undefined`) and unrestricted profiles pass freely.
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

        // Symlink hardening: once lexically inside `normCwd`, also verify canonical realpath containment.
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

      const scanAllAvailableVaultNotes = async (options: {
        includeBody: boolean
        signal?: AbortSignal
      }): Promise<MultiVaultNoteCandidate[]> => {
        if (options.signal?.aborted) return []
        const vaults = await listAllVaults()
        if (options.signal?.aborted) return []

        const metaRev = getMetaRev()
        const candidates: MultiVaultNoteCandidate[] = []
        for (const vault of vaults) {
          if (options.signal?.aborted) return []
          if (!vault.exists || vault.path === '') continue
          const scanned = await scanCache.getOrScan(vault.path, {
            metaRev,
            includeBody: options.includeBody,
            signal: options.signal,
          })
          if (options.signal?.aborted) return []
          for (const note of scanned.allNotes) {
            candidates.push({
              vaultId: vault.id,
              vaultLabel: vault.label,
              isDefault: vault.isDefault,
              note,
            })
          }
        }
        return candidates
      }

      ctx.service({
        id: 'notes-bootstrap',
        async start() {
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
            return
          }

          if (existing.managedByPlugin === NOTES_PLUGIN_ID) {
            // Preserve all user edits to model / cwd / starters / SYSTEM.md.
            // Only ensure default subdirs when the profile still points at the default Vault directory.
            const effectiveCwd = existing.cwd?.trim()
            if (
              effectiveCwd === undefined ||
              effectiveCwd === '' ||
              path.resolve(effectiveCwd) === path.resolve(defaultVaultDir)
            ) {
              await ensureVaultSubdirs(defaultVaultDir)
            }
            return
          }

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
        },
        stop() {
          scanCache.clear()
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

      ctx.action<ReadNoteInput, NoteReadResult>({
        id: 'read',
        description: 'Read and parse a single Markdown note from a local Notes Vault',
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
        async handler(input) {
          const target = await resolveVaultTarget(input.vault)
          return readVaultNote(target.vaultDir, input.path)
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
          bumpMetaRev()
          return result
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
          bumpMetaRev()
          return result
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

      const matchesSurfaceScope = (
        entry: MultiVaultNoteCandidate,
        params: Record<string, string> | undefined,
      ): boolean => {
        const activeVault = params?.vault?.trim() ?? ''
        const activeFolder = normalizeFolderScope(params?.folder)
        const activeTag = params?.tag?.trim() ?? ''
        if (activeVault === '' && activeFolder === '' && activeTag === '') return false
        const expectedVault = activeVault !== '' ? activeVault : NOTES_DEFAULT_VAULT_ID
        if (entry.vaultId !== expectedVault) return false
        if (
          activeFolder !== '' &&
          entry.note.folder !== activeFolder &&
          !entry.note.folder.startsWith(`${activeFolder}/`)
        ) {
          return false
        }
        if (activeTag !== '' && !entry.note.tags.includes(activeTag)) {
          return false
        }
        return true
      }

      const toNoteSearchItem = (
        entry: MultiVaultNoteCandidate,
        score: number,
      ): PluginSearchItem => {
        const { vaultId, isDefault, note } = entry
        const title = compactOneLine(ctx.host.redact(note.title)) ?? ctx.host.redact(note.path)
        const subtitle = buildSearchSubtitle(entry, (t) => ctx.host.redact(t))
        return {
          id: isDefault ? `note:${note.path}` : `note:${vaultId}:${note.path}`,
          kind: 'resource',
          title,
          ...(subtitle !== undefined ? { subtitle } : {}),
          breadcrumb: [{ en: 'Notes Library', 'zh-CN': '笔记库' }],
          icon: 'file-text',
          badge: { en: 'Note', 'zh-CN': '笔记' },
          target: buildNoteDeepLinkTarget(note.path, vaultId),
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
          const candidates = await scanAllAvailableVaultNotes({ includeBody: true, signal })
          if (signal.aborted) return []

          return rankSearchCandidates<MultiVaultNoteCandidate, PluginSearchItem>({
            query: input.query,
            limit: input.limit,
            signal,
            items: candidates,
            fields: (entry) => ({
              primary: [compactOneLine(ctx.host.redact(entry.note.title)), entry.note.path],
              secondary: [
                ...(!entry.isDefault ? [ctx.host.redact(entry.vaultLabel), entry.vaultId] : []),
                ...entry.note.tags.map((tag) => ctx.host.redact(tag)),
                entry.note.folder,
                entry.note.searchBody !== undefined
                  ? ctx.host.redact(entry.note.searchBody)
                  : ctx.host.redact(entry.note.excerpt),
              ],
              keywords: [
                'note',
                'notes',
                'vault',
                'markdown',
                'capture',
                'inbox',
                '笔记',
                '速记',
                '笔记库',
              ],
            }),
            tieBreaker: (entry) =>
              `${String(Number.MAX_SAFE_INTEGER - entry.note.modifiedAt).padStart(16, '0')}:${formatNoteReferenceId(entry.vaultId, entry.note.path)}`,
            scoreBoost: (entry) => (matchesSurfaceScope(entry, input.surface?.params) ? 6 : 0),
            toResult: toNoteSearchItem,
          })
        },
        async suggest(input, signal) {
          if (signal.aborted) return []
          const maxResults = normalizeSearchLimit(input.limit)
          if (maxResults === 0) return []
          const candidates = await scanAllAvailableVaultNotes({ includeBody: false, signal })
          if (signal.aborted) return []

          const scopePriority = (entry: MultiVaultNoteCandidate): number =>
            matchesSurfaceScope(entry, input.surface.params) ? 0 : 1
          const ordered = [...candidates].sort(
            (a, b) =>
              scopePriority(a) - scopePriority(b) ||
              b.note.modifiedAt - a.note.modifiedAt ||
              formatNoteReferenceId(a.vaultId, a.note.path).localeCompare(
                formatNoteReferenceId(b.vaultId, b.note.path),
              ),
          )
          const results: PluginSearchItem[] = []
          for (let i = 0; i < ordered.length && results.length < maxResults; i += 1) {
            if (signal.aborted) return []
            results.push(toNoteSearchItem(ordered[i]!, descendingSuggestScore(results.length)))
          }
          return results
        },
      })

      const toCompletionItem = (entry: MultiVaultNoteCandidate): ComposerCompletionItem => {
        const { vaultId, vaultLabel, isDefault, note } = entry
        const id = formatNoteReferenceId(vaultId, note.path)
        const label =
          compactOneLine(ctx.host.redact(note.title), 256) ??
          compactOneLine(ctx.host.redact(note.path), 256) ??
          note.path
        const hint =
          compactOneLine(
            ctx.host.redact(isDefault ? note.path : `${vaultLabel} · ${note.path}`),
            512,
          ) ?? note.path
        const target = buildNoteDeepLinkTarget(note.path, vaultId)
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
          const candidates = await scanAllAvailableVaultNotes({
            includeBody: false,
            signal: context.signal,
          })
          if (context.signal?.aborted) return { items: [] }

          if (query === '') {
            const ordered = [...candidates].sort(
              (a, b) =>
                b.note.modifiedAt - a.note.modifiedAt ||
                formatNoteReferenceId(a.vaultId, a.note.path).localeCompare(
                  formatNoteReferenceId(b.vaultId, b.note.path),
                ),
            )
            return { items: ordered.slice(0, limit).map(toCompletionItem) }
          }

          const items = rankSearchCandidates<MultiVaultNoteCandidate, ComposerCompletionItem>({
            query,
            limit,
            signal: context.signal,
            items: candidates,
            fields: (entry) => ({
              primary: [compactOneLine(ctx.host.redact(entry.note.title)), entry.note.path],
              secondary: [
                ...(!entry.isDefault ? [ctx.host.redact(entry.vaultLabel), entry.vaultId] : []),
                ...entry.note.tags.map((tag) => ctx.host.redact(tag)),
                entry.note.folder,
              ],
            }),
            tieBreaker: (entry) =>
              `${String(Number.MAX_SAFE_INTEGER - entry.note.modifiedAt).padStart(16, '0')}:${formatNoteReferenceId(entry.vaultId, entry.note.path)}`,
            toResult: (entry) => toCompletionItem(entry),
          })
          return { items }
        },
      })

      ctx.provide<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID, {
        async resolve({ reference, signal }) {
          if (signal?.aborted) {
            throw new HelmxError('aborted', 'Context reference resolution aborted', 499)
          }
          const { vaultId, relPath } = parseNoteReferenceId(reference.id)
          const target = await resolveVaultTarget(vaultId)
          const note = await readVaultNote(target.vaultDir, relPath)
          return {
            content: note.content,
            totalBytes: note.size,
            readMoreHint: `Use run_action with builtin:notes.read ${JSON.stringify({ vault: vaultId, path: relPath })} to read the full note.`,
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
        client: { module: 'screen.tsx', export: 'NotesLibraryScreen' },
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
