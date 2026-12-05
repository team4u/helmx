/**
 * Git snapshots of default-Vault Markdown for one plugin instance.
 *
 * `schedule` coalesces dirty `.md` paths behind one idle timer that never holds liveTasks;
 * `flush` runs commits on a serial chain and tracks in-flight executions as the
 * `notes:auto-commit` live task; `commitBaseline` snapshots every existing `.md` once
 * (bootstrap / `init_git`). Assets and external Vaults are never committed, and every
 * failure is best-effort (`console.warn`, never thrown to the caller of `schedule`/`stop`).
 */
import type { HelmxHostApi, ScopedNodeFs } from '@helmx/protocol'
import { NOTES_DEFAULT_VAULT_ID, NOTES_IGNORED_DIR_NAMES, NOTES_MAX_SCAN_FILES } from './contracts.js'
import { normalizeNoteRelPath } from './vault.js'

export const DEFAULT_AUTO_COMMIT_DEBOUNCE_MS = 15_000
const STOP_FLUSH_TIMEOUT_MS = 3_000

export type VaultAutoCommitHost = Pick<HelmxHostApi, 'scopedFs' | 'readOnlyGitHistory'>

export interface VaultAutoCommitDeps {
  /** Debounce delay in ms for coalescing edits into one commit. */
  readonly debounceMs: number
  /** `config.autoCommit` switch, read at flush time so a config change applies to pending work. */
  readonly isEnabled: () => boolean
  readonly resolveDefaultVault: () => Promise<{ nodeId: string; vaultDir: string }>
  readonly isNodeOnline: (nodeId: string) => boolean
  readonly host: VaultAutoCommitHost
}

export interface VaultAutoCommit {
  /** Re-arm after `stop()` (services may restart on the same plugin closure). */
  start(): void
  /** Queue `.md` paths of the default Vault for a debounced commit; other vaults / files are ignored. */
  schedule(vaultId: string, relPaths: readonly string[]): void
  /** Commit every dirty path now (no-op when nothing is dirty); resolves when its batch settles. */
  flush(signal?: AbortSignal): Promise<void>
  /** Whether a commit is executing right now (reported as the `notes:auto-commit` live task). */
  hasActiveCommits(): boolean
  /** Commit all current `.md` files of `(nodeId, vaultDir)` as the initial baseline. */
  commitBaseline(nodeId: string, vaultDir: string, signal?: AbortSignal): Promise<void>
  /** Mark stopped, drop the idle timer and perform one bounded best-effort flush. */
  stop(): Promise<void>
}

function formatAutoCommitMessage(paths: readonly string[]): string {
  if (paths.length === 1) {
    return `notes: update ${paths[0]}`
  }
  return `notes: update ${paths.length} notes`
}

export function createVaultAutoCommit(deps: VaultAutoCommitDeps): VaultAutoCommit {
  const { debounceMs, isEnabled, resolveDefaultVault, isNodeOnline, host } = deps

  let stopped = false
  const dirtyDefaultMdPaths = new Set<string>()
  let autoCommitTimer: ReturnType<typeof setTimeout> | null = null
  let activeAutoCommits = 0
  let autoCommitChain: Promise<void> = Promise.resolve()

  const flush = (signal?: AbortSignal): Promise<void> => {
    if (dirtyDefaultMdPaths.size === 0) return autoCommitChain
    const batch = [...dirtyDefaultMdPaths].sort()
    dirtyDefaultMdPaths.clear()

    const run = async (): Promise<void> => {
      if (!isEnabled()) return
      activeAutoCommits += 1
      try {
        const { nodeId, vaultDir } = await resolveDefaultVault()
        if (!isNodeOnline(nodeId)) return
        const repo = await host.readOnlyGitHistory.detectRepo(nodeId, vaultDir, signal)
        if (!repo.gitAvailable || !repo.isOwnRepo) return
        await host.readOnlyGitHistory.commitPaths(
          nodeId,
          vaultDir,
          batch,
          formatAutoCommitMessage(batch),
          { signal },
        )
      } catch (err) {
        if (!stopped) {
          console.warn(
            `[builtin:notes] auto-commit skipped: ${err instanceof Error ? err.message : String(err)}`,
          )
        }
      } finally {
        activeAutoCommits = Math.max(0, activeAutoCommits - 1)
      }
    }

    autoCommitChain = autoCommitChain.then(run, run)
    return autoCommitChain
  }

  const schedule = (vaultId: string, relPaths: readonly string[]): void => {
    if (stopped || vaultId !== NOTES_DEFAULT_VAULT_ID || !isEnabled()) return
    let added = false
    for (const rawPath of relPaths) {
      if (!/\.md$/i.test(rawPath)) continue
      try {
        dirtyDefaultMdPaths.add(normalizeNoteRelPath(rawPath))
        added = true
      } catch {
        // Never queue invalid or non-markdown paths.
      }
    }
    if (!added) return

    if (autoCommitTimer !== null) {
      clearTimeout(autoCommitTimer)
    }
    // Idle timer MUST NOT hold liveTasks; only active commitPaths execution is tracked.
    autoCommitTimer = setTimeout(() => {
      autoCommitTimer = null
      if (!stopped) {
        void flush()
      }
    }, debounceMs)
    autoCommitTimer.unref?.()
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
    if (autoCommitTimer !== null) {
      clearTimeout(autoCommitTimer)
      autoCommitTimer = null
    }
    if (dirtyDefaultMdPaths.size === 0 && activeAutoCommits === 0) return
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), STOP_FLUSH_TIMEOUT_MS)
    timer.unref?.()
    try {
      const pending = dirtyDefaultMdPaths.size > 0 ? flush(ac.signal) : autoCommitChain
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
    flush,
    hasActiveCommits: () => activeAutoCommits > 0,
    commitBaseline,
    stop,
  }
}
