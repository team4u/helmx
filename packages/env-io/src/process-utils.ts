/**
 * Shared cross-process execution primitives using only Node builtins:
 * process liveness, Linux `/proc/<pid>/stat` parsing, UTF-8-safe bounded log readers,
 * and marker-guarded cross-process file locks (`withCrossProcessFileLock`).
 */
import { randomUUID } from 'node:crypto';
import fsp from 'node:fs/promises';
import type { Stats } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { retryTransientFs } from './atomic-write.js';

const DEFAULT_LOCK_POLL_MS = 25;
const DEFAULT_LOCK_SETTLE_GRACE_MS = 2_000;
const DEFAULT_EXIT_POLL_MS = 100;
const DEFAULT_LOG_TAIL_MAX_BYTES = 64 * 1024;
const DEFAULT_LOG_READ_MAX_BYTES = 1_000_000;
const MAX_STALE_BREAK_ATTEMPTS = 8;
const MAX_OWNERSHIP_RETRIES = 8;
const BREAK_MARKER_SUFFIX = '.stale';
const IO_BUSY_TOTAL_MS = 500;
const IO_BUSY_INITIAL_POLL_MS = 5;
const IO_BUSY_MAX_POLL_MS = 50;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const describeError = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const errnoCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException | undefined)?.code;

function annotateError(error: unknown, diagnostic: string): void {
  if (!(error instanceof Error)) return;
  try {
    error.message = `${error.message}${diagnostic}`;
  } catch {
    /* read-only message */
  }
}

/** Fail-closed process liveness check: only `ESRCH` proves death. */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errnoCode(error) !== 'ESRCH';
  }
}

/** Poll until `pid` is no longer alive or `timeoutMs` elapses (returns `true` if exited). */
export async function waitForPidExit(
  pid: number,
  timeoutMs: number,
  isAlive: (pid: number) => boolean = isProcessAlive,
  pollMs: number = DEFAULT_EXIT_POLL_MS,
): Promise<boolean> {
  if (!isAlive(pid)) return true;
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (Date.now() < deadline) {
    await sleep(pollMs);
    if (!isAlive(pid)) return true;
  }
  return !isAlive(pid);
}

