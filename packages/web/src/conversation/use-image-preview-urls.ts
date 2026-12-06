/**
 * Pure hook managing `URL.createObjectURL` thumbnails for local `File` attachments:
 * - creates object URLs only for `image/*` MIME types when `URL.createObjectURL` is available (SSR-safe);
 * - reuses URLs across renders for unchanged `(key, file)` pairs;
 * - revokes removed URLs on change immediately and binds remaining URL cleanup to
 *   `useKeepAliveCleanup` so `<Activity mode="hidden">` tab switches preserve draft thumbnails
 *   while real unmount / frame eviction revokes every remaining URL deterministically.
 */
import { useEffect, useRef, useState } from 'react'
import { useKeepAliveCleanup } from '@helmx/ui'

export interface ImagePreviewSourceItem {
  readonly key: string
  readonly file?: File
  readonly mimeType: string
}

interface CachedPreviewEntry {
  readonly file: File
  readonly url: string
}

const EMPTY_PREVIEW_MAP: ReadonlyMap<string, string> = new Map()

function canCreateObjectUrl(): boolean {
  return typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
}

function revokeObjectUrlSafely(url: string): void {
  if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    URL.revokeObjectURL(url)
  }
}

export function useLocalFilePreviewUrls(
  items: ReadonlyArray<ImagePreviewSourceItem>,
): ReadonlyMap<string, string> {
  const cacheRef = useRef(new Map<string, CachedPreviewEntry>())
  const [urlMap, setUrlMap] = useState<ReadonlyMap<string, string>>(EMPTY_PREVIEW_MAP)

  useEffect(() => {
    const cache = cacheRef.current
    if (!canCreateObjectUrl()) {
      if (cache.size > 0) {
        for (const entry of cache.values()) revokeObjectUrlSafely(entry.url)
        cache.clear()
      }
      setUrlMap((prev) => (prev.size === 0 ? prev : EMPTY_PREVIEW_MAP))
      return
    }

    const activeKeys = new Set<string>()
    let changed = false

    for (const item of items) {
      if (item.file === undefined || !item.mimeType.toLowerCase().startsWith('image/')) continue
      activeKeys.add(item.key)
      const prev = cache.get(item.key)
      if (prev !== undefined && prev.file === item.file) continue
      if (prev !== undefined) revokeObjectUrlSafely(prev.url)
      const url = URL.createObjectURL(item.file)
      cache.set(item.key, { file: item.file, url })
      changed = true
    }

    for (const [key, entry] of cache.entries()) {
      if (!activeKeys.has(key)) {
        revokeObjectUrlSafely(entry.url)
        cache.delete(key)
        changed = true
      }
    }

    if (!changed) return
    if (cache.size === 0) {
      setUrlMap(EMPTY_PREVIEW_MAP)
    } else {
      const next = new Map<string, string>()
      for (const [key, entry] of cache.entries()) {
        next.set(key, entry.url)
      }
      setUrlMap(next)
    }
  }, [items])

  useKeepAliveCleanup(() => {
    const cache = cacheRef.current
    for (const entry of cache.values()) {
      revokeObjectUrlSafely(entry.url)
    }
    cache.clear()
  })

  return urlMap
}
