/**
 * AccountService (`@helmx/platform`): single-user scrypt account policy behind the kernel's `AccountPort`
 * (public `auth.*` routes and the HTTP bearer gate). Satisfies the port structurally; the port lives on the
 * kernel consumer side (`packages/kernel/src/platform-ports.ts`).
 *
 * Persistence: `config.json.auth` holds only the scrypt password salt/hash and SHA-256 token digests; plaintext
 * passwords and tokens appear once in return values and never hit disk. `config.json` is shared with the kernel's
 * own writers (plugin config mirror, model defaults), so every write is an in-lock shallow merge that preserves
 * foreign keys, and all `config.json` readers/writers exclude each other on the same canonical-path file lock.
 *
 * Managed in-process process tokens are a kernel mechanism (`ProcessTokenAuthority`): this service classifies
 * persisted account tokens only and never aggregates the process authority.
 *
 * Concurrency mutex uses a two-level lock: `setup`/`login` acquire a `dataDir`-shared auth operation lock first
 * (serializing across AccountService instances so concurrent setups succeed only once), then the `config.json`
 * file lock for the read-modify-write. Lock ordering is always `auth -> config`, never reversed.
 *
 * Reads keep an in-process snapshot cache plus in-flight deduplication per canonical `config.json` path (the HTTP
 * bearer gate calls `verifyToken`/`status` at high frequency and tests instantiate multiple instances). Writes
 * advance the generation; `invalidateCache()` advances it after external edits (the kernel config watcher and every
 * `ConfigService` write/invalidation bridge into it), with the generation guarding against stale backfills.
 */
import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { atomicWriteJson, readJsonFileOptional, withFileLock } from '@helmx/env-io'
import { HelmxError, isJsonObject } from '@helmx/protocol'
import { WriteGuard, type PlatformWriteOptions } from './write-guard.js'

const scrypt = promisify(scryptCallback) as (
  password: string | Buffer,
  salt: string | Buffer,
  keylen: number,
) => Promise<Buffer>

const MIN_PASSWORD_LENGTH = 8
const SCRYPT_KEYLEN = 64
const TOKEN_BYTES = 32

/** Persisted format: password salt + hash and token digest map, never plaintext. */
interface AuthPersistedState {
  passwordSalt: string
  passwordHash: string
  tokens: Record<string, TokenRecord>
}

interface TokenRecord {
  digest: string
  createdAt: string
}

interface AccountSnapshot {
  generation: number
  state: AuthPersistedState | undefined
}

type Json = Record<string, unknown>

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex')
}

/** Constant-time hex digest comparison; never a non-constant-time fallback. */
function safeEqualHex(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'hex')
  const bufB = Buffer.from(b, 'hex')
  if (bufA.length !== bufB.length || bufA.length === 0) return false
  return timingSafeEqual(bufA, bufB)
}

function assertPassword(password: string): void {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
    throw new HelmxError('weak_password', `password must be at least ${MIN_PASSWORD_LENGTH} characters`, 400)
  }
}

async function hashPassword(password: string, salt: Buffer): Promise<string> {
  const derived = await scrypt(password, salt, SCRYPT_KEYLEN)
  return derived.toString('hex')
}

function issueToken(): { token: string; record: TokenRecord } {
  const token = randomBytes(TOKEN_BYTES).toString('hex')
  return {
    token,
    record: { digest: sha256Hex(token), createdAt: new Date().toISOString() },
  }
}

function parseAuthState(config: Json): AuthPersistedState | undefined {
  const raw = config['auth']
  if (raw === undefined) return undefined
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('invalid auth field structure in config.json')
  }
  const rec = raw as Record<string, unknown>
  const salt = rec['passwordSalt']
  const hash = rec['passwordHash']
  const tokens = rec['tokens']
  if (typeof salt !== 'string' || typeof hash !== 'string') {
    throw new Error('invalid auth field structure in config.json (missing salt/hash)')
  }
  const tokenMap: Record<string, TokenRecord> = {}
  if (tokens !== undefined && typeof tokens === 'object' && tokens !== null) {
    for (const [key, value] of Object.entries(tokens as Record<string, unknown>)) {
      if (
        typeof value === 'object' &&
        value !== null &&
        typeof (value as Record<string, unknown>)['digest'] === 'string'
      ) {
        tokenMap[key] = {
          digest: (value as Record<string, unknown>)['digest'] as string,
          createdAt:
            typeof (value as Record<string, unknown>)['createdAt'] === 'string'
              ? ((value as Record<string, unknown>)['createdAt'] as string)
              : new Date().toISOString(),
        }
      }
    }
  }
  return { passwordSalt: salt, passwordHash: hash, tokens: tokenMap }
}

