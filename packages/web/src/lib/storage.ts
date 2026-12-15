export type StorageReader = Pick<Storage, 'getItem'>
export type StorageWriter = Pick<Storage, 'setItem'>
export type StorageRemover = Pick<Storage, 'removeItem'>

function resolveStorage(storage?: unknown): Storage | null {
  if (storage === null) return null
  if (storage !== undefined) return storage as Storage
  try {
    if (typeof window !== 'undefined' && window.localStorage !== undefined) return window.localStorage
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis) return globalThis.localStorage ?? null
  } catch {
    return null
  }
  return null
}

export function tryReadStorageItem(key: string, storage?: StorageReader | null): { ok: true; value: string | null } | { ok: false } {
  const store = resolveStorage(storage)
  if (!store || typeof store.getItem !== 'function') return { ok: false }
  try { return { ok: true, value: store.getItem(key) } } catch { return { ok: false } }
}

export const readStorageItem = (key: string, storage?: StorageReader | null): string | null => {
  const res = tryReadStorageItem(key, storage)
  return res.ok ? res.value : null
}

export function writeStorageItem(key: string, value: string, storage?: StorageWriter | null): boolean {
  const store = resolveStorage(storage)
  if (!store || typeof store.setItem !== 'function') return false
  try { store.setItem(key, value); return true } catch { return false }
}

export function removeStorageItem(key: string, storage?: StorageRemover | null): void {
  const store = resolveStorage(storage)
  if (!store || typeof store.removeItem !== 'function') return
  try { store.removeItem(key) } catch { /* storage restricted */ }
}

export function setOrRemoveStorageItem(key: string, value: string | null, storage?: (StorageWriter & StorageRemover) | null): void {
  if (value === null) removeStorageItem(key, storage)
  else writeStorageItem(key, value, storage)
}
