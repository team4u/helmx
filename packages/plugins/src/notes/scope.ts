import { HelmxError, pathRulesForShape, splitSearchTerms, type HelmxHostApi, type ScopedNodeFs } from '@helmx/protocol'
import { compactOneLine } from '../search-utils.js'
import { hasControlChar } from '../shared-helpers.js'
import { NOTES_MAX_FILE_BYTES, NOTES_MAX_SCAN_FILES, NOTES_VAULT_ID_RE } from './contracts.js'
import { deriveFilenameTitle, RESERVED_FOLDER_SEGMENTS } from './text-primitives.js'
import type { NotesScope, NotesScopeReader, NotesScopeReadResult } from './scope-contract.js'
import { canReadNote, noteResourceChain, vaultResource } from './resources.js'
import { resolveVaultPathShape } from './sources.js'
import { FS_CONCURRENT_READS, mapScopedFsNoteError, mapVaultFiles } from './vault.js'
import { normalizeNoteFolderRelPath, normalizeNoteRelPath } from './vault-path.js'
import type { VaultRegistry } from './vault-registry.js'

const SEARCH_LIMIT = 100
const NO_MATCHES = '未找到匹配的笔记。'

function visible(path: string, kind: 'folder' | 'note'): boolean {
  if (typeof path !== 'string') return false
  try {
    const normalized = kind === 'folder' ? normalizeNoteFolderRelPath(path) : normalizeNoteRelPath(path)
    if (normalized !== path || hasControlChar(path) || /[:*?]/.test(path)) return false
    return !path.toLowerCase().split('/').some(part => part.trim() !== part || RESERVED_FOLDER_SEGMENTS.has(part))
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

function vaultChanged(): never {
  throw new HelmxError('vault_changed', '笔记库绑定已更改，请重新选择笔记范围', 409)
}

function searchTerms(query: string): string[] {
  if (typeof query !== 'string' || query.trim().length > 1000) throw new HelmxError('validation_error', 'query 必须是最多 1000 字的字符串', 400)
  const terms = [...new Set(splitSearchTerms(query).map(term => term.toLowerCase()))]
  if (!terms.length || query.includes('\0')) throw new HelmxError('validation_error', 'query 需要包含搜索词', 400)
  if (terms.length > 32) throw new HelmxError('validation_error', 'query 最多包含 32 个不同搜索词', 400)
  return terms
}

function searchHit(path: string, safe: string, needles: string[]): string | undefined {
  const name = path.toLowerCase()
  const body = safe.toLowerCase()
  let first = Infinity
  for (const term of needles) {
    const index = body.indexOf(term)
    if (index >= 0) first = Math.min(first, index)
    else if (!name.includes(term)) return
  }
  // Clip only after redacting the entire source, including credentials spanning multiple lines.
  const start = Number.isFinite(first) ? Math.max(0, first - 40) : 0
  const snippet = compactOneLine(safe.slice(start, start + 200)) ?? ''
  return `${path}\t${deriveFilenameTitle(path)}\t${start ? '…' : ''}${snippet}`
}

async function scan(fs: ScopedNodeFs, prefix: string, signal?: AbortSignal) {
  // The index scanner drops oversized files and converts a missing root to an empty snapshot.
  const tree = await fs.scanTree({
    ignoreDirs: [...RESERVED_FOLDER_SEGMENTS], ignoreHidden: true, extensions: ['.md'],
    includeDirs: true, maxEntries: NOTES_MAX_SCAN_FILES,
  }, signal)
  signal?.throwIfAborted()
  const hints: string[] = []
  if (tree.truncated) hints.push(`扫描不完整，文件数和目录数各限 ${NOTES_MAX_SCAN_FILES}，请缩小范围。`)
  const notes: string[] = []
  let oversized = 0
  for (const entry of tree.entries) {
    const path = prefix + entry.relPath
    if (!visible(path, 'note')) continue
    if (entry.size > NOTES_MAX_FILE_BYTES) oversized++
    else notes.push(path)
  }
  if (oversized) hints.push(`扫描不完整，已跳过 ${oversized} 篇超过 ${NOTES_MAX_FILE_BYTES} 字节的笔记，请减小文件后重试。`)
  return { notes: notes.sort(), dirs: tree.dirs ?? [], hints }
}

export function createNotesScopeReader(
  registry: Pick<VaultRegistry, 'resolveVaultTarget' | 'resolveVaultBinding'>,
  host: Pick<HelmxHostApi, 'scopedFs' | 'redact' | 'assertResourceAccess'>,
): NotesScopeReader {
  async function binding({ vault, bindingId, nodeId, vaultPath }: NotesScope, signal?: AbortSignal) {
    signal?.throwIfAborted()
    // Resolving also checks that the node hosting the Vault is online.
    const target = await registry.resolveVaultTarget(vault)
    signal?.throwIfAborted()
    if (target.id !== vault || target.bindingId !== bindingId || target.nodeId !== nodeId || target.vaultDir !== vaultPath) vaultChanged()
    return target
  }

  const resolveAccess: NotesScopeReader['resolveAccess'] = ({ vault, bindingId, folder, nodeId, vaultPath }, path) => {
    if (typeof vault !== 'string' || !NOTES_VAULT_ID_RE.test(vault) || !visible(folder, 'folder')) {
      throw new HelmxError('validation_error', '笔记库 ID 或库内目录无效', 400)
    }
    const target = registry.resolveVaultBinding(vault)
    if (target.id !== vault || target.bindingId !== bindingId || target.nodeId !== nodeId || target.vaultDir !== vaultPath) vaultChanged()
    if (path === undefined) return [vaultResource(target)]
    if (!visible(path, 'note') || (folder && !path.startsWith(`${folder}/`))) outsideScope()
    return noteResourceChain(target, path)
  }

  async function resolve(scope: NotesScope, signal?: AbortSignal, path?: string) {
    const { folder, nodeId, vaultPath } = scope
    const chain = resolveAccess(scope, path)
    host.assertResourceAccess(chain, 'read')
    const target = await binding(scope, signal)
    const vaultFs = target.fs
    const disclosed = new Set<string>()
    const check = (path: string) => host.assertResourceAccess(noteResourceChain(target, path), 'read')
    const rules = pathRulesForShape(resolveVaultPathShape(nodeId, vaultPath))
    const rootPath = rules.join(vaultPath, folder)
    const fs = folder ? host.scopedFs({ nodeId, rootPath }) : vaultFs
    async function verify() {
      if (await vaultFs.canonicalRoot(signal) !== vaultPath) vaultChanged()
      if (folder && await fs.canonicalRoot(signal) !== rootPath) outsideScope()
      await binding(scope, signal)
      host.assertResourceAccess(chain, 'read')
      for (const path of disclosed) check(path)
    }
    await verify()
    // A symlink can replace a regular file after enumeration. Check the actual read snapshot.
    async function readText(path: string) {
      const relative = folder ? `${folder}/${path}` : path
      check(relative)
      disclosed.add(relative)
      const read = await fs.readText(path, { maxBytes: NOTES_MAX_FILE_BYTES, signal }).catch(err => mapScopedFsNoteError(err, path))
      if (read.canonicalPath !== rules.join(rootPath, path)) outsideScope()
      return host.redact(read.content)
    }
    const readable = (path: string) => {
      if (!canReadNote(host, target, path)) return false
      disclosed.add(path)
      return true
    }
    return { fs, readText, readable, verify }
  }

  async function search(
    notes: string[], prefix: string, needles: string[], readText: (path: string) => Promise<string>, hints: string[], signal?: AbortSignal,
  ) {
    const hits: string[] = []
    let missing = 0
    // Keep path order independent of I/O completion. Even an all-hit batch stops at the first excess result.
    for (let i = 0; i < notes.length && hits.length <= SEARCH_LIMIT;) {
      const count = Math.min(FS_CONCURRENT_READS, SEARCH_LIMIT + 1 - hits.length)
      const batch = notes.slice(i, i + count)
      i += batch.length
      const results = await mapVaultFiles(batch, signal, async path => {
        if (host.redact(path) !== path) return
        try {
          return searchHit(path, await readText(path.slice(prefix.length)), needles)
        } catch (err) {
          if (!(err instanceof HelmxError && err.code === 'not_found')) throw err
          missing++
          return
        }
      })
      signal?.throwIfAborted()
      for (const hit of results) if (hit) hits.push(hit)
    }
    if (missing) hints.push(`搜索不完整，扫描后有 ${missing} 篇笔记已消失，请重新搜索。`)
    if (hits.length > SEARCH_LIMIT) hints.push(`搜索结果已截断，仅显示前 ${SEARCH_LIMIT} 条，请缩小搜索范围。`)
    return hits.slice(0, SEARCH_LIMIT)
  }

  return {
    savedVault: ({ vault, nodeId, vaultPath, bindingId }) => vaultResource({ id: vault, nodeId, vaultDir: vaultPath, bindingId }),
    resolveAccess,
    async check({ ...scope }, signal) { await resolve(scope, signal) },
    async read({ ...scope }, { query, path, signal }): Promise<NotesScopeReadResult> {
      signal?.throwIfAborted()
      if (query !== undefined && path !== undefined) throw new HelmxError('validation_error', 'query 与 path 不能同时使用', 400)
      const needles = query === undefined ? undefined : searchTerms(query)
      const prefix = scope.folder ? `${scope.folder}/` : ''
      const { fs, readText, readable, verify } = await resolve(scope, signal, path)
      let content: string
      let hints: string[] = []
      if (path !== undefined) {
        const relative = path.slice(prefix.length)
        await checkNotePath(fs, relative, signal)
        content = await readText(relative)
      } else if (query !== undefined && host.redact(query) !== query) {
        content = NO_MATCHES
      } else {
        const tree = await scan(fs, prefix, signal)
        tree.notes = tree.notes.filter(readable)
        hints = tree.hints
        const lines: string[] = []
        if (needles) {
          lines.push(...await search(tree.notes, prefix, needles, readText, hints, signal))
        } else {
          lines.push(`目录\t${prefix || '/'}`)
          for (const dir of tree.dirs.sort()) if (visible(prefix + dir, 'folder')) lines.push(`目录\t${prefix}${dir}/`)
          for (const note of tree.notes) lines.push(`笔记\t${note}\t${deriveFilenameTitle(host.redact(note))}`)
        }
        content = [...hints, ...lines].join('\n') || NO_MATCHES
      }
      // Neither canonicalRoot nor the file reads hold a lease on a vault registration.
      await verify()
      return {
        content: host.redact(content), truncated: hints.length > 0,
        ...(hints.length ? { readMoreHint: host.redact(hints.join('')) } : {}),
      }
    },
  }
}
