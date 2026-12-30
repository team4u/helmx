import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { errorMessageOf } from '@helmx/protocol';
import { atomicWriteJson } from '../atomic-write.js';
import { readHubControlRecord } from '../control.js';
import { isProcessAlive } from '../process-utils.js';
import { assertHubCandidate, assertHubDataFormats, checkHubReleaseData, HUB_DATA_FORMATS, readHubGeneration, withHubWriterLock } from './hub-data.js';
import { requiredText, stateObject } from './records.js';
import { clearBlockedRelease, readCurrentRelease, readStateJson, requireReleaseEntry, validateCurrentRecord, writeBlockedRelease, writeCurrentRelease, type CurrentReleaseRecord } from './state.js';

const journalFile = 'hub-switch.json';
const phases = ['checking', 'aborted', 'switching', 'committed', 'start_failed', 'started'] as const;
type Phase = typeof phases[number];

async function syncDirectory(root: string) {
  if (process.platform === 'win32') return;
  const dir = await fs.open(root, 'r');
  try { await dir.sync(); } finally { await dir.close(); }
}

/** Call under the lifecycle lock before stopping or spawning, and again in the Hub before opening storage. */
export async function assertHubSwitch(root: string, current: CurrentReleaseRecord | null, dataDir: string) {
  const journal = await readStateJson(path.join(root, journalFile), raw => {
    const record = stateObject(raw);
    const phase = requiredText(record, 'phase') as Phase;
    if (!phases.includes(phase)) throw new Error('unknown phase');
    assertHubDataFormats(record.formats);
    const target = validateCurrentRecord(record.target);
    const previous = record.previous === null ? null : validateCurrentRecord(record.previous);
    if (!target.hubSwitchId) throw new Error('missing target switch ID');
    const generation = record.generation === null ? null : requiredText(record, 'generation');
    return { phase, target, previous, dataDir: requiredText(record, 'dataDir'), generation };
  }, journalFile);
  if (!journal) {
    if (current?.hubSwitchId) throw new Error(`missing ${journalFile} for current.json. Verify program and data together before recovery.`);
    return;
  }
  const { phase, previous, target, generation } = journal;
  const expected = phase === 'aborted' ? previous : target;
  if (phase === 'checking' || phase === 'switching' || !isDeepStrictEqual(current, expected)) {
    throw new Error(`unresolved ${journalFile} (${phase}). Verify current.json and the data directory before recovery.`);
  }
  if (!expected) return; // A rejected first install has no existing program/data pair to pin.
  if (journal.dataDir !== dataDir) throw new Error(`Hub data directory differs from ${journalFile} (${journal.dataDir})`);
  const actual = await readHubGeneration(dataDir);
  if (actual !== generation && !(generation === null && actual === current?.hubSwitchId)) {
    throw new Error(`Hub data generation differs from ${journalFile}. Verify the program/data pair.`);
  }
}

export interface CommitHubSwitchOptions<TStarted> {
  root: string;
  dataDir: string;
  env: NodeJS.ProcessEnv;
  targetVersion: string;
  targetEntryPath: string;
  previousRecord: CurrentReleaseRecord | null;
  shouldStart: boolean;
  stopPrevious?: () => Promise<void>;
  startRelease: (release: { version: string; entryPath: string; phase: 'target' | 'rollback' }) => Promise<TStarted>;
  onLog?: (message: string) => void;
  checkTimeoutMs?: number;
}

