import { readStorageItem, writeStorageItem, type StorageReader, type StorageWriter } from '../lib/storage.js'

export const OMNIBOX_FRECENCY_STORAGE_KEY = 'helmx:omnibox-frecency'
export const MAX_OMNIBOX_FRECENCY_ENTRIES = 32
export const MAX_FRECENCY_BONUS = 45
const HALF_LIFE_MS = 7 * 24 * 60 * 60 * 1000

export interface FrecencyEntry { id: string; count: number; lastUsedAt: number }

function isValidFrecencyEntry(raw: unknown): raw is FrecencyEntry {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return false
  const rec = raw as Record<string, unknown>
  return typeof rec['id'] === 'string' && rec['id'].trim() !== '' && rec['id'].length <= 256
    && typeof rec['count'] === 'number' && Number.isFinite(rec['count']) && rec['count'] >= 1
    && typeof rec['lastUsedAt'] === 'number' && Number.isFinite(rec['lastUsedAt']) && rec['lastUsedAt'] >= 0
}

function normalizeEntries(entries: ReadonlyArray<FrecencyEntry>): FrecencyEntry[] {
  const byId = new Map<string, FrecencyEntry>()
  for (const e of entries) {
    const prev = byId.get(e.id)
    if (prev === undefined || e.lastUsedAt > prev.lastUsedAt) {
      byId.set(e.id, { id: e.id, count: Math.max(1, Math.min(1000, Math.floor(e.count))), lastUsedAt: Math.floor(e.lastUsedAt) })
    }
  }
  return [...byId.values()]
    .sort((a, b) => b.lastUsedAt - a.lastUsedAt || b.count - a.count || a.id.localeCompare(b.id))
    .slice(0, MAX_OMNIBOX_FRECENCY_ENTRIES)
}

export function loadFrecencyEntries(storage?: StorageReader | null): FrecencyEntry[] {
  const raw = readStorageItem(OMNIBOX_FRECENCY_STORAGE_KEY, storage)
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? normalizeEntries(parsed.filter(isValidFrecencyEntry)) : []
  } catch { return [] }
}

export function recordFrecencyUse(
  entries: ReadonlyArray<FrecencyEntry>,
  id: string,
  nowMs: number = Date.now(),
  storage?: StorageWriter | null,
): FrecencyEntry[] {
  const trimmed = id.trim()
  if (trimmed === '' || trimmed.length > 256) return [...entries]
  const existing = entries.find((item) => item.id === trimmed)
  const next = normalizeEntries([
    ...entries.filter((item) => item.id !== trimmed),
    { id: trimmed, count: Math.min(1000, (existing?.count ?? 0) + 1), lastUsedAt: Math.floor(nowMs) },
  ])
  writeStorageItem(OMNIBOX_FRECENCY_STORAGE_KEY, JSON.stringify(next), storage)
  return next
}

export function indexFrecencyEntries(entries: ReadonlyArray<FrecencyEntry>): ReadonlyMap<string, FrecencyEntry> {
  return new Map(entries.map((entry) => [entry.id, entry] as const))
}

export function computeFrecencyBonus(entry: FrecencyEntry | undefined, nowMs: number = Date.now()): number {
  if (entry === undefined) return 0
  const decay = Math.pow(0.5, Math.max(0, nowMs - entry.lastUsedAt) / HALF_LIFE_MS)
  return Math.min(MAX_FRECENCY_BONUS, Math.round(Math.log2(entry.count + 1) * 14 * decay * 10) / 10)
}