function parseLinuxStatNumber(statContent: string, fieldIndex: number): number | null {
  const close = statContent.lastIndexOf(')');
  if (close === -1) return null;
  const raw = statContent.slice(close + 2).trim().split(/\s+/)[fieldIndex];
  if (raw === undefined || !/^\d+$/.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/** Parse field 22 (start time in clock ticks) out of `/proc/<pid>/stat`. */
export const parseLinuxStartTime = (statContent: string): number | null => parseLinuxStatNumber(statContent, 19);

/** Parse field 4 (parent PID) out of `/proc/<pid>/stat`. */
export const parseLinuxPpid = (statContent: string): number | null => parseLinuxStatNumber(statContent, 1);

async function readLinuxProcStat(pid: number, parse: (statContent: string) => number | null): Promise<number | null> {
  if (process.platform !== 'linux' || !Number.isInteger(pid) || pid <= 0) return null;
  try {
    return parse(await fsp.readFile(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return null;
  }
}

export const readProcessStartTime = (pid: number): Promise<number | null> => readLinuxProcStat(pid, parseLinuxStartTime);
export const readProcessPpid = (pid: number): Promise<number | null> => readLinuxProcStat(pid, parseLinuxPpid);

async function openLogForRead(logFile: string): Promise<{ handle: fsp.FileHandle; stat: Stats } | undefined> {
  let handle: fsp.FileHandle;
  try {
    handle = await fsp.open(logFile, 'r');
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (stat.isDirectory()) {
      throw Object.assign(new Error(`EISDIR: illegal operation on a directory, read (${logFile})`), {
        code: 'EISDIR', errno: -21, syscall: 'read', path: logFile,
      });
    }
    return { handle, stat };
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

/** Skip up to 3 leading UTF-8 continuation bytes (`10xxxxxx`) when slicing from a mid-file byte offset. */
export function skipLeadingUtf8Continuation<T extends Uint8Array>(buffer: T): T {
  let start = 0;
  while (start < buffer.length && start < 3 && (buffer[start]! & 0xc0) === 0x80) start += 1;
  return (start > 0 ? buffer.subarray(start) : buffer) as T;
}

function trimTrailingIncompleteUtf8(buffer: Buffer): number {
  const len = buffer.length;
  if (len === 0) return 0;
  let cont = 0;
  while (cont < 3 && cont < len && (buffer[len - 1 - cont]! & 0xc0) === 0x80) cont += 1;
  if (cont === len) return len;
  const leadIdx = len - 1 - cont;
  const lead = buffer[leadIdx]!;
  const expectedLen =
    (lead & 0x80) === 0x00 ? 1 :
    (lead & 0xe0) === 0xc0 ? 2 :
    (lead & 0xf0) === 0xe0 ? 3 :
    (lead & 0xf8) === 0xf0 ? 4 : 0;
  if (expectedLen === 0) return len;
  return len - leadIdx < expectedLen ? leadIdx : len;
}

/** Read at most the last `maxBytes` of `logFile` and return up to `maxLines` non-empty lines. */
export async function readLogTailBounded(
  logFile: string,
  maxLines: number,
  maxBytes: number = DEFAULT_LOG_TAIL_MAX_BYTES,
): Promise<string> {
  if (maxLines <= 0 || maxBytes <= 0) return '';
  const opened = await openLogForRead(logFile);
  if (opened === undefined) return '';
  const { handle, stat } = opened;
  try {
    if (stat.size <= 0) return '';
    const readBytes = Math.min(stat.size, maxBytes);
    const startOffset = stat.size - readBytes;
    const buffer = Buffer.alloc(readBytes);
    const { bytesRead } = await handle.read(buffer, 0, readBytes, startOffset);
    let slice: Buffer<ArrayBufferLike> = buffer.subarray(0, bytesRead);
    if (startOffset > 0) slice = skipLeadingUtf8Continuation(slice);
    let text = slice.toString('utf8');
    if (startOffset > 0) {
      const firstNewline = text.indexOf('\n');
      if (firstNewline !== -1) text = text.slice(firstNewline + 1);
    }
    return text.split(/\r?\n/).filter((line) => line !== '').slice(-maxLines).join('\n');
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** Incrementally read `logFile` from byte `offset`, advancing cleanly on UTF-8 character boundaries. */
export async function readLogFrom(
  logFile: string,
  offset: number,
  maxBytes: number = DEFAULT_LOG_READ_MAX_BYTES,
): Promise<{ text: string; offset: number }> {
  const opened = await openLogForRead(logFile);
  if (opened === undefined) return { text: '', offset };
  const { handle, stat } = opened;
  try {
    if (stat.size <= offset) return { text: '', offset };
    const length = Math.min(stat.size - offset, maxBytes);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, offset);
    if (bytesRead <= 0) return { text: '', offset };
    const rawSlice = buffer.subarray(0, bytesRead);
    const usable = offset + bytesRead < stat.size ? trimTrailingIncompleteUtf8(rawSlice) : bytesRead;
    const finalBytes = usable > 0 ? usable : bytesRead;
    return { text: rawSlice.subarray(0, finalBytes).toString('utf8'), offset: offset + finalBytes };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export interface CrossProcessFileLockOptions {
  waitMs?: number;
  pollMs?: number;
  settleGraceMs?: number;
  staleRecovery?: boolean;
  isAlive?: (pid: number) => boolean;
  onBusy?: (lockPath: string, ownerPid?: number) => Error;
  onCorrupt?: (lockPath: string) => Error;
  onRecovering?: (lockPath: string, markers: string[]) => Error;
  onError?: (lockPath: string, error: unknown, phase: 'create' | 'read') => Error;
  beforeStaleRemoval?: (lockPath: string, stalePid: number) => Promise<void>;
  ioRetryMs?: number;
}

interface LockAttempt {
  readonly lockPath: string;
  readonly owner: string;
  readonly waitMs: number;
  readonly pollMs: number;
  readonly settleGraceMs: number;
  readonly ioRetryMs: number;
  readonly staleRecovery: boolean;
  readonly isAlive: (pid: number) => boolean;
  readonly hooks: CrossProcessFileLockOptions;
  readonly deadline: number;
  staleBreaks: number;
  ownershipRetries: number;
}

type LockDecision = { readonly kind: 'retry-now' } | { readonly kind: 'wait'; readonly delayMs: number };
const RETRY_NOW: LockDecision = { kind: 'retry-now' };

const retryLockIo = <T>(totalMs: number, op: () => Promise<T>): Promise<T> =>
  retryTransientFs(op, {
    totalMs,
    initialPollMs: IO_BUSY_INITIAL_POLL_MS,
    maxPollMs: IO_BUSY_MAX_POLL_MS,
    label: 'transiently locked',
    annotateWhenZeroRetries: true,
  });

async function removeFileWithRetry(file: string, totalMs: number = IO_BUSY_TOTAL_MS): Promise<Error | undefined> {
  try {
    await retryLockIo(totalMs, () => fsp.rm(file, { force: true }));
    return undefined;
  } catch (error) {
    return error instanceof Error ? error : new Error(describeError(error));
  }
}

function describeAge(ageMs: number): string {
  if (ageMs < 1_000) return `${Math.max(0, Math.round(ageMs))}ms`;
  if (ageMs < 60_000) return `${Math.round(ageMs / 1_000)}s`;
  if (ageMs < 3_600_000) return `${Math.round(ageMs / 60_000)}m`;
  if (ageMs < 86_400_000) return `${Math.round(ageMs / 3_600_000)}h`;
  return `${Math.round(ageMs / 86_400_000)}d`;
}

const lockIoError = (a: LockAttempt, error: unknown, phase: 'create' | 'read', msg: string): Error =>
  a.hooks.onError ? a.hooks.onError(a.lockPath, error, phase) : new Error(msg);

const lockBusyError = (a: LockAttempt, ownerPid: number | undefined, msg: string): Error =>
  a.hooks.onBusy ? a.hooks.onBusy(a.lockPath, ownerPid) : new Error(msg);

function lockCorruptError(a: LockAttempt): Error {
  return a.hooks.onCorrupt?.(a.lockPath)
    ?? a.hooks.onBusy?.(a.lockPath)
    ?? new Error(`lock file is corrupt or unowned (${a.lockPath}): cannot determine owner`);
}

function lockRecoveringError(a: LockAttempt, markers: string[]): Error {
  return a.hooks.onRecovering?.(a.lockPath, markers)
    ?? lockBusyError(a, undefined, `stale-lock recovery is in progress (${markers.join(', ')})`);
}

async function publishLockOwner(attempt: LockAttempt): Promise<boolean> {
  const { lockPath, owner } = attempt;
  const tmp = `${lockPath}.${process.pid}.${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`;
  try {
    const handle = await fsp.open(tmp, 'w', 0o600);
    try {
      await handle.writeFile(`${owner}\n`);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fsp.link(tmp, lockPath);
    return true;
  } catch (error) {
    const code = errnoCode(error);
    if (code === 'EEXIST') return false;
    if (code === 'EXDEV' || code === 'ENOSYS' || code === 'EPERM' || code === 'EINVAL') {
      try {
        await fsp.writeFile(lockPath, `${owner}\n`, { flag: 'wx', mode: 0o600 });
        return true;
      } catch (fbErr) {
        if (errnoCode(fbErr) === 'EEXIST') return false;
        throw fbErr;
      }
    }
    throw error;
  } finally {
    await fsp.rm(tmp, { force: true }).catch(() => undefined);
  }
}

async function readLockFile(attempt: LockAttempt): Promise<string | undefined> {
  try {
    return await retryLockIo(attempt.ioRetryMs, () => fsp.readFile(attempt.lockPath, 'utf8'));
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return undefined;
    throw lockIoError(attempt, error, 'read', `failed to read lock file (${attempt.lockPath}): ${describeError(error)}`);
  }
}

async function listLiveBreakMarkers(attempt: LockAttempt): Promise<Array<{ markerPath: string; pid: number }>> {
  const dir = path.dirname(attempt.lockPath);
  const prefix = `${path.basename(attempt.lockPath)}.`;
  let names: string[];
  try {
    names = await fsp.readdir(dir);
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return [];
    throw lockIoError(attempt, error, 'read', `failed to list the lock directory (${dir}): ${describeError(error)}`);
  }
  const live: Array<{ markerPath: string; pid: number }> = [];
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith(BREAK_MARKER_SUFFIX)) continue;
    const pid = Number(name.slice(prefix.length, -BREAK_MARKER_SUFFIX.length).split('.')[0]);
    if (Number.isSafeInteger(pid) && pid > 0 && attempt.isAlive(pid)) {
      live.push({ markerPath: path.join(dir, name), pid });
    }
  }
  return live;
}

async function confirmLockOwnership(attempt: LockAttempt): Promise<boolean> {
  const until = attempt.waitMs > 0 ? attempt.deadline : Date.now() + attempt.settleGraceMs;
  for (;;) {
    const blockers = await listLiveBreakMarkers(attempt);
    if (blockers.length === 0) break;
    if (Date.now() >= until) {
      const described = await Promise.all(
        blockers.map(async ({ markerPath, pid }) => {
          try {
            const { mtimeMs } = await fsp.stat(markerPath);
            return `${markerPath} (pid ${pid}, ${describeAge(Date.now() - mtimeMs)} old)`;
          } catch {
            return markerPath;
          }
        }),
      );
      throw lockRecoveringError(attempt, described);
    }
    await sleep(attempt.pollMs);
  }
  const raw = await readLockFile(attempt);
  return raw !== undefined && raw.trim() === attempt.owner;
}

async function breakStaleLock(attempt: LockAttempt, pid: number): Promise<LockDecision> {
  attempt.staleBreaks += 1;
  if (attempt.staleBreaks > MAX_STALE_BREAK_ATTEMPTS) {
    throw lockIoError(
      attempt,
      new Error(`unable to clear stale lock held by dead pid ${pid}`),
      'create',
      `unable to clear stale lock file (${attempt.lockPath}) held by dead pid ${pid}`,
    );
  }
  const marker = `${attempt.lockPath}.${process.pid}.${randomUUID()}${BREAK_MARKER_SUFFIX}`;
  try {
    await fsp.writeFile(marker, `${attempt.owner}\n`, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    const cleanupFailure = await removeFileWithRetry(marker, attempt.ioRetryMs);
    if (cleanupFailure !== undefined) {
      annotateError(
        error,
        `; removing the partially created break marker also failed (${marker}: ${describeError(cleanupFailure)}); acquirers will keep waiting for that marker while pid ${process.pid} is alive, remove it manually`,
      );
    }
    throw lockIoError(
      attempt,
      error,
      'create',
      `failed to create stale-lock break marker (${marker}): ${describeError(error)}${cleanupFailure === undefined ? ' (no marker left behind)' : ''}`,
    );
  }
  let staleRemoved = false;
  let decision: LockDecision = RETRY_NOW;
  let bodyError: unknown;
  try {
    const raw = await readLockFile(attempt);
    if (raw !== undefined) {
      const head = raw.trim().split(/\s+/)[0] ?? '';
      const currentPid = /^\d+$/.test(head) ? Number(head) : NaN;
      if (!(Number.isSafeInteger(currentPid) && currentPid > 0 && !attempt.isAlive(currentPid))) {
        decision = { kind: 'wait', delayMs: attempt.pollMs };
      } else {
        await attempt.hooks.beforeStaleRemoval?.(attempt.lockPath, currentPid);
        const removalFailure = await removeFileWithRetry(attempt.lockPath, attempt.ioRetryMs);
        if (removalFailure !== undefined) {
          throw lockIoError(attempt, removalFailure, 'create', `failed to clear stale lock (${attempt.lockPath}): ${describeError(removalFailure)}`);
        }
        staleRemoved = true;
      }
    }
  } catch (error) {
    bodyError = error;
  }
  const markerFailure = await removeFileWithRetry(marker, attempt.ioRetryMs);
  if (markerFailure !== undefined) {
    const consequence = `acquirers will keep waiting for it while pid ${process.pid} is alive; remove it manually`;
    if (bodyError !== undefined) {
      annotateError(bodyError, `; removing the break marker also failed (${marker}: ${describeError(markerFailure)}); ${consequence}`);
    } else {
      const headline = `${staleRemoved ? 'stale lock removed but the' : 'the'} break marker cannot be deleted`;
      const cause = describeError(markerFailure);
      annotateError(markerFailure, `; ${headline} (${marker}); ${consequence}`);
      bodyError = lockIoError(attempt, markerFailure, 'create', `${headline} (${marker}: ${cause}); ${consequence}`);
    }
  }
  if (bodyError !== undefined) throw bodyError;
  return decision;
}

async function inspectHeldLock(attempt: LockAttempt): Promise<LockDecision> {
  if (!attempt.staleRecovery) {
    if (Date.now() >= attempt.deadline) throw lockBusyError(attempt, undefined, `lock file already exists (${attempt.lockPath})`);
    return { kind: 'wait', delayMs: attempt.pollMs };
  }
  const raw = await readLockFile(attempt);
  if (raw === undefined) return RETRY_NOW;
  const head = raw.trim().split(/\s+/)[0] ?? '';
  if (!/^\d+$/.test(head)) {
    if (attempt.waitMs <= 0) throw lockCorruptError(attempt);
    let mtimeMs: number | undefined;
    try {
      mtimeMs = (await retryLockIo(attempt.ioRetryMs, () => fsp.stat(attempt.lockPath))).mtimeMs;
    } catch (error) {
      if (errnoCode(error) === 'ENOENT') return RETRY_NOW;
      throw lockIoError(attempt, error, 'read', `failed to stat lock file (${attempt.lockPath}): ${describeError(error)}`);
    }
    if (Date.now() - mtimeMs < attempt.settleGraceMs && Date.now() < attempt.deadline) {
      return { kind: 'wait', delayMs: attempt.pollMs * 4 };
    }
    throw lockCorruptError(attempt);
  }
  const pid = Number(head);
  if (Number.isSafeInteger(pid) && pid > 0 && !attempt.isAlive(pid)) return await breakStaleLock(attempt, pid);
  if (Date.now() >= attempt.deadline) {
    throw lockBusyError(attempt, pid, `lock file is held by pid ${pid} (${attempt.lockPath})`);
  }
  return { kind: 'wait', delayMs: attempt.pollMs };
}

async function releaseLock(attempt: LockAttempt): Promise<Error | undefined> {
  let current: string;
  try {
    current = await retryLockIo(attempt.ioRetryMs, () => fsp.readFile(attempt.lockPath, 'utf8'));
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return undefined;
    return error instanceof Error ? error : new Error(describeError(error));
  }
  if (current.trim() !== attempt.owner) return undefined;
  return await removeFileWithRetry(attempt.lockPath, attempt.ioRetryMs);
}

/** Exclusive cross-process file lock with atomic publish, marker-guarded dead-PID stale recovery, and CAS release. */
export async function withCrossProcessFileLock<T>(
  lockPath: string,
  fn: () => Promise<T>,
  options: CrossProcessFileLockOptions = {},
): Promise<T> {
  const waitMs = Math.max(0, options.waitMs ?? 0);
  const attempt: LockAttempt = {
    lockPath,
    owner: `${process.pid} ${randomUUID()}`,
    waitMs,
    pollMs: Math.max(5, options.pollMs ?? DEFAULT_LOCK_POLL_MS),
    settleGraceMs: Math.max(0, options.settleGraceMs ?? DEFAULT_LOCK_SETTLE_GRACE_MS),
    ioRetryMs: Math.max(0, options.ioRetryMs ?? IO_BUSY_TOTAL_MS),
    staleRecovery: options.staleRecovery !== false,
    isAlive: options.isAlive ?? isProcessAlive,
    hooks: options,
    deadline: Date.now() + waitMs,
    staleBreaks: 0,
    ownershipRetries: 0,
  };

  await fsp.mkdir(path.dirname(lockPath), { recursive: true });
  for (;;) {
    let published: boolean;
    try {
      published = await publishLockOwner(attempt);
    } catch (error) {
      throw lockIoError(attempt, error, 'create', `failed to create lock file (${attempt.lockPath}): ${describeError(error)}`);
    }
    if (published) {
      try {
        if (await confirmLockOwnership(attempt)) break;
      } catch (error) {
        const releaseFailure = await releaseLock(attempt);
        if (releaseFailure !== undefined) {
          annotateError(
            error,
            `; releasing the published lock also failed (${attempt.lockPath} may still carry pid ${process.pid}: ${describeError(releaseFailure)})`,
          );
        }
        throw error;
      }
      attempt.ownershipRetries += 1;
      if (attempt.ownershipRetries > MAX_OWNERSHIP_RETRIES) {
        throw lockIoError(
          attempt,
          new Error(`lock ownership was displaced ${MAX_OWNERSHIP_RETRIES} times by concurrent stale recovery`),
          'create',
          `unable to confirm lock ownership (${attempt.lockPath}): repeatedly displaced by concurrent stale recovery`,
        );
      }
      await sleep(attempt.pollMs);
      continue;
    }
    const decision = await inspectHeldLock(attempt);
    if (decision.kind === 'wait') await sleep(decision.delayMs);
  }
  try {
    return await fn();
  } finally {
    await releaseLock(attempt);
  }
}
