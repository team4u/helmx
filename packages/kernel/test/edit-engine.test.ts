/**
 * Unit & integration tests for `edit-engine.ts` and `createEditTool`:
 * dual-form input repair, BOM/mixed-EOL preservation, per-item fuzzy fallback & NFKC bounds,
 * `replaceAll` identifier-boundary guard, overlapping ambiguity, redacted diagnostics,
 * atomic multi-hunk `edits[]`, `artifact: true` registration, and strict UTF-8 rejection.
 */
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, it } from 'vitest'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { EDIT_TOOL_RESULT_SCHEMA, validateOrThrow, type EditToolResult } from '@helmx/protocol'
import { createEnvFabric } from '@helmx/envfabric'
import type { ExecutionTargetPort } from '@helmx/kernel'
import { ArtifactService, InMemoryArtifactRepository, SecretStash, ensureDataDir } from '../src/services/index.js'
import { createEditTool } from '../src/runtime/tools.js'
import { applyEditOperations, extractEditOperations, prepareEditArguments } from '../src/runtime/tools/edit-engine.js'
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

describe('edit-engine pure operations', () => {
  it('argument repair, BOM/mixed-EOL preservation, fuzzy/NFKC/overlap/replaceAll guards, and redacted diagnostics', () => {
    // Argument normalization & validation
    const fromJson = extractEditOperations({ path: 'a.ts', edits: JSON.stringify([{ oldText: 'a', newText: 'b' }]) })
    assert.ok(fromJson.ok); assert.deepEqual(fromJson.operations, [op('a', 'b')])
    assert.equal(((prepareEditArguments({ path: 'a.ts', edits: { oldText: 'x', newText: 'y', replaceAll: true } }) as { edits?: unknown[] }).edits ?? []).length, 1)
    const mixed = extractEditOperations({ path: 'a.ts', oldText: 'a', newText: 'b', edits: [{ oldText: 'c', newText: 'd' }] })
    assert.ok(!mixed.ok && mixed.error.includes('not both'))
    assert.equal(extractEditOperations({ path: 'a.ts', edits: [] }).ok, false)
    assert.equal(extractEditOperations({ path: 'a.ts', oldText: '', newText: 'x' }).ok, false)

    // BOM + mixed LF/CRLF/CR preservation
    const rMix = applyEditOperations('\uFEFFfirst\r\nsecond\nthird\rfourth\r\n', [op('second', 'SECOND_A\nSECOND_B')], '/r/m.txt', (t) => t)
    assert.ok(rMix.ok && rMix.updatedFileContent === '\uFEFFfirst\r\nSECOND_A\nSECOND_B\nthird\rfourth\r\n')
    const rCrlf = applyEditOperations('line1\r\nline2\r\nline3\r\n', [op('line1\nline2', 'L1\nL2\nL2b')], '/r/w.txt', (t) => t)
    assert.ok(rCrlf.ok && rCrlf.updatedFileContent === 'L1\r\nL2\r\nL2b\r\nline3\r\n')

    // Fuzzy matching: trailing spaces, cross-newline, trailing blank line, same-line replaceAll, NFKC bounds
    const rFuz = applyEditOperations('const a = “hi”  \nconst b = 1\nconst c = 2  \n', [op('const a = "hi"', 'const a = "bye"'), op('const b = 1', 'const b = 10')], '/r/f.ts', (t) => t)
    assert.ok(rFuz.ok && rFuz.updatedFileContent === 'const a = "bye"  \nconst b = 10\nconst c = 2  \n')
    const rSame = applyEditOperations('const greeting = “hi”  \t\nkeep();\n', [op('const greeting = "hi"', 'const greeting = "yo"')], '/r/s.ts', (t) => t)
    assert.ok(rSame.ok && rSame.updatedFileContent === 'const greeting = "yo"  \t\nkeep();\n')
    const rMulti = applyEditOperations('line1  \nline2   \nline3\n', [op('line1\nline2', 'L1\nL2')], '/r/m.ts', (t) => t)
    assert.ok(rMulti.ok && rMulti.updatedFileContent === 'L1\nL2   \nline3\n')
    const rBlank = applyEditOperations('alpha  \n“target”\n   ', [op('"target"', '"ok"')], '/r/b.ts', (t) => t)
    assert.ok(rBlank.ok && rBlank.updatedFileContent === 'alpha  \n"ok"\n   ')
    const rAll = applyEditOperations('let s = “a” + “a”\n', [op('"a"', '"b"', true)], '/r/a.ts', (t) => t)
    assert.ok(rAll.ok && rAll.totalReplacements === 2 && rAll.updatedFileContent === 'let s = "b" + "b"\n')
    for (const half of ['f', 'i', '2']) assert.equal(applyEditOperations('ﬁle ㎡\n', [op(half, 'X')], '/r/n.ts', (t) => t).ok, false)
    const rUnit = applyEditOperations('ﬁle ㎡\n', [op('m2', 'sqm')], '/r/n.ts', (t) => t)
    assert.ok(rUnit.ok && rUnit.updatedFileContent === 'ﬁle sqm\n')

    // replaceAll identifier boundary guard + overlapping edits + overlapping ambiguity (exact & fuzzy)
    const ctxSrc = 'const x: Context = createContext()\nconst y: Context = defaultContext()\n'
    const blk = applyEditOperations(ctxSrc, [op('Context', 'AppContext', true, false)], '/r/c.ts', (t) => t)
    assert.ok(!blk.ok && blk.error.includes('embedded inside identifier') && blk.error.includes('createContext') && blk.error.includes('allowEmbeddedMatch: true'))
    const okEmb = applyEditOperations(ctxSrc, [op('Context', 'AppContext', true, true)], '/r/c.ts', (t) => t)
    assert.ok(okEmb.ok && okEmb.totalReplacements === 4 && okEmb.updatedFileContent === 'const x: AppContext = createAppContext()\nconst y: AppContext = defaultAppContext()\n')
    const okStand = applyEditOperations('function f(Context: number) {\n  return Context + 1\n}\n', [op('Context', 'Ctx', true, false)], '/r/s.ts', (t) => t)
    assert.ok(okStand.ok && okStand.updatedFileContent.includes('return Ctx + 1'))

    const ovEdits = applyEditOperations('alpha beta gamma\n', [op('alpha beta', 'A'), op('beta gamma', 'B')], '/r/o.txt', (t) => t)
    assert.ok(!ovEdits.ok && ovEdits.error.includes('overlap'))
    const exOv = applyEditOperations('aaa\n', [op('aa', 'bb')], '/r/o.txt', (t) => t)
    assert.ok(!exOv.ok && exOv.error.includes('appeared 2 times'))
    const fzOv = applyEditOperations('“aa” -> aaa\n', [op('aa', 'bb')], '/r/o.txt', (t) => t)
    assert.ok(!fzOv.ok && fzOv.error.includes('appeared 3 times'))
    const ovAll = applyEditOperations('aaa\n', [op('aa', 'bb', true, true)], '/r/o.txt', (t) => t)
    assert.ok(ovAll.ok && ovAll.totalReplacements === 1 && ovAll.updatedFileContent === 'bba\n')

    // Redacted near-miss & ambiguous diagnostics
    const sec = 'tok-edit-diag-999'; const redact = (t: string) => t.replaceAll(sec, '[REDACTED]')
    const miss = applyEditOperations(`header\nconst key = "${sec}"\nconst\u200Bval = 42\n`, [op(`const key = "${sec}"\nconstval = 42`, 'x')], '/r/i.ts', redact)
    assert.ok(!miss.ok && miss.error.includes('Closest match near line 3') && miss.error.includes('zero-width character') && !miss.error.includes(sec))
    const dup = applyEditOperations(`head\n${sec} dupBlock()\nendA\nmid\n${sec} dupBlock()\nendB\n`, [op(`${sec} dupBlock()`, 'x')], '/r/d.ts', redact)
    assert.ok(!dup.ok && dup.error.includes('appeared 2 times') && dup.error.includes('Match 1 (line 2)') && dup.error.includes('Match 2 (line 5)') && dup.error.includes('[REDACTED]') && !dup.error.includes(sec))
  })
})

