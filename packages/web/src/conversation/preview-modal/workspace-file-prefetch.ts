/**
 * Short-lived one-shot prefetch cache for verified workspace/node file previews.
 *
 * When a user clicks any file link, the opener fetches the file once with `scope: 'node'`
 * before opening the right-stage preview (so missing files toast in place instead of
 * popping an error tab). On success, the fetched `Blob` + server headers are stored here
 * for immediate one-shot consumption by `useWorkspaceFilePreview` (zero double-fetch).
 */
import type { WorkspaceFileFetchResult } from '../../lib/api.js'

const PREFETCH_TTL_MS = 5_000
const MAX_PREFETCH_ENTRIES = 8

interface PrefetchEntry {
  readonly result: WorkspaceFileFetchResult
  readonly expiresAt: number
}

const cache = new Map<string, PrefetchEntry>()

function makeKey(conversationId: number, path: string): string {
  return `${conversationId}:${path}`
}

function pruneExpired(now: number): void {
  for (const [key, entry] of cache) {
    if (entry.expiresAt <= now) cache.delete(key)
  }
}

export function primeWorkspaceFilePrefetch(
  conversationId: number,
  path: string,
  result: WorkspaceFileFetchResult,
  now = Date.now(),
): void {
  pruneExpired(now)
  const key = makeKey(conversationId, path)
  cache.delete(key)
  if (cache.size >= MAX_PREFETCH_ENTRIES) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(key, { result, expiresAt: now + PREFETCH_TTL_MS })
}

export function consumeWorkspaceFilePrefetch(
  conversationId: number,
  path: string,
  now = Date.now(),
): WorkspaceFileFetchResult | undefined {
  const key = makeKey(conversationId, path)
  const entry = cache.get(key)
  if (entry === undefined) return undefined
  cache.delete(key)
  if (entry.expiresAt <= now) return undefined
  return entry.result
}

export function clearWorkspaceFilePrefetch(): void {
  cache.clear()
}
