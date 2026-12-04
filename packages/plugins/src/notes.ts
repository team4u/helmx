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
  HELMX_SEARCH_CAPABILITY_ID,
  HelmxError,
  type HelmxHostProfilesPort,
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
  CREATE_INPUT_SCHEMA,
  DELETE_INPUT_SCHEMA,
  DELETE_OUTPUT_SCHEMA,
  INDEX_INPUT_SCHEMA,
  INDEX_OUTPUT_SCHEMA,
  NOTES_MAX_FILE_BYTES,
  NOTES_MAX_SCAN_FILES,
  NOTES_META_DOC,
  NOTES_PLUGIN_ID,
  NOTES_PROFILE_ID,
  NOTES_SCREEN_ID,
  NOTES_SKILL_ID,
  NOTES_VAULT_SUBDIRS,
  READ_INPUT_SCHEMA,
  READ_OUTPUT_SCHEMA,
  SAVE_INPUT_SCHEMA,
  SAVE_OUTPUT_SCHEMA,
  type CreateNoteInput,
  type DeleteVaultNoteInput,
  type NoteDeleteResult,
  type NoteMetadataField,
  type NoteReadResult,
  type NoteSaveResult,
  type NotesIndexResult,
  type NotesMetaDoc,
  type NotesPluginConfig,
  type NoteSummary,
  type NoteTagCount,
  type NoteTreeNode,
} from './notes/contracts.js'
import {
  DEFAULT_NOTES_PROFILE_NAME,
  DEFAULT_NOTES_STARTERS,
  DEFAULT_NOTES_SYSTEM_MD,
} from './notes/defaults.js'
import {
  createVaultNote,
  deleteVaultNote,
  normalizeNoteFolderRelPath,
  normalizeNoteRelPath,
  readVaultNote,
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
  CREATE_INPUT_SCHEMA,
  DEFAULT_NOTES_PROFILE_NAME,
  DEFAULT_NOTES_STARTERS,
  DEFAULT_NOTES_SYSTEM_MD,
  NOTES_ASSET_DIR,
  NOTES_MAX_ASSET_BYTES,
  NOTES_MAX_FILE_BYTES,
  NOTES_MAX_SCAN_ASSETS,
  NOTES_MAX_SCAN_FILES,
  NOTES_META_DOC,
  NOTES_PLUGIN_ID,
  NOTES_PROFILE_ID,
  NOTES_SCREEN_ID,
  NOTES_SKILL_ID,
  NOTES_VAULT_SUBDIRS,
  buildAssetContentDisposition,
  buildAssetDownloadResponse,
  buildRelativeAssetMarkdownLink,
  computeRelativeAssetPath,
  isInlineSafeMime,
  normalizeAssetRelPath,
  sanitizeAssetFilename,
  sniffAssetMime,
  type CreateNoteInput,
  type DeleteVaultAssetInput,
  type DeleteVaultAssetResult,
  type ImportVaultAssetInput,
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
  type NoteSummary,
  type NoteTagCount,
  type NoteTreeNode,
  type ReadVaultAssetResult,
  type SniffedAssetMime,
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

function buildSearchSubtitle(
  note: ScannedNoteRecord,
  redact: (text: string) => string,
): string | undefined {
  const parts: string[] = [note.path]
  if (note.tags.length > 0) {
    parts.push(note.tags.slice(0, 4).map((tag) => `#${tag}`).join(' '))
  }
  if (note.excerpt !== '') {
    parts.push(note.excerpt)
  }
  return compactOneLine(redact(parts.join(' · ')), 160)
}

function buildNoteDeepLinkTarget(note: Pick<NoteSummary, 'path'>): string {
  return `screen:${NOTES_PLUGIN_ID}/${NOTES_SCREEN_ID}?path=${encodeURIComponent(note.path)}`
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

      const bumpMetaRev = (): void => {
        metaDoc.update((prev) => ({
          rev: (typeof prev?.rev === 'number' && Number.isFinite(prev.rev) ? prev.rev : 0) + 1,
        }))
      }

      const getConfiguredVaultDir = (): string | undefined => {
        const raw = (ctx.getConfig() as NotesPluginConfig).vaultDir
        return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : undefined
      }

      const resolveEffectiveVaultDir = async (): Promise<string> => {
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
          // Stateless vault access; no background timers to tear down.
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

      ctx.action<Record<string, never>, NotesIndexResult>({
        id: 'index',
        description: 'Scan the local Notes Vault and return all visible notes, directory tree, and tag counts',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: true,
        inputSchema: INDEX_INPUT_SCHEMA,
        outputSchema: INDEX_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'index'],
          description: 'Scan the local Notes Vault (all visible notes, directory tree, and tag counts)',
        },
        async handler(_input, context) {
          const vaultDir = await resolveEffectiveVaultDir()
          const scanned = await scanVaultNotes(vaultDir, { signal: context.signal })
          return {
            vaultDir: scanned.vaultDir,
            notes: scanned.notes,
            tree: scanned.tree,
            tags: scanned.tags,
          }
        },
      })

      ctx.action<{ path: string }, NoteReadResult>({
        id: 'read',
        description: 'Read and parse a single Markdown note from the local Notes Vault',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: true,
        inputSchema: READ_INPUT_SCHEMA,
        outputSchema: READ_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'read'],
          description: 'Read and parse a single Markdown note from the local Notes Vault',
          positional: [{ field: 'path', required: true }],
        },
        async handler(input) {
          const vaultDir = await resolveEffectiveVaultDir()
          return readVaultNote(vaultDir, input.path)
        },
      })

      ctx.action<CreateNoteInput, NoteReadResult>({
        id: 'create',
        description: 'Create a new Markdown note inside the local Notes Vault without overwriting existing files',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: false,
        inputSchema: CREATE_INPUT_SCHEMA,
        outputSchema: READ_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'create'],
          description: 'Create a new Markdown note inside the local Notes Vault',
        },
        async handler(input) {
          const vaultDir = await resolveEffectiveVaultDir()
          const result = await createVaultNote(vaultDir, input, {
            withFileLock: (p, fn) => ctx.host.withFileLock(p, fn),
            atomicWriteFile: (p, c) => ctx.host.atomicWriteFile(p, c),
            redact: (t) => ctx.host.redact(t),
          })
          bumpMetaRev()
          return result
        },
      })

      ctx.action<{ path: string; content: string; expectedSha256?: string }, NoteSaveResult>({
        id: 'save',
        description: 'Atomically save a Markdown note inside the local Notes Vault with optional CAS digest check',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: false,
        inputSchema: SAVE_INPUT_SCHEMA,
        outputSchema: SAVE_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'save'],
          description: 'Atomically save a Markdown note inside the local Notes Vault with optional CAS digest check',
          positional: [{ field: 'path', required: true }],
        },
        async handler(input) {
          const vaultDir = await resolveEffectiveVaultDir()
          const result = await saveVaultNote(vaultDir, input, {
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
        description: 'Delete a single Markdown note from the local Notes Vault (optionally removing orphan assets)',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: false,
        inputSchema: DELETE_INPUT_SCHEMA,
        outputSchema: DELETE_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'delete'],
          description: 'Delete a single Markdown note from the local Notes Vault',
          positional: [{ field: 'path', required: true }],
        },
        async handler(input) {
          const vaultDir = await resolveEffectiveVaultDir()
          const result = await deleteVaultNote(
            vaultDir,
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
        description: 'List visible binary assets stored under assets/ in the local Notes Vault',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: true,
        inputSchema: LIST_ASSETS_INPUT_SCHEMA,
        outputSchema: LIST_ASSETS_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'assets'],
          description: 'List binary assets stored under assets/ in the local Notes Vault',
        },
        async handler(input, context) {
          const vaultDir = await resolveEffectiveVaultDir()
          return queryVaultAssets(vaultDir, {
            signal: context.signal,
            notePath: input.notePath,
            includeReferences: input.includeReferences,
          })
        },
      })

      ctx.action<ImportVaultAssetInput, WriteVaultAssetResult>({
        id: 'import_asset',
        description: 'Import a local file into assets/ inside the local Notes Vault',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: false,
        inputSchema: IMPORT_ASSET_INPUT_SCHEMA,
        outputSchema: IMPORT_ASSET_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'import-asset'],
          description: 'Import a local file into assets/ inside the local Notes Vault',
          positional: [{ field: 'sourcePath', required: true }],
        },
        async handler(input) {
          const vaultDir = await resolveEffectiveVaultDir()
          const result = await importVaultAsset(vaultDir, input, {
            withFileLock: (p, fn) => ctx.host.withFileLock(p, fn),
          })
          bumpMetaRev()
          return result
        },
      })

      ctx.action<DeleteVaultAssetInput, DeleteVaultAssetResult>({
        id: 'delete_asset',
        description: 'Delete a single binary asset stored under assets/ in the local Notes Vault',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: false,
        inputSchema: DELETE_ASSET_INPUT_SCHEMA,
        outputSchema: DELETE_ASSET_OUTPUT_SCHEMA,
        cli: {
          command: ['notes', 'delete-asset'],
          description: 'Delete a single binary asset stored under assets/ in the local Notes Vault',
          positional: [{ field: 'path', required: true }],
        },
        async handler(input) {
          const vaultDir = await resolveEffectiveVaultDir()
          const result = await deleteVaultAsset(
            vaultDir,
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

          // Fail fast on remote-node profiles or invalid parameters before reading the stream.
          const vaultDir = await resolveEffectiveVaultDir()
          sanitizeAssetFilename(rawName)
          if (notePath !== undefined) {
            normalizeNoteRelPath(notePath)
          }

          const bytes = await readAssetUploadStreamWithLimit(req, NOTES_MAX_ASSET_BYTES)
          const result = await writeVaultAsset(
            vaultDir,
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
          const vaultDir = await resolveEffectiveVaultDir()
          const asset = await readVaultAsset(vaultDir, rawPath)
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
        note: ScannedNoteRecord,
        params: Record<string, string> | undefined,
      ): boolean => {
        const activeFolder = normalizeFolderScope(params?.folder)
        const activeTag = params?.tag?.trim() ?? ''
        if (activeFolder === '' && activeTag === '') return false
        if (
          activeFolder !== '' &&
          note.folder !== activeFolder &&
          !note.folder.startsWith(`${activeFolder}/`)
        ) {
          return false
        }
        if (activeTag !== '' && !note.tags.includes(activeTag)) {
          return false
        }
        return true
      }

      const toNoteSearchItem = (note: ScannedNoteRecord, score: number): PluginSearchItem => {
        const title = compactOneLine(ctx.host.redact(note.title)) ?? ctx.host.redact(note.path)
        const subtitle = buildSearchSubtitle(note, (t) => ctx.host.redact(t))
        return {
          id: `note:${note.path}`,
          kind: 'resource',
          title,
          ...(subtitle !== undefined ? { subtitle } : {}),
          breadcrumb: [{ en: 'Notes Library', 'zh-CN': '笔记库' }],
          icon: 'file-text',
          badge: { en: 'Note', 'zh-CN': '笔记' },
          target: buildNoteDeepLinkTarget(note),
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
          const vaultDir = await resolveEffectiveVaultDir()
          if (signal.aborted) return []
          const scanned = await scanVaultNotes(vaultDir, { signal, includeBody: true })
          if (signal.aborted) return []

          return rankSearchCandidates<ScannedNoteRecord, PluginSearchItem>({
            query: input.query,
            limit: input.limit,
            signal,
            items: scanned.allNotes,
            fields: (note) => ({
              primary: [compactOneLine(ctx.host.redact(note.title)), note.path],
              secondary: [
                ...note.tags.map((tag) => ctx.host.redact(tag)),
                note.folder,
                note.searchBody !== undefined ? ctx.host.redact(note.searchBody) : ctx.host.redact(note.excerpt),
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
            tieBreaker: (note) => `${String(Number.MAX_SAFE_INTEGER - note.modifiedAt).padStart(16, '0')}:${note.path}`,
            scoreBoost: (note) => (matchesSurfaceScope(note, input.surface?.params) ? 6 : 0),
            toResult: toNoteSearchItem,
          })
        },
        async suggest(input, signal) {
          if (signal.aborted) return []
          const maxResults = normalizeSearchLimit(input.limit)
          if (maxResults === 0) return []
          const vaultDir = await resolveEffectiveVaultDir()
          if (signal.aborted) return []
          const scanned = await scanVaultNotes(vaultDir, { signal, includeBody: false })
          if (signal.aborted) return []

          const scopePriority = (note: ScannedNoteRecord): number =>
            matchesSurfaceScope(note, input.surface.params) ? 0 : 1
          const ordered = [...scanned.allNotes].sort(
            (a, b) =>
              scopePriority(a) - scopePriority(b) ||
              b.modifiedAt - a.modifiedAt ||
              a.path.localeCompare(b.path),
          )
          const results: PluginSearchItem[] = []
          for (let i = 0; i < ordered.length && results.length < maxResults; i += 1) {
            if (signal.aborted) return []
            results.push(toNoteSearchItem(ordered[i]!, descendingSuggestScore(results.length)))
          }
          return results
        },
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
