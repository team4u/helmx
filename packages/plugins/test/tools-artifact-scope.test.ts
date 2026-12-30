import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context'
import { execSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, it } from 'vitest'
import assert from 'node:assert/strict'
import { ArtifactService, ensureDataDir, InMemoryArtifactRepository, SecretStash, type ExecutionTargetPort } from '@helmx/kernel'
import { composeExecutionEnv, createEnvFabric } from '@helmx/envfabric'
import {
  buildManagedEnv, createBashTool, createEditTool, createReadTool, createRegisterArtifactTool, createWriteTool,
  executionScopeHash, readArtifactBytesFromHandle, runShell, type ArtifactReadHandle, type HelmxToolDeps,
} from '@helmx/kernel/testing'

let rootDir: string
let managedEnvDeps: HelmxToolDeps | undefined
const localExecution = createEnvFabric({
  envOptions: ({ cwd, conversationId, nodeId }) => buildManagedEnv(managedEnvDeps ?? ({} as never), cwd, conversationId, nodeId),
}).execution

beforeAll(() => { rootDir = mkdtempSync(join(tmpdir(), 'helmx-artifact-scope-')) })
afterAll(() => { rmSync(rootDir, { recursive: true, force: true }) })

async function makeDeps(dir: string, extra: Partial<HelmxToolDeps> = {}): Promise<HelmxToolDeps> {
  await ensureDataDir(dir)
  const stash = new SecretStash()
  const deps: HelmxToolDeps = {
    assertNodeAccess() {},
    dataDir: dir, defaultCwd: dir, hubUrl: 'http://127.0.0.1:3202', redact: (t) => stash.redact(t),
    artifacts: new ArtifactService(dir, new InMemoryArtifactRepository(), stash), envFabric: localExecution, ...extra,
  }
  managedEnvDeps = deps
  return deps
}

const makeApi = (cwd: string, conversationId = 1) => ({
  taskId: 'test-task', conversationId, callId: 'call-test-1', registry: { tools: [] },
  agent: async () => ({ cwd }), models: {}, env: undefined, now: () => Date.now(),
  output: () => {}, outputWindow: undefined, retainedOutput: () => ({ text: '', truncated: false }),
  diagnostic: () => {}, details: async () => undefined, commit: async (fn: () => unknown) => fn(),
  memo: async () => undefined, createTask: async () => { throw new Error('unused') },
  getTask: async () => undefined, waitForTask: async () => { throw new Error('unused') },
  conversation: async () => undefined, executeTool: async () => { throw new Error('unused') },
}) as never

const outText = (res: { output?: unknown }) => (res.output as Array<{ text: string }>)[0]!.text

interface RemoteStubFile {
  kind: 'file' | 'directory' | 'symlink'
  size: number
  bytes: Uint8Array
  readBytes?: Uint8Array
  infoAfterRead?: { size?: number; mtimeMs?: number }
  readerKind?: 'file' | 'directory' | 'symlink'
}

