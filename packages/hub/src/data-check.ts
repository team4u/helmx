import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, lstat, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { assertHubDataFormats, HUB_DATA_FORMATS, HUB_DATA_FILE, HUB_WRITER_LOCK, readHubGeneration } from '@helmx/env-io'
import { AccountService, CredentialService, ProviderService, ResourceAccessService } from '@helmx/platform'
import { PROJECTS_PLUGIN_ID, PROJECT_MEMBERSHIP_DOC, projectMembershipSchema } from '@helmx/plugins/contracts'
import { compileValidator } from '@helmx/protocol'

// Baseline of the schema created by openHelmxDatabase, independent of whitespace and creation order.
const SCHEMA_SHA256 = 'df35f9d925e62a6e02583adf26cae6dc799c8653dd4c1cca03b6e3443b0c7ec0'

function inspectDatabase(file: string, immutable: boolean, thorough: boolean, marked: boolean) {
  const db = new DatabaseSync(immutable ? `${pathToFileURL(file).href}?immutable=1` : file, { readOnly: true })
  try {
    db.exec('PRAGMA query_only = ON')
    const schema = db.prepare("SELECT name, sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*' ORDER BY name").all()
    const normalized = schema.map(r => [r.name, String(r.sql).replace(/\s+/g, ' ')])
    // Read only the upstream schema stamp. Opening Durable would apply pending DDL.
    if (createHash('sha256').update(JSON.stringify(normalized)).digest('hex') !== SCHEMA_SHA256 ||
        db.prepare('PRAGMA user_version').get()?.user_version !== 0 ||
        db.prepare('SELECT version FROM pi_durable_schema WHERE singleton = 1').get()?.version !== HUB_DATA_FORMATS.durable.version) {
      throw new Error('unsupported state.sqlite schema. Cross-format startup and upgrades are unavailable.')
    }
    // The required directory may have a different record format under the same SQLite schema.
    const valid = compileValidator(projectMembershipSchema)
    const records = db.prepare('SELECT value FROM helmx_plugin_session_docs WHERE plugin_id = ? AND name = ?')
    if (thorough || !marked) {
      for (const { value } of records.iterate(PROJECTS_PLUGIN_ID, PROJECT_MEMBERSHIP_DOC)) {
        if (typeof value !== 'string' || !valid.check(JSON.parse(value))) throw new Error('unsupported project membership format')
      }
    }
    if (!thorough) return false
    if (db.prepare('PRAGMA quick_check(1)').get()?.quick_check !== 'ok' || db.prepare('PRAGMA foreign_key_check').get()) {
      throw new Error('state.sqlite integrity check failed')
    }
    for (const [table, invalid] of [
      ['helmx_conversations', "NOT json_valid(tags) OR json_type(tags) <> 'array' OR owned_by NOT IN ('human','helmx')"],
      ['helmx_asks', 'NOT json_valid(spec) OR (result IS NOT NULL AND NOT json_valid(result))'],
      ['helmx_conversation_requests', 'result_json IS NOT NULL AND NOT json_valid(result_json)'],
      ['helmx_plugin_docs', 'NOT json_valid(value)'],
      ['helmx_plugin_session_docs', 'NOT json_valid(value)'],
      ['helmx_plugin_kv', 'NOT json_valid(value_json)'],
    ]) {
      if (db.prepare(`SELECT 1 FROM ${table} WHERE ${invalid} LIMIT 1`).get()) throw new Error(`invalid record in ${table}`)
    }
    return !!db.prepare("SELECT 1 FROM helmx_plugin_session_docs WHERE name GLOB '$encrypted:*' OR name GLOB '$reset:*' LIMIT 1").get()
  } finally { db.close() }
}

