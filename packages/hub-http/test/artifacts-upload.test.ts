/**
 * Cross-platform HTTP artifact upload & security boundary tests:
 * sanitizeUploadFilename, ArtifactService.writeUploaded (binary fidelity, SecretStash redaction,
 * MIME inference, 15 MiB limit, serialization vs deleteConversation, 3-layer symlink isolation,
 * O_NOFOLLOW, copyFilePrivate 0600), and HTTP POST/GET artifact routes.
 */
import assert from 'node:assert/strict'
import { afterAll, beforeAll, it, test } from 'vitest'
import { join, resolve } from 'node:path'
import fsp, { realpath, stat, symlink, writeFile } from 'node:fs/promises'
import { mkdirSync, readFileSync, symlinkSync, writeFileSync, existsSync, chmodSync } from 'node:fs'
import {
  ArtifactService,
  InMemoryArtifactRepository,
  SecretStash,
  MAX_ARTIFACT_BYTES,
  sanitizeUploadFilename,
  ensureDataDir,
} from '@helmx/kernel'
import { copyFilePrivate } from '@helmx/env-io'
import { createHubHandler } from '../src/index.js'
import { HelmxError, type ApiErrorBody, type PublicArtifactMetadata, type ConversationSummary } from '@helmx/protocol'
import { deferred } from '@helmx/test-kit'
import { cleanupDir, makeTempDir, useTempDir } from '@helmx/test-kit/node'
import { callHubHandler, createHttpServices, createHttpTestKernel, hubRequest, isHelmxErr, makeSummary as summary } from './helpers/mock-kernel.js'

const enc = new TextEncoder()
let dataDir: string
let artifacts: ArtifactService
let token: string
let handler: ReturnType<typeof createHubHandler>
const conversations = new Map<number, ConversationSummary>()

const call = <T = PublicArtifactMetadata>(method: string, path: string, opts?: { body?: BodyInit; headers?: Record<string, string> }) =>
  callHubHandler<T>(handler, method, path, { rawBody: opts?.body, headers: opts?.headers, token })

beforeAll(async () => {
  dataDir = await makeTempDir('helmx-upload-test-')
  const services = createHttpServices(dataDir)
  artifacts = services.artifacts
  services.stash.addRedaction('sk-super-secret-value')
  conversations.set(1, summary(1, 'person assist'))
  conversations.set(2, summary(2, 'work conversation'))
  handler = createHubHandler(createHttpTestKernel({
    ...services,
    conversations: {
      listConversations: () => [...conversations.values()],
      async getConversationDetail(id: number) {
        const found = conversations.get(id)
        if (!found) throw new HelmxError('not_found', `conversation not found: ${id}`, 404)
        return { ...found, entries: [] }
      },
    },
  }))
  const res = await callHubHandler<{ token: string }>(handler, 'POST', '/api/auth/setup', { auth: false, body: { password: 'test-password-123' } })
  assert.equal(res.status, 200)
  token = res.body.token
})

afterAll(async () => { await cleanupDir(dataDir) })

