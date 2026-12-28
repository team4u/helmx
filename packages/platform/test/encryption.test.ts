import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, lstat, mkdir, readFile, readlink, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { test } from 'vitest'
import { HelmxError } from '@helmx/protocol'
import { sanitizedHostEnv, useTempDir, waitFor } from '@helmx/test-kit/node'
import { createPlatform, credentialsPath } from '../src/index.js'

const exec = promisify(execFile)
const childArgs = [
  '--import', new URL('../../../scripts/lib/vitest-native.mjs', import.meta.url).href,
  fileURLToPath(new URL('./helpers/encryption-child.ts', import.meta.url)),
]
const keyPath = (dir: string) => join(dir, 'keys', 'master.key')
const identityPath = (dir: string) => join(dir, 'master.key.id')
const diskMode = async (path: string) => (await stat(path)).mode & 0o777

function platform(dataDir: string, assertWritable = () => {}) {
  return createPlatform({ dataDir, externalSkillRoots: [], publish: () => {}, assertWritable, addRedaction: () => () => {} })
}

async function child(operation: 'seal' | 'open', dir: string, value: string, keyFile?: string, barrier?: string) {
  const env = sanitizedHostEnv({ HELMX_ENCRYPTION_KEY_FILE: keyFile })
  const { stdout } = await exec(process.execPath, [...childArgs, operation, dir, value, ...(barrier ? [barrier] : [])], {
    env, timeout: 25_000,
  })
  return JSON.parse(stdout) as { value?: string; code?: string; message?: string }
}

function safeDiagnostic(code: string, ...secrets: string[]) {
  return (error: unknown) => {
    assert.ok(error instanceof HelmxError)
    assert.equal(error.code, code)
    for (const secret of secrets) assert.equal(String(error).includes(secret), false)
    return true
  }
}

test('envelopes preserve strings, use fresh nonces, and authenticate the complete binding and payload', async (t) => {
  const dataDir = useTempDir(t, 'helmx-encryption-')
  const { encryption, providerKeys, pluginSecrets } = platform(dataDir)
  assert.deepEqual(await providerKeys.listAll(), {})
  assert.deepEqual(await pluginSecrets.listPluginSecrets(), {})
  assert.deepEqual(await readdir(dataDir), [])

  const value = 'synthetic secret 中文\n\0🙂\ud800'
  const binding = ['fixture', 'a:b', 'c'] as const
  const sealed = encryption.seal(value, binding)
  const parts = sealed.split(':')
  const payload = Buffer.from(parts[3]!, 'base64url')
  const repeat = Buffer.from(encryption.seal(value, binding).split(':')[3]!, 'base64url')
  assert.notDeepEqual(payload.subarray(0, 12), repeat.subarray(0, 12))
  assert.equal(platform(dataDir).encryption.open(sealed, binding), value)
  assert.equal(encryption.open(encryption.seal('', []), []), '')
  assert.equal(sealed.includes('synthetic secret'), false)

  payload[payload.length - 1] = payload[payload.length - 1]! ^ 1
  parts[3] = payload.toString('base64url')
  const tampered = parts.join(':')
  const authFailure = safeDiagnostic('encryption_open_failed', 'synthetic secret', sealed, tampered)
  assert.throws(() => encryption.open(tampered, binding), authFailure)
  assert.throws(() => encryption.open(sealed, ['fixture', 'a', 'b:c']), authFailure)
  assert.throws(() => encryption.open(sealed, ['fixture', 'c', 'a:b']), authFailure)
  for (const invalid of [value, sealed.replace(':v1:', ':v2:'), `${sealed}=`, `${sealed}\n`, sealed.slice(0, -30)]) {
    assert.throws(() => encryption.open(invalid, binding), safeDiagnostic('encryption_invalid_envelope', 'synthetic secret', invalid))
  }

  const uninitialized = useTempDir(t, 'helmx-encryption-read-')
  assert.throws(() => platform(uninitialized).encryption.open(sealed, binding), { code: 'encryption_key_missing' })
  const closed = platform(uninitialized, () => { throw new HelmxError('runtime_closed', 'closing', 503) })
  assert.throws(() => closed.encryption.seal(value, binding), { code: 'runtime_closed' })
  assert.deepEqual(await readdir(uninitialized), [])
})

