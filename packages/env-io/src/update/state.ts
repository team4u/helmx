/**
 * Atomic release state files: `current.json` and `update-blocked.json`.
 */
import { errorMessageOf } from '@helmx/protocol';
import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { releaseEntries, requiredText, stateObject } from './records.js';
import { atomicWriteJson } from '../atomic-write.js';

export const DEFAULT_BLOCKED_COOLDOWN_MS = 30 * 60_000;

export interface CurrentReleaseRecord {
  hubSwitchId?: string;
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
    throw new Error(`failed to read ${label} (${filePath}): ${code ?? (errorMessageOf(error))}`);
  }
  try {
    return validate(JSON.parse(raw));
  } catch (error) {
    throw new Error(`${label} is corrupt (${filePath}): ${errorMessageOf(error)}`);
  }
}

export function validateCurrentRecord(raw: unknown): CurrentReleaseRecord {
  const rec = stateObject(raw);
  const version = requiredText(rec, 'version', true);
  const updatedAt = requiredText(rec, 'updatedAt', true);
  const entries = releaseEntries(rec.entries);
  if (Object.keys(entries).length === 0) throw new Error('field entries must contain at least one entry path');
  return { version, updatedAt, entries, ...(rec.hubSwitchId === undefined ? {} : { hubSwitchId: requiredText(rec, 'hubSwitchId') }) };
}

function validateBlockedRecord(raw: unknown): BlockedReleaseRecord {
  const rec = stateObject(raw);
  return { version: requiredText(rec, 'version', true), reason: requiredText(rec, 'reason', true), at: requiredText(rec, 'at', true) };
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

function releaseFile<T>(name: string, validate: (raw: unknown) => T) {
  const file = (dir: string) => path.join(dir, name);
  return {
    read: (dir: string) => readStateJson(file(dir), validate, name),
    async write(dir: string, record: T) {
      validate(record);
      await atomicWriteJson(file(dir), record, { mode: 0o600 });
    },
    remove: (dir: string) => fs.rm(file(dir), { force: true }),
  };
}

export const { read: readCurrentRelease, write: writeCurrentRelease, remove: deleteCurrentRelease } = releaseFile('current.json', validateCurrentRecord);
export const { read: readBlockedRelease, write: writeBlockedRelease, remove: clearBlockedRelease } = releaseFile('update-blocked.json', validateBlockedRecord);