test('sanitizeUploadFilename & writeUploaded service layer: binary fidelity, redaction, MIME, 15MiB cap, invalid inputs', async () => {
  assert.equal(sanitizeUploadFilename('  report.md  '), 'report.md')
  assert.equal(sanitizeUploadFilename('data file.json'), 'data file.json')
  assert.equal(sanitizeUploadFilename('a'.repeat(200)), 'a'.repeat(200))
  for (const bad of ['../etc/passwd', '..', '.', 'a/b', 'a\\b', 'a\0b', 'a\nb', '', '   ', 'a'.repeat(201)]) {
    assert.throws(() => sanitizeUploadFilename(bad), isHelmxErr('validation_error', 400), JSON.stringify(bad))
  }

  // Binary verbatim
  const bytes = Uint8Array.from([0, 255, 128, 10, 200, 1, 0xfe])
  const bin = await artifacts.writeUploaded(1, { name: 'blob.bin', bytes })
  assert.deepEqual([bin.conversationId, bin.kind, bin.name, bin.size], [1, 'upload', 'blob.bin', bytes.byteLength])
  assert.deepEqual([...(await artifacts.readBuffer(bin.id))], [...bytes])

  // Text redaction & MIME inference/precedence
  const txt = await artifacts.writeUploaded(1, { name: 'notes.txt', bytes: enc.encode('api key is sk-super-secret-value here') })
  assert.equal(txt.mimeType, 'text/plain')
  const stored = await artifacts.readContent(txt.id)
  assert.ok(!stored.includes('sk-super-secret-value') && stored.includes('[REDACTED]'))

  assert.equal((await artifacts.writeUploaded(1, { name: 'data.dat', bytes: enc.encode('{}'), mimeType: 'application/json' })).mimeType, 'application/json')
  assert.equal((await artifacts.writeUploaded(1, { name: 'data2.json', bytes: enc.encode('{}') })).mimeType, 'application/json')
  assert.equal((await artifacts.writeUploaded(1, { name: 'data3.bin', bytes: new Uint8Array([1, 2, 3]) })).mimeType, 'application/octet-stream')

  // >15 MiB -> 413 with maxBytes/actualBytes; exact 15 MiB valid
  const oversized = new Uint8Array(MAX_ARTIFACT_BYTES + 1)
  await assert.rejects(artifacts.writeUploaded(1, { name: 'big.bin', bytes: oversized }), (err: unknown) => {
    assert.ok(err instanceof HelmxError && err.code === 'artifact_too_large' && err.status === 413)
    assert.deepEqual(err.details, { maxBytes: MAX_ARTIFACT_BYTES, actualBytes: oversized.byteLength })
    return true
  })
  const exact = await artifacts.writeUploaded(2, { name: 'exact.bin', bytes: new Uint8Array(MAX_ARTIFACT_BYTES) })
  assert.equal(exact.size, MAX_ARTIFACT_BYTES)
  await artifacts.deleteConversation(2)
  conversations.set(2, summary(2, 'work conversation'))

  await assert.rejects(artifacts.writeUploaded(1, { name: '../evil', bytes: new Uint8Array(1) }), isHelmxErr('validation_error'))
  await assert.rejects(artifacts.writeUploaded(-1, { name: 'ok.txt', bytes: new Uint8Array(1) }), /invalid conversationId/)
})

test('a stale upload cannot capture a filename or content in the conversation privacy dictionary', async t => {
  const dir = await useTempDir(t, 'helmx-artifact-scope-')
  const captured: string[] = []
  const service = new ArtifactService(dir, new InMemoryArtifactRepository(), undefined, {
    capture: (_, text) => { captured.push(text); return text },
  })
  await assert.rejects(service.writeUploaded(1, { name: 'private.txt', bytes: enc.encode('private content') }, {
    conversationExists: () => true,
    assertScope: () => { throw new HelmxError('conversation_scope_changed', 'moved', 409) },
  }), isHelmxErr('conversation_scope_changed', 409))
  assert.deepEqual(captured, [])
  assert.deepEqual(await service.listFiles(1), [])
})

test('writeUploaded vs deleteConversation serialization leaves zero orphan dir or metadata', async (t) => {
  const dir = await useTempDir(t, 'helmx-artifact-chain-')
  const service = new ArtifactService(dir, new InMemoryArtifactRepository())
  const convDir = join(await realpath(dir), 'artifacts', '42')
  const origMkdir = fsp.mkdir.bind(fsp) as (...a: unknown[]) => Promise<unknown>
  const entered = deferred<void>()
  const resume = deferred<void>()
  try {
    fsp.mkdir = (async (...args: unknown[]) => {
      if (typeof args[0] === 'string' && resolve(args[0]) === convDir) { entered.resolve(); await resume.promise }
      return origMkdir(...args)
    }) as typeof fsp.mkdir
    const upload = service.writeUploaded(42, { name: 'probe.bin', bytes: new Uint8Array([1]) }, { conversationExists: () => true })
    await Promise.race([entered.promise, upload.then(() => { throw new Error('upload bypassed barrier') })])
    const deletion = service.deleteConversation(42)
    resume.resolve()
    await upload; await deletion
    await assert.rejects(() => stat(convDir), (e: unknown) => (e as NodeJS.ErrnoException).code === 'ENOENT')
    assert.deepEqual(await service.list(42), [])
  } finally {
    resume.resolve()
    fsp.mkdir = origMkdir as typeof fsp.mkdir
  }
})