/** Read `config.json` (caller holds the file lock): `{}` when missing; corrupt structure throws explicitly. */
async function readConfigUnlocked(path: string): Promise<Json> {
  const value = await readJsonFileOptional(path)
  if (value === undefined) return {}
  if (!isJsonObject(value)) {
    throw new Error(`invalid config.json structure (expected object): ${path}`)
  }
  return value
}

/**
 * In-process snapshot cache, write generations and in-flight reads keyed by canonical `config.json` path
 * (shared across instances so symlinked `dataDir` aliases observe the same snapshot and invalidations).
 */
const snapshots = new Map<string, AccountSnapshot>()
const generations = new Map<string, number>()
const inflightReads = new Map<string, Promise<AuthPersistedState | undefined>>()

function generationOf(key: string): number {
  return generations.get(key) ?? 0
}

/** Advance the write generation: every snapshot taken before this point is stale. */
function advanceGeneration(key: string): number {
  const next = generationOf(key) + 1
  generations.set(key, next)
  snapshots.delete(key)
  return next
}

export class AccountService {
  private readonly configPath: string
  /** Auth operation lock key: shared per `dataDir` (mutually exclusive across all instances for the same `dataDir`). */
  private readonly authLockPath: string
  private readonly guard: WriteGuard
  /** Canonical `config.json` path cached after first resolution (undefined while `dataDir` does not exist). */
  private canonicalPathCache: string | undefined

  constructor(
    private readonly dataDir: string,
    options: PlatformWriteOptions = {},
  ) {
    this.configPath = join(dataDir, 'config.json')
    this.authLockPath = join(dataDir, 'auth')
    this.guard = new WriteGuard(options)
  }

  /** Whether initial setup has been completed. */
  async status(): Promise<{ configured: boolean }> {
    const state = await this.readStateCached()
    return { configured: state !== undefined }
  }

  /** Initial admin password setup and token issuance; rejects explicitly if already configured (never overwrites silently). */
  async setup(password: string): Promise<{ token: string }> {
    this.guard.check()
    assertPassword(password)
    // Cross-instance serialized read-modify-write: only one concurrent setup succeeds; others reject explicitly.
    return withFileLock(this.authLockPath, async () => {
      this.guard.check()
      const existing = await this.readState()
      if (existing !== undefined) {
        throw new HelmxError(
          'already_setup',
          'authentication is already configured; duplicate setup is forbidden (clean up config.json manually to reset)',
          409,
        )
      }
      const salt = randomBytes(16)
      const passwordHash = await hashPassword(password, salt)
      const { token, record } = issueToken()
      await this.writeAuth({ passwordSalt: salt.toString('hex'), passwordHash, tokens: { t1: record } })
      return { token }
    })
  }

  /** Password login: issues a new token after verification (retains older tokens for multi-client sessions). */
  async login(password: string): Promise<{ token: string }> {
    this.guard.check()
    assertPassword(password)
    return withFileLock(this.authLockPath, async () => {
      this.guard.check()
      const state = await this.readState()
      if (state === undefined) {
        // Structured code lets the HTTP layer classify (mapped externally to `409 not_setup`).
        throw new HelmxError('auth_not_setup', 'authentication is not configured yet; run setup first', 409)
      }
      const derived = await hashPassword(password, Buffer.from(state.passwordSalt, 'hex'))
      if (!safeEqualHex(derived, state.passwordHash)) {
        throw new HelmxError('invalid_credentials', 'invalid password', 401)
      }
      const { token, record } = issueToken()
      const tokens = { ...state.tokens, [`t${Object.keys(state.tokens).length + 1}`]: record }
      await this.writeAuth({ ...state, tokens })
      return { token }
    })
  }