function makeRemoteFileEnv(options: { canonical: Record<string, string>; files: Map<string, RemoteStubFile> }) {
  const calls: string[] = []
  const readers: Array<{ path: string; readLengths: number[]; infoCalls: number; closed: boolean }> = []
  const notFound = (path: string) => ({ ok: false as const, error: { code: 'not_found', message: `ENOENT: ${path}` } })
  return {
    calls, readers,
    env: {
      id: 'remote:fake-file-node',
      async absolutePath(path: string, _c: Context) { return { ok: true as const, value: path } },
      async canonicalPath(path: string, _c: Context) {
        calls.push(`canonicalPath:${path}`)
        const mapped = options.canonical[path]
        return mapped === undefined ? notFound(path) : { ok: true as const, value: mapped }
      },
      async exists(path: string, _c: Context) { return { ok: true as const, value: options.files.has(path) } },
      async fileInfo(path: string, _c: Context) {
        calls.push(`fileInfo:${path}`)
        const info = options.files.get(path)
        return info === undefined ? notFound(path) : { ok: true as const, value: { kind: info.kind, size: info.size } }
      },
      async openBinaryReader(path: string, _opts: { noFollow?: boolean }, _c: Context) {
        calls.push(`openBinaryReader:${path}`)
        const file = options.files.get(path)
        if (!file) return notFound(path)
        const record = { path, readLengths: [] as number[], infoCalls: 0, closed: false }
        readers.push(record)
        return {
          ok: true as const,
          value: {
            async info(_ctx: Context) {
              record.infoCalls += 1
              const base = { name: path, path, kind: file.readerKind ?? file.kind, size: file.size, mtimeMs: 1_000 }
              return { ok: true as const, value: record.infoCalls >= 2 && file.infoAfterRead ? { ...base, ...file.infoAfterRead } : base }
            },
            async read(offset: number, length: number, _ctx: Context) {
              record.readLengths.push(length); calls.push(`read:${length}`)
              const src = file.readBytes ?? file.bytes
              return { ok: true as const, value: src.subarray(offset, offset + Math.min(length, Math.max(0, src.byteLength - offset))) }
            },
            async scanLines(scanOpts: { startLine: number; endLine?: number }, _ctx: Context) {
              const src = file.readBytes ?? file.bytes
              let newlines = 0, start = scanOpts.startLine === 0 ? 0 : src.byteLength, end = src.byteLength, firstLineEnd = src.byteLength, lastLineStart = 0, line = 0
              for (let i = 0; i < src.byteLength; i++) {
                if (src[i] === 10) {
                  newlines++
                  if (line === scanOpts.startLine) firstLineEnd = Math.min(firstLineEnd, i)
                  line++
                  if (line === scanOpts.startLine) start = i + 1
                  if (scanOpts.endLine !== undefined && line === scanOpts.endLine) end = i
                  if (i + 1 <= end) lastLineStart = i + 1
                }
              }
              return { ok: true as const, value: { newlines, start, end: Math.max(start, end), firstLineEnd: Math.max(start, firstLineEnd), lastLineStart: Math.max(start, lastLineStart), selectedBytes: Math.max(0, end - start), firstLineBytes: Math.max(0, firstLineEnd - start) } }
            },
            async close(_ctx: Context) { record.closed = true; calls.push('close') },
          },
        }
      },
    },
  }
}

const makeFabric = (options: { platform?: string; online?: boolean; env?: unknown }): ExecutionTargetPort => ({
  hubPlatform: () => process.platform, envFor: () => options.env as never, envForTarget: () => options.env as never,
  isOnline: () => options.online ?? true, waitForOnline: () => Promise.resolve(true), getNodeHubUrl: () => undefined,
  nodePlatformOf: (nodeId: string) => (nodeId === 'local' ? process.platform : options.platform),
  openTunnel: () => { throw new Error('unused') }, inspectPathUsage: () => { throw new Error('unused') }, evictConversation: () => undefined,
}) as never

const BINARY_SAMPLE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x80, 0xbf, 0xc3, 0x28, 0xf0, 0x9f, 0x98, 0x80, 0x0a])
const CAP = 15 * 1024 * 1024
const limitReads = (handle: FileHandle, maxPerRead: number): ArtifactReadHandle => ({
  stat: () => handle.stat(),
  read: (buf, offset, length, pos) => handle.read(buf, offset, Math.min(length, maxPerRead), pos),
})

