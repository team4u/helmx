/**
 * Asset hot-reload coordinator: watches static asset changes and serially triggers debounced model and config reloads.
 *
 * Responsibilities:
 * 1. Watches only static asset paths (`providers.json` / `credentials.json` / `config.json` /
 *    `profiles/**`), excluding `state.sqlite`, artifacts, workflows, and temp files (skills are validated
 *    by `@helmx/platform` `SkillService` through stat checks, so they need no watcher-driven invalidation);
 * 2. On `config.json` changes, refreshes the plugin config mirror (`pluginConfig.load`) and explicitly notifies on failure;
 * 3. On `providers.json` / `credentials.json` changes, debounces for 200ms then serially runs `reloadModels`;
 * 4. No-ops model reloads when `Models` is externally injected (`options.externalModels`), preserving caller ownership;
 * 5. Shutdown ordering guarantee: `stop()` halts new events and clears debounce timers first, then `waitForInflight()` awaits in-flight reloads.
 */

import { statSync } from 'node:fs'
import { join } from 'node:path'
import { AssetWatcher } from '../services/index.js'

interface AssetReloaderOptions {
  readonly dataDir: string
  /** True when `Models` is externally supplied (tests or external owners); `scheduleReloadModels` becomes a no-op so models are never replaced. */
  readonly externalModels?: boolean
  /** Trigger model reload (e.g., `models.reloadModels()`). */
  readonly reloadModels: () => Promise<void>
  /** Trigger plugin config mirror refresh (e.g., `pluginConfig.load()`). */
  readonly reloadPluginConfig: () => Promise<void>
  /** Invalidates the platform Profile store cache when `profiles/**` changes on disk. */
  readonly invalidateProfiles?: () => void
  /** Error notification publisher (e.g., emitted as an event `'notification'`). */
  readonly notifyError: (title: string, error: unknown) => void
  /** Custom watcher factory (primarily for injecting mock watchers in tests). */
  readonly createWatcher?: (
    dir: string,
    onChange: (paths: string[]) => void,
    options: { recursive?: boolean; onError: (err: Error) => void },
  ) => { start(): void; close(): void }
}

/** Asset kinds the reloader reacts to, classified from the first path segment of a changed path. */
type AssetKind = 'providers' | 'credentials' | 'config' | 'profiles'

/** Map (not object literal) so inherited keys such as `constructor` are never mistaken for an asset kind. */
const ASSET_KIND_BY_HEAD: ReadonlyMap<string, AssetKind> = new Map([
  ['providers.json', 'providers'],
  ['credentials.json', 'credentials'],
  ['config.json', 'config'],
  ['profiles', 'profiles'],
])

/** Classify changed paths by their first path segment; paths outside the watched assets are ignored. */
function touchedAssetKinds(changedPaths: readonly string[]): ReadonlySet<AssetKind> {
  const touched = new Set<AssetKind>()
  for (const rel of changedPaths) {
    const kind = ASSET_KIND_BY_HEAD.get(rel.split('/')[0]!)
    if (kind !== undefined) touched.add(kind)
  }
  return touched
}

function isExistingDirectory(dir: string): boolean {
  try {
    return statSync(dir).isDirectory()
  } catch {
    return false
  }
}

export class AssetReloader {
  private watcher: { start(): void; close(): void } | undefined
  private profileWatcher: { start(): void; close(): void } | undefined
  /** Serialized `reloadModels` chain + debounce coalescing (shared by providers/credentials hot reloads). */
  private reloadChain: Promise<void> = Promise.resolve()
  /** In-flight `reloadPluginConfig` chain. */
  private reloadConfigChain: Promise<void> = Promise.resolve()
  private reloadTimer: NodeJS.Timeout | undefined
  private closed = false

  constructor(private readonly options: AssetReloaderOptions) {}

  private createWatcherInstance(
    dir: string,
    onChange: (paths: string[]) => void,
    recursive: boolean,
    onError: (err: Error) => void,
  ): { start(): void; close(): void } {
    const create =
      this.options.createWatcher ??
      ((targetDir, cb, opts) => new AssetWatcher(targetDir, cb, opts))
    return create(dir, onChange, { recursive, onError })
  }