async function inspectStorage(dataDir: string, files: string[], thorough: boolean) {
  const file = join(dataDir, 'state.sqlite')
  const marked = files.includes(HUB_DATA_FILE)
  if (!(await lstat(file)).isFile() || files.includes('state.sqlite-journal')) throw new Error('unsafe state.sqlite or unresolved rollback journal')
  if (!files.includes('state.sqlite-wal')) return inspectDatabase(file, true, thorough, marked)
  // immutable=1 ignores WAL. A regular read-only SQLite open can write SHM, so let SQLite
  // rebuild its index only in a private copy of the stopped writer's database and WAL.
  if (!(await lstat(`${file}-wal`)).isFile()) throw new Error('unsafe state.sqlite-wal')
  const scratch = await mkdtemp(join(tmpdir(), 'helmx-check-'))
  try {
    const copy = join(scratch, 'state.sqlite')
    await copyFile(file, copy, constants.COPYFILE_FICLONE)
    await copyFile(`${file}-wal`, `${copy}-wal`, constants.COPYFILE_FICLONE)
    return inspectDatabase(copy, false, thorough, marked)
  } finally { await rm(scratch, { recursive: true, force: true }) }
}

async function inspectKeys(dataDir: string, files: string[]) {
  const external = process.env.HELMX_ENCRYPTION_KEY_FILE
  if (files.includes('keys') || files.includes('master.key.id') || external !== undefined) {
    const keyDir = join(dataDir, 'keys')
    const anchored = files.includes('keys') || files.includes('master.key.id')
    if (anchored) {
      const dir = await lstat(keyDir)
      if (!dir.isDirectory() || (process.platform !== 'win32' && (dir.mode & 0o7777) !== 0o700)) throw new Error('invalid master key directory')
      for (const file of [join(dataDir, 'master.key.id'), join(keyDir, 'master.key.id')]) {
        const id = await lstat(file)
        if (!id.isFile() || id.size !== 64 || (process.platform !== 'win32' && (id.mode & 0o7777) !== 0o600)) throw new Error('invalid master key identity')
      }
    }
    const keys = external !== undefined ? [external] : []
    if (anchored && (!external || (await readdir(keyDir)).includes('master.key'))) keys.push(join(keyDir, 'master.key'))
    for (const keyFile of keys) {
      const stat = await lstat(keyFile)
      const modes = keyFile === external ? [0o600, 0o400] : [0o600]
      if (!stat.isFile() || stat.size !== 32 || (process.platform !== 'win32' && !modes.includes(stat.mode & 0o7777))) {
        throw new Error('invalid master key file')
      }
      const fingerprint = createHash('sha256').update(await readFile(keyFile)).digest('hex')
      if (anchored && (fingerprint !== await readFile(join(dataDir, 'master.key.id'), 'utf8') ||
        fingerprint !== await readFile(join(keyDir, 'master.key.id'), 'utf8'))) throw new Error('master key identity mismatch')
    }
  }
  if (files.includes('credentials.json')) {
    // The platform reader normally repairs loose permissions. Reject before that write path.
    const stat = await lstat(join(dataDir, 'credentials.json'))
    if (!stat.isFile() || (process.platform !== 'win32' && (stat.mode & 0o077))) throw new Error('unsafe credentials.json permissions')
    try { await new CredentialService(dataDir).list() } catch { throw new Error('credential validation failed. Check the storage domain and master key.') }
  }
}

/** No KernelRuntime, Hub, plugin discovery, background recovery or storage initialization. */
export async function inspectHubData(dataDir: string, formats: unknown, thorough = true) {
  assertHubDataFormats(formats)
  if (!isAbsolute(dataDir)) throw new Error('HELMX_DATA_DIR must be an absolute path')
  const files = await readdir(dataDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [] as string[]
    throw error
  })
  const generation = await readHubGeneration(dataDir)
  if (files.includes(HUB_DATA_FILE) && !generation) throw new Error('unreadable data format marker')
  if (files.includes('state.sqlite')) {
    const encrypted = await inspectStorage(dataDir, files, thorough)
    if (encrypted && !files.includes('master.key.id')) throw new Error('encrypted session data requires the original master key identity')
  } else if (files.some(name => ![HUB_WRITER_LOCK, 'config.json', 'providers.json', 'credentials.json', 'keys', 'master.key.id', 'resource-access'].includes(name))) {
    throw new Error(`unrecognized Hub data directory or missing state.sqlite (${dataDir}). Existing data preserved.`)
  }
  try {
    await AccountService.validateConfig(dataDir)
    await new ProviderService(dataDir).list()
  } catch { throw new Error('invalid Hub configuration. Check config.json and providers.json.') }
  if (thorough) new ResourceAccessService(dataDir)
  await inspectKeys(dataDir, files)
  return generation
}
