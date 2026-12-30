import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import { lstat } from 'node:fs/promises';
import { withCrossProcessFileLock } from '../process-utils.js';
import { requiredText, stateObject } from './records.js';
import { readStateJson } from './state.js';
import { runControlledProcess } from './process-runner.js';

// A release may only open the exact format it writes. No conversion steps exist.
const exact = (version: number) => ({ version, read: [version], write: [version] });
export const HUB_DATA_FORMATS = {
  baseline: 1,
  core: exact(1),
  durable: exact(3),
  pluginStorage: exact(1),
  configuration: exact(1),
  ledger: exact(1),
  encryption: exact(1),
};

export function assertHubDataFormats(value: unknown): void {
  if (!isDeepStrictEqual(value, HUB_DATA_FORMATS)) {
    throw new Error('unsupported Hub data formats (expected baseline 1, exact read/write match required). Cross-format updates are unavailable.');
  }
}

export const HUB_DATA_FILE = 'data-format.json';
export const HUB_WRITER_LOCK = 'hub-writer.lock';
export const withHubWriterLock = <T>(dataDir: string, fn: () => Promise<T>) =>
  withCrossProcessFileLock(path.join(dataDir, HUB_WRITER_LOCK), fn);

export async function readHubGeneration(dataDir: string): Promise<string | null> {
  const file = path.join(dataDir, HUB_DATA_FILE);
  const stat = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!stat) return null;
  if (!stat.isFile()) throw new Error(`${HUB_DATA_FILE} must be a regular file`);
  return readStateJson(file, raw => {
    const record = stateObject(raw);
    assertHubDataFormats(record.formats);
    const generation = requiredText(record, 'generation');
    if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(generation)) throw new Error('invalid data generation');
    return generation;
  }, HUB_DATA_FILE);
}

export async function assertHubCandidate(entryPath: string, version: string): Promise<void> {
  const manifest = await readStateJson(path.join(path.dirname(entryPath), 'manifest.json'), stateObject, 'manifest.json');
  if (!manifest || manifest.version !== version || manifest.formatVersion !== 1 || path.basename(entryPath) !== 'start.mjs') {
    throw new Error(`invalid Hub payload manifest for ${version} (${entryPath})`);
  }
  assertHubDataFormats(manifest.dataFormats);
  if (stateObject(manifest.entries).hubDataCheck !== 'node_modules/@helmx/hub/dist/data-check.js') {
    throw new Error(`Hub ${version} has no independent read-only data check`);
  }
}

export async function checkHubReleaseData(entryPath: string, version: string, dataDir: string, env: NodeJS.ProcessEnv, timeoutMs = 120_000) {
  await assertHubCandidate(entryPath, version);
  const generation = await readHubGeneration(dataDir);
  const result = await runControlledProcess(process.execPath, [entryPath, 'check-data'], {
    cwd: process.cwd(), timeoutMs, env: { ...env, HELMX_DATA_DIR: dataDir }, maxOutputChars: 16_384,
  });
  if (result.timedOut || result.code !== 0) {
    throw new Error(`Hub ${version} read-only data check ${result.timedOut ? 'timed out' : 'failed'}: ${result.stderr.trim()}`);
  }
  const line = result.stdout.trimEnd().split('\n').at(-1);
  const expected = { version, dataDir, generation, formats: HUB_DATA_FORMATS };
  let report: unknown;
  try { report = JSON.parse(line ?? ''); } catch { throw new Error(`Hub ${version} did not return a data check report`); }
  if (!isDeepStrictEqual(report, expected) || await readHubGeneration(dataDir) !== generation) {
    throw new Error(`Hub ${version} read-only data check did not confirm the expected release and data generation`);
  }
  return generation;
}
