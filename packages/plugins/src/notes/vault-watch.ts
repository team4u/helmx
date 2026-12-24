import {
  HelmxError, type HelmxPluginContext, type PluginChannelConnection, type ScopedFileChange, type ScopedFileWatcher,
} from '@helmx/protocol'
import { NOTES_IGNORED_DIR_NAMES } from './contracts.js'
import type { NotesIndexSync } from './search-index.js'
import { normalizeVaultIdParam } from './sources.js'
import type { ResolvedVaultTarget, VaultRegistry } from './vault-registry.js'
import { createNotesVaultSync } from './vault-sync.js'

const MAX_PATHS = 256
const MAX_FRAME_BYTES = 64 * 1024
const WATCH_OPTIONS = { path: '', recursive: true, exclude: { hidden: true, names: [...NOTES_IGNORED_DIR_NAMES] } }
interface VaultFeed {
  target: ResolvedVaultTarget
  clients: Set<PluginChannelConnection>
  controller: AbortController
  watcher?: ScopedFileWatcher
  ready?: string
  timer?: ReturnType<typeof setTimeout>
  running?: Promise<void>
  dirty: Set<string>
  overflow: boolean
}

function send(conn: PluginChannelConnection, data: string) {
  if (conn.bufferedAmount() > MAX_FRAME_BYTES * 4) conn.close(1013, 'watch_backpressure')
  else conn.send(data)
}

/** One snapshot and one reconciliation loop per visible Vault. Never use a
 * watcher hint as an instruction to mutate the disk or to infer the author. */
