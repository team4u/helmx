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
import { ArtifactService, InMemoryArtifactRepository, SecretStash, ensureDataDir } from '../src/services/index.js'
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
import { cleanupDir, makeTempDir } from './helpers.js'
import { makeMockToolApi, openRuntime } from './helpers/runtime-fixture.js'

const textOf = (res: { output?: unknown }) => ((res.output as Array<{ text?: string }>)?.[0]?.text ?? '')

async function makeRealDeps(dir: string, stash = new SecretStash(), overrides: Partial<HelmxToolDeps> = {}): Promise<HelmxToolDeps> {
  await ensureDataDir(dir)
  const deps: HelmxToolDeps = {
    envFabric: undefined as never,
    dataDir: dir,
    defaultCwd: dir,
    hubUrl: 'http://127.0.0.1:3202',
    redact: (t) => stash.redact(t),
    createStreamingRedactor: () => stash.createStreamingRedactor(),
    artifacts: new ArtifactService(dir, new InMemoryArtifactRepository(), stash),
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
    const ok = await runShell(deps, 'echo out; echo err >&2; echo tail')
    assert.equal(ok.ok, true); assert.equal(ok.exitCode, 0)
    for (const s of ['out', 'err', 'tail']) assert.ok(ok.output.includes(s))

    const fail = await runShell(deps, 'echo oops >&2; exit 3')
    assert.equal(fail.ok, false); assert.equal(fail.exitCode, 3); assert.ok(fail.output.includes('oops'))

    // runGate passthrough
    const gOk = await runGate(deps, 'echo gate-ok')
    assert.equal(gOk.ok, true); assert.equal(gOk.exitCode, 0); assert.equal(gOk.timedOut, false); assert.ok(gOk.output.includes('gate-ok'))
    const gFail = await runGate(deps, 'echo gate-err >&2; exit 3')
    assert.equal(gFail.ok, false); assert.equal(gFail.exitCode, 3); assert.equal(gFail.timedOut, false); assert.ok(gFail.output.includes('gate-err'))

    // timeoutMs validation for both runShell & runGate
    for (const fn of [runShell, runGate]) {
      for (const bad of [0, -5, 1.5, Number.POSITIVE_INFINITY, Number.NaN, 1_800_001]) {
        await assert.rejects(() => fn(deps, 'true', { timeoutMs: bad }), /invalid_timeout/)
      }
      assert.equal((await fn(deps, 'true', { timeoutMs: 1_800_000 })).ok, true)
    }

    // Timeout kills process group
    const t0 = Date.now()
    const shTo = await runShell(deps, 'sleep 30', { timeoutMs: 200 })
    assert.equal(shTo.ok, false); assert.equal(shTo.timedOut, true); assert.ok(Date.now() - t0 < 10_000)

    const t1 = Date.now()
    const gTo = await runGate(deps, 'sleep 30', { timeoutMs: 400 })
    assert.equal(gTo.ok, false); assert.equal(gTo.timedOut, true); assert.equal(gTo.exitCode, null)
    assert.ok(Date.now() - t1 < 10_000 && gTo.output.includes('timeout'))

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

    const r1 = await runShell(deps, `echo "token=${s1}"`, { conversationId: 1 })
    assert.equal(r1.ok, true); assert.ok(!r1.output.includes(s1) && r1.output.includes('[REDACTED]'))

    const r2 = await runShell(deps, `printf '%s' '${s2}' | dd bs=1 2>/dev/null`, { conversationId: 1 })
    assert.equal(r2.ok, true); assert.ok(!r2.output.includes(s2) && r2.output.includes('[REDACTED]'))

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

    const rNote = await tool.execute({ path: 'note.md' }, makeMockToolApi(inner), BACKGROUND_CONTEXT)
    assert.equal(!!rNote.isError, false)
    assert.ok((rNote.structuredOutput as { content: string }).content.includes('# title'))
    const d = rNote.details as Record<string, unknown>
    assert.equal(typeof d.path, 'string'); assert.equal(d.nodeId, 'local'); assert.equal('content' in d, false)

    for (const p of ['../secret.txt', join(dir, 'secret.txt'), join(far, 'hostname'), 'link.txt']) {
      const r = await tool.execute({ path: p }, makeMockToolApi(inner), BACKGROUND_CONTEXT)
      assert.equal(!!r.isError, false, `unrestricted path ${p} must succeed`)
    }
    assert.ok(((await tool.execute({ path: '../secret.txt' }, makeMockToolApi(inner), BACKGROUND_CONTEXT)).structuredOutput as { content: string }).content.includes('outside'))
    assert.ok(((await tool.execute({ path: 'link.txt' }, makeMockToolApi(inner), BACKGROUND_CONTEXT)).structuredOutput as { content: string }).content.includes('far-outside'))

    // Directory reject, large BOM pagination, PNG multimodal, error redaction
    const dirRes = await tool.execute({ path: '.' }, makeMockToolApi(inner), BACKGROUND_CONTEXT)
    assert.equal(dirRes.isError, true); assert.ok(textOf(dirRes).includes('is directory'))

    const lines = Array.from({ length: 2400 }, (_, i) => `L${i + 1}:${'a'.repeat(60)}`)
    writeFileSync(join(inner, 'big.txt'), `\uFEFF${lines.join('\n')}\n`, 'utf8')
    const p1 = await tool.execute({ path: 'big.txt' }, makeMockToolApi(inner), BACKGROUND_CONTEXT)
    const p1Out = p1.structuredOutput as { content: string; truncation?: { truncated: boolean } }
    assert.equal(p1Out.content.startsWith('\uFEFF'), false); assert.ok(p1Out.content.startsWith('L1:'))
    assert.equal(p1Out.truncation?.truncated, true); assert.ok(p1.diagnostics?.some((x) => x.message.includes('Use offset=')))
    const pTail = await tool.execute({ path: 'big.txt', offset: 2350, limit: 100 }, makeMockToolApi(inner), BACKGROUND_CONTEXT)
    assert.ok((pTail.structuredOutput as { content: string }).content.includes('L2400:'))

    writeFileSync(join(inner, 'pixel.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'))
    const imgRes = await tool.execute({ path: 'pixel.png' }, makeMockToolApi(inner), BACKGROUND_CONTEXT)
    const imgBlock = (imgRes.output as Array<{ type: string; mimeType?: string; data?: string }>)[0]!
    assert.equal(imgBlock.type, 'image'); assert.equal(imgBlock.mimeType, 'image/png'); assert.ok(imgBlock.data!.length > 0)
    assert.equal((imgRes.details as { mimeType?: string }).mimeType, 'image/png')

    const missErr = await tool.execute({ path: `no-${errSec}.txt` }, makeMockToolApi(inner, 1), BACKGROUND_CONTEXT)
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
    const readTool = createReadTool(restricted)
    const writeTool = createWriteTool(restricted)
    const editTool = createEditTool(restricted)
    const regTool = createRegisterArtifactTool(restricted)

    for (const p of ['../../outer/outside.txt', '@../../outer/outside.txt', join(outer, 'outside.txt')]) {
      const r = await readTool.execute({ path: p }, makeMockToolApi(inner), BACKGROUND_CONTEXT)
      assert.equal(r.isError, true); assert.ok(textOf(r).includes('path_outside_workspace'))
    }
    assert.equal(!!(await readTool.execute({ path: 'note.md' }, makeMockToolApi(inner), BACKGROUND_CONTEXT)).isError, false)

    // Anti-rewrite: must not rewrite cwd to sibling NFC/curly-quote dir; raw literal wins; relative NFD works
    const miss = await readTool.execute({ path: 'secret.txt' }, makeMockToolApi(inner), BACKGROUND_CONTEXT)
    assert.equal(miss.isError, true); assert.equal(JSON.stringify(miss).includes('POISONED_GLOBAL_REWRITE'), false)
    assert.ok(((await readTool.execute({ path: 'space\u00A0file.txt' }, makeMockToolApi(inner), BACKGROUND_CONTEXT)).structuredOutput as { content: string }).content.includes('RAW_LITERAL_NBSP'))
    assert.ok(((await readTool.execute({ path: 'café-note.txt' }, makeMockToolApi(inner), BACKGROUND_CONTEXT)).structuredOutput as { content: string }).content.includes('RELATIVE_NFD_OK'))

    // write & edit reject outside before IO; work inside
    const escapePath = join(base, 'escape-new.txt')
    const wOut = await writeTool.execute({ path: '../../escape-new.txt', content: 'x' }, makeMockToolApi(inner), BACKGROUND_CONTEXT)
    assert.equal(wOut.isError, true); assert.ok(textOf(wOut).includes('path_outside_workspace')); assert.equal(existsSync(escapePath), false)
    const eOut = await editTool.execute({ path: escapePath, oldText: 'a', newText: 'b' }, makeMockToolApi(inner), BACKGROUND_CONTEXT)
    assert.equal(eOut.isError, true); assert.ok(textOf(eOut).includes('path_outside_workspace'))

    assert.equal(!!(await writeTool.execute({ path: 'file.txt', content: 'v1' }, makeMockToolApi(inner), BACKGROUND_CONTEXT)).isError, false)
    assert.equal(!!(await editTool.execute({ path: 'file.txt', oldText: 'v1', newText: 'v2' }, makeMockToolApi(inner), BACKGROUND_CONTEXT)).isError, false)
    assert.equal(readFileSync(join(inner, 'file.txt'), 'utf8'), 'v2')

    // register_artifact rejects outside, allows inside; guardrail off allows ../
    const regOut = await regTool.execute({ path: '../../outer/outside.txt' }, makeMockToolApi(inner), BACKGROUND_CONTEXT)
    assert.equal(regOut.isError, true); assert.ok(textOf(regOut).includes('path_outside_workspace'))
    assert.equal(!!(await regTool.execute({ path: 'note.md' }, makeMockToolApi(inner), BACKGROUND_CONTEXT)).isError, false)
    const unrestrictedRead = createReadTool({ ...baseDeps, restrictToCwdOf: async () => false })
    assert.equal(!!(await unrestrictedRead.execute({ path: '../../outer/outside.txt' }, makeMockToolApi(inner), BACKGROUND_CONTEXT)).isError, false)
  })
})

