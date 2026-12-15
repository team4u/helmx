/**
 * Atomic release state files: `current.json` and `update-blocked.json`.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { atomicWriteJson } from '../atomic-write.js';

export const DEFAULT_BLOCKED_COOLDOWN_MS = 30 * 60_000;

export interface CurrentReleaseRecord {
  version: string;
  updatedAt: string;
  entries: Record<string, string>;
}

export interface BlockedReleaseRecord {
  version: string;
  reason: string;
  at: string;
}

/** Read and validate a JSON state file (`null` only on `ENOENT`; corrupt/unreadable files throw). */
export async function readStateJson<T>(filePath: string, validate: (raw: unknown) => T, label: string): Promise<T | null> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    throw new Error(`failed to read ${label} (${filePath}): ${code ?? (error instanceof Error ? error.message : String(error))}`);
  }
  try {
    return validate(JSON.parse(raw));
  } catch (error) {
    throw new Error(`${label} is corrupt (${filePath}): ${error instanceof Error ? error.message : String(error)}`);
  }
}

function asJsonObject(raw: unknown): Record<string, unknown> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('expected JSON object');
  return raw as Record<string, unknown>;
}

function requireString(raw: Record<string, unknown>, key: string): string {
  const value = raw[key];
  if (typeof value !== 'string' || value === '') throw new Error(`field ${key} is missing or not a non-empty string`);
  return value;
}

function validateCurrentRecord(raw: unknown): CurrentReleaseRecord {
  const rec = asJsonObject(raw);
  const version = requireString(rec, 'version');
  const updatedAt = requireString(rec, 'updatedAt');
  const val = rec['entries'];
  if (val === null || typeof val !== 'object' || Array.isArray(val)) throw new Error('field entries is missing or not an object');
  const entries: Record<string, string> = {};
  for (const [key, entry] of Object.entries(val)) {
    if (typeof entry !== 'string' || entry === '') throw new Error(`field entries.${key} is missing or not a non-empty string`);
    entries[key] = entry;
  }
  if (Object.keys(entries).length === 0) throw new Error('field entries must contain at least one entry path');
  return { version, updatedAt, entries };
}

function validateBlockedRecord(raw: unknown): BlockedReleaseRecord {
  const rec = asJsonObject(raw);
  return { version: requireString(rec, 'version'), reason: requireString(rec, 'reason'), at: requireString(rec, 'at') };
}

export function requireReleaseEntry(record: Pick<CurrentReleaseRecord, 'entries'>, key: string, context = 'current.json'): string {
  const value = record.entries[key];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`${context} entries.${key} is missing or invalid (got ${JSON.stringify(record.entries)})`);
  }
  return value;
}

export function resolveBlockedCooldownMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.HELMX_UPGRADE_BLOCK_COOLDOWN_MS;
  if (!raw) return DEFAULT_BLOCKED_COOLDOWN_MS;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`invalid HELMX_UPGRADE_BLOCK_COOLDOWN_MS: "${raw}" (expected a positive integer)`);
  }
  return parsed;
}

export function remainingBlockedCooldownMs(
  blocked: Pick<BlockedReleaseRecord, 'version' | 'at'> | null,
  version: string,
  now: Date = new Date(),
  cooldownMs: number = DEFAULT_BLOCKED_COOLDOWN_MS,
): number {
  if (blocked === null || blocked.version !== version) return 0;
  const at = Date.parse(blocked.at);
  if (!Number.isFinite(at)) return cooldownMs;
  const elapsed = now.getTime() - at;
  return elapsed >= cooldownMs ? 0 : Math.min(cooldownMs, Math.max(1, Math.ceil(cooldownMs - elapsed)));
}

export const isBlockedVersionActive = (
  blocked: Pick<BlockedReleaseRecord, 'version' | 'at'> | null,
  version: string,
  now: Date = new Date(),
  cooldownMs: number = DEFAULT_BLOCKED_COOLDOWN_MS,
): boolean => remainingBlockedCooldownMs(blocked, version, now, cooldownMs) > 0;

const currentPath = (dir: string) => path.join(dir, 'current.json');
const blockedPath = (dir: string) => path.join(dir, 'update-blocked.json');

export const readCurrentRelease = (stateDir: string) => readStateJson(currentPath(stateDir), validateCurrentRecord, 'current.json');
export async function writeCurrentRelease(stateDir: string, record: CurrentReleaseRecord): Promise<void> {
  validateCurrentRecord(record);
  await atomicWriteJson(currentPath(stateDir), record, { mode: 0o600 });
}
export async function deleteCurrentRelease(stateDir: string): Promise<void> {
  await fs.rm(currentPath(stateDir), { force: true });
}
export const readBlockedRelease = (stateDir: string) => readStateJson(blockedPath(stateDir), validateBlockedRecord, 'update-blocked.json');
export async function writeBlockedRelease(stateDir: string, record: BlockedReleaseRecord): Promise<void> {
  validateBlockedRecord(record);
  await atomicWriteJson(blockedPath(stateDir), record, { mode: 0o600 });
}
export async function clearBlockedRelease(stateDir: string): Promise<void> {
  await fs.rm(blockedPath(stateDir), { force: true });
}