  /** Attach the recursive `profiles/**` watcher when the directory exists (re-attached lazily when created later). */
  private ensureProfileWatcher(): void {
    if (this.closed || this.profileWatcher !== undefined) return
    const dir = join(this.options.dataDir, 'profiles')
    if (!isExistingDirectory(dir)) return
    const profileWatcher = this.createWatcherInstance(
      dir,
      (changed) => {
        this.onAssetsChanged(changed.map((rel) => `profiles/${rel}`))
      },
      true,
      (err) => {
        const code = (err as NodeJS.ErrnoException).code
        if (code === 'ENOENT') {
          profileWatcher.close()
          if (this.profileWatcher === profileWatcher) {
            this.profileWatcher = undefined
          }
          return
        }
        this.options.notifyError('Asset hot-reload watcher failed', err)
      },
    )
    this.profileWatcher = profileWatcher
    profileWatcher.start()
  }

  /**
   * Start asset watching:
   * - Top-level `dataDir` is watched non-recursively (`{ recursive: false }`) for `providers.json`,
   *   `credentials.json`, and `config.json`, avoiding recursive inotify watches on `artifacts/`,
   *   SQLite WAL files, `plugins/`, and `installed-plugins/<pkg>/node_modules/`;
   * - The single targeted recursive watcher (`{ recursive: true }`) attaches ONLY to the `profiles/`
   *   subdirectory (attached lazily if created after `start()`).
   */
  start(): void {
    if (this.closed || this.watcher) return
    this.watcher = this.createWatcherInstance(
      this.options.dataDir,
      (changed) => this.onAssetsChanged(changed),
      false,
      (err) => {
        // Watcher failures are explicitly notified rather than silently swallowed (hot reload degrades without affecting main flow).
        this.options.notifyError('Asset hot-reload watcher failed', err)
      },
    )
    this.watcher.start()
    this.ensureProfileWatcher()
  }

  /** Dispatch changed asset paths. */
  onAssetsChanged(changedPaths: string[]): void {
    if (this.closed) return
    const touched = touchedAssetKinds(changedPaths)
    if (touched.has('profiles')) {
      this.options.invalidateProfiles?.()
      if (this.watcher !== undefined) this.ensureProfileWatcher()
    }
    if (touched.has('config')) {
      this.reloadPluginConfigMirror()
    }
    if (touched.has('providers') || touched.has('credentials')) {
      this.scheduleReloadModels()
    }
  }

  /** Refresh the plugin config mirror on its serialized chain (explicitly notify on read failure rather than swallowing). */
  private reloadPluginConfigMirror(): void {
    this.reloadConfigChain = this.reloadConfigChain
      .then(() => (this.closed ? Promise.resolve() : this.options.reloadPluginConfig()))
      .catch((error) => {
        this.options.notifyError('Plugin config hot reload failed', error)
      })
  }

  /** Debounce + serialize `reloadModels` (no-op when `Models` is externally injected). */
  scheduleReloadModels(): void {
    if (this.closed || this.options.externalModels) return
    if (this.reloadTimer !== undefined) clearTimeout(this.reloadTimer)
    this.reloadTimer = setTimeout(() => {
      this.reloadTimer = undefined
      if (this.closed) return
      this.reloadChain = this.reloadChain
        .then(() => (this.closed ? Promise.resolve() : this.options.reloadModels()))
        .catch((error) => {
          this.options.notifyError('Model config hot reload failed', error)
        })
    }, 200)
  }

  /**
   * Shutdown phase 1: stop watching and clear pending debounce timers so no new side effects are triggered.
   */
  stop(): void {
    this.closed = true
    if (this.reloadTimer !== undefined) {
      clearTimeout(this.reloadTimer)
      this.reloadTimer = undefined
    }
    this.watcher?.close()
    this.watcher = undefined
    this.profileWatcher?.close()
    this.profileWatcher = undefined
  }

  /**
   * Shutdown phase 2: wait for in-flight `reloadModels` and `reloadPluginConfig` chains to settle.
   */
  async waitForInflight(): Promise<void> {
    await Promise.all([this.reloadChain, this.reloadConfigChain])
  }

  /** Full shutdown: `stop()` first to prevent new events, then await in-flight chains. */
  async close(): Promise<void> {
    this.stop()
    await this.waitForInflight()
  }
}