describe('read_artifact & register_artifact real ArtifactService behavior', () => {
  it('paginates UTF-8 safely (including limit=1 mid-char), enforces auth/storage errors, and validates metadata/search', async () => {
    const dir = join(rootDir, 'ra-all')
    const deps = await makeRealDeps(dir)
    const readTool = createReadArtifactTool(deps, (c, o) => c === o)
    const regTool = createRegisterArtifactTool(deps)

    // 1. Full spill pagination
    const fullText = 'Chinese'.repeat(8000)
    const { artifact } = await deps.artifacts.spill(1, 'call-1', fullText)
    assert.ok(artifact)
    let off = 0; let chunks = ''; let guard = 0
    for (;;) {
      const r = await readTool.execute({ id: artifact!.id, offset: off, limit: 4096 }, makeMockToolApi(dir, 1), BACKGROUND_CONTEXT)
      const s = r.structuredOutput as { chunk: string; nextOffset?: number }
      chunks += s.chunk
      if (s.nextOffset === undefined) { assert.equal('nextOffset' in s, false); break }
      assert.ok(s.nextOffset > off); off = s.nextOffset; assert.ok(++guard < 100)
    }
    assert.equal(chunks, fullText)

    // 2. Multibyte UTF-8 at arbitrary offsets & limit=1 (head mid-char + tail mid-char)
    const jpText = '漢字テスト'.repeat(3000)
    const jpBuf = Buffer.from(jpText, 'utf8')
    const { artifact: jpArt } = await deps.artifacts.spill(1, 'call-2', jpText)
    for (let o = 0; o < jpBuf.length; o += 997) {
      const s = (await readTool.execute({ id: jpArt!.id, offset: o, limit: 1 }, makeMockToolApi(dir, 1), BACKGROUND_CONTEXT)).structuredOutput as { chunk: string; nextOffset?: number }
      assert.ok(!s.chunk.includes('\uFFFD') && (s.nextOffset === undefined || s.nextOffset > o))
    }
    let hOff = 1; let hTot = ''
    for (let step = 0; step < 15; step++) {
      const s = (await readTool.execute({ id: jpArt!.id, offset: hOff, limit: 1 }, makeMockToolApi(dir, 1), BACKGROUND_CONTEXT)).structuredOutput as { chunk: string; nextOffset?: number }
      assert.ok(!s.chunk.includes('\uFFFD') && s.nextOffset! > hOff)
      hTot += s.chunk; hOff = s.nextOffset!
    }
    assert.equal(hTot, jpText.slice(1, 16))
    let tOff = jpBuf.length - 17; let tTot = ''; let tGuard = 0
    for (;;) {
      const s = (await readTool.execute({ id: jpArt!.id, offset: tOff, limit: 1 }, makeMockToolApi(dir, 1), BACKGROUND_CONTEXT)).structuredOutput as { chunk: string; nextOffset?: number }
      assert.ok(!s.chunk.includes('\uFFFD')); tTot += s.chunk
      if (s.nextOffset === undefined) break
      assert.ok(s.nextOffset > tOff); tOff = s.nextOffset; assert.ok(++tGuard < 20)
    }
    assert.equal(tTot, jpText.slice(-5))

    // 3. Cross-conversation authorization, missing/OOB, and honest storage error propagation
    const { artifact: conv2Art } = await deps.artifacts.spill(2, 'call-3', 'owner-2-'.repeat(5000))
    assert.equal((await readTool.execute({ id: conv2Art!.id }, makeMockToolApi(dir, 1), BACKGROUND_CONTEXT)).isError, true)
    assert.equal(!!(await readTool.execute({ id: conv2Art!.id }, makeMockToolApi(dir, 2), BACKGROUND_CONTEXT)).isError, false)
    const missing = await readTool.execute({ id: 'no-such-id' }, makeMockToolApi(dir, 1), BACKGROUND_CONTEXT)
    assert.equal(missing.isError, true); assert.ok(textOf(missing).includes('artifact_not_found')); assert.equal(missing.details, undefined)
    const oob = await readTool.execute({ id: artifact!.id, offset: 999_999 }, makeMockToolApi(dir, 1), BACKGROUND_CONTEXT)
    assert.equal(oob.isError, true); assert.ok(textOf(oob).includes('offset_out_of_range')); assert.equal(oob.details, undefined)

    const brokenTool = createReadArtifactTool({ ...deps, artifacts: { ...deps.artifacts, get: async () => { throw new Error('sqlite: disk I/O error') } } }, () => true)
    const brokenRes = await brokenTool.execute({ id: 'any' }, makeMockToolApi(dir, 1), BACKGROUND_CONTEXT)
    assert.equal(brokenRes.isError, true)
    assert.ok(textOf(brokenRes).includes('artifact_read_failed') && textOf(brokenRes).includes('disk I/O error') && !textOf(brokenRes).includes('artifact_not_found'))

    // 4. register_artifact & read_artifact schema-valid details across normal/empty/UTF-8/error boundaries
    writeFileSync(join(dir, 'sample.txt'), 'hello-world')
    writeFileSync(join(dir, 'empty.txt'), '')
    mkdirSync(join(dir, 'subdir'), { recursive: true })
    const regOk = await regTool.execute({ path: 'sample.txt' }, makeMockToolApi(dir, 1), BACKGROUND_CONTEXT)
    const regDet = assertBoundedPresentationMeta(regOk.details, { schema: ARTIFACT_REGISTER_META_SCHEMA })
    assert.deepEqual(regDet, regOk.structuredOutput); assert.notEqual(regOk.details, regOk.structuredOutput)
    assert.equal(regDet.size, 11); assert.equal(regDet.nodeId, 'local')

    const regEmpty = await regTool.execute({ path: 'empty.txt' }, makeMockToolApi(dir, 1), BACKGROUND_CONTEXT)
    const emptyArtId = String(assertBoundedPresentationMeta(regEmpty.details, { schema: ARTIFACT_REGISTER_META_SCHEMA }).artifactId)
    for (const bad of ['subdir', 'missing.txt']) {
      const r = await regTool.execute({ path: bad }, makeMockToolApi(dir, 1), BACKGROUND_CONTEXT)
      assert.equal(r.isError, true); assert.equal(r.details, undefined)
    }

    const rEmpty = await readTool.execute({ id: emptyArtId, offset: 0 }, makeMockToolApi(dir, 1), BACKGROUND_CONTEXT)
    assert.deepEqual(assertBoundedPresentationMeta(rEmpty.details, { schema: ARTIFACT_READ_META_SCHEMA }), { id: emptyArtId, offset: 0, bytes: 0 })

    const utf8Art = await deps.artifacts.writeUploaded!(1, { name: 'utf8.txt', bytes: Buffer.from('中文a', 'utf8'), mimeType: 'text/plain' })
    const midRead = await readTool.execute({ id: utf8Art.id, offset: 1, limit: 4096 }, makeMockToolApi(dir, 1), BACKGROUND_CONTEXT)
    assert.equal((midRead.structuredOutput as { chunk: string }).chunk, '文a')
    assert.deepEqual(assertBoundedPresentationMeta(midRead.details, { schema: ARTIFACT_READ_META_SCHEMA }), { id: utf8Art.id, offset: 1, bytes: 4 })

    const utf8Tail = await deps.artifacts.writeUploaded!(1, { name: 'utf8-tail.txt', bytes: Buffer.from('中文', 'utf8'), mimeType: 'text/plain' })
    const tailMid = await readTool.execute({ id: utf8Tail.id, offset: 4, limit: 4096 }, makeMockToolApi(dir, 1), BACKGROUND_CONTEXT)
    assert.equal((tailMid.structuredOutput as { chunk: string }).chunk, '')
    assert.deepEqual(assertBoundedPresentationMeta(tailMid.details, { schema: ARTIFACT_READ_META_SCHEMA }), { id: utf8Tail.id, offset: 4, bytes: 0 })

    // 5. 16 KiB default pages, 32 KiB limit, outputLimits, binary rejection, literal query search + byteOffset jump
    assert.ok((readTool.outputLimits?.maxBytes ?? 0) >= 40 * 1024 && (readTool.outputLimits?.maxLines ?? 0) >= 10_000)
    const bigLines = Array.from({ length: 1000 }, (_, i) => `line-${String(i + 1).padStart(4, '0')}: ${'x'.repeat(30)}`).join('\n')
    const { artifact: a16 } = await deps.artifacts.spill(1, 'call-16k', bigLines)
    const p16 = (await readTool.execute({ id: a16!.id }, makeMockToolApi(dir, 1), BACKGROUND_CONTEXT)).structuredOutput as Record<string, unknown>
    assert.equal(p16.conversationId, 1); assert.equal(p16.mimeType, 'text/plain'); assert.equal(p16.nextOffset, 16 * 1024)
    assert.equal(Buffer.byteLength(p16.chunk as string, 'utf8'), 16 * 1024)
    assert.equal(((await readTool.execute({ id: a16!.id, limit: 32 * 1024 }, makeMockToolApi(dir, 1), BACKGROUND_CONTEXT)).structuredOutput as { nextOffset?: number }).nextOffset, 32 * 1024)

    for (const [name, bytes, mimeType] of [
      ['shot.png', [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00], 'image/png'],
      ['blob.bin', [0x01, 0x02, 0x00, 0xff, 0xfe], 'application/octet-stream'],
    ] as const) {
      const bin = await deps.artifacts.writeUploaded!(1, { name, bytes: Buffer.from(bytes), mimeType })
      const br = await readTool.execute({ id: bin.id }, makeMockToolApi(dir, 1), BACKGROUND_CONTEXT)
      assert.equal(br.isError, true); assert.ok(textOf(br).includes('artifact_not_text'))
      if (mimeType === 'image/png') assert.ok(textOf(br).includes(`helmx artifacts get ${bin.id}`))
    }

    const logArt = await deps.artifacts.writeUploaded!(1, {
      name: 'run.log', mimeType: 'text/plain',
      bytes: Buffer.from(['alpha-one', 'ctx-before', 'NEEDLE_TARGET (a+)+$ 中文', 'ctx-after-1', 'ctx-after-2', 'middle', 'second needle_target', 'third needle_target'].join('\n'), 'utf8'),
    })
    assert.ok(textOf(await readTool.execute({ id: logArt.id, offset: 0, query: 'NEEDLE' }, makeMockToolApi(dir, 1), BACKGROUND_CONTEXT)).includes('invalid_arguments'))
    assert.equal((await readTool.execute({ id: logArt.id, query: '' }, makeMockToolApi(dir, 1), BACKGROUND_CONTEXT)).isError, true)

    const lit = await readTool.execute({ id: logArt.id, query: '(a+)+$', contextLines: 1 }, makeMockToolApi(dir, 1), BACKGROUND_CONTEXT)
    assert.deepEqual(assertBoundedPresentationMeta(lit.details, { schema: ARTIFACT_READ_META_SCHEMA }), { id: logArt.id, query: '(a+)+$', matchCount: 1 })
    const litOut = lit.structuredOutput as { matchCount: number; truncatedMatches: boolean; matches: Array<{ line: number; byteOffset: number; excerpt: string }> }
    assert.equal(litOut.matchCount, 1); assert.equal(litOut.truncatedMatches, false); assert.equal(litOut.matches[0]!.line, 3)
    assert.ok(litOut.matches[0]!.excerpt.includes('2: ctx-before') && litOut.matches[0]!.excerpt.includes('3: NEEDLE_TARGET (a+)+$ 中文') && litOut.matches[0]!.excerpt.includes('4: ctx-after-1'))
    const jumped = await readTool.execute({ id: logArt.id, offset: litOut.matches[0]!.byteOffset, limit: 64 }, makeMockToolApi(dir, 1), BACKGROUND_CONTEXT)
    assert.ok((jumped.structuredOutput as { chunk: string }).chunk.startsWith('NEEDLE_TARGET (a+)+$ 中文'))

    const exact = (await readTool.execute({ id: logArt.id, query: 'needle_target', ignoreCase: true, maxMatches: 3, contextLines: 0 }, makeMockToolApi(dir, 1), BACKGROUND_CONTEXT)).structuredOutput as { matchCount: number; truncatedMatches: boolean }
    assert.equal(exact.matchCount, 3); assert.equal(exact.truncatedMatches, false)
    const over = await readTool.execute({ id: logArt.id, query: 'needle_target', ignoreCase: true, maxMatches: 2, contextLines: 0 }, makeMockToolApi(dir, 1), BACKGROUND_CONTEXT)
    assert.deepEqual(assertBoundedPresentationMeta(over.details, { schema: ARTIFACT_READ_META_SCHEMA }), { id: logArt.id, query: 'needle_target', matchCount: 2, truncatedMatches: true })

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

    const ok = await tool.execute({ command: 'echo hello-tools' }, makeMockToolApi(dir, 1), BACKGROUND_CONTEXT)
    assert.equal(!!ok.isError, false); assert.ok((ok.structuredOutput as { output: string }).output.includes('hello-tools'))
    const okDet = ok.details as Record<string, unknown>
    assert.equal(okDet.ok, true); assert.equal(okDet.exitCode, 0); assert.equal(okDet.timedOut, false); assert.equal('output' in okDet, false)

    const maxCap = await tool.execute({ command: 'true', timeoutMs: 1_800_000 }, makeMockToolApi(dir, 1), BACKGROUND_CONTEXT)
    assert.equal(!!maxCap.isError, false); assert.equal(textOf(maxCap), ''); assert.equal((maxCap.structuredOutput as { output: string }).output, '')

    const fail = await tool.execute({ command: 'exit 7' }, makeMockToolApi(dir, 1), BACKGROUND_CONTEXT)
    assert.equal(fail.isError, true); assert.equal(textOf(fail), '[exit code 7 (no output)]')
    assert.equal((fail.structuredOutput as { exitCode: number; output: string }).exitCode, 7)
    assert.equal((fail.structuredOutput as { output: string }).output, '')
    assert.deepEqual(assertBoundedPresentationMeta(fail.details, { schema: BASH_TOOL_META_SCHEMA }), { ok: false, exitCode: 7, timedOut: false, nodeId: 'local', cwd: dir })

    const failOut = await tool.execute({ command: 'echo oops >&2; exit 7' }, makeMockToolApi(dir, 1), BACKGROUND_CONTEXT)
    assert.ok(textOf(failOut).includes('oops') && !textOf(failOut).includes('(no output)'))
    for (const bad of [-1, 1_800_001]) {
      const r = await tool.execute({ command: 'true', timeoutMs: bad }, makeMockToolApi(dir, 1), BACKGROUND_CONTEXT)
      assert.equal(r.isError, true); assert.ok(textOf(r).includes('invalid_timeout'))
    }

    const toRes = await tool.execute({ command: 'echo before-timeout; sleep 30', timeoutMs: 400 }, makeMockToolApi(dir, 1), BACKGROUND_CONTEXT)
    assert.equal(toRes.isError, true); assert.ok(textOf(toRes).includes('before-timeout') && textOf(toRes).includes('timeout after 400ms'))
    assert.deepEqual(assertBoundedPresentationMeta(toRes.details, { schema: BASH_TOOL_META_SCHEMA }), { ok: false, exitCode: null, timedOut: true, nodeId: 'local', cwd: dir })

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
      await k.conversations.submitInput(1, 'bash and edit')
      await k.conversations.waitForIdle(1)
      assert.equal(await k.conversations.getLastAssistantText(1), 'complete')
      assert.equal(readFileSync(join(dir, 'code.ts'), 'utf8'), 'alpha\nBETA\n')
      const spill = (await k.services.artifacts.list(1)).find((a) => a.name.startsWith('tool-spill-'))
      assert.ok(spill && (await k.services.artifacts.readContent(spill.id)).includes('BBBBB'))
      const d1 = await k.conversations.getConversationDetail(1)
      const editMsg = d1.entries.filter((e) => e.kind === 'pi.tool-result').flatMap((e) => (e.model ?? []) as Array<Record<string, unknown>>).find((m) => m.toolName === 'edit')
      assert.ok(editMsg && !('structuredOutput' in editMsg))
      validateOrThrow(EDIT_TOOL_RESULT_SCHEMA, editMsg.details, 'edit details')
      assert.equal((editMsg.details as EditToolResult).diff.addedLines, 1)

      // 2. register_artifact + read_artifact details persisted across restart
      const artConv = await k.conversations.createConversation({ title: 'art-meta' })
      k.__faux.setResponses([fauxAssistantMessage([fauxToolCall('register_artifact', { path: fileName }, { id: 'tc-art-reg' })], { stopReason: 'toolUse' }), fauxAssistantMessage('reg')])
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
        k.__faux.setResponses([fauxAssistantMessage([fauxToolCall('bash', { command: cmd })], { stopReason: 'toolUse' }), fauxAssistantMessage('done')])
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
      k.__faux.setResponses([fauxAssistantMessage([fauxToolCall('bash', { command: 'sleep 120' })], { stopReason: 'toolUse' })])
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
    const reopened = await openRuntime(dir)
    try {
      const conv = reopened.conversations.listConversations().find((c) => c.title === 'art-meta')!
      const map = new Map<string, unknown>()
      for (const e of (await reopened.conversations.getConversationDetail(conv.id, { limit: 100 })).entries) {
        const msg = e.kind === 'pi.tool-result' ? (e.model as Array<Record<string, unknown>>)?.[0] : undefined
        if (typeof msg?.toolCallId === 'string') map.set(msg.toolCallId, msg.details)
      }
      assert.equal(assertBoundedPresentationMeta(map.get('tc-art-reg'), { schema: ARTIFACT_REGISTER_META_SCHEMA }).artifactId, artifactId)
      assert.deepEqual(assertBoundedPresentationMeta(map.get('tc-art-read-p1'), { schema: ARTIFACT_READ_META_SCHEMA }), { id: artifactId, offset: 0, nextOffset: 4096, bytes: 4096 })
      assert.deepEqual(assertBoundedPresentationMeta(map.get('tc-art-read-eof'), { schema: ARTIFACT_READ_META_SCHEMA }), { id: artifactId, offset: artifactSize, bytes: 0 })
    } finally {
      await reopened.close()
    }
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
    return { deps: { dataDir: '/data', defaultCwd: '/cwd', hubUrl: 'http://127.0.0.1:3202', redact: (t: string) => t, artifacts: {} as HelmxToolDeps['artifacts'], envFabric }, calls }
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
