/**
 * Shared SQLite `HelmxStore`, temp directory, profile, and skill fixtures for `@helmx/kernel` tests.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { openHelmxDatabase, type HelmxDatabase } from '../../src/runtime/sqlite.js'
import { HelmxStore } from '../../src/runtime/store.js'
import { cleanupDir, makeTempDir, type CleanupRegistrar } from '../helpers.js'

export function withRawDb<T>(dbPath: string, fn: (db: DatabaseSync) => T, readOnly = false): T {
  const db = new DatabaseSync(dbPath, { readOnly })
  try { return fn(db) } finally { db.close() }
}

export interface TestStoreHandle {
  dir: string
  store: HelmxStore
  database: HelmxDatabase
  reopen: () => Promise<{ store: HelmxStore; database: HelmxDatabase }>
}

/** Creates a fresh temp directory and registers `t.onTestFinished` to remove it after the test. */
export async function createTempDir(t: CleanupRegistrar, prefix = 'helmx-test-'): Promise<string> {
  const dir = await makeTempDir(prefix)
  t.onTestFinished(() => cleanupDir(dir))
  return dir
}

/** Opens a real SQLite-backed `HelmxStore` at `dir` and loads its snapshot. */
export async function openStoreAt(dir: string): Promise<{ store: HelmxStore; database: HelmxDatabase }> {
  const database = await openHelmxDatabase(dir)
  const store = new HelmxStore(database)
  await store.load()
  return { store, database }
}

/** Opens a temporary SQLite `HelmxStore` auto-cleaned via `t.onTestFinished`. */
export async function openTestStore(
  t: CleanupRegistrar,
  options: { parentDir?: string; prefix?: string } = {},
): Promise<TestStoreHandle> {
  const dir = await mkdtemp(join(options.parentDir ?? tmpdir(), options.prefix ?? 'helmx-store-'))
  const openDbs: HelmxDatabase[] = []
  const reopen = async () => {
    const opened = await openStoreAt(dir)
    openDbs.push(opened.database)
    return opened
  }
  t.onTestFinished(async () => {
    for (const db of openDbs.reverse()) await db.close().catch(() => {})
    await cleanupDir(dir)
  })
  return { dir, ...await reopen(), reopen }
}

/** Writes a profile (`profile.json`) under `dataDir`. */
export function writeProfile(dataDir: string, id: string, fields: Record<string, unknown>): void {
  const dir = join(dataDir, 'profiles', id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'profile.json'), JSON.stringify({ id, ...fields }, null, 2))
}

/** Writes `SKILL.md` plus optional reference files into `join(root, id)` and returns the skill directory. */
export function makeSkillFixtureDir(
  root: string,
  id: string,
  skillMd: string,
  references: Record<string, string> = {},
): string {
  const dir = join(root, id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), skillMd)
  for (const [rel, content] of Object.entries(references)) {
    const target = join(dir, rel)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content)
  }
  return dir
}
