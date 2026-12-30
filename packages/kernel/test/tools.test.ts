/**
 * Real-process and real-filesystem tests for kernel tools (`runShell`, `runGate`, `bash`, `read`,
 * `write`, `edit`, `read_artifact`, `register_artifact`, `acquireNodeFileEnv`, `restrictToCwd`).
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, it } from 'vitest'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import type { ExecutionEnv } from '@earendil-works/pi-durable/env'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import {
  ARTIFACT_READ_META_SCHEMA,
  ARTIFACT_REGISTER_META_SCHEMA,
  BASH_TOOL_META_SCHEMA,
  EDIT_TOOL_RESULT_SCHEMA,
  assertBoundedPresentationMeta,
  validateOrThrow,
  type EditToolResult,
} from '@helmx/protocol'
import { createEnvFabric, createLocalExecutionEnv } from '@helmx/envfabric'
import { SecretStash } from '../src/services/index.js'
import { ProcessTokenAuthority } from '../src/shared/process-token-authority.js'
import {
  buildToolEnv,
  createBashTool,
  createEditTool,
  createReadArtifactTool,
  createReadTool,
  createRegisterArtifactTool,
  createWriteTool,
  runGate,
  runShell,
} from '../src/runtime/tools.js'
import { buildManagedEnv } from '../src/runtime/tools/managed-env.js'
import type { ExecutionTargetPort } from '../src/runtime/execution-ports.js'
import { acquireNodeFileEnv } from '../src/runtime/tools/tool-target.js'
import type { HelmxToolDeps } from '../src/runtime/tool-deps.js'
import { withResource, fauxToolMsg, cleanupDir, makeTempDir } from './helpers.js'
import { makeMockToolApi, makeTestToolDeps } from './helpers/tool-fixture.js'
import { submitAndWait, openRuntime } from './helpers/runtime-fixture.js'

const textOf = (res: { output?: unknown }) => ((res.output as Array<{ text?: string }>)?.[0]?.text ?? '')

function bindTool<Input, Result>(tool: { execute(args: Input, api: never, context: typeof BACKGROUND_CONTEXT): Promise<Result> }, cwd: string) {
  return (args: Input, conversationId = 1) => tool.execute(args, makeMockToolApi(cwd, conversationId), BACKGROUND_CONTEXT)
}

async function makeRealDeps(dir: string, stash = new SecretStash(), overrides: Partial<HelmxToolDeps> = {}): Promise<HelmxToolDeps> {
  const deps: HelmxToolDeps = {
    ...await makeTestToolDeps(dir, { stash }),
    createStreamingRedactor: () => stash.createStreamingRedactor(),
    ...overrides,
  }
  deps.envFabric = createEnvFabric({
    envOptions: ({ cwd, conversationId, nodeId }) => buildManagedEnv(deps, cwd, conversationId, nodeId),
  }).execution
  return deps
}

let rootDir: string
beforeAll(async () => { rootDir = await makeTempDir('helmx-tools-test-') })
afterAll(async () => { await cleanupDir(rootDir) })

describe('runShell and runGate real process behavior', () => {
  it('exit codes, stdout/stderr ordering, timeout validation/killing, and abort process-group termination', async () => {
    const deps = await makeRealDeps(join(rootDir, 'rs-core'))
    for (const [run, success, failure, timeoutMs] of [
      [runShell, 'echo out; echo err >&2; echo tail', 'echo oops >&2; exit 3', 200],
      [runGate, 'echo gate-ok', 'echo gate-err >&2; exit 3', 400],
    ] as const) {
      const ok = await run(deps, success)
      assert.deepEqual([ok.ok, ok.exitCode, ok.timedOut], [true, 0, false])
      for (const marker of run === runShell ? ['out', 'err', 'tail'] : ['gate-ok']) assert.ok(ok.output.includes(marker))
      const failed = await run(deps, failure)
      assert.deepEqual([failed.ok, failed.exitCode, failed.timedOut], [false, 3, false])
      assert.ok(failed.output.includes(run === runShell ? 'oops' : 'gate-err'))
      for (const bad of [0, -5, 1.5, Number.POSITIVE_INFINITY, Number.NaN, 1_800_001]) {
        await assert.rejects(() => run(deps, 'true', { timeoutMs: bad }), /invalid_timeout/)
      }
      assert.equal((await run(deps, 'true', { timeoutMs: 1_800_000 })).ok, true)

      const start = Date.now()
      const expired = await run(deps, 'sleep 30', { timeoutMs })
      assert.deepEqual([expired.ok, expired.exitCode, expired.timedOut], [false, null, true])
      assert.ok(Date.now() - start < 10_000 && expired.output.includes(`timeout after ${timeoutMs}ms`))
    }

    // Pre-aborted signal never spawns; mid-run abort kills process group before sentinel write
    const preSentinel = join(rootDir, 'rs-core', 'pre.txt')
    const preAc = new AbortController(); preAc.abort()
    const preRes = await runShell(deps, `touch ${preSentinel}`, { signal: preAc.signal })
    assert.equal(preRes.ok, false); assert.ok(preRes.output.includes('aborted'))
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(existsSync(preSentinel), false)

    const runSentinel = join(rootDir, 'rs-core', 'sentinel.txt')
    const runAc = new AbortController()
    const started = Date.now()
    setTimeout(() => runAc.abort(), 120)
    const abortRes = await runShell(deps, `sleep 30 && touch ${runSentinel}`, { timeoutMs: 120_000, signal: runAc.signal })
    assert.equal(abortRes.ok, false); assert.ok(Date.now() - started < 10_000)
    await new Promise((r) => setTimeout(r, 150))
    assert.equal(existsSync(runSentinel), false)
  })

  it('redaction (single & split-chunk), UTF-8 multi-byte fidelity, output limits, streaming cap, and gate bounded tail', async () => {
    const stash = new SecretStash()
    const s1 = 'sk-super-secret-abcdef123456'
    const s2 = 'sk-cross-chunk-secret-ZZZZ9999'
    const s3 = 's3cr3t-t41l-b0undary-7f9e2c'
    for (const s of [s1, s2, s3]) stash.addRedaction(s)
    const deps = await makeRealDeps(join(rootDir, 'rs-redact'), stash)

    for (const [command, secret] of [
      [`echo "token=${s1}"`, s1], [`printf '%s' '${s2}' | dd bs=1 2>/dev/null`, s2],
    ] as const) {
      const result = await runShell(deps, command, { conversationId: 1 })
      assert.equal(result.ok, true)
      assert.ok(!result.output.includes(secret) && result.output.includes('[REDACTED]'))
    }

    const utf8 = await runShell(deps, `printf '%s' '你好世界Han characters fidelity test' | dd bs=1 2>/dev/null`)
    assert.equal(utf8.ok, true); assert.equal(utf8.output, '你好世界Han characters fidelity test'); assert.ok(!utf8.output.includes('\uFFFD'))

    const ovf = await runShell(deps, `head -c 200000 /dev/zero | tr '\\0' 'A'`, { maxOutputBytes: 100_000 })
    assert.equal(ovf.ok, false); assert.ok(ovf.output.includes('output_limit_exceeded') && !ovf.output.includes('AAAA'))

    // Streaming aggregate cap (262144B) still streams all chunks
    const chunks: Array<{ stream: 'stdout' | 'stderr'; text: string }> = []
    const stOvf = await runShell(deps, `head -c 600000 /dev/zero | tr '\\0' 'B'`, {
      maxOutputBytes: 64 * 1024 * 1024, onOutputChunk: (c) => chunks.push(c),
    })
    assert.equal(stOvf.ok, false)
    assert.ok(stOvf.output.includes('output_limit_exceeded') && stOvf.output.includes('262144') && !stOvf.output.includes('BBBB'))
    assert.equal(chunks.filter((c) => c.stream === 'stdout').reduce((n, c) => n + Buffer.byteLength(c.text, 'utf8'), 0), 600_000)
    const stSmall = await runShell(deps, `printf 'small-stream'`, { maxOutputBytes: 64 * 1024 * 1024, onOutputChunk: () => undefined })
    assert.equal(stSmall.ok, true); assert.equal(stSmall.output, 'small-stream')

    // runGate bounded tail (>1.5 MiB) never fails with output_limit_exceeded & redacts split-chunk secrets before cut
    const gPass = await runGate(deps, `head -c 1500000 /dev/zero | tr '\\0' 'A'; echo; echo gate-pass-marker`)
    assert.equal(gPass.ok, true); assert.equal(gPass.exitCode, 0); assert.equal(gPass.timedOut, false)
    assert.ok(gPass.output.includes('gate-pass-marker') && !gPass.output.includes('output_limit_exceeded') && gPass.output.length < 70_000)
    const m = /\[Output truncated \(bytes\): showing trailing \d+ lines \/ (\d+) bytes of \d+ lines \/ (\d+) total bytes\]/.exec(gPass.output)
    assert.ok(m && Number(m[1]) <= 64 * 1024 && Number(m[2]) > 1024 * 1024)

    const gFail = await runGate(deps, `head -c 1500000 /dev/zero | tr '\\0' 'B'; echo; echo gate-fail-marker >&2; exit 3`)
    assert.equal(gFail.ok, false); assert.equal(gFail.exitCode, 3); assert.ok(gFail.output.includes('gate-fail-marker') && !gFail.output.includes('output_limit_exceeded') && gFail.output.length < 70_000)

    // Keep 8,000 secrets across the tail boundary, with unaligned blocks and a byte-wise final secret.
    const gSec = await runGate(deps, `head -c 1000 /dev/zero | tr '\\0' 'A'; python3 -c "print('${s3}' * 7999, end='')" | dd bs=4093 2>/dev/null; printf '%s' '${s3}' | dd bs=1 2>/dev/null; echo; echo gate-end-marker`)
    assert.equal(gSec.ok, true); assert.ok(gSec.output.includes('\n\n[Output truncated (bytes):'))
    const body = gSec.output.slice(0, gSec.output.indexOf('\n\n[Output truncated'))
    assert.equal(body.replaceAll('[REDACTED]', '').replace(/[A-Z[\]]+/g, '').trim(), 'gate-end-marker')
    assert.ok(body.includes('[REDACTED]'))
  })

  it('buildToolEnv & managed/scoped HELMX_TOKEN injection, redaction, and disposal', async () => {
    const base: HelmxToolDeps = {
      assertNodeAccess() {},
      envFabric: createEnvFabric({}).execution, dataDir: '/d', defaultCwd: '/base',
      hubUrl: 'http://127.0.0.1:3202', redact: (t) => t, artifacts: null as never,
    }
    const env = buildToolEnv(base, '/work', 7)
    assert.equal(env.HELMX_ENV, '1'); assert.equal(env.HELMX_HUB_URL, 'http://127.0.0.1:3202')
    assert.equal(env.HELMX_CONVERSATION_ID, '7'); assert.equal(env.HELMX_CWD, '/work')
    assert.equal(env.HELMX_DATA_DIR, '/d'); assert.equal(env.HELMX_TOKEN, undefined)
    assert.equal(buildToolEnv({ ...base, processToken: () => 'managed-tok-1' }, '/work', 8).HELMX_TOKEN, 'managed-tok-1')

    const authority = new ProcessTokenAuthority(join(rootDir, 'rs-tok-auth'))
    const managed = authority.createProcessToken()
    const stash = new SecretStash()
    const release = stash.addRedaction(managed.token)
    try {
      const depsTok = await makeRealDeps(join(rootDir, 'rs-tok'), stash, { processToken: () => managed.token })
      const echo = await runShell(depsTok, 'printf %s "$HELMX_TOKEN" | dd bs=1 2>/dev/null', { conversationId: 1 })
      assert.equal(echo.ok, true); assert.ok(!echo.output.includes(managed.token) && echo.output.includes('[REDACTED]'))

      const hostEnv = process.env.HELMX_TOKEN
      const both = await runShell(depsTok, `printf '%s %s' "${hostEnv ?? 'inherited'}" "$HELMX_TOKEN" | dd bs=1 2>/dev/null`, { conversationId: 1 })
      assert.equal(both.ok, true); assert.ok(!both.output.includes(managed.token) && (!hostEnv || !both.output.includes(hostEnv)))

      const absent = await runShell(await makeRealDeps(join(rootDir, 'rs-plain')), 'echo "${HELMX_TOKEN:-UNSET}"', { conversationId: 1 })
      assert.equal(absent.ok, true); assert.ok(absent.output.includes('UNSET'))

      const depsScoped = await makeRealDeps(join(rootDir, 'rs-tok'), stash, {
        processToken: (scope) => (scope ? managed.tokenForScope(scope) : managed.token),
      })
      const localTok = buildToolEnv(depsScoped, '/work', 9).HELMX_TOKEN!
      const remoteTok = buildManagedEnv(depsScoped, '/work', 9, 'remote-9').HELMX_TOKEN!
      assert.match(localTok, /^hxp~local~9~[0-9a-f]{64}~[0-9a-f]{64}$/)
      assert.match(remoteTok, /^hxp~remote-9~9~[0-9a-f]{64}~[0-9a-f]{64}$/)
      assert.deepEqual(authority.verify(localTok), { kind: 'process', scope: { nodeId: 'local', conversationId: 9 } })
      assert.deepEqual(authority.verify(remoteTok), { kind: 'process', scope: { nodeId: 'remote-9', conversationId: 9 } })

      const echoScoped = await runShell(depsScoped, 'printf %s "$HELMX_TOKEN" | dd bs=1 2>/dev/null', { conversationId: 1 })
      assert.equal(echoScoped.ok, true); assert.ok(!echoScoped.output.includes(managed.token) && echoScoped.output.includes('[REDACTED]'))

      managed.dispose()
      assert.deepEqual(authority.verify(remoteTok), { kind: 'invalid' })
      assert.deepEqual(authority.verify(managed.token), { kind: 'not_process' })
    } finally {
      release()
    }
  })

  it('runShell overflow preserves ok:false + output_limit_exceeded alongside timedOut, exitCode, and errorCode', async () => {
    const baseDeps = await makeRealDeps(join(rootDir, 'rs-ovf-fid'))
    const runWith = (execResult: unknown) => {
      const env = {
        id: 'remote:ovf-node', cwd: '/w',
        async exec(_cmd: string, opts: { onOutput?: (t: string, c: unknown, info: { stream: 'stdout' | 'stderr' }) => void }) {
          opts.onOutput?.('A'.repeat(200), BACKGROUND_CONTEXT, { stream: 'stdout' })
          return execResult
        },
        async cleanup() {},
      } as unknown as ExecutionEnv
      return runShell({ ...baseDeps, nodeIdOf: () => 'ovf-node', envFabric: { isOnline: () => true, envForTarget: () => env } as never }, 'yes', { nodeId: 'ovf-node', cwd: '/w', maxOutputBytes: 64 })
    }
    const rTo = await runWith({ ok: false, error: { code: 'timeout', message: 'Command timed out' } })
    assert.equal(rTo.ok, false); assert.equal(rTo.timedOut, true); assert.equal(rTo.errorCode, 'timeout'); assert.ok(rTo.output.includes('output_limit_exceeded'))
    const rEx = await runWith({ ok: true, value: { exitCode: 7 } })
    assert.equal(rEx.ok, false); assert.equal(rEx.exitCode, 7); assert.equal(rEx.timedOut, false); assert.ok(rEx.output.includes('output_limit_exceeded'))
  })
})

describe('read tool, restrictToCwd guardrail, and anti-rewrite behavior', () => {
  it('reads inside/outside/symlink paths, paginates large BOM files, reads PNGs, rejects dirs/offline nodes, and redacts errors', async () => {
    const dir = join(rootDir, 'rd-all')
    const inner = join(dir, 'inner')
    const far = join(rootDir, 'rd-far')
    mkdirSync(inner, { recursive: true }); mkdirSync(far, { recursive: true })
    writeFileSync(join(inner, 'note.md'), '# title\nbody text')
    writeFileSync(join(dir, 'secret.txt'), 'outside')
    writeFileSync(join(far, 'hostname'), 'far-outside')
    symlinkSync(join(far, 'hostname'), join(inner, 'link.txt'))

    const stash = new SecretStash(); const errSec = 'sk-read-error-secret-777'; stash.addRedaction(errSec)
    const deps = await makeRealDeps(inner, stash)
    const tool = createReadTool(deps)

    const read = bindTool(tool, inner)
    const rNote = await read({ path: 'note.md' })
    assert.equal(!!rNote.isError, false)
    assert.ok((rNote.structuredOutput as { content: string }).content.includes('# title'))
    const d = rNote.details as Record<string, unknown>
    assert.equal(typeof d.path, 'string'); assert.equal(d.nodeId, 'local'); assert.equal('content' in d, false)

    for (const p of ['../secret.txt', join(dir, 'secret.txt'), join(far, 'hostname'), 'link.txt']) {
      const r = await read({ path: p })
      assert.equal(!!r.isError, false, `unrestricted path ${p} must succeed`)
    }
    assert.ok(((await read({ path: '../secret.txt' })).structuredOutput as { content: string }).content.includes('outside'))
    assert.ok(((await read({ path: 'link.txt' })).structuredOutput as { content: string }).content.includes('far-outside'))

    // Directory reject, large BOM pagination, PNG multimodal, error redaction
    const dirRes = await read({ path: '.' })
    assert.equal(dirRes.isError, true); assert.ok(textOf(dirRes).includes('is directory'))

    const lines = Array.from({ length: 2400 }, (_, i) => `L${i + 1}:${'a'.repeat(60)}`)
    writeFileSync(join(inner, 'big.txt'), `\uFEFF${lines.join('\n')}\n`, 'utf8')
    const p1 = await read({ path: 'big.txt' })
    const p1Out = p1.structuredOutput as { content: string; truncation?: { truncated: boolean } }
    assert.equal(p1Out.content.startsWith('\uFEFF'), false); assert.ok(p1Out.content.startsWith('L1:'))
    assert.equal(p1Out.truncation?.truncated, true); assert.ok(p1.diagnostics?.some((x) => x.message.includes('Use offset=')))
    const pTail = await read({ path: 'big.txt', offset: 2350, limit: 100 })
    assert.ok((pTail.structuredOutput as { content: string }).content.includes('L2400:'))

    writeFileSync(join(inner, 'pixel.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'))
    const imgRes = await read({ path: 'pixel.png' })
    const imgBlock = (imgRes.output as Array<{ type: string; mimeType?: string; data?: string }>)[0]!
    assert.equal(imgBlock.type, 'image'); assert.equal(imgBlock.mimeType, 'image/png'); assert.ok(imgBlock.data!.length > 0)
    assert.equal((imgRes.details as { mimeType?: string }).mimeType, 'image/png')

    const missErr = await read({ path: `no-${errSec}.txt` })
    assert.equal(missErr.isError, true); assert.equal(JSON.stringify(missErr).includes(errSec), false)

    // Remote offline node rejects with node_offline, never falls back to local disk
    const offlineTool = createReadTool({
      ...deps, nodeIdOf: () => 'remote-offline',
      envFabric: { isOnline: () => false, nodePlatformOf: () => 'linux', envFor: () => { throw new Error('boom') }, envForTarget: () => { throw new Error('boom') } } as never,
    })
    const offRes = await offlineTool.execute({ path: 'note.md' }, makeMockToolApi(inner, 1), BACKGROUND_CONTEXT)
    assert.equal(offRes.isError, true); assert.ok(textOf(offRes).includes('node_offline') && !textOf(offRes).includes('# title'))
  })

  it('Profile.restrictToCwd confines read/write/edit/register_artifact and blocks global path rewrite', async () => {
    const base = join(rootDir, 'rc-all')
    const inner = join(base, 'ws', "owner's café 10 AM.proj")
    const poison = join(base, 'ws', 'owner\u2019s cafe\u0301 10\u202FAM.proj')
    const outer = join(base, 'outer')
    for (const d of [inner, poison, outer]) mkdirSync(d, { recursive: true })
    writeFileSync(join(outer, 'outside.txt'), 'outside')
    writeFileSync(join(poison, 'secret.txt'), 'POISONED_GLOBAL_REWRITE')
    writeFileSync(join(inner, 'note.md'), 'inside')
    writeFileSync(join(inner, 'space\u00A0file.txt'), 'RAW_LITERAL_NBSP')
    writeFileSync(join(inner, 'space file.txt'), 'FALLBACK_ASCII_SPACE')
    writeFileSync(join(inner, 'cafe\u0301-note.txt'), 'RELATIVE_NFD_OK')

    const baseDeps = await makeRealDeps(inner)
    const restricted = { ...baseDeps, restrictToCwdOf: async () => true }
    const read = bindTool(createReadTool(restricted), inner)
    const write = bindTool(createWriteTool(restricted), inner)
    const edit = bindTool(createEditTool(restricted), inner)
    const register = bindTool(createRegisterArtifactTool(restricted), inner)
    const escapePath = join(base, 'escape-new.txt')
    for (const attempt of [
      () => read({ path: '../../outer/outside.txt' }),
      () => read({ path: '@../../outer/outside.txt' }),
      () => read({ path: join(outer, 'outside.txt') }),
      () => write({ path: '../../escape-new.txt', content: 'x' }),
      () => edit({ path: escapePath, oldText: 'a', newText: 'b' }),
      () => register({ path: '../../outer/outside.txt' }),
    ]) {
      const denied = await attempt()
      assert.equal(denied.isError, true)
      assert.match(textOf(denied), /path_outside_workspace/)
      assert.equal(existsSync(escapePath), false)
    }

    // Anti-rewrite: must not rewrite cwd to sibling NFC/curly-quote dir; raw literal wins; relative NFD works
    const miss = await read({ path: 'secret.txt' })
    assert.equal(miss.isError, true)
    assert.equal(JSON.stringify(miss).includes('POISONED_GLOBAL_REWRITE'), false)
    for (const [path, expected] of [['note.md', 'inside'], ['space\u00A0file.txt', 'RAW_LITERAL_NBSP'], ['café-note.txt', 'RELATIVE_NFD_OK']] as const) {
      const result = await read({ path })
      assert.equal(!!result.isError, false)
      assert.ok((result.structuredOutput as { content: string }).content.includes(expected))
    }
    assert.equal(!!(await write({ path: 'file.txt', content: 'v1' })).isError, false)
    assert.equal(!!(await edit({ path: 'file.txt', oldText: 'v1', newText: 'v2' })).isError, false)
    assert.equal(readFileSync(join(inner, 'file.txt'), 'utf8'), 'v2')
    assert.equal(!!(await register({ path: 'note.md' })).isError, false)
    const unrestricted = bindTool(createReadTool({ ...baseDeps, restrictToCwdOf: async () => false }), inner)
    assert.equal(!!(await unrestricted({ path: '../../outer/outside.txt' })).isError, false)
  })
})

describe('read_artifact & register_artifact real ArtifactService behavior', () => {
  it('paginates UTF-8 safely (including limit=1 mid-char), enforces auth/storage errors, and validates metadata/search', async () => {
    const dir = join(rootDir, 'ra-all')
    const deps = await makeRealDeps(dir)
    const readTool = createReadArtifactTool(deps, (c, o) => c === o)
    const read = bindTool(readTool, dir)
    const register = bindTool(createRegisterArtifactTool(deps), dir)
    async function page(id: string, offset: number, limit: number) {
      const result = await read({ id, offset, limit })
      assert.equal(!!result.isError, false, textOf(result))
      const data = result.structuredOutput as { chunk: string; nextOffset?: number }
      assert.ok(!data.chunk.includes('\uFFFD'))
      if (data.nextOffset === undefined) assert.equal('nextOffset' in data, false)
      else assert.ok(data.nextOffset > offset)
      return data
    }
    async function collect(id: string, offset: number, limit: number, maxPages: number, partial = false) {
      let text = ''
      for (let i = 0; i < maxPages; i++) {
        const { chunk, nextOffset } = await page(id, offset, limit)
        text += chunk
        if (nextOffset === undefined && !partial) return text
        assert.ok(nextOffset !== undefined, 'early end of partial range')
        offset = nextOffset
      }
      assert.ok(partial, 'pagination did not terminate')
      return text
    }

    const fullText = 'Chinese'.repeat(8000)
    const { artifact } = await deps.artifacts.spill(1, 'call-1', fullText)
    assert.ok(artifact)
    assert.equal(await collect(artifact.id, 0, 4096, 100), fullText)

    // Multibyte UTF-8 at arbitrary offsets & limit=1 (head mid-char + tail mid-char)
    const jpText = '漢字テスト'.repeat(3000)
    const size = Buffer.byteLength(jpText)
    const { artifact: jpArt } = await deps.artifacts.spill(1, 'call-2', jpText)
    assert.ok(jpArt)
    for (let offset = 0; offset < size; offset += 997) await page(jpArt.id, offset, 1)
    assert.equal(await collect(jpArt.id, 1, 1, 15, true), jpText.slice(1, 16))
    assert.equal(await collect(jpArt.id, size - 17, 1, 20), jpText.slice(-5))

    // 3. Cross-conversation authorization, missing/OOB, and honest storage error propagation
    const { artifact: conv2Art } = await deps.artifacts.spill(2, 'call-3', 'owner-2-'.repeat(5000))
    assert.equal((await read({ id: conv2Art!.id })).isError, true)
    assert.equal(!!(await read({ id: conv2Art!.id }, 2)).isError, false)
    for (const [input, code] of [
      [{ id: 'no-such-id' }, 'artifact_not_found'],
      [{ id: artifact.id, offset: 999_999 }, 'offset_out_of_range'],
    ] as const) {
      const res = await read(input)
      assert.equal(res.isError, true)
      assert.ok(textOf(res).includes(code))
      assert.equal(res.details, undefined)
    }

    const brokenTool = createReadArtifactTool({ ...deps, artifacts: { ...deps.artifacts, get: async () => { throw new Error('sqlite: disk I/O error') } } }, () => true)
    const brokenRes = await brokenTool.execute({ id: 'any' }, makeMockToolApi(dir, 1), BACKGROUND_CONTEXT)
    assert.equal(brokenRes.isError, true)
    assert.ok(textOf(brokenRes).includes('artifact_read_failed') && textOf(brokenRes).includes('disk I/O error') && !textOf(brokenRes).includes('artifact_not_found'))

    // 4. register_artifact & read_artifact schema-valid details across normal/empty/UTF-8/error boundaries
    writeFileSync(join(dir, 'sample.txt'), 'hello-world')
    writeFileSync(join(dir, 'empty.txt'), '')
    mkdirSync(join(dir, 'subdir'), { recursive: true })
    const regOk = await register({ path: 'sample.txt' })
    const regDet = assertBoundedPresentationMeta(regOk.details, { schema: ARTIFACT_REGISTER_META_SCHEMA })
    assert.deepEqual(regDet, regOk.structuredOutput); assert.notEqual(regOk.details, regOk.structuredOutput)
    assert.equal(regDet.size, 11); assert.equal(regDet.nodeId, 'local')

    const regEmpty = await register({ path: 'empty.txt' })
    const emptyArtId = String(assertBoundedPresentationMeta(regEmpty.details, { schema: ARTIFACT_REGISTER_META_SCHEMA }).artifactId)
    for (const bad of ['subdir', 'missing.txt']) {
      const r = await register({ path: bad })
      assert.equal(r.isError, true); assert.equal(r.details, undefined)
    }

    const rEmpty = await read({ id: emptyArtId, offset: 0 })
    assert.deepEqual(assertBoundedPresentationMeta(rEmpty.details, { schema: ARTIFACT_READ_META_SCHEMA }), { id: emptyArtId, offset: 0, bytes: 0 })

    for (const [name, text, offset, chunk, bytes] of [
      ['utf8.txt', '中文a', 1, '文a', 4], ['utf8-tail.txt', '中文', 4, '', 0],
    ] as const) {
      const { id } = await deps.artifacts.writeUploaded!(1, { name, bytes: Buffer.from(text), mimeType: 'text/plain' })
      const result = await read({ id, offset, limit: 4096 })
      assert.equal((result.structuredOutput as { chunk: string }).chunk, chunk)
      assert.deepEqual(assertBoundedPresentationMeta(result.details, { schema: ARTIFACT_READ_META_SCHEMA }), { id, offset, bytes })
    }

    // 5. 16 KiB default pages, 32 KiB limit, outputLimits, binary rejection, literal query search + byteOffset jump
    assert.ok((readTool.outputLimits?.maxBytes ?? 0) >= 40 * 1024 && (readTool.outputLimits?.maxLines ?? 0) >= 10_000)
    const bigLines = Array.from({ length: 1000 }, (_, i) => `line-${String(i + 1).padStart(4, '0')}: ${'x'.repeat(30)}`).join('\n')
    const { artifact: a16 } = await deps.artifacts.spill(1, 'call-16k', bigLines)
    const p16 = (await read({ id: a16!.id })).structuredOutput as Record<string, unknown>
    assert.equal(p16.conversationId, 1); assert.equal(p16.mimeType, 'text/plain'); assert.equal(p16.nextOffset, 16 * 1024)
    assert.equal(Buffer.byteLength(p16.chunk as string, 'utf8'), 16 * 1024)
    assert.equal(((await read({ id: a16!.id, limit: 32 * 1024 })).structuredOutput as { nextOffset?: number }).nextOffset, 32 * 1024)

    for (const [name, bytes, mimeType] of [
      ['shot.png', [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00], 'image/png'],
      ['blob.bin', [0x01, 0x02, 0x00, 0xff, 0xfe], 'application/octet-stream'],
    ] as const) {
      const bin = await deps.artifacts.writeUploaded!(1, { name, bytes: Buffer.from(bytes), mimeType })
      const br = await read({ id: bin.id })
      assert.equal(br.isError, true); assert.ok(textOf(br).includes('artifact_not_text'))
      if (mimeType === 'image/png') assert.ok(textOf(br).includes(`helmx artifacts get ${bin.id}`))
    }

    const logArt = await deps.artifacts.writeUploaded!(1, {
      name: 'run.log', mimeType: 'text/plain',
      bytes: Buffer.from(['alpha-one', 'ctx-before', 'NEEDLE_TARGET (a+)+$ 中文', 'ctx-after-1', 'ctx-after-2', 'middle', 'second needle_target', 'third needle_target'].join('\n'), 'utf8'),
    })
    assert.ok(textOf(await read({ id: logArt.id, offset: 0, query: 'NEEDLE' })).includes('invalid_arguments'))
    assert.equal((await read({ id: logArt.id, query: '' })).isError, true)

    const lit = await read({ id: logArt.id, query: '(a+)+$', contextLines: 1 })
    assert.deepEqual(assertBoundedPresentationMeta(lit.details, { schema: ARTIFACT_READ_META_SCHEMA }), { id: logArt.id, query: '(a+)+$', matchCount: 1 })
    const litOut = lit.structuredOutput as { matchCount: number; truncatedMatches: boolean; matches: Array<{ line: number; byteOffset: number; excerpt: string }> }
    assert.equal(litOut.matchCount, 1); assert.equal(litOut.truncatedMatches, false); assert.equal(litOut.matches[0]!.line, 3)
    assert.ok(litOut.matches[0]!.excerpt.includes('2: ctx-before') && litOut.matches[0]!.excerpt.includes('3: NEEDLE_TARGET (a+)+$ 中文') && litOut.matches[0]!.excerpt.includes('4: ctx-after-1'))
    const jumped = await read({ id: logArt.id, offset: litOut.matches[0]!.byteOffset, limit: 64 })
    assert.ok((jumped.structuredOutput as { chunk: string }).chunk.startsWith('NEEDLE_TARGET (a+)+$ 中文'))

    const exact = (await read({ id: logArt.id, query: 'needle_target', ignoreCase: true, maxMatches: 3, contextLines: 0 })).structuredOutput as { matchCount: number; truncatedMatches: boolean }
    assert.equal(exact.matchCount, 3); assert.equal(exact.truncatedMatches, false)
    const over = await read({ id: logArt.id, query: 'needle_target', ignoreCase: true, maxMatches: 2, contextLines: 0 })
    assert.deepEqual(assertBoundedPresentationMeta(over.details, { schema: ARTIFACT_READ_META_SCHEMA }), { id: logArt.id, query: 'needle_target', matchCount: 2, truncatedMatches: true })

    // Overlapping windows and byte offsets across a 256 KiB boundary, CRLF and a final unterminated line.
    const prefix = 'a'.repeat(256 * 1024 - 2)
    const split = await deps.artifacts.writeUploaded!(1, {
      name: 'split.txt', mimeType: 'text/plain', bytes: Buffer.from(`${prefix}中\r\nhit one\nhit two\nhit three`),
    })
    const search = await read({ id: split.id, query: 'hit', maxMatches: 2, contextLines: 1 })
    const match = search.structuredOutput as { matches: unknown[]; truncatedMatches: boolean }
    const start = prefix.length + 5
    assert.equal(match.truncatedMatches, true)
    assert.deepEqual(match.matches, [
      { line: 2, byteOffset: start, excerpt: `1: ${'a'.repeat(800)}...\n2: hit one\n3: hit two` },
      { line: 3, byteOffset: start + 8, excerpt: '2: hit one\n3: hit two\n4: hit three' },
    ])

    // 6. register_artifact redacts secret paths, names, and error diagnostics
    const sec = 'sk-reg-path-secret-42'
    const secStash = new SecretStash(); secStash.addRedaction(sec)
    const secDir = join(rootDir, 'reg-sec')
    mkdirSync(join(secDir, `dir-${sec}`), { recursive: true })
    writeFileSync(join(secDir, `dir-${sec}`, `report-${sec}.yaml`), `token: ${sec}\n`)
    const secReg = createRegisterArtifactTool(await makeRealDeps(secDir, secStash))
    const okSec = await secReg.execute({ path: `dir-${sec}/report-${sec}.yaml` }, makeMockToolApi(secDir), BACKGROUND_CONTEXT)
    assert.equal(!!okSec.isError, false); assert.equal(JSON.stringify(okSec).includes(sec), false)
    assert.equal((okSec.structuredOutput as { mimeType: string; name: string }).mimeType, 'text/yaml')
    assert.equal((okSec.structuredOutput as { name: string }).name, 'report-[REDACTED].yaml')
    const errSec = await secReg.execute({ path: `dir-${sec}/missing-${sec}.txt` }, makeMockToolApi(secDir), BACKGROUND_CONTEXT)
    assert.equal(errSec.isError, true); assert.equal(JSON.stringify(errSec).includes(sec), false)
  })
})

describe('bash tool, abort spill protection, and SDK real harness round-trips', () => {
  it('bash tool execution, error/timeout details, large-output spill + cleanup, and live-stream secret redaction', async () => {
    const dir = join(rootDir, 'bt-all')
    const stash = new SecretStash(); const secret = 'sk-bash-live-stream-secret-998877'; stash.addRedaction(secret)
    const deps = await makeRealDeps(dir, stash)
    const tool = createBashTool(deps)
    for (const pat of [/default 120s, max 1800s/, /foreground/i, /timeoutMs/, /sleep\/tail/i]) assert.match(tool.description, pat)

    const bash = bindTool(tool, dir)
    for (const [command, timeoutMs, exitCode, expected] of [
      ['echo hello-tools', undefined, 0, 'hello-tools'],
      ['true', 1_800_000, 0, ''],
      ['exit 7', undefined, 7, ''],
      ['echo oops >&2; exit 7', undefined, 7, 'oops'],
      ['echo before-timeout; sleep 30', 400, null, 'before-timeout'],
    ] as const) {
      const result = await bash(timeoutMs ? { command, timeoutMs } : { command })
      const facts = { ok: exitCode === 0, exitCode, timedOut: exitCode === null, nodeId: 'local', cwd: dir }
      assert.equal(!!result.isError, !facts.ok)
      assert.deepEqual(assertBoundedPresentationMeta(result.details, { schema: BASH_TOOL_META_SCHEMA }), facts)
      assert.equal('output' in (result.details as object), false)
      const { output } = result.structuredOutput as { output: string }
      assert.deepEqual(result.structuredOutput, { ...facts, output })
      if (!expected) assert.equal(output, '')
      else assert.ok(output.includes(expected))
      assert.equal(textOf(result), command === 'exit 7' ? '[exit code 7 (no output)]' : output)
      if (expected) assert.ok(!textOf(result).includes('(no output)'))
      if (facts.timedOut) assert.match(textOf(result), /timeout after 400ms/)
    }
    for (const timeoutMs of [-1, 1_800_001]) {
      const r = await bash({ command: 'true', timeoutMs })
      assert.equal(r.isError, true)
      assert.match(textOf(r), /invalid_timeout/)
    }

    // >1.2 MiB output retains tail + spills artifact + deletes temp spillPath
    const realEnv = createLocalExecutionEnv({ cwd: dir })
    const removed: string[] = []; let spillPath: string | undefined; const live: string[] = []
    const spyEnv: ExecutionEnv = Object.assign(Object.create(Object.getPrototypeOf(realEnv)), realEnv, {
      async exec(cmd: string | readonly string[], opts: Parameters<ExecutionEnv['exec']>[1], ctx: Parameters<ExecutionEnv['exec']>[2]) {
        const res = await realEnv.exec(cmd, opts, ctx)
        spillPath = res.ok ? res.value.spillPath : res.error.spillPath
        return res
      },
      async remove(p: string, opts: Parameters<ExecutionEnv['remove']>[1], ctx: Parameters<ExecutionEnv['remove']>[2]) {
        removed.push(p); return realEnv.remove(p, opts, ctx)
      },
    })
    try {
      const bigRes = await tool.execute(
        { command: `python3 -c "for i in range(1, 30001): print(f'line-{i:05d}-' + 'X'*32)"` },
        { ...(makeMockToolApi(dir, 1) as Record<string, unknown>), env: spyEnv, output: (c: string) => live.push(c) } as never,
        BACKGROUND_CONTEXT,
      )
      assert.equal(bigRes.isError, false)
      const txt = textOf(bigRes)
      assert.ok(!txt.includes('output_limit_exceeded') && txt.includes('line-30000-') && !txt.includes('line-00001-') && /\[Output truncated \((lines|bytes)\):/.test(txt))
      const artId = /\[Artifact\] id=([^\s]+)/.exec(txt)?.[1]
      assert.ok(artId && live.join('').includes('line-30000-'))
      assert.deepEqual(assertBoundedPresentationMeta(bigRes.details, { schema: BASH_TOOL_META_SCHEMA }), { ok: true, exitCode: 0, timedOut: false, nodeId: 'local', cwd: dir })
      const p1 = await createReadArtifactTool(deps, (c, o) => c === o).execute({ id: artId!, offset: 0, limit: 4096 }, makeMockToolApi(dir, 1), BACKGROUND_CONTEXT)
      assert.ok((p1.structuredOutput as { chunk: string }).chunk.includes('line-00001-'))
      assert.ok(spillPath && removed.includes(spillPath) && !existsSync(spillPath))
    } finally {
      await realEnv.cleanup(BACKGROUND_CONTEXT)
    }

    // Live-stream + artifact redaction of split-chunk secret
    const secChunks: string[] = []
    const secRes = await tool.execute(
      { command: `{ printf 'head=%s-tail\\n' '${secret}' | dd bs=1 2>/dev/null; python3 -c "print('P'*60000)"; printf 'end=%s!\\n' '${secret}' | dd bs=1 2>/dev/null; }` },
      { ...(makeMockToolApi(dir, 1) as Record<string, unknown>), output: (c: string) => secChunks.push(c) } as never,
      BACKGROUND_CONTEXT,
    )
    const liveAll = secChunks.join('')
    assert.equal(secRes.isError, false)
    assert.ok(!liveAll.includes(secret) && liveAll.includes('head=[REDACTED]-tail') && liveAll.includes('end=[REDACTED]!'))
    const secArtId = /\[Artifact\] id=([^\s]+)/.exec(textOf(secRes))?.[1]
    assert.ok(secArtId && !textOf(secRes).includes(secret))
    const artBody = await deps.artifacts.readContent(secArtId!)
    assert.ok(!artBody.includes(secret) && artBody.includes('head=[REDACTED]-tail') && artBody.includes('end=[REDACTED]!'))

    // Abort spill protection & replay: 'safe' markers
    let spillCalled = 0
    const spyDeps: HelmxToolDeps = { ...deps, artifacts: { ...deps.artifacts, spill: async (...a) => { spillCalled++; return deps.artifacts.spill(...a) } } }
    const bashSpy = createBashTool(spyDeps)
    const ac1 = new AbortController(); const timer = setTimeout(() => ac1.abort(new Error('kernel closing')), 150)
    try {
      await assert.rejects(() => (bashSpy.execute as any)({ command: 'sleep 30' }, makeMockToolApi(dir), { abortSignal: ac1.signal }), (e: unknown) => e instanceof Error && e.message === 'kernel closing')
    } finally { clearTimeout(timer) }
    assert.equal(spillCalled, 0)

    writeFileSync(join(dir, 'abort-read.txt'), 'hello\n')
    const readSpy = createReadTool(spyDeps)
    assert.equal(readSpy.replay, 'safe'); assert.equal(createReadArtifactTool(spyDeps, () => true).replay, 'safe')
    const ac2 = new AbortController(); const reason = new Error('close during read')
    await assert.rejects(
      () => (readSpy.execute as any)({ path: 'abort-read.txt' }, { ...(makeMockToolApi(dir) as Record<string, unknown>), agent: async () => { ac2.abort(reason); return { cwd: dir } } }, { abortSignal: ac2.signal }),
      (e: unknown) => e === reason,
    )
    assert.equal(spillCalled, 0)
  })

  it('SDK harness: bash spill, edit details, artifact details across restart, abort kill, and failing tail retention', async () => {
    const dir = join(rootDir, 'sdk-all')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'code.ts'), 'alpha\nbeta\n')
    const secret = 'TOP_SECRET_ART_TOKEN'
    const fileName = `report-${secret}.txt`
    writeFileSync(join(dir, fileName), `BODY_CHUNK_SENTINEL_${secret}\n`.repeat(220))

    const k = await openRuntime(dir)
    const disposeSec = k.stash.addRedaction(secret)
    let artifactId = ''; let artifactSize = 0
    try {
      // 1. bash spill + edit diff details on conv 1
      k.__faux.setResponses([
        fauxAssistantMessage([fauxToolCall('bash', { command: `python3 -c "print('B'*60000)"` }), fauxToolCall('edit', { path: 'code.ts', oldText: 'beta', newText: 'BETA' })], { stopReason: 'toolUse' }),
        fauxAssistantMessage('complete'),
      ])
      await submitAndWait(k.conversations, 1, 'bash and edit')
      assert.equal(await k.conversations.getLastAssistantText(1), 'complete')
      assert.equal(readFileSync(join(dir, 'code.ts'), 'utf8'), 'alpha\nBETA\n')
      const spill = (await k.services.artifacts.list(1)).find((a) => a.name.startsWith('tool-spill-'))
      assert.ok(spill && spill.kind === 'spill')
      assert.ok((await k.services.artifacts.readContent(spill.id)).includes('BBBBB'))
      const d1 = await k.conversations.getConversationDetail(1)
      const editMsg = d1.entries.filter((e) => e.kind === 'pi.tool-result').flatMap((e) => (e.model ?? []) as Array<Record<string, unknown>>).find((m) => m.toolName === 'edit')
      assert.ok(editMsg && !('structuredOutput' in editMsg))
      validateOrThrow(EDIT_TOOL_RESULT_SCHEMA, editMsg.details, 'edit details')
      assert.equal((editMsg.details as EditToolResult).diff.addedLines, 1)

      // 2. register_artifact + read_artifact details persisted across restart
      const artConv = await k.conversations.createConversation({ title: 'art-meta' })
      k.__faux.setResponses([fauxToolMsg('register_artifact', { path: fileName }, { id: 'tc-art-reg' }), fauxAssistantMessage('reg')])
      await k.conversations.submitInput(artConv.id, 'reg'); await k.conversations.waitForIdle(artConv.id)
      const arts = await k.services.artifacts.list(artConv.id)
      artifactId = arts[0]!.id; artifactSize = arts[0]!.size; assert.ok(artifactSize > 4096)

      k.__faux.setResponses([
        fauxAssistantMessage([
          fauxToolCall('read_artifact', { id: artifactId, offset: 0, limit: 4096 }, { id: 'tc-art-read-p1' }),
          fauxToolCall('read_artifact', { id: artifactId, offset: 4096, limit: 4096 }, { id: 'tc-art-read-last' }),
          fauxToolCall('read_artifact', { id: artifactId, offset: artifactSize }, { id: 'tc-art-read-eof' }),
          fauxToolCall('read_artifact', { id: 'no-such-artifact-id' }, { id: 'tc-art-read-err' }),
        ], { stopReason: 'toolUse' }),
        fauxAssistantMessage('read done'),
      ])
      await k.conversations.submitInput(artConv.id, 'read pages'); await k.conversations.waitForIdle(artConv.id)

      const mapByCall = async (rt: typeof k) => {
        const m = new Map<string, { isError?: boolean; details?: unknown }>()
        for (const e of (await rt.conversations.getConversationDetail(artConv.id, { limit: 100 })).entries) {
          const msg = e.kind === 'pi.tool-result' ? (e.model as Array<Record<string, unknown>>)?.[0] : undefined
          if (typeof msg?.toolCallId === 'string') m.set(msg.toolCallId, msg as { isError?: boolean; details?: unknown })
        }
        return m
      }
      const m1 = await mapByCall(k)
      const regD = assertBoundedPresentationMeta(m1.get('tc-art-reg')!.details, { schema: ARTIFACT_REGISTER_META_SCHEMA })
      assert.equal(regD.artifactId, artifactId); assert.ok(String(regD.name).includes('[REDACTED]') && !JSON.stringify(regD).includes(secret))
      const p1D = assertBoundedPresentationMeta(m1.get('tc-art-read-p1')!.details, { schema: ARTIFACT_READ_META_SCHEMA })
      assert.deepEqual(p1D, { id: artifactId, offset: 0, nextOffset: 4096, bytes: 4096 })
      const lastD = assertBoundedPresentationMeta(m1.get('tc-art-read-last')!.details, { schema: ARTIFACT_READ_META_SCHEMA })
      assert.deepEqual(lastD, { id: artifactId, offset: 4096, bytes: artifactSize - 4096 })
      assert.deepEqual(assertBoundedPresentationMeta(m1.get('tc-art-read-eof')!.details, { schema: ARTIFACT_READ_META_SCHEMA }), { id: artifactId, offset: artifactSize, bytes: 0 })
      assert.equal(m1.get('tc-art-read-err')!.isError, true); assert.equal(m1.get('tc-art-read-err')!.details, undefined)
      assert.equal(JSON.stringify([...m1.values()].map((v) => v.details)).includes('BODY_CHUNK_SENTINEL'), false)

      // 3. Failing >2000-line bash retains tail + [Output truncated] + [Artifact] without pi-durable re-truncation
      for (const [name, cmd, expectTail] of [
        ['stdout', `python3 -c "import sys; [print(f'line-{i:04d}-' + 'X'*24) for i in range(2100)]; print('TAIL_END_MARKER'); sys.exit(2)"`, true],
        ['stderr', `python3 -c "import sys; [print(f'line-{i:04d}-' + 'X'*24, file=sys.stderr) for i in range(2100)]; print('TAIL_END_MARKER', file=sys.stderr); sys.exit(2)"`, true],
        ['mixed', `python3 -c "import sys; [print(f'line-{i:04d}-' + 'X'*24) for i in range(2100)]; sys.stdout.flush(); print('TAIL_END_MARKER', file=sys.stderr); sys.exit(2)"`, false],
      ] as const) {
        const c = await k.conversations.createConversation({ title: name })
        k.__faux.setResponses([fauxToolMsg('bash', { command: cmd }), fauxAssistantMessage('done')])
        await k.conversations.submitInput(c.id, name); await k.conversations.waitForIdle(c.id)
        const entry = (await k.conversations.getConversationDetail(c.id)).entries.find((e) => e.kind === 'pi.tool-result')!
        const orig = await k.conversations.getConversationEntry(c.id, Number(entry.id))
        const bashMsg = ((orig.model ?? []) as Array<Record<string, unknown>>).find((m) => m.toolName === 'bash')!
        assert.equal(bashMsg.isError, true)
        const txt = ((bashMsg.content ?? []) as Array<{ text?: string }>).map((x) => x.text ?? '').join('\n')
        const iTail = txt.indexOf('TAIL_END_MARKER'); const iTrunc = txt.indexOf('[Output truncated'); const iArt = txt.indexOf('[Artifact] id=')
        if (expectTail) assert.ok(iTail >= 0 && iTrunc > iTail)
        assert.ok(iTrunc >= 0 && iArt > iTrunc && txt.trimEnd().endsWith(')'))
        assert.match(txt, /\[Output truncated \((bytes|lines)\): showing trailing \d+ lines \/ \d+ bytes of \d+ lines \/ \d+ total bytes\]/)
        assert.equal(((orig.data as { diagnostics?: Array<{ code?: string }> })?.diagnostics ?? []).filter((d) => d.code === 'truncated').length, 0)
      }

      // 4. abortConversation interrupts sleeping bash quickly
      const abConv = await k.conversations.createConversation({ title: 'abort-bash' })
      k.__faux.setResponses([fauxToolMsg('bash', { command: 'sleep 120' })])
      const t0 = Date.now()
      void k.conversations.submitInput(abConv.id, 'sleep').catch(() => {})
      await new Promise((r) => setTimeout(r, 150))
      await k.conversations.abortConversation(abConv.id)
      await k.conversations.waitForIdle(abConv.id).catch(() => {})
      assert.ok(Date.now() - t0 < 30_000 && ['idle', 'error'].includes(k.conversations.getConversation(abConv.id).status))
    } finally {
      disposeSec(); await k.close()
    }

    // Reopen and verify persisted artifact details survive SQLite restart
    await withResource(openRuntime(dir), async (reopened) => {
      const conv = reopened.conversations.listConversations().find((c) => c.title === 'art-meta')!
      const map = new Map<string, unknown>()
      for (const e of (await reopened.conversations.getConversationDetail(conv.id, { limit: 100 })).entries) {
        const msg = e.kind === 'pi.tool-result' ? (e.model as Array<Record<string, unknown>>)?.[0] : undefined
        if (typeof msg?.toolCallId === 'string') map.set(msg.toolCallId, msg.details)
      }
      assert.equal(assertBoundedPresentationMeta(map.get('tc-art-reg'), { schema: ARTIFACT_REGISTER_META_SCHEMA }).artifactId, artifactId)
      assert.deepEqual(assertBoundedPresentationMeta(map.get('tc-art-read-p1'), { schema: ARTIFACT_READ_META_SCHEMA }), { id: artifactId, offset: 0, nextOffset: 4096, bytes: 4096 })
      assert.deepEqual(assertBoundedPresentationMeta(map.get('tc-art-read-eof'), { schema: ARTIFACT_READ_META_SCHEMA }), { id: artifactId, offset: artifactSize, bytes: 0 })
    })
  })
})

describe('acquireNodeFileEnv: env selection without ownership', () => {
  const remoteEnv = { id: 'remote-env' } as unknown as ExecutionEnv
  const localEnv = { id: 'local-env' } as unknown as ExecutionEnv
  const sdkEnv = { id: 'sdk-env' } as unknown as ExecutionEnv
  const makeTargetDeps = (online: boolean) => {
    const calls: Array<[string, string]> = []
    const envFabric = {
      isOnline: (n: string) => n === 'local' || online,
      envFor: (n: string, c: string) => { calls.push([n, c]); return n === 'local' ? localEnv : remoteEnv },
    } as unknown as ExecutionTargetPort
    return { deps: { assertNodeAccess() {}, dataDir: '/data', defaultCwd: '/cwd', hubUrl: 'http://127.0.0.1:3202', redact: (t: string) => t, artifacts: {} as HelmxToolDeps['artifacts'], envFabric }, calls }
  }

  it('rejects offline remote nodes before envFor, and prefers api.env over fabric env when online/local', () => {
    const off = makeTargetDeps(false)
    const rOff = acquireNodeFileEnv(off.deps, { env: sdkEnv }, 'remote-x', '/cwd', 'read')
    assert.ok('error' in rOff && rOff.error.startsWith("node_offline: node 'remote-x' is offline; cannot read remote file"))
    assert.deepEqual(off.calls, [])

    const on = makeTargetDeps(true)
    const rRem = acquireNodeFileEnv(on.deps, {}, 'remote-x', '/cwd', 'write')
    assert.ok(!('error' in rRem) && rRem.env === remoteEnv); assert.deepEqual(on.calls, [['remote-x', '/cwd']])
    const rSdk = acquireNodeFileEnv(on.deps, { env: sdkEnv }, 'remote-x', '/cwd', 'write')
    assert.ok(!('error' in rSdk) && rSdk.env === sdkEnv)

    const loc = makeTargetDeps(true)
    const lSdk = acquireNodeFileEnv(loc.deps, { env: sdkEnv }, 'local', '/cwd', 'edit')
    assert.ok(!('error' in lSdk) && lSdk.env === sdkEnv); assert.deepEqual(loc.calls, [])
    const lFab = acquireNodeFileEnv(loc.deps, {}, 'local', '/cwd', 'edit')
    assert.ok(!('error' in lFab) && lFab.env === localEnv); assert.deepEqual(loc.calls, [['local', '/cwd']])
  })
})
