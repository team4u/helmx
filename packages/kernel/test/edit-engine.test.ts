/**
 * Unit & integration tests for `edit-engine.ts`, `edit-result-text.ts` and `createEditTool`:
 * dual-form input repair, exact-only writes with diagnostic-only normalization (retryable real text,
 * adaptive distinguishing context, code-point hints), BOM/mixed-EOL preservation, `replaceAll`
 * identifier-boundary guard, redacted diagnostics, atomic multi-hunk `edits[]`, explicit noop without
 * file writes, bounded model-facing diff text, `artifact: true` registration, and strict UTF-8 rejection.
 */
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, it } from 'vitest'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { EDIT_TOOL_RESULT_SCHEMA, validateOrThrow, type EditToolResult } from '@helmx/protocol'
import { createEnvFabric } from '@helmx/envfabric'
import type { ExecutionTargetPort } from '@helmx/kernel'
import { ArtifactService, InMemoryArtifactRepository, SecretStash, ensureDataDir } from '../src/services/index.js'
import { createEditTool } from '../src/runtime/tools.js'
import { computeMultiEditDiff } from '../src/runtime/tool-edit-diff.js'
import { applyEditOperations, extractEditOperations, prepareEditArguments } from '../src/runtime/tools/edit-engine.js'
import { EDIT_MODEL_DIFF_MAX_BYTES, EDIT_MODEL_DIFF_MAX_ROWS, formatCompactEditDiff } from '../src/runtime/tools/edit-result-text.js'
import type { HelmxToolDeps } from '../src/runtime/tool-deps.js'
import { cleanupDir, makeTempDir } from './helpers.js'
import { makeMockToolApi } from './helpers/tool-fixture.js'

let rootDir: string
beforeAll(async () => { rootDir = realpathSync.native(await makeTempDir('helmx-edit-engine-')) })
afterAll(async () => { await cleanupDir(rootDir) })

async function makeDepsWithArtifacts(dir: string, stash = new SecretStash()) {
  mkdirSync(dir, { recursive: true }); await ensureDataDir(dir)
  const artifacts = new ArtifactService(dir, new InMemoryArtifactRepository(), stash)
  return {
    deps: { envFabric: createEnvFabric({}).execution, dataDir: dir, defaultCwd: dir, hubUrl: 'http://127.0.0.1:3202', redact: (t: string) => stash.redact(t), artifacts } as HelmxToolDeps,
    artifacts,
  }
}

const textOf = (res: { output?: unknown }) => (res.output as Array<{ text: string }>)[0]!.text
const op = (oldText: string, newText: string, replaceAll = false, allowEmbeddedMatch = false) => ({ oldText, newText, replaceAll, allowEmbeddedMatch })
const apply = (raw: string, ops: Parameters<typeof applyEditOperations>[1], redact: (t: string) => string = (t) => t) => applyEditOperations(raw, ops, '/r/f.ts', redact)

