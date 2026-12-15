import { readStorageItem, writeStorageItem, type StorageReader, type StorageWriter } from '../lib/storage.js'

export const SPLIT_RATIO_STORAGE_KEY = 'helmx:split-ratio'
export const DEFAULT_SPLIT_RATIO = 0.5
export const COMPACT_WORKBENCH_SPLIT_RATIO = 0.58
export const MIN_SPLIT_RATIO = 0.28
export const MAX_SPLIT_RATIO = 0.72
export const SPLIT_RATIO_STEP = 0.05

export const clampSplitRatio = (raw: number): number =>
  Number.isFinite(raw) ? Math.round(Math.min(MAX_SPLIT_RATIO, Math.max(MIN_SPLIT_RATIO, raw)) * 10_000) / 10_000 : DEFAULT_SPLIT_RATIO

export const stepSplitRatio = (current: number, delta: number): number => clampSplitRatio(current + delta)

export function hasStoredSplitRatio(storage?: StorageReader | null): boolean {
  const raw = readStorageItem(SPLIT_RATIO_STORAGE_KEY, storage)
  return raw !== null && raw.trim() !== '' && Number.isFinite(Number(raw))
}

export function loadSplitRatio(storage?: StorageReader | null): number {
  const raw = readStorageItem(SPLIT_RATIO_STORAGE_KEY, storage)
  return raw === null || raw.trim() === '' ? DEFAULT_SPLIT_RATIO : clampSplitRatio(Number(raw))
}

export function saveSplitRatio(ratio: number, storage?: StorageWriter | null): number {
  const clamped = clampSplitRatio(ratio)
  writeStorageItem(SPLIT_RATIO_STORAGE_KEY, String(clamped), storage)
  return clamped
}
