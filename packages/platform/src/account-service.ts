/**
 * AccountService (`@helmx/platform`): single-user scrypt account policy over `config.json.auth`,
 * using `JsonConfigFile.updateBy` with `beforeRename` write-guard and generation-validated read cache.
 */
import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { JsonConfigFile, getJsonConfigGeneration, type JsonConfigData } from '@helmx/env-io'
import { compileValidator, HelmxError, isJsonObject, s } from '@helmx/protocol'
import { sha256Hex, WriteGuard, type PlatformWriteOptions } from './write-guard.js'

const scrypt = promisify(scryptCallback) as (password: string | Buffer, salt: string | Buffer, keylen: number) => Promise<Buffer>
const MIN_PASSWORD_LENGTH = 8
const AUTH_HEADER_VALIDATOR = compileValidator(
  s.object({ passwordSalt: s.string(), passwordHash: s.string() }, { additionalProperties: true }),
)

interface TokenRecord { digest: string; createdAt: string }
interface AuthPersistedState { passwordSalt: string; passwordHash: string; tokens: Record<string, TokenRecord> }

type AuthState = AuthPersistedState | undefined
interface AccountCache {
  readonly key: string
  users: number
  read?: { generation: number; value: AuthState | Promise<AuthState> }
}

// Aliases share one read until the last service releases the canonical path.
const caches = new Map<string, AccountCache>()
const accountConfig = (dataDir: string) => new JsonConfigFile(join(dataDir, 'config.json'))

function safeEqualHex(a: string, b: string): boolean {
  const [bufA, bufB] = [Buffer.from(a, 'hex'), Buffer.from(b, 'hex')]
  return bufA.length > 0 && bufA.length === bufB.length && timingSafeEqual(bufA, bufB)
}

function assertPassword(password: string): void {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
    throw new HelmxError('weak_password', `password must be at least ${MIN_PASSWORD_LENGTH} characters`, 400)
  }
}

const hashPassword = async (password: string, salt: Buffer) => (await scrypt(password, salt, 64)).toString('hex')

function issueToken(): { token: string; record: TokenRecord } {
  const token = randomBytes(32).toString('hex')
  return { token, record: { digest: sha256Hex(token), createdAt: new Date().toISOString() } }
}

function nextTokenKey(tokens: Record<string, unknown>): string {
  let n = 1
  while (Object.hasOwn(tokens, `t${n}`)) n += 1
  return `t${n}`
}

function parseAuthState(config: JsonConfigData): AuthPersistedState | undefined {
  const raw = config['auth']
  if (raw === undefined) return undefined
  if (!isJsonObject(raw)) throw new Error('invalid auth field structure in config.json')
  if (!AUTH_HEADER_VALIDATOR.check(raw)) throw new Error('invalid auth field structure in config.json (missing salt/hash)')
  const tokenMap: Record<string, TokenRecord> = {}
  const rawTokens = (raw as Record<string, unknown>)['tokens']
  if (isJsonObject(rawTokens)) {
    for (const [k, v] of Object.entries(rawTokens)) {
      if (isJsonObject(v) && typeof v['digest'] === 'string') {
        tokenMap[k] = { digest: v['digest'], createdAt: typeof v['createdAt'] === 'string' ? v['createdAt'] : new Date().toISOString() }
      }
    }
  }
  return { passwordSalt: raw.passwordSalt, passwordHash: raw.passwordHash, tokens: tokenMap }
}

export class AccountService {
  private readonly config: JsonConfigFile
  private readonly guard: WriteGuard
  private cache: AccountCache | undefined
  private disposed = false

  // Preflight must inspect the current file even if a running Hub has cached the former symlink target.
  static async validateConfig(dataDir: string): Promise<void> {
    parseAuthState(await accountConfig(dataDir).get())
  }

  constructor(dataDir: string, options: PlatformWriteOptions = {}) {
    this.config = accountConfig(dataDir)
    this.guard = new WriteGuard({ assertWritable: () => { this.assertOpen(); options.assertWritable?.() } })
  }