describe('edit-engine pure operations (exact-only writes, diagnostic-only normalization)', () => {
  it('argument repair, BOM/mixed-EOL preservation, and structured errors prefixed with the machine-readable code', () => {
    const fromJson = extractEditOperations({ path: 'a.ts', edits: JSON.stringify([{ oldText: 'a', newText: 'b' }]) })
    assert.ok(fromJson.ok); assert.deepEqual(fromJson.operations, [op('a', 'b')])
    assert.equal(((prepareEditArguments({ path: 'a.ts', edits: { oldText: 'x', newText: 'y', replaceAll: true } }) as { edits?: unknown[] }).edits ?? []).length, 1)
    const mixed = extractEditOperations({ path: 'a.ts', oldText: 'a', newText: 'b', edits: [{ oldText: 'c', newText: 'd' }] })
    assert.ok(!mixed.ok && mixed.error.includes('not both') && mixed.detail.code === 'invalid_args')
    assert.equal(extractEditOperations({ path: 'a.ts', edits: [] }).ok, false)
    assert.equal(extractEditOperations({ path: 'a.ts', oldText: '', newText: 'x' }).ok, false)

    const rMix = apply('\uFEFFfirst\r\nsecond\nthird\rfourth\r\n', [op('second', 'SECOND_A\nSECOND_B')])
    assert.ok(rMix.ok && rMix.updatedFileContent === '\uFEFFfirst\r\nSECOND_A\nSECOND_B\nthird\rfourth\r\n' && rMix.changed)
    const rCrlf = apply('line1\r\nline2\r\nline3\r\n', [op('line1\nline2', 'L1\nL2\nL2b')])
    assert.ok(rCrlf.ok && rCrlf.updatedFileContent === 'L1\r\nL2\r\nL2b\r\nline3\r\n')

    const miss = apply('const a = “hi”  \n', [op('const a = "hi"', 'x')])
    assert.ok(!miss.ok && miss.error.startsWith('edit_failed: not_found:') && miss.detail.code === 'not_found' && miss.detail.editIndex === 0)
    assert.equal(miss.detail.closestMatch?.fileText, 'const a = “hi”  ')
    const amb = apply('let n = 1\nlet n = 2\n', [op('let n', 'x')])
    assert.ok(!amb.ok && amb.error.startsWith('edit_failed: ambiguous:') && amb.detail.matches?.[0]?.distinguishingOldText === 'let n = 1')
    const emb = apply('const createContext = 1\n', [op('Context', 'Ctx', true)])
    assert.ok(!emb.ok && emb.error.startsWith('edit_failed: embedded_match:') && emb.detail.surroundingToken === 'createContext')
    const ov = apply('alpha beta gamma\n', [op('alpha beta', 'A'), op('beta gamma', 'B')])
    assert.ok(!ov.ok && ov.error.startsWith('edit_failed: overlap:') && ov.detail.conflictingEditIndex === 1)
  })

  it('never writes through normalized matches; proposes retryable real text with bounded, redacted code-point hints', () => {
    const raw = 'const a = “hi”  \nconst b = 1\nconst c = 2  \n'
    const miss = apply(raw, [op('const a = "hi"', 'const a = "bye"')])
    assert.ok(!miss.ok && miss.detail.closestMatch?.normalizedMatch === true)
    assert.deepEqual(miss.detail.closestMatch?.hints.map((h) => [h.kind, h.line, h.column]), [['smart_quote', 1, 11]])
    const retry = apply(raw, [op(miss.detail.closestMatch!.fileText!, 'const a = "bye"')])
    assert.ok(retry.ok && retry.updatedFileContent === 'const a = "bye"\nconst b = 1\nconst c = 2  \n')

    const sec = 'tok-edit-diag-999'; const redact = (t: string) => t.replaceAll(sec, '[REDACTED]')
    const zeroWidth = apply(`header\nconst key = "${sec}"\nconst\u200Bval = 42\n`, [op(`const key = "${sec}"\nconstval = 42`, 'x')], redact)
    assert.ok(!zeroWidth.ok && zeroWidth.error.includes('line 3 col 6') && zeroWidth.error.includes('U+200B ZERO WIDTH SPACE') && !zeroWidth.error.includes(sec))
    assert.deepEqual(zeroWidth.detail.closestMatch?.hints.map((h) => h.kind), ['zero_width'])
    const dup = apply(`head\n${sec} dupBlock()\nendA\nmid\n${sec} dupBlock()\nendB\n`, [op(`${sec} dupBlock()`, 'x')], redact)
    assert.ok(!dup.ok && dup.error.includes('appeared 2 times') && dup.error.includes('Match 1 (line 2): retry with oldText "head\\n[REDACTED] dupBlock()"') && dup.error.includes('Match 2 (line 5): retry with oldText "mid\\n[REDACTED] dupBlock()"') && !dup.error.includes(sec))
    assert.deepEqual(dup.detail.matchLines, [2, 5])

    // `user ` used to match inside `userName` through normalization; now it is only diagnosed.
    const trimmed = apply('const userName = 2\n', [op('user ', 'person ')])
    assert.ok(!trimmed.ok && trimmed.detail.closestMatch?.hints[0]?.kind === 'embedded_identifier')
    assert.ok(trimmed.error.includes('embedded inside the identifier "userName" (line 1 col 7)'))
    const similar = apply('const total = compute(items)\n', [op('const total = compute(thingz)', 'x')])
    assert.ok(!similar.ok && similar.detail.closestMatch?.normalizedMatch === false && similar.error.includes('the file has "items" (line 1 col 23) where oldText has "thingz"'))
    assert.equal(similar.detail.closestMatch?.fileText, 'const total = compute(items)')
  })

  it('replaceAll identifier guard, overlapping ambiguity, NFKC boundaries and noop detection', () => {
    const ctxSrc = 'const x: Context = createContext()\nconst y: Context = defaultContext()\n'
    const blk = apply(ctxSrc, [op('Context', 'AppContext', true, false)])
    assert.ok(!blk.ok && blk.error.includes('embedded inside identifier') && blk.error.includes('createContext') && blk.error.includes('allowEmbeddedMatch: true'))
    const okEmb = apply(ctxSrc, [op('Context', 'AppContext', true, true)])
    assert.ok(okEmb.ok && okEmb.totalReplacements === 4 && okEmb.updatedFileContent === 'const x: AppContext = createAppContext()\nconst y: AppContext = defaultAppContext()\n')
    const okStand = apply('function f(Context: number) {\n  return Context + 1\n}\n', [op('Context', 'Ctx', true, false)])
    assert.ok(okStand.ok && okStand.updatedFileContent.includes('return Ctx + 1'))
    const exOv = apply('aaa\n', [op('aa', 'bb')])
    assert.ok(!exOv.ok && exOv.error.includes('appeared 2 times'))
    for (const half of ['f', 'i', '2']) assert.equal(apply('ﬁle ㎡\n', [op(half, 'X')]).ok, false)
    const noop = apply('same\n', [op('same', 'same')])
    assert.ok(noop.ok && noop.changed === false && noop.updatedFileContent === 'same\n')
  })
})

