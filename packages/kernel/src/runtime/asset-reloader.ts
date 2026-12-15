/**
 * Asset hot-reload coordinator: watches static asset changes and serially triggers debounced model and config reloads.
 */
import { statSync } from 'node:fs'
import { join } from 'node:path'
import { AssetWatcher } from '../services/index.js'

interface AssetReloaderOptions {
  readonly dataDir: string
  readonly externalModels?: boolean
  readonly reloadModels: () => Promise<void>
  readonly reloadPluginConfig: () => Promise<void>
  readonly invalidateProfiles?: () => void
  readonly notifyError: (title: string, error: unknown) => void
  readonly createWatcher?: (
    dir: string, onChange: (paths: string[]) => void, options: { recursive?: boolean; onError: (err: Error) => void },
  ) => { start(): void; close(): void }
}

type AssetKind = 'providers' | 'credentials' | 'config' | 'profiles'

const ASSET_KIND_BY_HEAD: ReadonlyMap<string, AssetKind> = new Map([
  ['providers.json', 'providers'],
  ['credentials.json', 'credentials'],
  ['config.json', 'config'],
  ['profiles', 'profiles'],
])

function isExistingDirectory(dir: string): boolean {
  try { return statSync(dir).isDirectory() } catch { return false }
}

export class AssetReloader {
  private watcher: { start(): void; close(): void } | undefined
  private profileWatcher: { start(): void; close(): void } | undefined
  private reloadChain: Promise<void> = Promise.resolve()
  private reloadConfigChain: Promise<void> = Promise.resolve()
  private reloadTimer: NodeJS.Timeout | undefined
  private closed = false

  constructor(private readonly options: AssetReloaderOptions) {}

  private createWatcherInstance(dir: string, onChange: (paths: string[]) => void, recursive: boolean, onError: (err: Error) => void) {
    const create = this.options.createWatcher ?? ((targetDir, cb, opts) => new AssetWatcher(targetDir, cb, opts))
    return create(dir, onChange, { recursive, onError })
  }

  private ensureProfileWatcher(): void {
    if (this.closed || this.profileWatcher !== undefined) return
    const dir = join(this.options.dataDir, 'profiles')
    if (!isExistingDirectory(dir)) return
    const pw = this.createWatcherInstance(dir, (changed) => this.onAssetsChanged(changed.map((rel) => `profiles/${rel}`)), true, (err) => {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        pw.close()
        if (this.profileWatcher === pw) this.profileWatcher = undefined
        return
      }
      this.options.notifyError('Asset hot-reload watcher failed', err)
    })
    this.profileWatcher = pw
    pw.start()
  }

  start(): void {
    if (this.closed || this.watcher) return
    this.watcher = this.createWatcherInstance(this.options.dataDir, (changed) => this.onAssetsChanged(changed), false, (err) => {
      this.options.notifyError('Asset hot-reload watcher failed', err)
    })
    this.watcher.start()
    this.ensureProfileWatcher()
  }

  onAssetsChanged(changedPaths: string[]): void {
    if (this.closed) return
    const touched = new Set<AssetKind>()
    for (const rel of changedPaths) {
      const kind = ASSET_KIND_BY_HEAD.get(rel.split('/')[0]!)
      if (kind !== undefined) touched.add(kind)
    }
    if (touched.has('profiles')) {
      this.options.invalidateProfiles?.()
      if (this.watcher !== undefined) this.ensureProfileWatcher()
    }
    if (touched.has('config')) {
      this.reloadConfigChain = this.reloadConfigChain
        .then(() => (this.closed ? Promise.resolve() : this.options.reloadPluginConfig()))
        .catch((error) => this.options.notifyError('Plugin config hot reload failed', error))
    }
    if (touched.has('providers') || touched.has('credentials')) this.scheduleReloadModels()
  }

  scheduleReloadModels(): void {
    if (this.closed || this.options.externalModels) return
    if (this.reloadTimer !== undefined) clearTimeout(this.reloadTimer)
    this.reloadTimer = setTimeout(() => {
      this.reloadTimer = undefined
      if (this.closed) return
      this.reloadChain = this.reloadChain
        .then(() => (this.closed ? Promise.resolve() : this.options.reloadModels()))
        .catch((error) => this.options.notifyError('Model config hot reload failed', error))
    }, 200)
  }

  stop(): void {
    this.closed = true
    if (this.reloadTimer !== undefined) { clearTimeout(this.reloadTimer); this.reloadTimer = undefined }
    this.watcher?.close(); this.watcher = undefined
    this.profileWatcher?.close(); this.profileWatcher = undefined
  }

  async waitForInflight(): Promise<void> { await Promise.all([this.reloadChain, this.reloadConfigChain]) }
  async close(): Promise<void> { this.stop(); await this.waitForInflight() }
}