test('HTTP POST/GET artifacts: octet-stream, query params, base64 JSON, redaction, list, and immutable cache headers', async () => {
  const bytes = Uint8Array.from([10, 20, 30, 255, 0, 128])
  const binRes = await call('POST', '/api/conversations/1/artifacts', {
    headers: { 'content-type': 'application/octet-stream', 'x-artifact-filename': encodeURIComponent('screenshot final.png') },
    body: bytes,
  })
  assert.equal(binRes.status, 201)
  assert.deepEqual([binRes.body.kind, binRes.body.name, binRes.body.mimeType, binRes.body.size], ['upload', 'screenshot final.png', 'image/png', bytes.byteLength])
  assert.deepEqual([...(await artifacts.readBuffer(binRes.body.id))], [...bytes])

  const qRes = await call('POST', '/api/conversations/1/artifacts?name=hello.md&mimeType=text/markdown', {
    headers: { 'content-type': 'application/octet-stream' }, body: enc.encode('hello'),
  })
  assert.deepEqual([qRes.status, qRes.body.name, qRes.body.mimeType], [201, 'hello.md', 'text/markdown'])

  const b64Bytes = Uint8Array.from([1, 2, 255, 0, 254])
  const jsonRes = await call('POST', '/api/conversations/1/artifacts', {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'data.bin', contentBase64: Buffer.from(b64Bytes).toString('base64') }),
  })
  assert.equal(jsonRes.status, 201)
  assert.deepEqual([...(await artifacts.readBuffer(jsonRes.body.id))], [...b64Bytes])

  const emptyRes = await call('POST', '/api/conversations/1/artifacts', {
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'empty.txt', contentBase64: '' }),
  })
  assert.deepEqual([emptyRes.status, emptyRes.body.size], [201, 0])

  const txtRes = await call('POST', '/api/conversations/1/artifacts?name=env.txt', {
    headers: { 'content-type': 'application/octet-stream' }, body: enc.encode('token=sk-super-secret-value end'),
  })
  assert.equal(txtRes.status, 201)
  assert.ok(!(await artifacts.readContent(txtRes.body.id)).includes('sk-super-secret-value'))
  assert.ok((await call<PublicArtifactMetadata[]>('GET', '/api/conversations/1/artifacts')).body.some((m) => m.name === 'env.txt' && m.kind === 'upload'))

  // Cache-Control immutable on 200 (attachment & inline), omitted on 404
  for (const suffix of ['', '?inline=1']) {
    const r = await handler(hubRequest('GET', `/api/artifacts/${binRes.body.id}/content${suffix}`, { token }))
    assert.equal(r.status, 200)
    assert.equal(r.headers.get('cache-control'), 'private, max-age=31536000, immutable')
    assert.deepEqual([...new Uint8Array(await r.arrayBuffer())], [...bytes])
  }
  const miss = await call('GET', '/api/artifacts/missing-cache-id/content')
  assert.equal(miss.status, 404)
  assert.notEqual(miss.headers.get('cache-control'), 'private, max-age=31536000, immutable')
})

it.each([
  ['empty scope', '/api/conversations/1/artifacts?name=x.bin&expectedScope=', {}, new Uint8Array([1]), 400, 'validation_error'],
  ['invalid scope', '/api/conversations/1/artifacts?name=x.bin&expectedScope=groups:missing', {}, new Uint8Array([1]), 400, 'validation_error'],
  ['repeated scope', '/api/conversations/1/artifacts?name=x.bin&expectedScope=groups:p/dir/a&expectedScope=groups:p/dir/b', {}, new Uint8Array([1]), 400, 'validation_error'],
  ['invalid base64', '/api/conversations/1/artifacts', { 'content-type': 'application/json' }, JSON.stringify({ name: 'x.bin', contentBase64: '!!!not-base64!!!' }) as BodyInit, 400, 'validation_error'],
  ['missing filename', '/api/conversations/1/artifacts', { 'content-type': 'application/octet-stream' }, new Uint8Array([1]), 400, 'validation_error'],
  ['over limit preflight', '/api/conversations/1/artifacts?name=big.bin', { 'content-type': 'application/octet-stream', 'content-length': String(MAX_ARTIFACT_BYTES + 1) }, new Uint8Array(1024), 413, 'artifact_too_large'],
  ['missing conversation', '/api/conversations/999/artifacts?name=x.bin', { 'content-type': 'application/octet-stream' }, new Uint8Array([1]), 404, 'not_found'],
  ['invalid filename ../', '/api/conversations/1/artifacts?name=../evil', { 'content-type': 'application/octet-stream' }, new Uint8Array([1]), 400, 'validation_error'],
] as const)('HTTP artifact upload error (%s) returns %d %s', async (_label, path, headers, body, status, code) => {
  const res = await call<ApiErrorBody>('POST', path, { headers: { ...headers }, body })
  assert.equal(res.status, status)
  assert.equal(res.body.error.code, code)
})