describe('formatCompactEditDiff (model-facing bounded diff text)', () => {
  const idRedact = (t: string) => t
  const diffOf = (orig: string, oldT: string, newT: string) => {
    const off = orig.indexOf(oldT)
    const applied = apply(orig, [op(oldT, newT)])
    assert.ok(applied.ok)
    return computeMultiEditDiff(orig, applied.lfUpdated, [{ matchOffset: off, replacedLength: oldT.length, insertedLength: newT.length }], idRedact)
  }
  it('renders unified hunks with line numbers and bounds rows / bytes', () => {
    const orig = Array.from({ length: 12 }, (_, i) => `l${i + 1}`).join('\n') + '\n'
    const d = diffOf(orig, 'l7', 'L7')
    const text = formatCompactEditDiff(d)!
    assert.equal(text, '@@ -4,7 +4,7 @@\n 4 l4\n 5 l5\n 6 l6\n-7 l7\n+7 L7\n 8 l8\n 9 l9\n 10 l10')
    assert.equal(formatCompactEditDiff({ rows: [], addedLines: 0, removedLines: 0, truncated: false }), undefined)

    const big = Array.from({ length: 80 }, (_, i) => `row-${i + 1}-old`).join('\n') + '\n'
    const bigUpd = big.replace(/-old/g, '-new')
    const dBig = computeMultiEditDiff(big, bigUpd, [{ matchOffset: 0, replacedLength: big.length, insertedLength: bigUpd.length }], (t) => t)
    const bigText = formatCompactEditDiff(dBig)!
    assert.ok(bigText.split('\n').length <= EDIT_MODEL_DIFF_MAX_ROWS + 1 && Buffer.byteLength(bigText, 'utf8') <= EDIT_MODEL_DIFF_MAX_BYTES + 128)
    assert.ok(bigText.includes('more diff rows omitted; +80 -80 lines in total'))

    const long = 'x'.repeat(500)
    const dLong = diffOf(`head\n${long}\ntail\n`, long, `y${long.slice(1)}`)
    assert.ok(formatCompactEditDiff(dLong)!.includes(`-2 x${'x'.repeat(158)}…`))
  })
})

