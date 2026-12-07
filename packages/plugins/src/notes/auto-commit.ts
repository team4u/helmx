/**
 * Per-Vault Git snapshots of Notes-written Markdown for one plugin instance.
 *
 * `schedule` coalesces dirty `.md` paths per Vault behind independent idle timers that never
 * hold liveTasks; `flush` runs commits on a serial chain and tracks in-flight executions as
 * the `notes:auto-commit` live task; `cancelVault` drops pending timers/paths immediately when
 * an external Vault disables auto-commit or is unlinked; `commitBaseline` snapshots every
 * existing `.md` once (bootstrap / `init_git`). Assets and external-editor edits are never
 * committed, non-own-repo Vaults are silently skipped, and every failure is best-effort
 * (`console.warn`, never thrown to the caller of `schedule`/`stop`).
 */
import type { HelmxHostApi, ScopedNodeFs } from '@helmx/protocol'
import { NOTES_IGNORED_DIR_NAMES, NOTES_MAX_SCAN_FILES } from './contracts.js'
import { normalizeNoteRelPath } from './vault.js'
import type { VaultAutoCommitTarget } from './vault-registry.js'

export const DEFAULT_AUTO_COMMIT_DEBOUNCE_MS = 15_000
const STOP_FLUSH_TIMEOUT_MS = 3_000

export type VaultAutoCommitHost = Pick<HelmxHostApi, 'scopedFs' | 'readOnlyGitHistory'>

export interface VaultAutoCommitDeps {
  /** Debounce delay in ms for coalescing edits per Vault into one commit. */
  readonly debounceMs: number
  /** Synchronous vault-level auto-commit policy check (always true for default Vault). */
  readonly isVaultEnabled: (vaultId: string) => boolean
  /** Non-throwing vault coordinates & policy lookup (returns undefined if unlinked). */
  readonly resolveVault: (vaultId: string) => Promise<VaultAutoCommitTarget | undefined>
  readonly isNodeOnline: (nodeId: string) => boolean
  readonly host: VaultAutoCommitHost
}

export interface VaultAutoCommit {
  /** Re-arm after `stop()` (services may restart on the same plugin closure). */
  start(): void
  /** Queue `.md` paths of an auto-commit-enabled Vault for a per-Vault debounced commit. */
  schedule(vaultId: string, relPaths: readonly string[]): void
  /** Cancel any pending debounce timer and dirty `.md` paths for `vaultId` immediately. */
  cancelVault(vaultId: string): void
  /** Commit every dirty path across all Vaults now (no-op when nothing is dirty). */
  flush(signal?: AbortSignal): Promise<void>
  /** Whether a commit is executing right now (reported as the `notes:auto-commit` live task). */
  hasActiveCommits(): boolean
  /** Commit all current `.md` files of `(nodeId, vaultDir)` as the initial baseline. */
  commitBaseline(nodeId: string, vaultDir: string, signal?: AbortSignal): Promise<void>
  /** Mark stopped, drop all idle timers and perform one bounded best-effort flush. */
  stop(): Promise<void>
}

interface PendingVaultState {
  dirtyPaths: Set<string>
  timer: ReturnType<typeof setTimeout> | null
}

function formatAutoCommitMessage(paths: readonly string[]): string {
  if (paths.length === 1) {
    return `notes: update ${paths[0]}`
  }
  return `notes: update ${paths.length} notes`
}