describe('register_artifact：local 真实字节登记', () => {
  it('二进制保真（删源仍可读）、自定义 name/mimeType 与空文件、目录/FIFO 拒绝与文本脱敏', async () => {
    const dir = join(rootDir, 'ra-local-1')
    const stash = new SecretStash()
    const secretValue = '{{SECRET_ra_local_3}}'
    stash.addRedaction(secretValue)
    const deps = await makeDeps(dir, { redact: (t) => stash.redact(t), artifacts: new ArtifactService(dir, new InMemoryArtifactRepository(), stash) })
    const tool = createRegisterArtifactTool(deps)

    const source = join(dir, 'chart.bin')
    writeFileSync(source, BINARY_SAMPLE)
    const binRes = await tool.execute({ path: 'chart.bin' }, makeApi(dir), BACKGROUND_CONTEXT)
    assert.equal(!!binRes.isError, false)
    const s1 = binRes.structuredOutput as { artifactId: string; path: string; nodeId: string; name: string; size: number; mimeType: string }
    assert.deepEqual({ path: s1.path, nodeId: s1.nodeId, name: s1.name, size: s1.size, mimeType: s1.mimeType }, { path: source, nodeId: 'local', name: 'chart.bin', size: BINARY_SAMPLE.byteLength, mimeType: 'application/octet-stream' })
    assert.match(s1.artifactId, /^[0-9a-f-]{36}$/)
    assert.ok(outText(binRes).includes(`[Artifact] id=${s1.artifactId}`) && outText(binRes).includes(source))
    rmSync(source)
    assert.ok(!existsSync(source))
    assert.deepEqual([...Buffer.from(await deps.artifacts.readBuffer(s1.artifactId))], [...BINARY_SAMPLE])

    writeFileSync(join(dir, 'empty.dat'), Buffer.alloc(0))
    const emptyRes = await tool.execute({ path: 'empty.dat', name: '导出结果.csv', mimeType: 'text/csv' }, makeApi(dir), BACKGROUND_CONTEXT)
    assert.equal(!!emptyRes.isError, false)
    const s2 = emptyRes.structuredOutput as { artifactId: string; name: string; size: number; mimeType: string }
    assert.deepEqual({ name: s2.name, size: s2.size, mimeType: s2.mimeType }, { name: '导出结果.csv', size: 0, mimeType: 'text/csv' })
    assert.equal((await deps.artifacts.readBuffer(s2.artifactId)).byteLength, 0)

    const dirRes = await tool.execute({ path: '.' }, makeApi(dir), BACKGROUND_CONTEXT)
    assert.equal(dirRes.isError, true)
    assert.ok(outText(dirRes).includes('is directory'))
    if (process.platform !== 'win32') {
      const fifo = join(dir, 'pipe.fifo')
      execSync(`mkfifo ${fifo}`)
      const fifoRes = await tool.execute({ path: 'pipe.fifo' }, makeApi(dir), BACKGROUND_CONTEXT)
      assert.equal(fifoRes.isError, true)
      assert.ok(outText(fifoRes).includes('not ordinary file'))
      rmSync(fifo)
    }

    writeFileSync(join(dir, 'note.md'), `token=${secretValue}`)
    const textRes = await tool.execute({ path: 'note.md' }, makeApi(dir, 1), BACKGROUND_CONTEXT)
    assert.equal(!!textRes.isError, false)
    const storedText = (await deps.artifacts.readContent((textRes.structuredOutput as { artifactId: string }).artifactId)) as string
    assert.ok(!storedText.includes(secretValue) && storedText.includes('[REDACTED'))
  })

  it('超过 15 MiB 拒绝、短读循环还原、读途中增长 file_changed 与预算实证超限', async () => {
    const dir = join(rootDir, 'ra-local-bounds')
    const deps = await makeDeps(dir)
    const tool = createRegisterArtifactTool(deps)

    const big = join(dir, 'big.bin')
    writeFileSync(big, Buffer.alloc(CAP + 1, 0x61))
    const bigRes = await tool.execute({ path: 'big.bin' }, makeApi(dir), BACKGROUND_CONTEXT)
    assert.equal(bigRes.isError, true)
    assert.ok(outText(bigRes).includes('artifact_too_large') && outText(bigRes).includes('15 MiB'))

    const realBig = await open(big, 'r')
    try {
      const r = await readArtifactBytesFromHandle(limitReads(realBig, 64 * 1024))
      assert.ok(!r.ok && r.code === 'artifact_too_large' && r.read > CAP)
    } finally { await realBig.close() }

    const chunked = join(dir, 'chunked.bin')
    const payload = Buffer.concat([BINARY_SAMPLE, Buffer.alloc(1024, 0x5a)])
    writeFileSync(chunked, payload)
    const realChunked = await open(chunked, 'r')
    try {
      const r = await readArtifactBytesFromHandle(limitReads(realChunked, 3))
      assert.ok(r.ok)
      assert.deepEqual([...r.bytes], [...payload])
      assert.equal(r.size, payload.byteLength)
    } finally { await realChunked.close() }
    const cRes = await tool.execute({ path: 'chunked.bin' }, makeApi(dir), BACKGROUND_CONTEXT)
    assert.equal(!!cRes.isError, false)
    assert.deepEqual([...Buffer.from(await deps.artifacts.readBuffer((cRes.structuredOutput as { artifactId: string }).artifactId))], [...payload])

    const growing = join(dir, 'growing.bin')
    writeFileSync(growing, Buffer.alloc(600 * 1024, 0x61))
    const realGrow = await open(growing, 'r')
    try {
      let readCalls = 0
      const r = await readArtifactBytesFromHandle({
        stat: () => realGrow.stat(),
        read: (buf, off, len, pos) => {
          if (++readCalls === 2) appendFileSync(growing, Buffer.alloc(4096, 0x62))
          return realGrow.read(buf, off, len, pos)
        },
      })
      assert.ok(!r.ok && r.code === 'file_changed')
    } finally { await realGrow.close() }
    const afterGrow = await tool.execute({ path: 'growing.bin' }, makeApi(dir), BACKGROUND_CONTEXT)
    assert.equal(!!afterGrow.isError, false)
    assert.equal((afterGrow.structuredOutput as { size: number }).size, 600 * 1024 + 4096)
  })

  it('local 节点优先走注入的 ExecutionEnv（绝不绕过 env 直读本机磁盘）', async () => {
    const dir = join(rootDir, 'ra-local-env-injection')
    mkdirSync(dir, { recursive: true })
    const targetPath = join(dir, 'via-env.bin')
    writeFileSync(targetPath, Buffer.from('DISK-BYPASS'))
    const viaEnvBytes = Buffer.from('FROM-INJECTED-ENV')
    const { env, calls } = makeRemoteFileEnv({
      canonical: { [targetPath]: targetPath },
      files: new Map([[targetPath, { kind: 'file', size: viaEnvBytes.byteLength, bytes: viaEnvBytes }]]),
    })
    const deps = await makeDeps(join(dir, 'deps'))
    const res = await createRegisterArtifactTool(deps).execute({ path: 'via-env.bin' }, { ...(makeApi(dir, 1) as object), env } as never, BACKGROUND_CONTEXT)
    assert.equal(!!res.isError, false)
    assert.ok(calls.includes(`openBinaryReader:${targetPath}`))
    const s = res.structuredOutput as { artifactId: string; nodeId: string }
    assert.equal(s.nodeId, 'local')
    assert.deepEqual([...Buffer.from(await deps.artifacts.readBuffer(s.artifactId))], [...viaEnvBytes])
  })
})