  /**
   * Verify a persisted account token against the SHA-256 digests in `config.json.auth` using constant-time
   * comparison; `false` when invalid, empty, or unconfigured (never fakes success).
   */
  async verifyToken(token: string): Promise<boolean> {
    if (typeof token !== 'string' || token === '') return false
    const digest = sha256Hex(token)
    const state = await this.readStateCached()
    if (state === undefined) return false
    for (const record of Object.values(state.tokens)) {
      if (safeEqualHex(digest, record.digest)) return true
    }
    return false
  }

  /**
   * Drop the in-process snapshot after `config.json` was edited, replaced, or deleted by another writer.
   * Synchronous for the previously resolved canonical path (safe to call from inside another module's
   * `config.json` critical section), then re-resolves the canonical path to cover symlink retargeting and
   * snapshots populated by sibling instances.
   */
  async invalidateCache(): Promise<void> {
    const previous = this.canonicalPathCache
    this.canonicalPathCache = undefined
    if (previous !== undefined) advanceGeneration(previous)
    const current = await this.resolveCanonicalPath()
    if (current !== undefined && current !== previous) advanceGeneration(current)
  }

  /** Resolve the real `config.json` path; `undefined` while `dataDir` does not exist yet (no caching, direct reads). */
  private async resolveCanonicalPath(): Promise<string | undefined> {
    const realFile = await realpath(this.configPath).catch(() => undefined)
    if (realFile !== undefined) return realFile
    const realDir = await realpath(this.dataDir).catch(() => undefined)
    return realDir === undefined ? undefined : join(realDir, 'config.json')
  }

  /** Uncached read under the `config.json` lock (setup / login, inside the auth operation lock). */
  private async readState(): Promise<AuthPersistedState | undefined> {
    return withFileLock(this.configPath, async () => parseAuthState(await readConfigUnlocked(this.configPath)))
  }

  /** Cached read: snapshot per canonical path validated against the write generation, with in-flight deduplication. */
  private async readStateCached(): Promise<AuthPersistedState | undefined> {
    if (this.canonicalPathCache === undefined) this.canonicalPathCache = await this.resolveCanonicalPath()
    const key = this.canonicalPathCache
    if (key === undefined) return this.readState()
    const cached = snapshots.get(key)
    if (cached !== undefined && cached.generation === generationOf(key)) return cached.state
    const existing = inflightReads.get(key)
    if (existing !== undefined) return existing
    const load = (async () => {
      const { state, generation, canonicalPath } = await withFileLock(this.configPath, async () => {
        const canonicalPath = await this.resolveCanonicalPath()
        return {
          state: parseAuthState(await readConfigUnlocked(this.configPath)),
          generation: canonicalPath === undefined ? 0 : generationOf(canonicalPath),
          canonicalPath,
        }
      })
      // Populate the cache only if no write/invalidation advanced the generation during the read
      // (prevents stale reads overwriting concurrent writes).
      if (canonicalPath !== undefined && generationOf(canonicalPath) === generation) {
        this.canonicalPathCache = canonicalPath
        snapshots.set(canonicalPath, { generation, state })
      }
      return state
    })()
    inflightReads.set(key, load)
    try {
      return await load
    } finally {
      if (inflightReads.get(key) === load) inflightReads.delete(key)
    }
  }

  /**
   * In-lock shallow merge of the `auth` key into the freshest `config.json` (foreign keys preserved), with the
   * live writability guard wrapping the atomic write itself; advances the generation so every snapshot taken
   * before the write is dropped.
   */
  private async writeAuth(auth: AuthPersistedState): Promise<void> {
    await withFileLock(this.configPath, async () => {
      const current = await readConfigUnlocked(this.configPath)
      await this.guard.run(() => atomicWriteJson(this.configPath, { ...current, auth }))
      const key = await this.resolveCanonicalPath()
      if (key !== undefined) {
        this.canonicalPathCache = key
        advanceGeneration(key)
      }
    })
  }
}
