import { HelmxError, pathRulesForShape, splitSearchTerms, type HelmxHostApi, type ScopedNodeFs } from '@helmx/protocol'
import { hasControlChar } from '../shared-helpers.js'
import { NOTES_IGNORED_DIR_NAMES, NOTES_MAX_SCAN_FILES, NOTES_VAULT_ID_RE } from './contracts.js'
import { grepNoteContent } from './grep.js'
import { deriveFilenameTitle } from './note-markdown.js'
import type { NotesScope, NotesScopeReader } from './scope-contract.js'
import { makeNotesIndexReadNoteHook, type NotesIndexSync } from './search-index.js'
import { resolveVaultPathShape } from './sources.js'
import { normalizeNoteFolderRelPath, normalizeNoteRelPath, readVaultNoteWithFs, scanVaultTreeEntriesWithFs } from './vault.js'
import type { VaultRegistry } from './vault-registry.js'

const SEARCH_LIMIT = 100
const NO_MATCHES = '未找到匹配的笔记。'

function visible(path: string, kind: 'folder' | 'note'): boolean {
  if (typeof path !== 'string') return false
  try {
    const normalized = kind === 'folder' ? normalizeNoteFolderRelPath(path) : normalizeNoteRelPath(path)
    if (normalized !== path || hasControlChar(path) || /[:*?]/.test(path)) return false
    return !path.toLowerCase().split('/').some(part => part.trim() !== part || part === 'assets' || NOTES_IGNORED_DIR_NAMES.has(part))
  } catch { return false }
}

function outsideScope(): never {
  throw new HelmxError('notes_path_escape', '请选择笔记范围内可见的 Markdown 文件或目录，不能使用符号链接', 403)
}

// stat() follows in-vault symlinks. Inspect the directory entries before opening any user-selected file.
async function checkNotePath(fs: ScopedNodeFs, path: string, signal?: AbortSignal) {
  let parent = ''
  for (const name of path.split('/')) {
    const entry = (await fs.listDir(parent, signal)).find(item => item.name === name)
    if (!entry) throw new HelmxError('not_found', '范围内未找到指定笔记', 404)
    if (entry.kind !== (entry.relPath === path ? 'file' : 'directory')) outsideScope()
    parent = entry.relPath
  }
}

