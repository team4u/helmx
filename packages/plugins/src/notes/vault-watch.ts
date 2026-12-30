import { AsyncLocalStorage } from 'node:async_hooks'
import {
  errorMessageOf,
  HelmxError, type HelmxPluginContext, type PluginChannelConnection, type ResourceDelegation, type ScopedFileChange, type ScopedFileWatcher,
} from '@helmx/protocol'
import { NOTES_IGNORED_DIR_NAMES } from './contracts.js'
import type { NotesIndexSync } from './search-index.js'
import { normalizeVaultIdParam } from './sources.js'
import type { ResolvedVaultTarget, VaultRegistry } from './vault-registry.js'
import { createNotesVaultSync } from './vault-sync.js'
import { vaultAccess, type VaultAccess } from './resources.js'

const MAX_PATHS = 256
const MAX_FRAME_BYTES = 64 * 1024
const WATCH_OPTIONS = { path: '', recursive: true, exclude: { hidden: true, names: [...NOTES_IGNORED_DIR_NAMES] } }
type VaultChange = { paths: string[]; tree: boolean; overflow: boolean }
interface VaultFeed {
  target: ResolvedVaultTarget
  clients: Map<PluginChannelConnection, (change?: VaultChange) => void>
  waiters: Set<{ resolve(change: VaultChange): void; reject(error: unknown): void }>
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
    for (const conn of feed.clients.keys()) {
      if (error) {
        const code = error instanceof HelmxError ? error.code : 'watch_failed'
        send(conn, JSON.stringify({ type: 'failed', code, message: ctx.host.redact(errorMessageOf(error)) }))
      }
      conn.close(error ? 1011 : 1001, error ? 'watch_failed' : 'vault_closed')
    }
    feed.clients.clear()
    for (const waiter of feed.waiters) waiter.reject(error ?? new HelmxError('vault_changed', 'Vault watch closed', 409, { vault: id }))
    feed.waiters.clear()
  }

  function releaseIfIdle(feed: VaultFeed) {
    if (!feed.clients.size && !feed.waiters.size) close(feed)
  }

  function visibleChange(access: VaultAccess, change: VaultChange) {
    access.node()
    access.vault('read')
    const paths = change.paths.filter(access.canReadNote)
    if (change.paths.length && !paths.length && !change.overflow) return
    const visible = { ...change, paths }
    return Buffer.byteLength(JSON.stringify({ type: 'changed', ...visible })) > MAX_FRAME_BYTES
      ? { paths: [], tree: true, overflow: true } : visible
  }

  function notify(feed: VaultFeed, change: VaultChange) {
    for (const waiter of feed.waiters) waiter.resolve(change)
    for (const deliver of feed.clients.values()) deliver(change)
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
        notify(feed, { ...delta, overflow: paths === null })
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
    const initial = await sync.sync(feed.target, null, signal)
    if (signal.aborted) return
    feed.ready = JSON.stringify({ type: 'ready', mode: watcher.mode })
    for (const deliver of feed.clients.values()) deliver()
    // The initial scan may already have consumed a write made while the watch was opening.
    const paths = initial.paths.filter(path => feed.dirty.has(path))
    if (paths.length) notify(feed, { paths, tree: true, overflow: feed.overflow })
  }

  function acquire(target: ResolvedVaultTarget): VaultFeed {
    if (stopped) throw new HelmxError('watch_stopped', 'Vault watch service is stopped', 409)
    const prior = feeds.get(target.id)
    if (prior) {
      if (prior.target.bindingId === target.bindingId) return prior
      close(prior)
    }
    const feed: VaultFeed = { target, controller: new AbortController(), clients: new Map(), waiters: new Set(), dirty: new Set(), overflow: false }
    feeds.set(target.id, feed)
    feed.running = open(feed).catch(err => close(feed, err)).finally(() => { feed.running = undefined; schedule(feed) })
    return feed
  }

  const channelAccess = (vault: string, bindingId: string, caller: ResourceDelegation) => {
    const binding = registry.resolveVaultBinding(vault, bindingId)
    return vaultAccess(registry, binding, (chain, tick) => ctx.host.assertResourceAccess(chain, tick, undefined, caller))
  }

  ctx.channel<{ vault: string; bindingId: string; caller: ResourceDelegation }>({
    id: 'watch',
    authorizeTicket(scope, auth) {
      if (auth.authKind !== 'user') throw new HelmxError('forbidden', 'Vault watch requires a user session', 403)
      if (!scope || typeof scope !== 'object' || Array.isArray(scope) || Object.keys(scope).some(key => key !== 'vault')) {
        throw new HelmxError('validation_error', 'Notes watch accepts only a Vault ID', 400)
      }
      const vault = normalizeVaultIdParam((scope as { vault?: string }).vault)
      const { bindingId } = registry.resolveVaultBinding(vault)
      const caller = ctx.host.captureDelegation()
      if (!caller.subjects.includes('user:owner')) throw new HelmxError('resource_forbidden', 'Missing authenticated Vault watch subject', 403)
      const access = channelAccess(vault, bindingId, caller)
      access.vault('read')
      access.node()
      return { vault, bindingId, caller }
    },
    async onConnect(conn, { vault, bindingId, caller }) {
      let detached = false
      let current: VaultFeed | undefined
      conn.onClose(() => {
        detached = true
        if (current && current.clients.delete(conn)) releaseIfIdle(current)
      })
      conn.onMessage(() => conn.close(1008, 'read_only'))
      try {
        const target = await registry.resolveVaultTarget(vault, bindingId)
        if (detached || stopped) { conn.close(1001, 'stopped'); return }
        const access = channelAccess(vault, bindingId, caller)
        access.node()
        access.vault('read')
        const feed = acquire(target)
        current = feed
        // Notifications may run in the first subscriber's or a writer's async context.
        const deliver = AsyncLocalStorage.bind((change?: VaultChange) => {
          try {
            if (change) {
              const visible = visibleChange(access, change)
              if (visible) send(conn, JSON.stringify({ type: 'changed', ...visible }))
            } else if (feed.ready) {
              access.node()
              access.vault('read')
              send(conn, feed.ready)
            }
          } catch { conn.close(1008, 'vault_access_changed') }
        })
        feed.clients.set(conn, deliver)
        if (feed.ready) deliver()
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
    async wait(target: ResolvedVaultTarget, access: VaultAccess, timeoutMs = 30_000, signal?: AbortSignal) {
      if (signal?.aborted) throw new HelmxError('aborted', 'Vault watch cancelled', 499)
      let cleanup: () => void
      const feed = acquire(target)
      const change = await new Promise<VaultChange | undefined>((resolve, reject) => {
        const abort = () => reject(new HelmxError('aborted', 'Vault watch cancelled', 499))
        const waiter = { reject, resolve: AsyncLocalStorage.bind((event: VaultChange) => {
          try {
            const visible = visibleChange(access, event)
            if (visible) resolve(visible)
          } catch (error) { reject(error) }
        }) }
        feed.waiters.add(waiter)
        const timer = setTimeout(() => resolve(undefined), timeoutMs)
        signal?.addEventListener('abort', abort, { once: true })
        cleanup = () => {
          clearTimeout(timer)
          signal?.removeEventListener('abort', abort)
          feed.waiters.delete(waiter)
          releaseIfIdle(feed)
        }
      }).finally(() => cleanup())
      access.node()
      access.vault('read')
      if (change) change.paths = change.paths.filter(access.canReadNote)
      return {
        vault: target.id, nodeId: target.nodeId, status: change ? 'changed' as const : 'timeout' as const,
        ...(change ?? { paths: [], tree: false, overflow: false }),
      }
    },
    release(id: string, error?: HelmxError) {
      const feed = feeds.get(id)
      if (feed) close(feed, error)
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
        notify(feed, { tree: true, overflow: true, paths: [] })
      }
      if (!result) throw new HelmxError('vault_changed', 'Notes Vault changed during refresh', 409)
      return result
    },
  }
}