test('the storage domain rejects missing, replaced and foreign keys, even after a restart', async (t) => {
  const dataDir = useTempDir(t, 'helmx-encryption-loss-')
  const { encryption } = platform(dataDir)
  const sealed = encryption.seal('fixture', ['fixture'])
  const original = await readFile(keyPath(dataDir))
  assert.equal(original.length, 32)
  assert.equal(await readFile(identityPath(dataDir), 'utf8'), createHash('sha256').update(original).digest('hex'))
  if (process.platform !== 'win32') {
    assert.equal(await diskMode(keyPath(dataDir)), 0o600)
    assert.equal(await diskMode(identityPath(dataDir)), 0o600)
    assert.equal(await diskMode(join(dataDir, 'keys')), 0o700)
    await chmod(keyPath(dataDir), 0o644)
    assert.throws(() => encryption.open(sealed, ['fixture']), { code: 'encryption_key_invalid' })
    await chmod(keyPath(dataDir), 0o600)
  }
  const other = useTempDir(t, 'helmx-encryption-foreign-')
  const foreign = platform(other).encryption
  foreign.seal('fixture', ['fixture'])
  assert.throws(() => foreign.open(sealed, ['fixture']), { code: 'encryption_key_conflict' })

  await writeFile(keyPath(dataDir), Buffer.alloc(32, 0x41))
  const conflict = safeDiagnostic('encryption_key_conflict', original.toString('hex'), 'A'.repeat(32))
  assert.throws(() => encryption.open(sealed, ['fixture']), conflict)
  assert.throws(() => platform(dataDir).encryption.seal('fixture', ['fixture']), conflict)
  await rm(keyPath(dataDir))
  assert.throws(() => encryption.open(sealed, ['fixture']), { code: 'encryption_key_missing' })
  assert.throws(() => platform(dataDir).encryption.seal('fixture', ['fixture']), { code: 'encryption_key_missing' })
  assert.deepEqual(await readdir(join(dataDir, 'keys')), ['master.key.id'])
  await rm(join(dataDir, 'keys'), { recursive: true })
  assert.throws(() => platform(dataDir).encryption.seal('fixture', ['fixture']), { code: 'encryption_key_missing' })
  assert.deepEqual(await readdir(dataDir), ['master.key.id'])
})

test('an explicit key file uses exactly 32 raw bytes and fails closed on missing or conflicting material', async (t) => {
  const root = useTempDir(t, 'helmx-encryption-external-')
  const keyFile = join(root, 'external.key')
  const dataDir = join(root, 'domain')
  const syntheticKey = Buffer.alloc(32, 0x53)
  assert.equal((await child('seal', dataDir, 'fixture', '')).code, 'encryption_key_invalid')
  assert.equal((await child('seal', dataDir, 'fixture', keyFile)).code, 'encryption_key_missing')
  await writeFile(keyFile, syntheticKey.toString('hex'), { mode: 0o600 })
  assert.equal((await child('seal', dataDir, 'fixture', keyFile)).code, 'encryption_key_invalid')
  assert.deepEqual(await readdir(root), ['external.key'])
  await writeFile(keyFile, syntheticKey)
  if (process.platform !== 'win32') await chmod(keyFile, 0o400)
  const issued = await child('seal', dataDir, 'fixture', keyFile)
  assert.ok(issued.value, issued.message)
  assert.deepEqual(await child('open', dataDir, issued.value, keyFile), { value: 'fixture' })
  assert.deepEqual(await readdir(join(dataDir, 'keys')), ['master.key.id'])
  assert.equal((await child('seal', dataDir, 'fixture')).code, 'encryption_key_missing')
  const otherFile = join(root, 'other.key')
  await writeFile(otherFile, Buffer.alloc(32, 0x54), { mode: 0o600 })
  assert.equal((await child('open', dataDir, issued.value, otherFile)).code, 'encryption_key_conflict')
  assert.equal((await child('seal', dataDir, 'fixture', otherFile)).code, 'encryption_key_conflict')
  await rm(keyFile)
  assert.equal((await child('open', dataDir, issued.value, keyFile)).code, 'encryption_key_missing')
  assert.deepEqual(await readdir(join(dataDir, 'keys')), ['master.key.id'])
})

test('concurrent processes publish one complete key and seal against the winning identity', async (t) => {
  const root = useTempDir(t, 'helmx-encryption-concurrent-')
  const dataDir = join(root, 'domain')
  const contenders = Array.from({ length: 4 }, (_, i) => child('seal', dataDir, `synthetic-${i}`, undefined, root))
  const all = Promise.allSettled(contenders)
  try {
    await waitFor(async () => (await readdir(root)).filter(name => name.endsWith('.ready')).length === contenders.length)
  } finally {
    await writeFile(join(root, 'go'), '')
    await all
  }
  const { encryption } = platform(dataDir)
  for (const [index, result] of (await Promise.all(contenders)).entries()) {
    assert.ok(result.value, result.message)
    assert.equal(encryption.open(result.value, ['fixture']), `synthetic-${index}`)
  }
  assert.deepEqual((await readdir(dataDir)).sort(), ['keys', 'master.key.id'])
  assert.deepEqual((await readdir(join(dataDir, 'keys'))).sort(), ['master.key', 'master.key.id'])
})