describe('register_artifact：remote 节点真实字节与显式拒绝', () => {
  it('经 EnvFabric 有界读取远端字节成功；canonical 回显、句柄关闭；节点离线显式 node_offline 绝不读本机', async () => {
    const dir = join(rootDir, 'ra-remote-1')
    const { env, calls, readers } = makeRemoteFileEnv({
      canonical: { '/proj/link.bin': '/proj/real-data.bin' },
      files: new Map([['/proj/real-data.bin', { kind: 'file', size: BINARY_SAMPLE.byteLength, bytes: BINARY_SAMPLE }]]),
    })
    const deps = await makeDeps(dir, { envFabric: makeFabric({ platform: 'linux', env }), nodeIdOf: () => 'n1' })
    const res = await createRegisterArtifactTool(deps).execute({ path: 'link.bin' }, makeApi('/proj'), BACKGROUND_CONTEXT)
    assert.equal(!!res.isError, false)
    const s = res.structuredOutput as { artifactId: string; path: string; nodeId: string; size: number }
    assert.deepEqual({ path: s.path, nodeId: s.nodeId, size: s.size }, { path: '/proj/real-data.bin', nodeId: 'n1', size: BINARY_SAMPLE.byteLength })
    assert.ok(calls.includes('canonicalPath:/proj/link.bin') && calls.includes('openBinaryReader:/proj/real-data.bin'))
    assert.ok(!calls.some((c) => c.startsWith('readBinaryFile')))
    assert.deepEqual({ len0: readers[0]!.readLengths[0], infos: readers[0]!.infoCalls, closed: readers[0]!.closed }, { len0: CAP + 1, infos: 2, closed: true })
    assert.deepEqual([...Buffer.from(await deps.artifacts.readBuffer(s.artifactId))], [...BINARY_SAMPLE])

    const dir2 = join(rootDir, 'ra-remote-offline')
    mkdirSync(join(dir2, 'proj'), { recursive: true })
    writeFileSync(join(dir2, 'proj', 'leak.bin'), Buffer.from('LOCAL-LEAK'))
    const offStub = makeRemoteFileEnv({ canonical: {}, files: new Map() })
    for (const d of [
      await makeDeps(dir2, { envFabric: makeFabric({ platform: 'linux', online: false, env: offStub.env }), nodeIdOf: () => 'n1' }),
      await makeDeps(join(rootDir, 'ra-remote-offline-default'), { nodeIdOf: () => 'n1' }),
    ]) {
      const r = await createRegisterArtifactTool(d).execute({ path: 'leak.bin' }, makeApi(join(dir2, 'proj')), BACKGROUND_CONTEXT)
      assert.equal(r.isError, true)
      assert.ok(outText(r).includes('node_offline'))
    }
    assert.equal(offStub.calls.length, 0)
  })

  it.each<[string, string, RemoteStubFile, { contains: string[]; expectOpened: boolean; expectReadLengths?: number[] }]>([
    ['读前 fileInfo 超限不打开 reader', 'huge.bin', { kind: 'file', size: CAP + 1, bytes: Buffer.alloc(0) }, { contains: ['artifact_too_large'], expectOpened: false }],
    ['预检小文件读取增长超限', 'grew.bin', { kind: 'file', size: 16, bytes: Buffer.alloc(0), readBytes: Buffer.alloc(CAP + 1, 0x62) }, { contains: ['artifact_too_large', String(CAP + 1)], expectOpened: true, expectReadLengths: [CAP + 1] }],
    ['读途中 info 变更 file_changed', 'growing.bin', { kind: 'file', size: 64 * 1024, bytes: Buffer.alloc(64 * 1024, 0x61), infoAfterRead: { size: 64 * 1024 + 4096, mtimeMs: 2_000 } }, { contains: ['file_changed', '69632'], expectOpened: true }],
    ['短读字节与稳定 size 不一致 file_changed', 'short.bin', { kind: 'file', size: 4096, bytes: Buffer.alloc(0), readBytes: Buffer.alloc(2048, 0x63) }, { contains: ['file_changed', '2048'], expectOpened: true }],
    ['打开后非普通文件权威拒绝且不读字节', 'pipe.fifo', { kind: 'file', size: 0, bytes: Buffer.alloc(0), readerKind: 'symlink' }, { contains: ['not ordinary file'], expectOpened: true, expectReadLengths: [] }],
  ])('远端异常拒绝：%s', async (_label, filename, stubFile, exp) => {
    const full = `/proj/${filename}`
    const stub = makeRemoteFileEnv({ canonical: { [full]: full }, files: new Map([[full, stubFile]]) })
    const deps = await makeDeps(join(rootDir, `ra-rem-err-${filename}`), { envFabric: makeFabric({ platform: 'linux', env: stub.env }), nodeIdOf: () => 'n1' })
    const res = await createRegisterArtifactTool(deps).execute({ path: filename }, makeApi('/proj'), BACKGROUND_CONTEXT)
    assert.equal(res.isError, true)
    for (const token of exp.contains) assert.ok(outText(res).includes(token), `expected "${token}" in ${outText(res)}`)
    assert.equal(stub.calls.some((c) => c.startsWith('openBinaryReader')), exp.expectOpened)
    if (exp.expectOpened) {
      assert.equal(stub.readers[0]!.closed, true)
      if (exp.expectReadLengths !== undefined) assert.deepEqual(stub.readers[0]!.readLengths, exp.expectReadLengths)
    }
  })
})