test('artifact security: cross-conversation & symlink isolation, MIME/UTF-8 redaction, and copyFilePrivate 0600', async (t) => {
  const root = await useTempDir(t, 'helmx-art-sec-')
  // 1. Cross-conversation & symlink read rejection
  const bDir = join(root, 'boundary')
  await ensureDataDir(bDir)
  const repo = new InMemoryArtifactRepository()
  const artSvc = new ArtifactService(bDir, repo)
  const src = join(bDir, 'example.png')
  const pngBytes = Uint8Array.from([0, 255, 128, 10])
  await writeFile(src, pngBytes)
  const orig = await artSvc.register(1, src)
  assert.deepEqual([...await artSvc.readBuffer(orig.id)], [...pngBytes])
  repo.put({ ...orig, id: 'other-conv', conversationId: 2 })
  await assert.rejects(artSvc.readBuffer('other-conv'), /read rejected/)
  const outside = join(bDir, 'outside.txt')
  await writeFile(outside, 'outside-boundary-example')
  await symlink(outside, join(bDir, 'artifacts', '1', 'outside-link.txt'))
  repo.put({ ...orig, id: 'link', path: 'artifacts/1/outside-link.txt' })
  await assert.rejects(artSvc.readContent('link'), /read rejected/)
  await assert.rejects(artSvc.spill(-1, 'call', 'text'), /conversationId/)

  // 2. Display-name + MIME/UTF-8 redaction vs genuine binary
  const localStash = new SecretStash()
  localStash.addRedaction('sk-art-secret-999')
  const isolatedDir = join(root, 'data')
  mkdirSync(isolatedDir, { recursive: true })
  const svc = new ArtifactService(isolatedDir, new InMemoryArtifactRepository(), localStash)

  const yaml = await svc.writeUploaded(1, { name: 'sk-art-secret-999.yaml', bytes: enc.encode('token: sk-art-secret-999\n') })
  assert.deepEqual([yaml.name, yaml.mimeType, await svc.readContent(yaml.id)], ['[REDACTED].yaml', 'text/yaml', 'token: [REDACTED]\n'])
  const spoofYaml = await svc.writeUploaded(1, { name: 'sk-art-secret-999.yaml', bytes: enc.encode('token: sk-art-secret-999\n'), mimeType: 'application/octet-stream' })
  assert.equal(await svc.readContent(spoofYaml.id), 'token: [REDACTED]\n')
  const prob = await svc.writeUploaded(1, { name: 'err.custom', bytes: enc.encode('{"detail":"sk-art-secret-999"}'), mimeType: 'application/problem+json; charset=utf-8' })
  assert.equal(await svc.readContent(prob.id), '{"detail":"[REDACTED]"}')
  const spoofBin = await svc.writeUploaded(1, { name: 'blob.bin', bytes: enc.encode('Authorization: Bearer sk-art-secret-999\n'), mimeType: 'application/octet-stream' })
  assert.equal(await svc.readContent(spoofBin.id), 'Authorization: Bearer [REDACTED]\n')

  const realBin = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe])
  const binMeta = await svc.writeUploaded(1, { name: 'img.bin', bytes: realBin, mimeType: 'application/octet-stream' })
  assert.deepEqual([...(await svc.readBuffer(binMeta.id))], [...realBin])

  // 3. copyFilePrivate 0600 & 3-layer symlink isolation on write/deleteConversation
  const srcCopy = join(root, 'loose-src.bin')
  const destCopy = join(root, 'private-dest.bin')
  writeFileSync(srcCopy, Buffer.from([1, 2, 3]))
  if (process.platform !== 'win32') chmodSync(srcCopy, 0o644)
  await copyFilePrivate(srcCopy, destCopy)
  if (process.platform !== 'win32') assert.equal((await stat(destCopy)).mode & 0o777, 0o600)

  const victim = join(root, 'outside-victim')
  mkdirSync(victim, { recursive: true })
  writeFileSync(join(victim, 'keep.txt'), 'must-stay-intact')
  const evilDir = join(root, 'evil-data')
  mkdirSync(join(evilDir, 'artifacts'), { recursive: true })
  symlinkSync(victim, join(evilDir, 'artifacts', '7'))
  const evilSvc = new ArtifactService(evilDir, new InMemoryArtifactRepository(), localStash)

  for (const op of [
    () => evilSvc.writeUploaded(7, { name: 'a.txt', bytes: enc.encode('hi') }),
    () => evilSvc.ensureConversationDir(7),
    () => evilSvc.register(7, srcCopy, { name: 'src.bin' }),
    () => evilSvc.deleteConversation(7),
  ]) {
    await assert.rejects(op, isHelmxErr('artifact_path_illegal'))
  }
  assert.equal(existsSync(join(victim, 'keep.txt')), true)
  assert.equal(readFileSync(join(victim, 'keep.txt'), 'utf8'), 'must-stay-intact')
})