test('credentials distinguish absent files, links and non-regular files on reads and writes', async (t) => {
  const dataDir = useTempDir(t, 'helmx-credentials-file-type-')
  const { providerKeys, pluginSecrets } = platform(dataDir)
  const path = credentialsPath(dataDir)
  const synthetic = 'fixture-file-type-key'
  const assertInvalid = async (message: RegExp) => {
    const match = { code: 'credentials_invalid_file', message }
    await assert.rejects(providerKeys.listAll(), match)
    await assert.rejects(providerKeys.set('fixture', synthetic), match)
    await assert.rejects(providerKeys.delete('fixture'), match)
    await assert.rejects(pluginSecrets.setPluginSecret('test:fixture', 'key', synthetic), match)
  }

  assert.deepEqual(await providerKeys.listAll(), {})
  await mkdir(path)
  await assertInvalid(/regular file/)
  assert.ok((await lstat(path)).isDirectory())
  await rm(path, { recursive: true })

  const target = join(dataDir, 'other-credentials.json')
  try { await symlink(target, path, 'file') } catch (error) {
    if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error
    t.skip('Windows test account cannot create file symlinks')
    return
  }
  await assertInvalid(/symbolic link/)
  assert.equal(await readlink(path), target)
  await assert.rejects(lstat(target), { code: 'ENOENT' })
  await writeFile(target, '{}')
  await assertInvalid(/symbolic link/)
  assert.equal(await readFile(target, 'utf8'), '{}')

  await rm(path)
  await providerKeys.set('fixture', synthetic)
  assert.ok((await lstat(path)).isFile())
  assert.deepEqual(await providerKeys.listAll(), { fixture: synthetic })
})

test('credentials share the platform key and preserve independent encrypted entries and unrelated fields', async (t) => {
  const dataDir = useTempDir(t, 'helmx-encrypted-credentials-')
  const path = credentialsPath(dataDir)
  const { encryption, providerKeys, pluginSecrets, modelSource } = platform(dataDir)
  const unrelated = { cli: { futureOption: true }, extra: ['opaque top-level field'] }
  await writeFile(path, JSON.stringify(unrelated), { mode: 0o600 })
  const rules = JSON.stringify({ config: { customStrings: ['synthetic private rule'] }, pins: {} })
  const apiKey = 'synthetic provider key'
  await providerKeys.set('fixture', apiKey)
  await pluginSecrets.setPluginSecret('builtin:privacy', 'rules', rules)
  await pluginSecrets.setPluginSecret('builtin:privacy', '__proto__', 'synthetic property name fixture')
  const disk = await readFile(path, 'utf8')
  const persisted = JSON.parse(disk)
  assert.deepEqual({ cli: persisted.cli, extra: persisted.extra }, unrelated)
  assert.equal(disk.includes(apiKey) || disk.includes('synthetic private rule') || disk.includes('synthetic property name fixture'), false)
  assert.equal(encryption.open(persisted.providers.fixture.value, ['credentials.json', 'providers', 'fixture', 'value']), apiKey)
  assert.equal(encryption.open(persisted.pluginSecrets['builtin:privacy'].rules, ['credentials.json', 'pluginSecrets', 'builtin:privacy', 'rules']), rules)
  assert.deepEqual(await modelSource.listApiKeys(), { fixture: apiKey })
  const reopened = platform(dataDir)
  assert.equal(await reopened.pluginSecrets.getPluginSecret('builtin:privacy', 'rules'), rules)
  assert.equal(await reopened.pluginSecrets.getPluginSecret('builtin:privacy', '__proto__'), 'synthetic property name fixture')

  await reopened.providerKeys.set('fixture', 'synthetic rotated key')
  const rotated = JSON.parse(await readFile(path, 'utf8'))
  assert.notEqual(rotated.providers.fixture.value, persisted.providers.fixture.value)
  assert.equal(rotated.providers.fixture.createdAt, persisted.providers.fixture.createdAt)
  assert.deepEqual(rotated.pluginSecrets, persisted.pluginSecrets)
  await pluginSecrets.deletePluginSecret('builtin:privacy', '__proto__')
  assert.deepEqual(await pluginSecrets.listPluginSecrets(), { 'builtin:privacy': { rules } })

  const moved = JSON.stringify({ providers: { different: rotated.providers.fixture } })
  await writeFile(path, moved)
  await assert.rejects(providerKeys.listAll(), { code: 'encryption_open_failed' })
  await assert.rejects(providerKeys.delete('different'), { code: 'encryption_open_failed' })
  assert.equal(await readFile(path, 'utf8'), moved)
})

test('legacy plaintext or malformed JSON is diagnosed without echoing secrets or rewriting the source', async (t) => {
  const dataDir = useTempDir(t, 'helmx-legacy-credentials-')
  const { providerKeys } = platform(dataDir)
  const path = credentialsPath(dataDir)
  const plaintext = 'synthetic legacy secret'
  const fixtures = [
    JSON.stringify({ providers: { fixture: { value: plaintext } } }),
    JSON.stringify({ pluginSecrets: { 'builtin:privacy': { rules: plaintext } } }),
    plaintext,
  ]
  for (const fixture of fixtures) {
    await writeFile(path, fixture, { mode: 0o600 })
    const rejects = (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.match(error.message, /Legacy plaintext|invalid credentials\.json syntax/)
      assert.equal(String(error).includes(plaintext), false)
      assert.equal(String(error.cause).includes(plaintext), false)
      return true
    }
    await assert.rejects(providerKeys.listAll(), rejects)
    await assert.rejects(providerKeys.set('fixture', 'synthetic replacement'), rejects)
    assert.equal(await readFile(path, 'utf8'), fixture)
    assert.deepEqual(await readdir(dataDir), ['credentials.json'])
  }
})
