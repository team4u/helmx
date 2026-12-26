/**
 * Shared SQLite `HelmxStore`, temp directory, profile, and skill fixtures for `@helmx/kernel` tests.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { dirname, join } from 'node:path'
import type { SqliteExecutor, SqliteValue } from '@earendil-works/chord/sqlite'
import { openHelmxDatabase, type HelmxDatabase } from '../../src/runtime/sqlite.js'
import { HelmxStore } from '../../src/runtime/store.js'
import { useTempDir as allocTempDir, type CleanupRegistrar } from '../helpers.js'

export function withRawDb<T>(dbPath: string, fn: (db: DatabaseSync) => T, readOnly = false): T {
  const db = new DatabaseSync(dbPath, { readOnly })
  try { return fn(db) } finally { db.close() }
}

/** Fail matching writes until restored. Keep normal statements on the real connection. */
export function failSqlRuns(
  db: SqliteExecutor, matches: (sql: string, params: SqliteValue[]) => boolean, message = 'injected SQL failure',
) {
  const run = db.run
  db.run = (sql, ...params) => matches(sql, params) ? Promise.reject(new Error(message)) : run.call(db, sql, ...params)
  return () => { db.run = run }
}

/** Transaction statements use a separate executor. Arm a single failure across both executors. */
export function failNextWrite({ db }: HelmxDatabase, fragment: string) {
  const { transaction, exec } = db
  const restoreRun = failSqlRuns(db, matches)
  let armed = true
  function matches(sql: string) {
    if (!armed || !sql.includes(fragment)) return false
    armed = false
    restoreRun()
    db.exec = exec
    db.transaction = transaction
    return true
  }
  function interceptExec(target: SqliteExecutor) {
    const execute = target.exec.bind(target)
    target.exec = (sql) => matches(sql) ? Promise.reject(new Error('injected SQL failure')) : execute(sql)
  }
  interceptExec(db)
  const begin = transaction.bind(db)
  db.transaction = (callback) => begin((tx) => {
    failSqlRuns(tx, matches)
    interceptExec(tx)
    return callback(tx)
  })
}

/** Opens a real SQLite-backed `HelmxStore` at `dir` and loads its snapshot. */
export async function openStoreAt(dir: string, options?: ConstructorParameters<typeof HelmxStore>[1]) {
  const database = await openHelmxDatabase(dir)
  const store = new HelmxStore(database, options)
  try { await store.load() } catch (error) {
    await database.close()
    throw error
  }
  async function close() {
    try {
      await store.close()
    } finally {
      await database.close()
    }
  }
  return { store, database, close }
}

/** Opens a temporary SQLite `HelmxStore` auto-cleaned via `t.onTestFinished`. */
export async function openTestStore(t: CleanupRegistrar, prefix: string, options?: Parameters<typeof openStoreAt>[1]) {
  const dir = allocTempDir(t, prefix)
  const reopen = async () => {
    const opened = await openStoreAt(dir, options)
    t.onTestFinished(() => opened.close().catch(() => {}))
    return opened
  }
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
