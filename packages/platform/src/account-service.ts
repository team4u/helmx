/**
 * AccountService (`@helmx/platform`): single-user scrypt account policy behind the kernel's `AccountPort`
 * (public `auth.*` routes and the HTTP bearer gate). Satisfies the port structurally; the port lives on the
 * kernel consumer side (`packages/kernel/src/platform-ports.ts`).
 *
 * Persistence: `config.json.auth` holds only the scrypt password salt/hash and SHA-256 token digests; plaintext
 * passwords and tokens appear once in return values and never hit disk. `config.json` is shared with every kernel
 * writer (plugin config mirror, model defaults, node tokens), so the service owns no file mechanism of its own:
 * `setup` / `login` are one `JsonConfigFile.updateBy` read-modify-write whose lock chain (in-process, then
 * cross-process `config.json.lock`) reads the latest on-disk root, validates against it and shallow-merges the
 * `auth` key, so foreign keys and sibling token entries survive. The scrypt work happens before the lock (a pure
 * function of the password and a fresh or just-read salt); the uniqueness of `setup` and the token-append decision
 * are taken inside the lock on the freshest state, so two Hub processes racing a setup see exactly one success and
 * concurrent logins never drop each other's tokens. The live `WriteGuard` is consulted at entry (fail fast before
 * scrypt) and through `updateBy`'s `beforeRename` hook: synchronously right before the rename that commits the
 * temp file (after every write await, on every retry), so a host that turned non-writable while the operation
 * waited on scrypt or on the locks can never land bytes.
 *
 * Managed in-process process tokens are a kernel mechanism (`ProcessTokenAuthority`): this service classifies
 * persisted account tokens only and never aggregates the process authority.
 *
 * Reads keep an in-process snapshot plus in-flight read deduplication per canonical `config.json` path, validated
 * against the `JsonConfigFile` write generation (advanced by every writer and every invalidation in this process,
 * including the kernel's own `config.json` writers and the asset reloader), so the HTTP bearer gate pays zero
 * syscalls in steady state and the service needs no invalidation listener or port method of its own.
 */
import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { JsonConfigFile, getJsonConfigGeneration, type JsonConfigData } from '@helmx/env-io'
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

/** Parsed `config.json.auth` (validated shape; token entries without a digest are ignored for verification). */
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

/** Lowest free `t<n>` key: sparse tables such as `t1`, `t3` get `t2` next and no existing key is ever overwritten. */
function nextTokenKey(tokens: Record<string, unknown>): string {
  let n = 1
  while (Object.hasOwn(tokens, `t${n}`)) n += 1
  return `t${n}`
}

function parseAuthState(config: JsonConfigData): AuthPersistedState | undefined {
  const raw = config['auth']
  if (raw === undefined) return undefined
  if (!isJsonObject(raw)) {
    throw new Error('invalid auth field structure in config.json')
  }
  const salt = raw['passwordSalt']
  const hash = raw['passwordHash']
  const tokens = raw['tokens']
  if (typeof salt !== 'string' || typeof hash !== 'string') {
    throw new Error('invalid auth field structure in config.json (missing salt/hash)')
  }
  const tokenMap: Record<string, TokenRecord> = {}
  if (isJsonObject(tokens)) {
    for (const [key, value] of Object.entries(tokens)) {
      if (isJsonObject(value) && typeof value['digest'] === 'string') {
        tokenMap[key] = {
          digest: value['digest'],
          createdAt: typeof value['createdAt'] === 'string' ? value['createdAt'] : new Date().toISOString(),
        }
      }
    }
  }
  return { passwordSalt: salt, passwordHash: hash, tokens: tokenMap }
}

/**
 * In-process snapshot cache and in-flight read deduplication keyed by canonical `config.json` path (shared
 * across instances so symlinked `dataDir` aliases observe one snapshot). Validated against the process-wide
 * `JsonConfigFile` write generation on every read; backfilled only when the generation did not move during the
 * read, so a cold read racing a write never caches a stale pre-write state.
 */
