/**
 * Per-Vault debounced `.md`-only Git auto-commit for `builtin:notes`.
 */
import type { HelmxHostApi } from '@helmx/protocol'
import { NOTES_IGNORED_DIR_NAMES, NOTES_MAX_SCAN_FILES } from './contracts.js'
import { normalizeNoteRelPath } from './vault.js'
import type { VaultAutoCommitTarget } from './vault-registry.js'

export const DEFAULT_AUTO_COMMIT_DEBOUNCE_MS = 15_000
const STOP_FLUSH_TIMEOUT_MS = 3_000

export type VaultAutoCommitHost = Pick<HelmxHostApi, 'scopedFs' | 'readOnlyGitHistory'>
export interface VaultAutoCommitDeps {
  readonly debounceMs: number
  readonly isVaultEnabled: (vaultId: string) => boolean
  readonly resolveVault: (vaultId: string) => Promise<VaultAutoCommitTarget | undefined>
  readonly isNodeOnline: (nodeId: string) => boolean
  readonly host: VaultAutoCommitHost
}
export interface VaultAutoCommit {
  start(): void
  schedule(vaultId: string, relPaths: readonly string[]): void
  cancelVault(vaultId: string): void
  flush(signal?: AbortSignal): Promise<void>
  hasActiveCommits(): boolean
  commitBaseline(nodeId: string, vaultDir: string, signal?: AbortSignal): Promise<void>
  stop(): Promise<void>
}

interface PendingVaultState { dirtyPaths: Set<string>; timer: ReturnType<typeof setTimeout> | null }

export function createVaultAutoCommit(deps: VaultAutoCommitDeps): VaultAutoCommit {
  const { debounceMs, isVaultEnabled, resolveVault, isNodeOnline, host } = deps
  let stopped = false
  const pendingByVault = new Map<string, PendingVaultState>()
  let activeAutoCommits = 0
  let autoCommitChain: Promise<void> = Promise.resolve()

  const clearEntryTimer = (entry: PendingVaultState): void => {
    if (entry.timer !== null) { clearTimeout(entry.timer); entry.timer = null }
  }

  const flushVault = (vaultId: string, signal?: AbortSignal): Promise<void> => {
    const entry = pendingByVault.get(vaultId)
    if (!entry) return autoCommitChain
    clearEntryTimer(entry)
    pendingByVault.delete(vaultId)
    if (entry.dirtyPaths.size === 0) return autoCommitChain
    const batch = [...entry.dirtyPaths].sort()
    entry.dirtyPaths.clear()

    const run = async (): Promise<void> => {
      if (!isVaultEnabled(vaultId)) return
      const target = await resolveVault(vaultId)
      if (!target || !target.autoCommit || !isNodeOnline(target.nodeId)) return
      activeAutoCommits += 1
      try {
        const repo = await host.readOnlyGitHistory.detectRepo(target.nodeId, target.vaultDir, signal)
        if (!repo.gitAvailable || !repo.isOwnRepo) return
        const msg = batch.length === 1 ? `notes: update ${batch[0]}` : `notes: update ${batch.length} notes`
        await host.readOnlyGitHistory.commitPaths(target.nodeId, target.vaultDir, batch, msg, { signal })
      } catch (err) {
        if (!stopped) console.warn(`[builtin:notes] auto-commit skipped for vault '${vaultId}': ${err instanceof Error ? err.message : String(err)}`)
      } finally {
        activeAutoCommits = Math.max(0, activeAutoCommits - 1)
      }
    }
    autoCommitChain = autoCommitChain.then(run, run)
    return autoCommitChain
  }

  const flush = (signal?: AbortSignal): Promise<void> => {
    for (const vaultId of [...pendingByVault.keys()]) void flushVault(vaultId, signal)
    return autoCommitChain
  }

  return {
    start() { stopped = false },
    schedule(vaultId, relPaths) {
      if (stopped || !isVaultEnabled(vaultId)) return
      let entry = pendingByVault.get(vaultId)
      let added = false
      for (const rawPath of relPaths) {
        if (!/\.md$/i.test(rawPath)) continue
        try {
          const normalized = normalizeNoteRelPath(rawPath)
          if (!entry) { entry = { dirtyPaths: new Set(), timer: null }; pendingByVault.set(vaultId, entry) }
          entry.dirtyPaths.add(normalized)
          added = true
        } catch {}
      }
      if (!added || !entry) return
      clearEntryTimer(entry)
      entry.timer = setTimeout(() => {
        const cur = pendingByVault.get(vaultId)
        if (cur) cur.timer = null
        if (!stopped) void flushVault(vaultId)
      }, debounceMs)
      entry.timer.unref?.()
    },
    cancelVault(vaultId) {
      const entry = pendingByVault.get(vaultId)
      if (!entry) return
      clearEntryTimer(entry)
      entry.dirtyPaths.clear()
      pendingByVault.delete(vaultId)
    },
    flush,
    hasActiveCommits: () => activeAutoCommits > 0,
    async commitBaseline(nodeId, vaultDir, signal) {
      if (!isNodeOnline(nodeId)) return
      try {
        const tree = await host.scopedFs({ nodeId, rootPath: vaultDir }).scanTree(
          { ignoreDirs: [...NOTES_IGNORED_DIR_NAMES], ignoreHidden: true, extensions: ['.md'], maxEntries: NOTES_MAX_SCAN_FILES },
          signal,
        )
        const mdPaths = tree.entries.map((e) => e.relPath).filter((p) => { try { normalizeNoteRelPath(p); return true } catch { return false } })
        if (mdPaths.length > 0) {
          await host.readOnlyGitHistory.commitPaths(nodeId, vaultDir, mdPaths, 'notes: init vault baseline', { signal })
        }
      } catch (err) {
        console.warn(`[builtin:notes] baseline git commit skipped for (${nodeId}, ${vaultDir}): ${err instanceof Error ? err.message : String(err)}`)
      }
    },
    async stop() {
      stopped = true
      for (const entry of pendingByVault.values()) clearEntryTimer(entry)
      const dirty = [...pendingByVault.values()].some((e) => e.dirtyPaths.size > 0)
      if (!dirty && activeAutoCommits === 0) return
      const ac = new AbortController()
      const timer = setTimeout(() => ac.abort(), STOP_FLUSH_TIMEOUT_MS)
      timer.unref?.()
      try {
        await Promise.race([
          dirty ? flush(ac.signal) : autoCommitChain,
          new Promise<void>((resolve) => { ac.signal.addEventListener('abort', () => resolve(), { once: true }) }),
        ])
      } catch {} finally {
        clearTimeout(timer)
      }
    },
  }
}