describe('read/write/edit/bash：真实 target 路径与 nodeId 回显', () => {
  it('write/edit/read/bash 本地与远端回显绝对/canonical 路径、nodeId 与 win32 规范化 cwd', async () => {
    const dir = join(rootDir, 'echo-all')
    const deps = await makeDeps(dir)

    const wRes = await createWriteTool(deps).execute({ path: 'sub/out/报告.md', content: '# 报告\n第一版' }, makeApi(dir), BACKGROUND_CONTEXT)
    const expected = join(dir, 'sub', 'out', '报告.md')
    assert.equal(!!wRes.isError, false)
    assert.deepEqual({ path: (wRes.structuredOutput as { path: string }).path, nodeId: (wRes.structuredOutput as { nodeId: string }).nodeId }, { path: expected, nodeId: 'local' })
    assert.ok(outText(wRes).includes(expected) && outText(wRes).includes('node local'))

    const eRes = await createEditTool(deps).execute({ path: 'sub/out/报告.md', oldText: '第一版', newText: '第二版' }, makeApi(dir), BACKGROUND_CONTEXT)
    const canonicalExpected = realpathSync.native(expected)
    assert.equal(!!eRes.isError, false)
    assert.deepEqual({ path: (eRes.structuredOutput as { path: string }).path, nodeId: (eRes.structuredOutput as { nodeId: string }).nodeId }, { path: canonicalExpected, nodeId: 'local' })
    assert.ok(outText(eRes).includes(canonicalExpected))

    writeFileSync(join(dir, 'note.txt'), '内容')
    const rRes = await createReadTool(deps).execute({ path: 'note.txt' }, makeApi(dir), BACKGROUND_CONTEXT)
    assert.equal(!!rRes.isError, false)
    assert.deepEqual({ path: (rRes.structuredOutput as { path: string }).path, nodeId: (rRes.structuredOutput as { nodeId: string }).nodeId }, { path: join(dir, 'note.txt'), nodeId: 'local' })

    const remoteBytes = Buffer.from('远端内容', 'utf8')
    const { env } = makeRemoteFileEnv({ canonical: { '/proj/link.txt': '/proj/real.txt' }, files: new Map([['/proj/real.txt', { kind: 'file', size: remoteBytes.length, bytes: remoteBytes }]]) })
    const remoteReadDeps = await makeDeps(join(rootDir, 'echo-rread'), {
      envFabric: makeFabric({ platform: 'linux', env: { ...env, async readTextFile() { return { ok: true, value: '远端内容' } } } }),
      nodeIdOf: () => 'n1',
    })
    const rrRes = await createReadTool(remoteReadDeps).execute({ path: 'link.txt' }, makeApi('/proj'), BACKGROUND_CONTEXT)
    assert.equal(!!rrRes.isError, false)
    assert.deepEqual({ path: (rrRes.structuredOutput as { path: string }).path, nodeId: (rrRes.structuredOutput as { nodeId: string }).nodeId }, { path: '/proj/real.txt', nodeId: 'n1' })

    const bash = createBashTool(deps)
    const okBash = await bash.execute({ command: 'echo bash-observable' }, makeApi(dir, 1), BACKGROUND_CONTEXT)
    assert.equal(!!okBash.isError, false)
    const okS = okBash.structuredOutput as { output: string; nodeId: string; cwd: string }
    assert.deepEqual({ nodeId: okS.nodeId, cwd: okS.cwd }, { nodeId: 'local', cwd: dir })
    assert.ok(okS.output.includes('bash-observable'))
    const failBash = await bash.execute({ command: 'exit 7' }, makeApi(dir, 1), BACKGROUND_CONTEXT)
    assert.equal(failBash.isError, true)
    assert.deepEqual({ nodeId: (failBash.structuredOutput as { nodeId: string }).nodeId, cwd: (failBash.structuredOutput as { cwd: string }).cwd }, { nodeId: 'local', cwd: dir })

    const execCalls: Array<{ cwd?: string }> = []
    const winDeps = await makeDeps(join(rootDir, 'echo-win'), {
      envFabric: makeFabric({ platform: 'win32', env: { id: 'remote:rec-exec', async exec(_cmd: string, opts: { cwd?: string }) { execCalls.push({ cwd: opts?.cwd }); return { ok: true, value: { exitCode: 0 } } } } }),
      nodeIdOf: () => 'n1',
    })
    const winBash = createBashTool(winDeps)
    for (const view of ['/mnt/c/proj', '/c/proj']) {
      const r = await winBash.execute({ command: 'dir' }, makeApi(view, 1), BACKGROUND_CONTEXT)
      assert.equal(!!r.isError, false)
      const s = r.structuredOutput as { nodeId: string; cwd: string }
      assert.deepEqual({ nodeId: s.nodeId, cwd: s.cwd }, { nodeId: 'n1', cwd: 'C:\\proj' })
      assert.notEqual(s.cwd, view)
    }
    assert.ok(execCalls.every((c) => c.cwd === 'C:\\proj'))
  })
})