describe('createEditTool E2E: exact-only edits, noop, artifact registration, remote node, deletion, and strict UTF-8', () => {
  it('batched CRLF edits[], bounded model diff, noop without write, artifact true/false/error/remote, empty deletion, invalid UTF-8 rejection', async () => {
    const dir = join(rootDir, 'e2e')
    const stash = new SecretStash(); const sec = 'sk-edit-art-err-secret-777'; stash.addRedaction(sec)
    const { deps, artifacts } = await makeDepsWithArtifacts(dir, stash)
    const tool = createEditTool(deps)

    // 1. Batched multi-hunk edits[] on BOM+CRLF file; model text = summary + compact diff
    const appFile = join(dir, 'app.ts')
    writeFileSync(appFile, `\uFEFF${Array.from({ length: 40 }, (_, i) => `line-${i + 1}`).join('\r\n')}\r\n`, 'utf8')
    const rBatch = await tool.execute({ path: 'app.ts', edits: JSON.stringify([{ oldText: 'line-2\nline-3', newText: 'line-2-new\nline-2b-new\nline-3-new' }, { oldText: 'line-35', newText: 'line-35-new' }]) } as never, makeMockToolApi(dir), BACKGROUND_CONTEXT)
    const sBatch = rBatch.structuredOutput as unknown as EditToolResult
    validateOrThrow(EDIT_TOOL_RESULT_SCHEMA, sBatch, 'batch')
    assert.deepEqual(rBatch.details, sBatch); assert.equal(sBatch.replaced, true); assert.equal(sBatch.diff.addedLines, 4); assert.equal(sBatch.diff.removedLines, 3)
    assert.equal((sBatch.diff.rows.find((r) => r.kind === 'add' && r.text === 'line-35-new') as { newLine: number }).newLine, 36)
    const batchHead = 'edit_ok: ' + appFile + ' (node local, replaced 2 occurrences, +4 -3 lines)\n@@ -1,6 +1,7 @@\n'
    const batchText = textOf(rBatch)
    assert.equal(batchText.startsWith(batchHead), true, batchText)
    assert.equal(batchText.includes('@@ -32,7 +33,7 @@\n 32 line-32\n 33 line-33\n 34 line-34\n-35 line-35\n+36 line-35-new'), true, batchText)
    const appDisk = readFileSync(appFile, 'utf8')
    assert.ok(appDisk.startsWith('\uFEFF') && !appDisk.replace(/\r\n/g, '').includes('\n'))

    // 2. Artifact true/false/omitted; noop reports explicitly, does not touch the file, still registers the artifact
    mkdirSync(join(dir, 'reports'), { recursive: true })
    const rep = join(dir, 'reports', 'summary.md'); writeFileSync(rep, '\uFEFF# Title\r\nold line\r\nfooter\r\n', 'utf8')
    const rArt = await tool.execute({ path: 'reports/summary.md', oldText: 'old line', newText: 'new line', artifact: true }, makeMockToolApi(dir, 11), BACKGROUND_CONTEXT)
    const sArt = rArt.structuredOutput as unknown as EditToolResult
    validateOrThrow(EDIT_TOOL_RESULT_SCHEMA, sArt, 'art')
    assert.equal(textOf(rArt), 'edit_ok: ' + rep + ' (node local, replaced 1 occurrence, +1 -1 lines)\n@@ -1,3 +1,3 @@\n 1 # Title\n-2 old line\n+2 new line\n 3 footer\n[Artifact] id=' + sArt.artifactId + ' name=summary.md')
    assert.equal(await artifacts.readContent(sArt.artifactId!), '\uFEFF# Title\r\nnew line\r\nfooter\r\n')

    writeFileSync(join(dir, 'plain.txt'), 'alpha\nbeta\n')
    for (const [oldText, newText, extra] of [['alpha', 'ALPHA', {}], ['beta', 'BETA', { artifact: false }]] as const) {
      const r = await tool.execute({ path: 'plain.txt', oldText, newText, ...extra }, makeMockToolApi(dir, 12), BACKGROUND_CONTEXT)
      assert.doesNotMatch(textOf(r), /\[Artifact\]/)
      assert.equal(Object.hasOwn(r.structuredOutput as object, 'artifactId'), false)
    }
    assert.equal((await artifacts.list(12)).length, 0)

    const noopFile = join(dir, 'noop.txt'); writeFileSync(noopFile, 'keep-me\n')
    const before = statSync(noopFile).mtimeMs
    await new Promise((r) => setTimeout(r, 15))
    const rNoop = await tool.execute({ path: 'noop.txt', oldText: 'keep-me', newText: 'keep-me', artifact: true }, makeMockToolApi(dir, 19), BACKGROUND_CONTEXT)
    const sNoop = rNoop.structuredOutput as unknown as EditToolResult
    validateOrThrow(EDIT_TOOL_RESULT_SCHEMA, sNoop, 'noop')
    assert.equal(sNoop.replaced, false); assert.deepEqual(sNoop.diff.rows, [])
    assert.equal(statSync(noopFile).mtimeMs, before)
    const noopHead = 'edit_noop: ' + noopFile + ' (node local, 1 occurrence matched but newText is identical; file untouched)\n[Artifact] id='
    assert.equal(textOf(rNoop).startsWith(noopHead), true, textOf(rNoop))
    assert.equal(await artifacts.readContent(sNoop.artifactId!), 'keep-me\n')

    // 3. Near miss is an error with machine-readable code and retryable text; the file is untouched
    const rMiss = await tool.execute({ path: 'plain.txt', oldText: 'ALPHA  ', newText: 'x' }, makeMockToolApi(dir, 20), BACKGROUND_CONTEXT)
    assert.equal(rMiss.isError, true)
    assert.ok(textOf(rMiss).startsWith('edit_failed: not_found:') && textOf(rMiss).includes('Retry with oldText copied exactly from the file: "ALPHA"'))
    assert.equal(readFileSync(join(dir, 'plain.txt'), 'utf8'), 'ALPHA\nBETA\n')

    // 4. writeUploaded undefined fails before IO; writeUploaded throwing redacts secret after disk update
    writeFileSync(join(dir, 'untouched.txt'), 'keep-me\n')
    const noUpTool = createEditTool({ ...deps, artifacts: { ...deps.artifacts, writeUploaded: undefined } })
    const rNoUp = await noUpTool.execute({ path: 'untouched.txt', oldText: 'keep-me', newText: 'changed', artifact: true }, makeMockToolApi(dir, 13), BACKGROUND_CONTEXT)
    assert.equal(rNoUp.isError, true); assert.ok(textOf(rNoUp).includes('does not support writeUploaded')); assert.equal(readFileSync(join(dir, 'untouched.txt'), 'utf8'), 'keep-me\n')

    writeFileSync(join(dir, 'partial.txt'), 'before\n')
    const thrTool = createEditTool({ ...deps, artifacts: { ...deps.artifacts, writeUploaded: async () => { throw new Error(`store fail: ${sec}`) } } })
    const rThr = await thrTool.execute({ path: 'partial.txt', oldText: 'before', newText: 'after', artifact: true }, makeMockToolApi(dir, 14), BACKGROUND_CONTEXT)
    assert.equal(rThr.isError, true); assert.ok(textOf(rThr).includes('[REDACTED]') && !textOf(rThr).includes(sec)); assert.equal(readFileSync(join(dir, 'partial.txt'), 'utf8'), 'after\n')

    // 5. Remote node artifact: true + deletion with empty newText
    const remAbs = '/remote/workspace/sub/remote.txt'
    const remFiles = new Map([[remAbs, 'remote-old\n']])
    const remEnv = {
      id: 'remote:w1', absolutePath: async (p: string) => ({ ok: true as const, value: p }),
      joinPath: async (ps: string[]) => ({ ok: true as const, value: ps.join('/') }),
      canonicalPath: async (p: string) => ({ ok: true as const, value: p }),
      readTextFile: async (p: string) => { const c = remFiles.get(p); return c === undefined ? { ok: false as const, error: { code: 'not_found', message: p } } : { ok: true as const, value: c } },
      writeFile: async (p: string, c: string) => { remFiles.set(p, c); return { ok: true as const, value: void 0 } },
    }
    const rRem = await createEditTool({
      ...deps, defaultCwd: '/remote/workspace', nodeIdOf: () => 'worker-node-1',
      envFabric: { envFor: () => remEnv, envForTarget: () => { throw new Error('unused') }, isOnline: () => true, waitForOnline: async () => true, getNodeHubUrl: () => 'http://10.0.0.5:3202', hubPlatform: () => process.platform, nodePlatformOf: () => undefined, evictConversation: () => undefined } as unknown as ExecutionTargetPort,
    }).execute({ path: 'sub/remote.txt', oldText: 'remote-old', newText: 'remote-new', artifact: true }, makeMockToolApi('/remote/workspace', 15), BACKGROUND_CONTEXT)
    const sRem = rRem.structuredOutput as unknown as EditToolResult
    validateOrThrow(EDIT_TOOL_RESULT_SCHEMA, sRem, 'rem')
    assert.equal(remFiles.get(remAbs), 'remote-new\n'); assert.equal(await artifacts.readContent(sRem.artifactId!), 'remote-new\n')

    writeFileSync(join(dir, 'del.txt'), 'keep-top\nremove-this\nkeep-bottom\n')
    const rDel = await tool.execute({ path: 'del.txt', oldText: 'remove-this\n', newText: '' }, makeMockToolApi(dir, 16), BACKGROUND_CONTEXT)
    assert.equal(readFileSync(join(dir, 'del.txt'), 'utf8'), 'keep-top\nkeep-bottom\n')
    assert.equal((rDel.structuredOutput as unknown as EditToolResult).diff.removedLines, 1)

    // 6. Invalid UTF-8 rejected strictly on both local & remote without modifying file
    const badBytes = Buffer.from([0x68, 0x69, 0x20, 0xff, 0xfe, 0x0a])
    writeFileSync(join(dir, 'corrupt.bin'), badBytes)
    const lBad = await tool.execute({ path: 'corrupt.bin', oldText: 'hi', newText: 'bye' }, makeMockToolApi(dir, 17), BACKGROUND_CONTEXT)
    assert.equal(lBad.isError, true); assert.ok(textOf(lBad).includes('invalid UTF-8')); assert.deepEqual(readFileSync(join(dir, 'corrupt.bin')), badBytes)

    let remWrote = false
    const badRemEnv = { id: 'remote:s', cwd: '/remote', absolutePath: async (p: string) => ({ ok: true as const, value: p }), canonicalPath: async (p: string) => ({ ok: true as const, value: p }), readBinaryFile: async () => ({ ok: true as const, value: new Uint8Array(badBytes) }), writeFile: async () => { remWrote = true; return { ok: true as const, value: undefined } }, createDir: async () => ({ ok: true as const, value: undefined }) }
    const rBad = await createEditTool({ ...deps, nodeIdOf: () => 'strict', envFabric: { nodePlatformOf: () => 'linux', hubPlatform: () => process.platform, isOnline: () => true, envFor: () => badRemEnv, envForTarget: () => badRemEnv } as unknown as ExecutionTargetPort }).execute({ path: 'corrupt.bin', oldText: 'hi', newText: 'bye' }, makeMockToolApi('/remote', 18), BACKGROUND_CONTEXT)
    assert.equal(rBad.isError, true); assert.equal(remWrote, false); assert.ok(textOf(rBad).includes('invalid UTF-8'))
  })
})