const snapshots = new Map<string, AccountSnapshot>()
const inflightReads = new Map<string, Promise<AuthPersistedState | undefined>>()

export class AccountService {
  private readonly config: JsonConfigFile
  private readonly guard: WriteGuard

  constructor(
    private readonly dataDir: string,
    options: PlatformWriteOptions = {},
  ) {
    this.config = new JsonConfigFile(join(dataDir, 'config.json'))
    this.guard = new WriteGuard(options)
  }

  /** Whether initial setup has been completed. */
  async status(): Promise<{ configured: boolean }> {
    return { configured: (await this.readStateCached()) !== undefined }
  }

  /** Initial admin password setup and token issuance; rejects explicitly if already configured (never overwrites silently). */
  async setup(password: string): Promise<{ token: string }> {
    this.guard.check()
    assertPassword(password)
    const salt = randomBytes(16)
    const passwordHash = await hashPassword(password, salt)
    const { token, record } = issueToken()
    await this.config.updateBy(
      (current) => {
        // Linearization point: the freshest on-disk root decides uniqueness; every losing racer (same process or
        // another Hub) observes the winner's `auth` block and rejects explicitly without touching the file.
        if (parseAuthState(current) !== undefined) {
          throw new HelmxError(
            'already_setup',
            'authentication is already configured; duplicate setup is forbidden (clean up config.json manually to reset)',
            409,
          )
        }
        return { ...current, auth: { passwordSalt: salt.toString('hex'), passwordHash, tokens: { t1: record } } }
      },
      { beforeRename: () => this.guard.check() },
    )
    return { token }
  }

  /** Password login: issues a new token after verification (retains older tokens for multi-client sessions). */
  async login(password: string): Promise<{ token: string }> {
    this.guard.check()
    assertPassword(password)
    const verified = await this.readStateCached()
    if (verified === undefined) {
      // Structured code lets the HTTP layer classify (mapped externally to `409 not_setup`).
      throw new HelmxError('auth_not_setup', 'authentication is not configured yet; run setup first', 409)
    }
    const derived = await hashPassword(password, Buffer.from(verified.passwordSalt, 'hex'))
    if (!safeEqualHex(derived, verified.passwordHash)) {
      throw new HelmxError('invalid_credentials', 'invalid password', 401)
    }
    const { token, record } = issueToken()
    await this.config.updateBy(
      (current) => {
        const latest = parseAuthState(current)
        if (latest === undefined) {
          throw new HelmxError('auth_not_setup', 'authentication is not configured yet; run setup first', 409)
        }
        // The token is appended only against the credentials that were just verified: an external reset + re-setup
        // landing between verification and this critical section must never mint a token for the old password.
        if (latest.passwordSalt !== verified.passwordSalt || latest.passwordHash !== verified.passwordHash) {
          throw new HelmxError('auth_state_conflict', 'authentication state changed while logging in; retry', 409)
        }
        // Append to the raw token table (unknown / malformed sibling entries and unknown `auth` fields survive verbatim).
        const auth = current['auth'] as Record<string, unknown>
        const tokens = isJsonObject(auth['tokens']) ? auth['tokens'] : {}
        return { ...current, auth: { ...auth, tokens: { ...tokens, [nextTokenKey(tokens)]: record } } }
      },
      { beforeRename: () => this.guard.check() },
    )
    return { token }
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

  /** Snapshot read validated against the shared write generation (zero syscalls while current), single-flight per canonical path. */
  private async readStateCached(): Promise<AuthPersistedState | undefined> {
    const key = await this.config.getCanonicalPath()
    // No data directory yet: read directly (never cached, never fabricated).
    if (key === undefined) return parseAuthState(await this.config.get())
    const cached = snapshots.get(key)
    if (cached !== undefined && cached.generation === getJsonConfigGeneration(key)) return cached.state
    const existing = inflightReads.get(key)
    if (existing !== undefined) return existing
    const load = (async () => {
      const { config, generation, canonicalPath } = await this.config.getWithGeneration()
      const state = parseAuthState(config)
      if (canonicalPath !== undefined && getJsonConfigGeneration(canonicalPath) === generation) {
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
}
