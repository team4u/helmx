/** Tool-level behavior. Shared argument and matching rules are tested in @helmx/env-io. */
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, realpathSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, it } from 'vitest'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { EDIT_TOOL_RESULT_SCHEMA, validateOrThrow, type EditToolResult } from '@helmx/protocol'
import { createEnvFabric } from '@helmx/envfabric'
import type { ExecutionTargetPort } from '@helmx/kernel'
import { ArtifactService, InMemoryArtifactRepository, SecretStash, ensureDataDir } from '../src/services/index.js'
import { createEditTool } from '../src/runtime/tools.js'
import { computeMultiEditDiff } from '../src/runtime/tool-edit-diff.js'
import { EDIT_MODEL_DIFF_MAX_BYTES, EDIT_MODEL_DIFF_MAX_ROWS, editFidelityHints, formatCompactEditDiff } from '../src/runtime/tools/edit-result-text.js'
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

describe('formatCompactEditDiff (model-facing bounded diff text)', () => {
  const idRedact = (t: string) => t
  const diffOf = (orig: string, oldT: string, newT: string) => {
    const off = orig.indexOf(oldT)
    const updated = orig.slice(0, off) + newT + orig.slice(off + oldT.length)
    return computeMultiEditDiff(orig, updated, [{ matchOffset: off, replacedLength: oldT.length, insertedLength: newT.length }], idRedact)
  }
  it('renders one context line with updated numbers and strict row/byte bounds', () => {
    const orig = Array.from({ length: 12 }, (_, i) => `l${i + 1}`).join('\n') + '\n'
    const d = diffOf(orig, 'l7', 'L7')
    const text = formatCompactEditDiff(d)!
    assert.equal(text, ' 6 | l6\n-7 | l7\n+7 | L7\n 8 | l8')
    assert.ok(formatCompactEditDiff(diffOf(orig, 'l7', 'a\nb'))?.endsWith(' 9 | l8'))
    assert.equal(formatCompactEditDiff({ rows: [], addedLines: 0, removedLines: 0, truncated: false }), undefined)

    const big = Array.from({ length: 80 }, (_, i) => `row-${i + 1}-old`).join('\n') + '\n'
    const bigUpd = big.replace(/-old/g, '-new')
    const dBig = computeMultiEditDiff(big, bigUpd, [{ matchOffset: 0, replacedLength: big.length, insertedLength: bigUpd.length }], (t) => t)
    const bigText = formatCompactEditDiff(dBig)!
    assert.ok(bigText.split('\n').length <= EDIT_MODEL_DIFF_MAX_ROWS && Buffer.byteLength(bigText, 'utf8') <= EDIT_MODEL_DIFF_MAX_BYTES)
    assert.ok(bigText.includes('Diff truncated'))

    const long = 'x'.repeat(500)
    const dLong = diffOf(`head\n${long}\ntail\n`, long, `y${long.slice(1)}`)
    assert.ok(formatCompactEditDiff(dLong)!.includes(`-2 | x${'x'.repeat(158)}…`))
  })

  it('reports only high-confidence character changes, with new line numbers and a three-hint cap', () => {
    const old = 'hello\u200bWorld\nprice\u00a0= 1\ntitle “quoted”\ntrailing  '
    const next = 'helloWorld\nprice = 1\ntitle "quoted"\ntrailing'
    const hints = editFidelityHints(diffOf(old, old, next))
    assert.equal(hints.length, 3)
    assert.match(hints[0]!, /line 1.*U\+200B/)
    assert.match(hints[1]!, /line 2.*U\+00A0/)
    assert.match(hints[2]!, /line 3.*U\+201C/)
    assert.match(editFidelityHints(diffOf('keep  ', 'keep  ', 'keep'))[0]!, /U\+0020/)
    assert.deepEqual(editFidelityHints(diffOf('header\nprice\u00a0= 1', 'header', 'new header')), [])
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
    const batchHead = `edit_ok: ${appFile} (node local, +4 -3 lines)\nRevision: ${sBatch.revision}\n`
    const batchText = textOf(rBatch)
    assert.equal(batchText.startsWith(batchHead), true, batchText)
    assert.equal(batchText.includes(' 35 | line-34\n-35 | line-35\n+36 | line-35-new\n 37 | line-36'), true, batchText)
    const appDisk = readFileSync(appFile, 'utf8')
    assert.ok(appDisk.startsWith('\uFEFF') && !appDisk.replace(/\r\n/g, '').includes('\n'))

    // 2. Artifact true/false/omitted; noop reports explicitly, does not touch the file, still registers the artifact
    mkdirSync(join(dir, 'reports'), { recursive: true })
    const rep = join(dir, 'reports', 'summary.md'); writeFileSync(rep, '\uFEFF# Title\r\nold line\r\nfooter\r\n', 'utf8')
    const rArt = await tool.execute({ path: 'reports/summary.md', oldText: 'old line', newText: 'new line', artifact: true }, makeMockToolApi(dir, 11), BACKGROUND_CONTEXT)
    const sArt = rArt.structuredOutput as unknown as EditToolResult
    validateOrThrow(EDIT_TOOL_RESULT_SCHEMA, sArt, 'art')
    assert.equal(textOf(rArt), `edit_ok: ${rep} (node local, +1 -1 lines)\nRevision: ${sArt.revision}\n 1 | # Title\n-2 | old line\n+2 | new line\n 3 | footer\n[Artifact] id=${sArt.artifactId} name=summary.md`)
    assert.equal(await artifacts.readContent(sArt.artifactId!), '\uFEFF# Title\r\nnew line\r\nfooter\r\n')

    writeFileSync(join(dir, 'plain.txt'), 'alpha\nbeta\n')
    for (const [oldText, newText, extra] of [['alpha', 'ALPHA', {}], ['beta', 'BETA', { artifact: false }]] as const) {
      const r = await tool.execute({ path: 'plain.txt', oldText, newText, ...extra }, makeMockToolApi(dir, 12), BACKGROUND_CONTEXT)
      assert.doesNotMatch(textOf(r), /\[Artifact\]/)
      assert.equal(Object.hasOwn(r.structuredOutput as object, 'artifactId'), false)
    }
    assert.equal((await artifacts.list(12)).length, 0)

    const noopFile = join(dir, 'noop.txt'); writeFileSync(noopFile, 'keep-me\n')
    utimesSync(noopFile, 1, 1)
    const before = statSync(noopFile).mtimeMs
    const rNoop = await tool.execute({ path: 'noop.txt', oldText: 'keep-me', newText: 'keep-me', artifact: true }, makeMockToolApi(dir, 19), BACKGROUND_CONTEXT)
    const sNoop = rNoop.structuredOutput as unknown as EditToolResult
    validateOrThrow(EDIT_TOOL_RESULT_SCHEMA, sNoop, 'noop')
    assert.equal(sNoop.replaced, false); assert.deepEqual(sNoop.diff.rows, [])
    assert.equal(statSync(noopFile).mtimeMs, before)
    const noopHead = `edit_noop: ${noopFile} (node local, identical content, file untouched)\nRevision: ${sNoop.revision}\n[Artifact] id=`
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