export function createNotesScopeReader(
  registry: Pick<VaultRegistry, 'resolveVaultTarget'>,
  indexSync: Pick<NotesIndexSync, 'run'>,
  host: Pick<HelmxHostApi, 'scopedFs' | 'redact'>,
): NotesScopeReader {
  async function resolve({ vault, folder, nodeId, vaultPath }: NotesScope, signal?: AbortSignal): Promise<ScopedNodeFs> {
    signal?.throwIfAborted()
    if (typeof vault !== 'string' || !NOTES_VAULT_ID_RE.test(vault) || !visible(folder, 'folder')) {
      throw new HelmxError('validation_error', '笔记库 ID 或库内目录无效', 400)
    }
    const target = await registry.resolveVaultTarget(vault)
    if (target.nodeId !== nodeId || target.vaultDir !== vaultPath || await target.fs.canonicalRoot(signal) !== vaultPath) {
      throw new HelmxError('vault_changed', '笔记库的节点或根目录已更改，请重新选择笔记范围', 409)
    }
    const rules = pathRulesForShape(resolveVaultPathShape(nodeId, vaultPath))
    const rootPath = rules.join(vaultPath, folder)
    const fs = folder ? host.scopedFs({ nodeId, rootPath }) : target.fs
    if (folder && await fs.canonicalRoot(signal) !== rootPath) outsideScope()
    // ScopedNodeFs follows links inside its root. Check the actual read snapshot as well as the scope root.
    return {
      ...fs,
      async readText(path, options) {
        const read = await fs.readText(path, options)
        if (read.canonicalPath !== rules.join(rootPath, path)) outsideScope()
        return read
      },
    }
  }

  async function scan(fs: ScopedNodeFs, prefix: string, signal?: AbortSignal) {
    const tree = await scanVaultTreeEntriesWithFs(fs, { signal })
    signal?.throwIfAborted()
    const notes = tree.entries.map(e => ({ path: prefix + e.relPath, modifiedAt: e.mtimeMs, size: e.size }))
      .filter(note => visible(note.path, 'note'))
    const lines: string[] = []
    if (!tree.complete) {
      // The Notes scanner also reports a vanished root as an incomplete snapshot.
      await fs.canonicalRoot(signal)
      lines.push(`扫描不完整，文件数和目录数各限 ${NOTES_MAX_SCAN_FILES}，请缩小范围。`)
    }
    return { notes, dirs: tree.dirs, lines }
  }

  async function search(scope: NotesScope, prefix: string, query: string, signal?: AbortSignal) {
    const { vault, folder } = scope
    const needles = splitSearchTerms(query).map(term => term.toLowerCase())
    if (!needles.length || query.includes('\0')) throw new HelmxError('validation_error', 'query 需要包含搜索词', 400)
    return indexSync.run(async index => {
      // Resolve inside the queue so an earlier unmount cannot leave this operation using a detached source.
      const fs = await resolve(scope, signal)
      if (host.redact(query) !== query) return NO_MATCHES
      const { notes, lines } = await scan(fs, prefix, signal)
      const paths = new Set<string>()
      const safeSnippets = new Map<string, string>()
      const read = makeNotesIndexReadNoteHook(fs, signal)
      // The shared index is keyed by vault ID. Even unchanged metadata can belong to a previous binding.
      await index.syncVault(vault, {
        signal, complete: false, verifyContent: true,
        async readNote(path) {
          const note = await read(path.slice(prefix.length))
          if (!note || host.redact(path) !== path) return null
          // Markdown cleanup and clipping can split credentials before the usual output redaction.
          const safe = host.redact(note.content)
          if (safe !== note.content) {
            const body = safe.toLowerCase()
            if (!needles.every(term => path.toLowerCase().includes(term) || body.includes(term))) return note
            const { matches } = grepNoteContent(path, safe, { needles, ignoreCase: true, contextLines: 0, maxMatches: 1 }, text => text)
            safeSnippets.set(path, matches[0]?.text ?? '')
          }
          paths.add(path)
          return note
        },
      }, notes)
      const hits: string[] = []
      for (let offset = 0; offset < NOTES_MAX_SCAN_FILES && paths.size; offset += SEARCH_LIMIT) {
        const page = index.searchPage({ vault, folder, query, limit: SEARCH_LIMIT, offset })
        for (const hit of page.hits) {
          // SQLite LIKE folds ASCII case and the index may retain files omitted by an incomplete scan.
          if (!paths.delete(hit.path)) continue
          if (hits.length === SEARCH_LIMIT) {
            lines.push(`搜索结果已截断，仅显示前 ${SEARCH_LIMIT} 条，请缩小搜索范围。`)
            return [...lines, ...hits].join('\n')
          }
          hits.push(`${hit.path}\t${hit.title}\t${safeSnippets.get(hit.path) ?? hit.snippet}`)
        }
        if (!page.hasMore) break
        if (offset + SEARCH_LIMIT >= NOTES_MAX_SCAN_FILES && paths.size) {
          lines.push(`候选结果已截断，最多检查 ${NOTES_MAX_SCAN_FILES} 条，请缩小搜索范围。`)
        }
      }
      return [...lines, ...hits].join('\n') || NO_MATCHES
    })
  }

  return {
    async check(scope, signal) { await resolve(scope, signal) },
    async read({ ...scope }, { query, path, signal }) {
      signal?.throwIfAborted()
      const prefix = scope.folder ? `${scope.folder}/` : ''
      if (query !== undefined) {
        if (path !== undefined) throw new HelmxError('validation_error', 'query 与 path 不能同时使用', 400)
        if (typeof query !== 'string' || query.trim().length > 1000) throw new HelmxError('validation_error', 'query 必须是最多 1000 字的字符串', 400)
        return host.redact(await search(scope, prefix, query, signal))
      }
      const fs = await resolve(scope, signal)
      if (path !== undefined) {
        if (!visible(path, 'note') || !path.startsWith(prefix)) outsideScope()
        const relative = path.slice(prefix.length)
        await checkNotePath(fs, relative, signal)
        const note = await readVaultNoteWithFs(fs, relative, { signal })
        return host.redact(note.content)
      }
      const { notes, dirs, lines } = await scan(fs, prefix, signal)
      lines.push(`目录\t${prefix || '/'}`)
      for (const dir of dirs.sort()) if (visible(prefix + dir, 'folder')) lines.push(`目录\t${prefix}${dir}/`)
      for (const note of notes.sort((a, b) => a.path.localeCompare(b.path))) {
        lines.push(`笔记\t${note.path}\t${deriveFilenameTitle(note.path)}`)
      }
      return host.redact(lines.join('\n'))
    },
  }
}
