import { HelmxError } from '@helmx/protocol'
import { NOTES_IGNORED_DIR_NAMES, NOTES_MAX_FILE_BYTES, type NotesIndexResult } from './contracts.js'
import { makeNotesIndexReadNoteHook, type NotesIndexSync, type NotesIndexVaultSyncHooks } from './search-index.js'
import { buildVaultDeepLinkTarget } from './sources.js'
import { buildVaultTree, normalizeNoteRelPath, runWithConcurrency, scanVaultTreeEntriesWithFs, type ScannedVaultTreeSnapshot } from './vault.js'
import type { ResolvedVaultTarget } from './vault-registry.js'

type Target = Pick<ResolvedVaultTarget, 'id' | 'nodeId' | 'fs'>
interface Snapshot { result: NotesIndexResult; dirs: string[] }

function isNote(path: string) {
  try {
    return normalizeNoteRelPath(path) === path && !path.split('/').some(part => NOTES_IGNORED_DIR_NAMES.has(part.toLowerCase()))
  } catch { return false }
}

async function scan(target: Target, paths: ReadonlySet<string> | undefined, signal?: AbortSignal): Promise<ScannedVaultTreeSnapshot & { onlyPaths?: ReadonlySet<string> }> {
  const { fs } = target
  if (!paths) return scanVaultTreeEntriesWithFs(fs, { signal })
  const files = await runWithConcurrency([...paths], 8, signal, async path => {
    try { return await fs.stat(path, signal) } catch (err) {
      if (err instanceof HelmxError && err.code === 'not_found') return null
      throw err
    }
  })
  signal?.throwIfAborted()
  if (files.some(file => file && file.kind !== 'file')) {
    return scanVaultTreeEntriesWithFs(fs, { signal })
  }
  const entries = files.flatMap(file => file && file.size <= NOTES_MAX_FILE_BYTES ? [file] : [])
  return { vaultDir: fs.rootPath, entries, dirs: [], complete: true, onlyPaths: paths }
}

function filtered(result: NotesIndexResult, dirs: string[], folder: string): NotesIndexResult {
  const inside = (p: string) => p === folder || p.startsWith(`${folder}/`)
  const notes = result.notes.filter(note => inside(note.folder))
  return { ...result, notes, tree: buildVaultTree(notes, dirs.filter(inside)) }
}

export function createNotesVaultSync(indexSync: NotesIndexSync, isWatched: (id: string) => boolean = () => true) {
  const snapshots = new Map<string, { current?: Snapshot; pending: number }>()
  indexSync.isWatched = id => isWatched(id) && !!snapshots.get(id)?.current

  function cached(target: Target) {
    const entry = snapshots.get(target.id)?.current
    return entry?.result.nodeId === target.nodeId && entry.result.vaultDir === target.fs.rootPath ? entry : undefined
  }

  return {
    sync(target: Target, paths: readonly string[] | null, signal?: AbortSignal): Promise<{ paths: string[]; tree: boolean }> {
      // Count from enqueue so idle cleanup cannot detach a queued scan. Explicit release still can.
      const slot = snapshots.get(target.id) ?? { pending: 0 }
      slot.pending++
      snapshots.set(target.id, slot)
      return indexSync.run(async index => {
        signal?.throwIfAborted()
        const previous = cached(target)
        const partial = previous && paths?.length && paths.every(isNote) ? new Set(paths) : undefined
        const tree = await scan(target, partial, signal)
        signal?.throwIfAborted()
        const hooks: NotesIndexVaultSyncHooks = {
          readNote: makeNotesIndexReadNoteHook(target.fs, signal), complete: tree.complete, signal,
          // Explicit file hints, reconnect and overflow can include metadata-preserving saves.
          verifyContent: !!tree.onlyPaths || paths === null,
          ...(tree.onlyPaths ? { onlyPaths: tree.onlyPaths } : {}),
        }
        const diff = await index.syncVaultWithChanges(target.id, hooks, tree.entries.map(e => ({
          path: e.relPath, modifiedAt: e.mtimeMs, size: e.size,
        })))
        let dirs = tree.dirs
        if (tree.onlyPaths && previous) dirs = previous.dirs
        else if (!hooks.complete && previous) dirs = [...new Set([...previous.dirs, ...dirs])]
        dirs.sort()
        const changed = [...diff.updatedPaths, ...diff.removedPaths]
        const refresh = changed.length > 0 || !previous || dirs.join('\0') !== previous.dirs.join('\0')
        if (tree.onlyPaths && !refresh) return { paths: [], tree: false }
        const notes = index.listVaultSummaries(target.id)
        const result = {
          vault: target.id, nodeId: target.nodeId, vaultDir: target.fs.rootPath, target: buildVaultDeepLinkTarget(target.id),
          notes, tree: buildVaultTree(notes, dirs),
        }
        slot.current = { result, dirs }
        if (hooks.complete && !tree.onlyPaths && snapshots.get(target.id) === slot) indexSync.markSynced(target.id)
        return { paths: changed, tree: refresh }
      }).finally(() => {
        slot.pending--
        if (slot.pending || isWatched(target.id)) return
        // Let the caller read the snapshot after await, then evict only if still idle.
        setImmediate(() => {
          if (!slot.pending && snapshots.get(target.id) === slot && !isWatched(target.id)) snapshots.delete(target.id)
        })
      })
    },
    snapshot(target: Target, folder?: string): NotesIndexResult | undefined {
      const entry = cached(target)
      return folder && entry ? filtered(entry.result, entry.dirs, folder) : entry?.result
    },
    release(vaultId: string) { snapshots.delete(vaultId) },
  }
}