export function createVaultAutoCommit(deps: VaultAutoCommitDeps): VaultAutoCommit {
  const { debounceMs, isVaultEnabled, resolveVault, isNodeOnline, host } = deps

  let stopped = false
  const pendingByVault = new Map<string, PendingVaultState>()
  let activeAutoCommits = 0
  let autoCommitChain: Promise<void> = Promise.resolve()

  const hasAnyDirtyPaths = (): boolean => {
    for (const entry of pendingByVault.values()) {
      if (entry.dirtyPaths.size > 0) return true
    }
    return false
  }

  const flushVault = (vaultId: string, signal?: AbortSignal): Promise<void> => {
    const entry = pendingByVault.get(vaultId)
    if (entry === undefined) return autoCommitChain
    if (entry.timer !== null) {
      clearTimeout(entry.timer)
      entry.timer = null
    }
    if (entry.dirtyPaths.size === 0) {
      pendingByVault.delete(vaultId)
      return autoCommitChain
    }
    const batch = [...entry.dirtyPaths].sort()
    entry.dirtyPaths.clear()
    pendingByVault.delete(vaultId)

    const run = async (): Promise<void> => {
      if (!isVaultEnabled(vaultId)) return
      const target = await resolveVault(vaultId)
      if (target === undefined || !target.autoCommit || !isNodeOnline(target.nodeId)) return
      activeAutoCommits += 1
      try {
        const repo = await host.readOnlyGitHistory.detectRepo(target.nodeId, target.vaultDir, signal)
        if (!repo.gitAvailable || !repo.isOwnRepo) return
        await host.readOnlyGitHistory.commitPaths(
          target.nodeId,
          target.vaultDir,
          batch,
          formatAutoCommitMessage(batch),
          { signal },
        )
      } catch (err) {
        if (!stopped) {
          console.warn(
            `[builtin:notes] auto-commit skipped for vault '${vaultId}': ${err instanceof Error ? err.message : String(err)}`,
          )
        }
      } finally {
        activeAutoCommits = Math.max(0, activeAutoCommits - 1)
      }
    }

    autoCommitChain = autoCommitChain.then(run, run)
    return autoCommitChain
  }

  const flush = (signal?: AbortSignal): Promise<void> => {
    const vaultIds = [...pendingByVault.keys()]
    for (const vaultId of vaultIds) {
      void flushVault(vaultId, signal)
    }
    return autoCommitChain
  }

  const cancelVault = (vaultId: string): void => {
    const entry = pendingByVault.get(vaultId)
    if (entry === undefined) return
    if (entry.timer !== null) {
      clearTimeout(entry.timer)
      entry.timer = null
    }
    entry.dirtyPaths.clear()
    pendingByVault.delete(vaultId)
  }

  const schedule = (vaultId: string, relPaths: readonly string[]): void => {
    if (stopped || !isVaultEnabled(vaultId)) return
    let entry = pendingByVault.get(vaultId)
    let added = false
    for (const rawPath of relPaths) {
      if (!/\.md$/i.test(rawPath)) continue
      try {
        const normalized = normalizeNoteRelPath(rawPath)
        if (entry === undefined) {
          entry = { dirtyPaths: new Set<string>(), timer: null }
          pendingByVault.set(vaultId, entry)
        }
        entry.dirtyPaths.add(normalized)
        added = true
      } catch {
        // Never queue invalid or non-markdown paths.
      }
    }
    if (!added || entry === undefined) return

    if (entry.timer !== null) {
      clearTimeout(entry.timer)
    }
    // Idle timers MUST NOT hold liveTasks; only active commitPaths execution is tracked.
    entry.timer = setTimeout(() => {
      const current = pendingByVault.get(vaultId)
      if (current !== undefined) {
        current.timer = null
      }
      if (!stopped) {
        void flushVault(vaultId)
      }
    }, debounceMs)
    entry.timer.unref?.()
  }

  const commitBaseline = async (
    nodeId: string,
    vaultDir: string,
    signal?: AbortSignal,
  ): Promise<void> => {
    if (!isNodeOnline(nodeId)) return
    try {
      const fs: ScopedNodeFs = host.scopedFs({ nodeId, rootPath: vaultDir })
      const tree = await fs.scanTree(
        {
          ignoreDirs: [...NOTES_IGNORED_DIR_NAMES],
          ignoreHidden: true,
          extensions: ['.md'],
          maxEntries: NOTES_MAX_SCAN_FILES,
        },
        signal,
      )
      const mdPaths = tree.entries
        .map((e) => e.relPath)
        .filter((relPath) => {
          try {
            normalizeNoteRelPath(relPath)
            return true
          } catch {
            return false
          }
        })
      if (mdPaths.length === 0) return
      await host.readOnlyGitHistory.commitPaths(
        nodeId,
        vaultDir,
        mdPaths,
        'notes: init vault baseline',
        { signal },
      )
    } catch (err) {
      console.warn(
        `[builtin:notes] baseline git commit skipped for (${nodeId}, ${vaultDir}): ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  const stop = async (): Promise<void> => {
    stopped = true
    for (const entry of pendingByVault.values()) {
      if (entry.timer !== null) {
        clearTimeout(entry.timer)
        entry.timer = null
      }
    }
    const dirty = hasAnyDirtyPaths()
    if (!dirty && activeAutoCommits === 0) return
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), STOP_FLUSH_TIMEOUT_MS)
    timer.unref?.()
    try {
      const pending = dirty ? flush(ac.signal) : autoCommitChain
      await Promise.race([
        pending,
        new Promise<void>((resolve) => {
          ac.signal.addEventListener('abort', () => resolve(), { once: true })
        }),
      ])
    } catch {
      // Best-effort bounded flush on shutdown.
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    start() {
      stopped = false
    },
    schedule,
    cancelVault,
    flush,
    hasActiveCommits: () => activeAutoCommits > 0,
    commitBaseline,
    stop,
  }
}