  private assertOpen(): void {
    if (this.disposed) throw new HelmxError('runtime_closed', 'account service has been disposed', 503)
  }

  dispose(): void {
    this.disposed = true
    this.releaseCache()
  }

  private releaseCache(): void {
    if (!this.cache) return
    this.cache.users -= 1
    if (this.cache.users === 0) caches.delete(this.cache.key)
    this.cache = undefined
  }

  private cacheFor(key: string): AccountCache {
    if (this.cache?.key === key) return this.cache
    this.releaseCache()
    const cache = caches.get(key) ?? { key, users: 0 }
    cache.users += 1
    caches.set(key, cache)
    this.cache = cache
    return cache
  }

  async status(): Promise<{ configured: boolean }> {
    return { configured: (await this.readStateCached()) !== undefined }
  }

  async setup(password: string): Promise<{ token: string }> {
    this.guard.check(); assertPassword(password)
    const salt = randomBytes(16)
    const passwordHash = await hashPassword(password, salt)
    const { token, record } = issueToken()
    await this.config.updateBy(
      (current) => {
        if (parseAuthState(current) !== undefined) {
          throw new HelmxError('already_setup', 'authentication is already configured; duplicate setup is forbidden (clean up config.json manually to reset)', 409)
        }
        return { ...current, auth: { passwordSalt: salt.toString('hex'), passwordHash, tokens: { t1: record } } }
      },
      { beforeRename: () => this.guard.check() },
    )
    return { token }
  }

  async login(password: string): Promise<{ token: string }> {
    this.guard.check(); assertPassword(password)
    const verified = await this.readStateCached()
    if (!verified) throw new HelmxError('auth_not_setup', 'authentication is not configured yet; run setup first', 409)
    if (!safeEqualHex(await hashPassword(password, Buffer.from(verified.passwordSalt, 'hex')), verified.passwordHash)) {
      throw new HelmxError('invalid_credentials', 'invalid password', 401)
    }
    const { token, record } = issueToken()
    await this.config.updateBy(
      (current) => {
        const latest = parseAuthState(current)
        if (!latest) throw new HelmxError('auth_not_setup', 'authentication is not configured yet; run setup first', 409)
        if (latest.passwordSalt !== verified.passwordSalt || latest.passwordHash !== verified.passwordHash) {
          throw new HelmxError('auth_state_conflict', 'authentication state changed while logging in; retry', 409)
        }
        const auth = current['auth'] as Record<string, unknown>
        const tokens = isJsonObject(auth['tokens']) ? auth['tokens'] : {}
        return { ...current, auth: { ...auth, tokens: { ...tokens, [nextTokenKey(tokens)]: record } } }
      },
      { beforeRename: () => this.guard.check() },
    )
    return { token }
  }

  async verifyToken(token: string): Promise<boolean> {
    if (this.disposed || typeof token !== 'string' || !token) return false
    const state = await this.readStateCached()
    if (!state || this.disposed) return false
    const digest = sha256Hex(token)
    return Object.values(state.tokens).some((record) => safeEqualHex(digest, record.digest))
  }

  private async readStateCached(): Promise<AuthState> {
    const key = await this.config.getCanonicalPath()
    this.assertOpen()
    if (!key) {
      this.releaseCache()
      return parseAuthState(await this.config.get())
    }
    const cache = this.cacheFor(key)
    const generation = getJsonConfigGeneration(key)
    if (cache.read?.generation === generation) return cache.read.value

    // A late completion can update only its original slot, never a reopened service or newer read.
    const load = this.config.getWithGeneration().then(({ config, canonicalPath, generation: observed }) => {
      const state = parseAuthState(config)
      if (cache.read?.value === load) {
        cache.read = canonicalPath === key && observed === getJsonConfigGeneration(key)
          ? { generation: observed, value: state } : undefined
      }
      return state
    })
    cache.read = { generation, value: load }
    try { return await load } catch (error) {
      if (cache.read?.value === load) cache.read = undefined
      throw error
    }
  }
}