describe('createEditTool E2E: multi-hunk edits[], artifact registration, remote node, deletion, and strict UTF-8', () => {
  it('batched CRLF edits[], artifact true/false/omitted/error/remote, empty deletion, and invalid UTF-8 rejection', async () => {
    const dir = join(rootDir, 'e2e')
    const stash = new SecretStash(); const sec = 'sk-edit-art-err-secret-777'; stash.addRedaction(sec)
    const { deps, artifacts } = await makeDepsWithArtifacts(dir, stash)
    const tool = createEditTool(deps)

    // 1. Batched multi-hunk edits[] on BOM+CRLF file
    const appFile = join(dir, 'app.ts')
    writeFileSync(appFile, `\uFEFF${Array.from({ length: 40 }, (_, i) => `line-${i + 1}`).join('\r\n')}\r\n`, 'utf8')
    const rBatch = await tool.execute({ path: 'app.ts', edits: JSON.stringify([{ oldText: 'line-2\nline-3', newText: 'line-2-new\nline-2b-new\nline-3-new' }, { oldText: 'line-35', newText: 'line-35-new' }]) } as never, makeMockToolApi(dir), BACKGROUND_CONTEXT)
    const sBatch = rBatch.structuredOutput as unknown as EditToolResult
    validateOrThrow(EDIT_TOOL_RESULT_SCHEMA, sBatch, 'batch')
    assert.deepEqual(rBatch.details, sBatch); assert.equal(sBatch.diff.addedLines, 4); assert.equal(sBatch.diff.removedLines, 3)
    assert.equal((sBatch.diff.rows.find((r) => r.kind === 'add' && r.text === 'line-35-new') as { newLine: number }).newLine, 36)
    const appDisk = readFileSync(appFile, 'utf8')
    assert.ok(appDisk.startsWith('\uFEFF') && !appDisk.replace(/\r\n/g, '').includes('\n'))

    // 2. artifact: true registers artifact & emits line; omitted/false do not
    mkdirSync(join(dir, 'reports'), { recursive: true })
    const rep = join(dir, 'reports', 'summary.md'); writeFileSync(rep, '\uFEFF# Title\r\nold line\r\nfooter\r\n', 'utf8')
    const rArt = await tool.execute({ path: 'reports/summary.md', oldText: 'old line', newText: 'new line', artifact: true }, makeMockToolApi(dir, 11), BACKGROUND_CONTEXT)
    const sArt = rArt.structuredOutput as unknown as EditToolResult
    validateOrThrow(EDIT_TOOL_RESULT_SCHEMA, sArt, 'art')
    assert.equal(textOf(rArt), `edit_ok: ${rep} (node local, replaced 1 occurrence)\n[Artifact] id=${sArt.artifactId} name=summary.md`)
    assert.equal(await artifacts.readContent(sArt.artifactId!), '\uFEFF# Title\r\nnew line\r\nfooter\r\n')

    writeFileSync(join(dir, 'plain.txt'), 'alpha\nbeta\n')
    for (const [oldText, newText, extra] of [['alpha', 'ALPHA', {}], ['beta', 'BETA', { artifact: false }]] as const) {
      const r = await tool.execute({ path: 'plain.txt', oldText, newText, ...extra }, makeMockToolApi(dir, 12), BACKGROUND_CONTEXT)
      assert.doesNotMatch(textOf(r), /\[Artifact\]/)
      assert.equal(Object.hasOwn(r.structuredOutput as object, 'artifactId'), false)
    }
    assert.equal((await artifacts.list(12)).length, 0)

    // 3. writeUploaded undefined fails before IO; writeUploaded throwing redacts secret after disk update
    writeFileSync(join(dir, 'untouched.txt'), 'keep-me\n')
    const noUpTool = createEditTool({ ...deps, artifacts: { ...deps.artifacts, writeUploaded: undefined } })
    const rNoUp = await noUpTool.execute({ path: 'untouched.txt', oldText: 'keep-me', newText: 'changed', artifact: true }, makeMockToolApi(dir, 13), BACKGROUND_CONTEXT)
    assert.equal(rNoUp.isError, true); assert.ok(textOf(rNoUp).includes('does not support writeUploaded')); assert.equal(readFileSync(join(dir, 'untouched.txt'), 'utf8'), 'keep-me\n')

    writeFileSync(join(dir, 'partial.txt'), 'before\n')
    const thrTool = createEditTool({ ...deps, artifacts: { ...deps.artifacts, writeUploaded: async () => { throw new Error(`store fail: ${sec}`) } } })
    const rThr = await thrTool.execute({ path: 'partial.txt', oldText: 'before', newText: 'after', artifact: true }, makeMockToolApi(dir, 14), BACKGROUND_CONTEXT)
    assert.equal(rThr.isError, true); assert.ok(textOf(rThr).includes('[REDACTED]') && !textOf(rThr).includes(sec)); assert.equal(readFileSync(join(dir, 'partial.txt'), 'utf8'), 'after\n')

    // 4. Remote node artifact: true + deletion with empty newText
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

    // 5. Invalid UTF-8 rejected strictly on both local & remote without modifying file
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