describe('HELMX_EXECUTION_SCOPE：稳定锚点与受管覆盖锁定', () => {
  it('executionScopeHash 格式与隔离、buildManagedEnv 覆盖锁定、宿主大小写变体剥除及 runShell 实测', async () => {
    const a = executionScopeHash('/data', 7, 'local', '/work')
    assert.match(a, /^helmx-[0-9a-f]{24}$/)
    assert.equal(a, executionScopeHash('/data', 7, 'local', '/work'))
    for (const other of [
      executionScopeHash('/data', 8, 'local', '/work'),
      executionScopeHash('/data', 7, 'n1', '/work'),
      executionScopeHash('/data', 7, 'local', '/work-2'),
      executionScopeHash('/data-2', 7, 'local', '/work'),
    ]) assert.notEqual(a, other)
    assert.notEqual(executionScopeHash('/data', 7, 'local', '/a'), executionScopeHash('/data', 7, 'locala', ''))

    const dir = join(rootDir, 'scope-all')
    const deps = await makeDeps(dir)
    const managed = buildManagedEnv(deps, '/work', 9, 'local')
    assert.equal(managed['HELMX_EXECUTION_SCOPE'], executionScopeHash(deps.dataDir, 9, 'local', '/work'))
    assert.equal(managed['HELMX_CWD'], '/work')
    const composed = composeExecutionEnv('local', managed, { HELMX_EXECUTION_SCOPE: 'spoofed-scope', OTHER: 'kept' })
    assert.ok(composed['HELMX_EXECUTION_SCOPE']!.startsWith('helmx-'))
    assert.equal(composed['OTHER'], 'kept')

    const saved = [process.env['HELMX_EXECUTION_SCOPE'], process.env['helmx_execution_scope']]
    process.env['HELMX_EXECUTION_SCOPE'] = 'host-scope'
    process.env['helmx_execution_scope'] = 'host-scope-variant'
    try {
      const stripped = composeExecutionEnv('local', { HELMX_EXECUTION_SCOPE: 'managed-scope' })
      assert.equal(stripped['HELMX_EXECUTION_SCOPE'], 'managed-scope')
      assert.equal(stripped['helmx_execution_scope'], undefined)
    } finally {
      if (saved[0] === undefined) delete process.env['HELMX_EXECUTION_SCOPE']; else process.env['HELMX_EXECUTION_SCOPE'] = saved[0]
      if (saved[1] === undefined) delete process.env['helmx_execution_scope']; else process.env['helmx_execution_scope'] = saved[1]
    }

    mkdirSync(join(dir, 'sub'), { recursive: true })
    const readScope = async (conversationId: number, cwd?: string) => {
      const r = await runShell(deps, 'printf %s "$HELMX_EXECUTION_SCOPE"', { conversationId, ...(cwd ? { cwd } : {}) })
      assert.equal(r.ok, true, r.output)
      return r.output
    }
    const s1a = await readScope(1)
    assert.match(s1a, /^helmx-[0-9a-f]{24}$/)
    assert.equal(s1a, await readScope(1))
    assert.equal(s1a, executionScopeHash(deps.dataDir, 1, 'local', deps.defaultCwd))
    assert.notEqual(s1a, await readScope(2))
    const s1sub = await readScope(1, join(dir, 'sub'))
    assert.notEqual(s1a, s1sub)
    assert.match(s1sub, /^helmx-[0-9a-f]{24}$/)
  })
})