export function registerVaultWatches(ctx: HelmxPluginContext, registry: VaultRegistry, indexSync: NotesIndexSync) {
  const feeds = new Map<string, VaultFeed>()
  const sync = createNotesVaultSync(indexSync, id => feeds.has(id))
  const closing = new Set<Promise<void>>()
  let stopped = true

  function close(feed: VaultFeed, error?: unknown) {
    const { id } = feed.target
    if (feeds.get(id) !== feed) return
    feeds.delete(id)
    sync.release(id)
    indexSync.invalidateSyncTtl([id])
    clearTimeout(feed.timer)
    feed.controller.abort()
    const done = Promise.allSettled([feed.running, feed.watcher?.stop()]).then(() => { closing.delete(done) })
    closing.add(done)
    for (const conn of feed.clients) {
      if (error) {
        const code = error instanceof HelmxError ? error.code : 'watch_failed'
        send(conn, JSON.stringify({ type: 'failed', code, message: ctx.host.redact(error instanceof Error ? error.message : String(error)) }))
      }
      conn.close(error ? 1011 : 1001, error ? 'watch_failed' : 'vault_closed')
    }
    feed.clients.clear()
  }

  function schedule(feed: VaultFeed) {
    if (!feed.ready || feed.running || feed.timer || feed.controller.signal.aborted) return
    if (!feed.overflow && !feed.dirty.size) return
    feed.timer = setTimeout(() => {
      feed.timer = undefined
      const paths = feed.overflow ? null : [...feed.dirty]
      feed.dirty.clear()
      feed.overflow = false
      feed.running = sync.sync(feed.target, paths, feed.controller.signal).then(delta => {
        if (feed.controller.signal.aborted || (paths && !delta.paths.length && !delta.tree)) return
        const frame = JSON.stringify({ type: 'changed', ...delta, overflow: paths === null })
        const message = Buffer.byteLength(frame) > MAX_FRAME_BYTES
          ? JSON.stringify({ type: 'changed', paths: [], tree: true, overflow: true }) : frame
        for (const conn of feed.clients) send(conn, message)
      }).catch(err => close(feed, err)).finally(() => { feed.running = undefined; schedule(feed) })
    }, 100)
  }

  function invalidate(feed: VaultFeed, event: ScopedFileChange) {
    if (event.kind === 'failed') {
      close(feed, new HelmxError(event.error.code, event.error.message, 502))
      return
    }
    if (event.kind === 'overflow') feed.overflow = true
    else for (const path of event.paths) {
      if (feed.dirty.size >= MAX_PATHS || path === '') { feed.overflow = true; break }
      feed.dirty.add(path)
    }
    schedule(feed)
  }

  async function open(feed: VaultFeed) {
    const { signal } = feed.controller
    const { fs } = feed.target
    const watcher = await fs.watch(WATCH_OPTIONS, event => invalidate(feed, event), signal)
    feed.watcher = watcher
    if (signal.aborted) return watcher.stop()
    // Establish coverage before taking the initial snapshot. Hints received
    // during the scan are drained after ready, including same-mtime writes.
    await sync.sync(feed.target, null, signal)
    if (signal.aborted) return
    feed.ready = JSON.stringify({ type: 'ready', mode: watcher.mode })
    for (const conn of feed.clients) send(conn, feed.ready)
  }

  ctx.channel<{ vault: string }>({
    id: 'watch',
    authorizeTicket(scope, auth) {
      if (auth.authKind !== 'user') throw new HelmxError('forbidden', 'Vault watch requires a user session', 403)
      if (!scope || typeof scope !== 'object' || Array.isArray(scope) || Object.keys(scope).some(key => key !== 'vault')) {
        throw new HelmxError('validation_error', 'Notes watch accepts only a Vault ID', 400)
      }
      return { vault: normalizeVaultIdParam((scope as { vault?: string }).vault) }
    },
    async onConnect(conn, { vault }) {
      let detached = false
      let current: VaultFeed | undefined
      conn.onClose(() => {
        detached = true
        if (current && current.clients.delete(conn) && !current.clients.size) close(current)
      })
      conn.onMessage(() => conn.close(1008, 'read_only'))
      try {
        const target = await registry.resolveVaultTarget(vault)
        if (detached || stopped) { conn.close(1001, 'stopped'); return }
        const prior = feeds.get(vault)
        if (prior && (prior.target.nodeId !== target.nodeId || prior.target.vaultDir !== target.vaultDir)) close(prior)
        current = feeds.get(vault)
        if (!current) {
          const feed: VaultFeed = { target, controller: new AbortController(), clients: new Set([conn]), dirty: new Set(), overflow: false }
          current = feed
          feeds.set(vault, feed)
          feed.running = open(feed).catch(err => close(feed, err)).finally(() => { feed.running = undefined; schedule(feed) })
        } else {
          current.clients.add(conn)
          if (current.ready) send(conn, current.ready)
        }
      } catch (err) {
        if (detached) return
        send(conn, JSON.stringify({ type: 'failed', code: err instanceof HelmxError ? err.code : 'watch_failed', message: ctx.host.redact(String(err)) }))
        conn.close(1011, 'watch_failed')
      }
    },
  })

  return {
    start() { stopped = false },
    async stop() {
      stopped = true
      for (const feed of feeds.values()) close(feed)
      await Promise.all(closing)
    },
    release(id: string) {
      const feed = feeds.get(id)
      if (feed) close(feed)
      else sync.release(id)
    },
    publish(id: string, paths: readonly string[]) {
      const feed = feeds.get(id)
      if (!feed) return false
      invalidate(feed, paths.length ? { kind: 'paths', paths } : { kind: 'overflow' })
      return true
    },
    isLive: (target: ResolvedVaultTarget) => !!feeds.get(target.id)?.ready && !!sync.snapshot(target),
    async index(target: ResolvedVaultTarget, folder: string | undefined, live: boolean, signal?: AbortSignal) {
      const snapshot = live && feeds.get(target.id)?.ready && sync.snapshot(target, folder)
      if (snapshot) return snapshot
      const delta = await sync.sync(target, null, signal)
      const result = sync.snapshot(target, folder)
      const feed = feeds.get(target.id)
      if (feed?.ready && delta.tree) {
        for (const conn of feed.clients) send(conn, JSON.stringify({ type: 'changed', tree: true, overflow: true, paths: [] }))
      }
      if (!result) throw new HelmxError('vault_changed', 'Notes Vault changed during refresh', 409)
      return result
    },
  }
}