/** No normal candidate process exists until both the pointer and the commit are durable. */
export async function commitAndSwitchHubRelease<TStarted>(options: CommitHubSwitchOptions<TStarted>): Promise<{ started: TStarted | undefined }> {
  const { root, dataDir, env, previousRecord: previous, targetEntryPath, targetVersion, onLog } = options;
  const target = { hubSwitchId: randomUUID(), version: targetVersion, updatedAt: new Date().toISOString(), entries: { entryPath: targetEntryPath } };
  if (!path.isAbsolute(dataDir)) throw new Error('Hub data directory must be absolute');
  if (!isDeepStrictEqual(previous, await readCurrentRelease(root))) throw new Error('current.json changed while staging');
  await assertHubSwitch(root, previous, dataDir);
  await assertHubCandidate(targetEntryPath, targetVersion);
  const originalGeneration = await readHubGeneration(dataDir);
  await options.stopPrevious?.();

  const block = async (reason: string) => {
    try { await writeBlockedRelease(root, { version: targetVersion, reason: reason.slice(0, 500), at: new Date().toISOString() }); }
    catch (error) { onLog?.(`warning: failed to record blocked release: ${errorMessageOf(error)}`); }
  };
  const record = async (phase: Phase, generation: string | null) => {
    await atomicWriteJson(path.join(root, journalFile), {
      phase, previous, target, dataDir, generation, formats: HUB_DATA_FORMATS, at: new Date().toISOString(),
    }, { mode: 0o600 });
    await syncDirectory(root);
  };
  const check = (entry: string, version: string) => checkHubReleaseData(entry, version, dataDir, env, options.checkTimeoutMs);
  const result = await withHubWriterLock(dataDir, async () => {
    const control = await readHubControlRecord(dataDir);
    if (control && isProcessAlive(control.pid)) throw new Error(`Hub writer pid ${control.pid} is still active`);
    await assertHubSwitch(root, previous, dataDir);
    const generation = await readHubGeneration(dataDir);
    if (generation !== originalGeneration) throw new Error('Hub data generation changed during shutdown. Verify the program/data pair.');
    await record('checking', generation);
    try {
      if (await check(targetEntryPath, targetVersion) !== generation) throw new Error('data generation changed during check');
    } catch (error) {
      await block(`pre-commit check failed: ${errorMessageOf(error)}`);
      if (await readHubGeneration(dataDir) !== generation || !isDeepStrictEqual(previous, await readCurrentRelease(root))) throw error;
      await record('aborted', generation);
      if (!options.stopPrevious || !previous) throw error;
      const entryPath = requireReleaseEntry(previous, 'entryPath');
      try {
        if (await check(entryPath, previous.version) !== generation) throw new Error('data generation changed');
      } catch (proofError) {
        throw new Error(`${errorMessageOf(error)}. Previous release could not be verified: ${errorMessageOf(proofError)}. Hub left stopped.`);
      }
      return { error, entryPath, version: previous.version };
    }
    // A crash between these writes leaves 'switching'. Never infer a commit from current.json alone.
    if (!isDeepStrictEqual(previous, await readCurrentRelease(root))) throw new Error('current.json changed during check');
    await record('switching', generation);
    await writeCurrentRelease(root, target);
    await syncDirectory(root);
    await record('committed', generation);
    return { generation };
  });
  if (result.entryPath !== undefined) {
    try { await options.startRelease({ version: result.version, entryPath: result.entryPath, phase: 'rollback' }); }
    catch (error) { throw new Error(`${errorMessageOf(result.error)}. Previous Hub restart failed: ${errorMessageOf(error)}`); }
    throw new Error(`${errorMessageOf(result.error)}. Previous Hub ${result.version} restarted after verification.`);
  }
  let started: TStarted | undefined;
  if (options.shouldStart) {
    try {
      started = await options.startRelease({ version: targetVersion, entryPath: targetEntryPath, phase: 'target' });
    } catch (error) {
      const message = `Hub ${targetVersion} committed, startup failed. Automatic rollback disabled. Repair forward: ${errorMessageOf(error)}`;
      await block(message);
      try { await record('start_failed', result.generation); } catch (e) { onLog?.(`failed to record startup failure: ${errorMessageOf(e)}`); }
      throw new Error(message, { cause: error });
    }
    await assertHubSwitch(root, await readCurrentRelease(root), dataDir);
    await record('started', await readHubGeneration(dataDir));
  }
  try { await clearBlockedRelease(root); } catch (e) { onLog?.(`warning: hub ${targetVersion} started, but failed to clear update-blocked.json: ${errorMessageOf(e)}`); }
  return { started };
}
