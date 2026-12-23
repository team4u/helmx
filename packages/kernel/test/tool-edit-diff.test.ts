/**
 * `computeMultiEditDiff` & `createEditTool` real diff tests: line numbers, ±3 context windows,
 * CRLF/EOF/empty-line/duplicate-context boundaries, zero-width insertion spans (line start, mid-line, EOF
 * with/without final newline, empty file, mixed batches), row/text/UTF-16/maxEditLength budgets,
 * multi-line & cross-window-boundary redaction, local/remote diff parity, and 64 KiB meta preflight.
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, it } from 'vitest'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import {
  EDIT_TOOL_RESULT_SCHEMA,
  TOOL_DIFF_MAX_ROWS,
  TOOL_DIFF_MAX_ROW_CHARS,
  TOOL_DIFF_MAX_TEXT_CHARS,
  TOOL_PRESENTATION_META_MAX_BYTES,
  validateOrThrow,
  type EditToolResult,
} from '@helmx/protocol'
import type { ExecutionTargetPort } from '@helmx/kernel'
import { computeMultiEditDiff, computeTextEditDiff } from '@helmx/env-io/text-edit-diff'
import { createEditTool } from '../src/runtime/tools.js'
import { ArtifactService, InMemoryArtifactRepository, SecretStash, ensureDataDir } from '../src/services/index.js'
import type { HelmxToolDeps } from '../src/runtime/tool-deps.js'
import { makeMockToolApi, makeTestToolDeps } from './helpers/tool-fixture.js'

const idRedact = (s: string) => s
const numbered = (n: number) => Array.from({ length: n }, (_, i) => `l${i + 1}`).join('\n') + '\n'
const diffOf = (orig: string, oldT: string, newT: string, redact = idRedact) => {
  const off = orig.indexOf(oldT); assert.ok(off >= 0)
  return computeMultiEditDiff(orig, orig.slice(0, off) + newT + orig.slice(off + oldT.length), [{ matchOffset: off, replacedLength: oldT.length, insertedLength: newT.length }], redact)
}
const checkSchema = (v: unknown): EditToolResult => { validateOrThrow(EDIT_TOOL_RESULT_SCHEMA, v, 'EDIT_TOOL_RESULT_SCHEMA'); return v as EditToolResult }

function makeRemoteEnv(files: Map<string, string>) {
  return {
    id: 'remote:test-node',
    absolutePath: async (p: string) => ({ ok: true as const, value: p }),
    joinPath: async (parts: string[]) => {
      const segs: string[] = []
      for (const s of parts.join('/').split('/')) { if (!s || s === '.') continue; if (s === '..') segs.pop(); else segs.push(s) }
      return { ok: true as const, value: '/' + segs.join('/') }
    },
    canonicalPath: async (p: string) => (files.has(p) ? { ok: true as const, value: p } : { ok: false as const, error: { code: 'not_found', message: `ENOENT: ${p}` } }),
    readTextFile: async (p: string) => { const c = files.get(p); return c === undefined ? { ok: false as const, error: { code: 'not_found', message: `ENOENT: ${p}` } } : { ok: true as const, value: c } },
    writeFile: async (p: string, c: string) => { files.set(p, c); return { ok: true as const, value: void 0 } },
    createDir: async () => ({ ok: true as const, value: void 0 }),
  }
}
const stubFabric = (env: unknown): ExecutionTargetPort => ({
  envFor: () => env as never, envForTarget: () => env as never, isOnline: () => true, waitForOnline: async () => true,
  getNodeHubUrl: () => 'http://10.0.0.5:3202', hubPlatform: () => process.platform, nodePlatformOf: () => undefined, evictConversation: () => undefined,
}) as never

let rootDir: string
beforeAll(() => { rootDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'helmx-edit-diff-'))) })
afterAll(() => { rmSync(rootDir, { recursive: true, force: true }) })

describe('computeMultiEditDiff pure function', () => {
  it('line numbers, ±3 context windows, multi-line & pure deletions, CRLF/EOF/empty-line/duplicate-context boundaries', () => {
    const d1 = diffOf(numbered(12), 'l7', 'L7')
    assert.equal(d1.truncated, false); assert.equal(d1.addedLines, 1); assert.equal(d1.removedLines, 1); assert.equal(d1.firstChangedLine, 7)
    assert.deepEqual(d1.rows, [
      { kind: 'context', oldLine: 4, newLine: 4, text: 'l4' }, { kind: 'context', oldLine: 5, newLine: 5, text: 'l5' },
      { kind: 'context', oldLine: 6, newLine: 6, text: 'l6' }, { kind: 'remove', oldLine: 7, text: 'l7' },
      { kind: 'add', newLine: 7, text: 'L7' }, { kind: 'context', oldLine: 8, newLine: 8, text: 'l8' },
      { kind: 'context', oldLine: 9, newLine: 9, text: 'l9' }, { kind: 'context', oldLine: 10, newLine: 10, text: 'l10' },
    ])

    // Large prefix scan & start-of-file clamping
    const d100 = diffOf(numbered(120), 'l100', 'CHANGED')
    assert.equal(d100.firstChangedLine, 100)
    assert.equal((d100.rows[0] as { oldLine: number }).oldLine, 97); assert.equal((d100.rows.at(-1) as { oldLine: number }).oldLine, 103)
    const dHead = diffOf(numbered(8), 'l1', 'FIRST')
    assert.equal(dHead.firstChangedLine, 1); assert.equal((dHead.rows.at(-1) as { oldLine: number }).oldLine, 4)

    // Multi-line replace & shifted trailing context
    const dMul = diffOf(numbered(12), 'l5\nl6\n', 'n1\nn2\nn3\n')
    assert.equal(dMul.addedLines, 3); assert.equal(dMul.removedLines, 2); assert.equal(dMul.firstChangedLine, 5)
    assert.deepEqual((dMul.rows.filter((r) => r.kind === 'context' && r.oldLine >= 7) as Array<{ oldLine: number; newLine: number }>).map((r) => [r.oldLine, r.newLine]), [[7, 8], [8, 9], [9, 10]])

    // Pure deletions (middle, EOF, whole file)
    const dDel = diffOf('1\n2\n3\n4\n5\n', '3\n', '')
    assert.equal(dDel.addedLines, 0); assert.equal(dDel.removedLines, 1); assert.equal(dDel.firstChangedLine, 3)
    assert.equal(diffOf('a\nb\nc\n', 'c\n', '').firstChangedLine, 2)
    assert.equal(diffOf('a\nb\n', 'a\nb\n', '').firstChangedLine, 1)

    // CRLF, mixed CRLF/LF, no trailing newline, trailing newline intro, trailing blank lines, duplicate context, inline insert
    const dCr = diffOf('a\r\nb\r\nc\r\n', 'b', 'B')
    assert.ok(dCr.rows.every((r) => !r.text.includes('\r') && !r.text.includes('\n')))
    assert.equal(dCr.firstChangedLine, 2)
    assert.equal(diffOf('x\r\ny\nz', 'x', 'X').rows.length, 4)
    assert.equal(diffOf('a\nb\nc', 'c', 'C').firstChangedLine, 3)
    const dIntro = diffOf('a\nb\nc', 'c', 'c\n'); assert.equal(dIntro.removedLines, 1); assert.ok(dIntro.addedLines >= 1)
    const dBlank = diffOf('a\nb\n\n\n', 'b\n\n\n', 'B\n'); assert.equal(dBlank.removedLines, 3); assert.equal(dBlank.addedLines, 1)
    assert.deepEqual(diffOf('r\nr\nr\nTARGET\nr\nr\nr\n', 'TARGET', 'DONE').rows.filter((r) => r.kind === 'context').map((r) => r.oldLine), [1, 2, 3, 5, 6, 7])
    assert.equal(diffOf('alpha\nbeta\n', 'beta', 'bbeta').firstChangedLine, 2)
  })

  it('budgets (row chars, UTF-16 surrogates, row cap, text cap, maxEditLength, sparse, distant 10k) and preconditions', () => {
    const long = 'x'.repeat(9_000)
    const dLong = diffOf(`head\n${long}\ntail\n`, long, long.replace(/^x/, 'y'))
    assert.equal(dLong.truncated, true)
    assert.ok(dLong.rows.filter((r) => r.kind !== 'context').every((r) => r.text.length <= TOOL_DIFF_MAX_ROW_CHARS && !r.text.includes('\n')))

    const dEmoji = diffOf(`${'x' + '😊'.repeat(3_000)}\n`, 'x😊', 'x🚀')
    assert.equal(dEmoji.truncated, true)
    for (const r of dEmoji.rows.filter((x) => x.kind !== 'context')) {
      const last = r.text.charCodeAt(r.text.length - 1); assert.equal(last >= 0xd800 && last <= 0xdbff, false)
    }

    for (const count of [200, 800, 2_100]) {
      const o = Array.from({ length: count }, (_, i) => `old-${i}`).join('\n') + '\n'
      const n = Array.from({ length: count }, (_, i) => `new-${i}`).join('\n') + '\n'
      const d = diffOf(`head\n${o}tail\n`, o, n)
      assert.equal(d.truncated, true); assert.equal(d.removedLines, count); assert.equal(d.addedLines, count)
      assert.equal(d.rows.length, TOOL_DIFF_MAX_ROWS); assert.equal(d.firstChangedLine, 2)
    }

    const line1k = 'c'.repeat(1_000)
    const o60 = Array.from({ length: 60 }, (_, i) => `${line1k}-o-${i}`).join('\n') + '\n'
    const n60 = Array.from({ length: 60 }, (_, i) => `${line1k}-n-${i}`).join('\n') + '\n'
    const dTxt = diffOf(o60, o60, n60)
    assert.equal(dTxt.truncated, true); assert.ok(dTxt.rows.reduce((s, r) => s + r.text.length, 0) <= TOOL_DIFF_MAX_TEXT_CHARS && dTxt.rows.length < 60)

    assert.deepEqual(diffOf(numbered(10), 'l4', 'l4'), { rows: [], addedLines: 0, removedLines: 0, firstChangedLine: 4, truncated: false })
    for (const edits of [[{ matchOffset: 3, replacedLength: 2, insertedLength: 2 }], [{ matchOffset: -1, replacedLength: 1, insertedLength: 1 }], [{ matchOffset: 4, replacedLength: 0, insertedLength: 0 }], [{ matchOffset: 1, replacedLength: 0, insertedLength: 1 }], [{ matchOffset: 1, replacedLength: 1, insertedLength: 1 }, { matchOffset: 1, replacedLength: 0, insertedLength: 0 }], []]) {
      assert.throws(() => computeMultiEditDiff('abc', 'abc', edits, idRedact), /Edit diff precondition failed/)
    }
    assert.deepEqual(computeMultiEditDiff('abc', 'abc', [{ matchOffset: 3, replacedLength: 0, insertedLength: 0 }], idRedact), { rows: [], addedLines: 0, removedLines: 0, firstChangedLine: 1, truncated: false })

    // Sparse two-hunk + 10k-line distant dual edits
    const orig400 = Array.from({ length: 400 }, (_, i) => `line-${i + 1}`).join('\n') + '\n'
    const upd400 = orig400.replace('line-20\n', 'changed-20\n').replace('line-380\n', 'changed-380\n')
    const dSparse = computeMultiEditDiff(orig400, upd400, [{ matchOffset: 0, replacedLength: orig400.length, insertedLength: upd400.length }], idRedact)
    assert.equal(dSparse.truncated, false); assert.equal(dSparse.rows.length, 16)
    assert.deepEqual(dSparse.rows.filter((r) => r.kind === 'context').map((r) => r.oldLine), [17, 18, 19, 21, 22, 23, 377, 378, 379, 381, 382, 383])

    const orig10k = Array.from({ length: 10_000 }, (_, i) => `row-${i + 1}`).join('\n') + '\n'
    const off1 = orig10k.indexOf('row-5'); const off2 = orig10k.indexOf('row-9995')
    const upd10k = orig10k.slice(0, off1) + 'row-5-a\nrow-5-b' + orig10k.slice(off1 + 5, off2) + 'row-9995-updated' + orig10k.slice(off2 + 8)
    const d10k = computeMultiEditDiff(orig10k, upd10k, [{ matchOffset: off1, replacedLength: 5, insertedLength: 15 }, { matchOffset: off2, replacedLength: 8, insertedLength: 16 }], idRedact)
    assert.equal(d10k.truncated, false); assert.equal(d10k.removedLines, 2); assert.equal(d10k.addedLines, 3)
    assert.equal((d10k.rows.find((r) => r.kind === 'add' && r.text === 'row-9995-updated') as { newLine: number }).newLine, 9_996)
    checkSchema({ path: '/huge.txt', nodeId: 'local', replaced: true, diff: d10k })
  })

  it('zero-width spans (pure insertions): before a line, mid-line, EOF with / without final newline, empty file, mixed with replacements', () => {
    const ins = (orig: string, at: number, text: string) => computeMultiEditDiff(orig, orig.slice(0, at) + text + orig.slice(at), [{ matchOffset: at, replacedLength: 0, insertedLength: text.length }], idRedact)
    assert.deepEqual(ins('l1\nl2\nl3\n', 3, 'x\n'), {
      rows: [
        { kind: 'context', oldLine: 1, newLine: 1, text: 'l1' },
        { kind: 'add', newLine: 2, text: 'x' },
        { kind: 'context', oldLine: 2, newLine: 3, text: 'l2' },
        { kind: 'context', oldLine: 3, newLine: 4, text: 'l3' },
      ],
      addedLines: 1, removedLines: 0, firstChangedLine: 2, truncated: false,
    })
    const dEofNl = ins('a\nb\n', 4, 'c\nd')
    assert.deepEqual(dEofNl.rows, [
      { kind: 'context', oldLine: 1, newLine: 1, text: 'a' }, { kind: 'context', oldLine: 2, newLine: 2, text: 'b' },
      { kind: 'add', newLine: 3, text: 'c' }, { kind: 'add', newLine: 4, text: 'd' },
    ])
    assert.equal(dEofNl.firstChangedLine, 3); assert.equal(dEofNl.removedLines, 0)
    // An unterminated last line is closed before the block, so the terminator change shows as a line replacement plus the new line.
    const dEofNoNl = ins('a\nb', 3, '\nc')
    assert.deepEqual(dEofNoNl.rows, [
      { kind: 'context', oldLine: 1, newLine: 1, text: 'a' }, { kind: 'remove', oldLine: 2, text: 'b' },
      { kind: 'add', newLine: 2, text: 'b' }, { kind: 'add', newLine: 3, text: 'c' },
    ])
    assert.equal(dEofNoNl.firstChangedLine, 2)
    assert.deepEqual(ins('alpha beta\n', 6, 'xx ').rows, [{ kind: 'remove', oldLine: 1, text: 'alpha beta' }, { kind: 'add', newLine: 1, text: 'alpha xx beta' }])
    assert.deepEqual(ins('', 0, 'x\n'), { rows: [{ kind: 'add', newLine: 1, text: 'x' }], addedLines: 1, removedLines: 0, firstChangedLine: 1, truncated: false })
    // ±3 context on both sides of the inserted line: the following window starts at the line the insertion precedes.
    assert.deepEqual(ins('r\nr\nr\nTARGET\nr\nr\nr\n', 6, 'NEW\n').rows.map((r) => (r.kind === 'add' ? `+${r.newLine}` : r.kind === 'remove' ? `-${r.oldLine}` : ` ${r.oldLine}`)), [' 1', ' 2', ' 3', '+4', ' 4', ' 5', ' 6'])

    // Mixed batch: a replacement, a zero-width insertion right at its end, and a later EOF insertion; line numbers stay global.
    const orig = 'a\nb\nc\nd\n'
    const updated = 'a\nB\nx\nc\nd\ne\n'
    const mixed = computeMultiEditDiff(orig, updated, [{ matchOffset: 2, replacedLength: 1, insertedLength: 1 }, { matchOffset: 4, replacedLength: 0, insertedLength: 2 }, { matchOffset: 8, replacedLength: 0, insertedLength: 2 }], idRedact)
    assert.equal(mixed.addedLines, 3); assert.equal(mixed.removedLines, 1); assert.equal(mixed.firstChangedLine, 2)
    assert.deepEqual(mixed.rows.filter((r) => r.kind !== 'context'), [
      { kind: 'remove', oldLine: 2, text: 'b' }, { kind: 'add', newLine: 2, text: 'B' },
      { kind: 'add', newLine: 3, text: 'x' }, { kind: 'add', newLine: 6, text: 'e' },
    ])
    checkSchema({ path: '/f.txt', nodeId: 'local', replaced: true, diff: mixed })
  })

  it('redaction: single-line, multi-line line-count shift fallback, cross-window-boundary, and out-of-window secret', () => {
    const plain = diffOf('l1\nl2 token=s3cret-value\nl3\n', 'l2', 'L2')
    const masked = diffOf('l1\nl2 token=s3cret-value\nl3\n', 'l2', 'L2', (t) => t.split('s3cret-value').join('[REDACTED]'))
    assert.equal(masked.truncated, false); assert.equal(masked.firstChangedLine, plain.firstChangedLine)
    assert.ok(!JSON.stringify(masked).includes('s3cret-value') && JSON.stringify(masked).includes('[REDACTED]'))

    const multi = diffOf('a\nHEAD\nTAIL\nb\n', 'b', 'B', (t) => t.split('HEAD\nTAIL').join('[X]'))
    assert.equal(multi.truncated, true); assert.deepEqual(multi.rows, []); assert.equal(multi.firstChangedLine, 4)
    assert.equal(JSON.stringify(multi).includes('HEAD') || JSON.stringify(multi).includes('TAIL'), false)

    const cross = diffOf('l1\npre BOUNDARY-HEAD\nBOUNDARY-TAIL l3\nl4\nl5\nl6\nl7\nl8\nl9\nl10\n', 'l6', 'L6', (t) => t.split('BOUNDARY-HEAD\nBOUNDARY-TAIL').join('[X]'))
    assert.equal(cross.truncated, true); assert.deepEqual(cross.rows, []); assert.equal(cross.firstChangedLine, 6)
    assert.equal(JSON.stringify(cross).includes('BOUNDARY-TAIL'), false)

    const outside = diffOf('secret-line=s3cret\nl2\nl3\nl4\nl5\nl6\nl7\nl8\n', 'l5', 'L5', (t) => t.split('s3cret').join('[R]'))
    assert.equal(outside.truncated, false); assert.equal(JSON.stringify(outside).includes('s3cret'), false)
    assert.ok(outside.rows.every((r) => !r.text.includes('[R]')))
  })
})

describe('createEditTool local/remote diff parity, redaction, and 64 KiB budget preflight', () => {
  it('keeps sparse edits in a large file and caps rows for a larger batch', async () => {
    const dir = join(rootDir, 'large-edit')
    await ensureDataDir(dir)
    const tool = createEditTool(await makeTestToolDeps(dir))
    const api = makeMockToolApi(dir)
    const lines = Array.from({ length: 840 }, (_, index) => `line ${index + 1}: ${'x'.repeat(55)}`)
    writeFileSync(join(dir, 'large.txt'), `${lines.join('\n')}\n`)

    const sparse = checkSchema((await tool.execute({
      path: 'large.txt', edits: [35, 799].map((index) => ({ oldText: lines[index]!, newText: `changed ${index + 1}` })),
    }, api, BACKGROUND_CONTEXT)).details).diff
    assert.deepEqual([sparse.addedLines, sparse.removedLines, sparse.firstChangedLine, sparse.truncated], [2, 2, 36, false])
    assert.deepEqual(sparse.rows.filter((row) => row.kind === 'add'), [
      { kind: 'add', newLine: 36, text: 'changed 36' },
      { kind: 'add', newLine: 800, text: 'changed 800' },
    ])

    const edits = Array.from({ length: 32 }, (_, index) => {
      const lineIndex = 9 + index * 20
      return { oldText: lines[lineIndex]!, newText: `changed ${lineIndex + 1}` }
    })
    const batch = checkSchema((await tool.execute({ path: 'large.txt', edits }, api, BACKGROUND_CONTEXT)).details).diff
    assert.deepEqual([batch.addedLines, batch.removedLines, batch.firstChangedLine, batch.truncated], [32, 32, 10, true])
    assert.equal(batch.rows.length, TOOL_DIFF_MAX_ROWS)
  })

  it('measures the redacted metadata fields independently of display text', () => {
    const secret = 'x'.repeat(512)
    const redact = (text: string) => text.replaceAll(secret, '[REDACTED]')
    const original = `before ${secret}\n`
    const updated = `after ${secret}\n`
    const diff = computeTextEditDiff(original, updated, redact, {
      maxDetailsBytes: 512,
      detailsEnvelope: { path: `/workspace/${secret}.txt`, nodeId: secret, artifactId: `artifact-${secret}` },
    })
    assert.equal(diff.truncated, false)
    assert.deepEqual(diff.rows, [
      { kind: 'remove', oldLine: 1, text: 'before [REDACTED]' },
      { kind: 'add', newLine: 1, text: 'after [REDACTED]' },
    ])
  })

  it('local literal write ($&), error paths, SecretStash redaction, remote parity, CJK budget, and extreme-path preflight', async () => {
    const dir = join(rootDir, 'tool-all'); mkdirSync(dir, { recursive: true })
    const stash = new SecretStash(); stash.addRedaction('hunter2-super-secret')
    await ensureDataDir(dir)
    const deps: HelmxToolDeps = { ...(await makeTestToolDeps(dir)), redact: (t) => stash.redact(t), artifacts: new ArtifactService(dir, new InMemoryArtifactRepository(), stash) }
    const tool = createEditTool(deps)

    // Literal $& write + schema parity on details
    const code = join(dir, 'code.ts'); writeFileSync(code, 'alpha\nbeta gamma\nomega\n')
    const rOk = await tool.execute({ path: 'code.ts', oldText: 'beta gamma', newText: 'BETA $& \\1' }, makeMockToolApi(dir), BACKGROUND_CONTEXT)
    const sOk = checkSchema(rOk.structuredOutput)
    assert.deepEqual(checkSchema(rOk.details), sOk); assert.equal(readFileSync(code, 'utf8'), 'alpha\nBETA $& \\1\nomega\n')

    // Missing / duplicate leave file untouched
    const dup = join(dir, 'dup.txt'); writeFileSync(dup, 'a\nsame\nb\nsame\nc\n')
    for (const oldText of ['nope', 'same\n']) {
      const r = await tool.execute({ path: 'dup.txt', oldText, newText: 'x' }, makeMockToolApi(dir), BACKGROUND_CONTEXT)
      assert.equal(r.isError, true)
      assert.equal((r.structuredOutput as { error: { code: string } }).error.code, oldText === 'nope' ? 'not_found' : 'ambiguous')
    }
    assert.equal(readFileSync(dup, 'utf8'), 'a\nsame\nb\nsame\nc\n')

    // SecretStash redaction on oversized row
    writeFileSync(join(dir, 'env.txt'), `# config\nkey=hunter2-super-secret ${'p'.repeat(6_000)}\nend\n`)
    const rSec = await tool.execute({ path: 'env.txt', oldText: '# config', newText: '# changed' }, makeMockToolApi(dir), BACKGROUND_CONTEXT)
    const sSec = checkSchema(rSec.structuredOutput)
    assert.ok(!JSON.stringify(sSec).includes('hunter2-super-secret') && !JSON.stringify(rSec.details).includes('hunter2-super-secret') && JSON.stringify(sSec).includes('[REDACTED]') && sSec.diff.truncated)

    // Local vs remote exact diff parity & remote missing error
    const content = 'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\n'
    writeFileSync(join(dir, 'same.txt'), content)
    const locRes = checkSchema((await tool.execute({ path: 'same.txt', oldText: 'five', newText: 'FIVE' }, makeMockToolApi(dir), BACKGROUND_CONTEXT)).structuredOutput)
    const files = new Map([['/workspace/same.txt', content], ['/workspace/x.txt', 'a\nb\n']])
    const remTool = createEditTool({ ...deps, envFabric: stubFabric(makeRemoteEnv(files)), nodeIdOf: () => 'test-node' })
    const remRes = checkSchema((await remTool.execute({ path: 'same.txt', oldText: 'five', newText: 'FIVE' }, makeMockToolApi('/workspace'), BACKGROUND_CONTEXT)).structuredOutput)
    assert.deepEqual(remRes.diff, locRes.diff); assert.equal(remRes.nodeId, 'test-node'); assert.equal(files.get('/workspace/same.txt'), content.replace('five', 'FIVE'))
    assert.equal((await remTool.execute({ path: 'x.txt', oldText: 'zzz', newText: 'y' }, makeMockToolApi('/workspace'), BACKGROUND_CONTEXT)).isError, true)

    // 64 KiB CJK/escaped budget & extreme-path preflight aborts before writeFile
    const esc = '\u0001"\\中'.repeat(900); const origEsc = `${esc}\n`.repeat(12); const updEsc = `${'替换行\u0002'.repeat(900)}\n`.repeat(12)
    const dEsc = computeMultiEditDiff(origEsc, updEsc, [{ matchOffset: 0, replacedLength: origEsc.length, insertedLength: updEsc.length }], idRedact, { detailsEnvelope: { path: '/ws/e.txt', nodeId: 'local' } })
    assert.equal(dEsc.truncated, true)
    assert.ok(Buffer.byteLength(JSON.stringify({ path: '/ws/e.txt', nodeId: 'local', replaced: true, diff: dEsc }), 'utf8') <= 64 * 1024)

    const origLine = '旧'.repeat(3_500); const newLine = '新'.repeat(3_500)
    writeFileSync(join(dir, 'cjk.txt'), `${origLine}\n`.repeat(4), 'utf8')
    const cjkRes = await tool.execute({ path: 'cjk.txt', oldText: origLine, newText: newLine, replaceAll: true }, makeMockToolApi(dir), BACKGROUND_CONTEXT)
    const cjkDetails = checkSchema(cjkRes.details)
    assert.ok(cjkDetails.diff.rows.some((row) => row.kind === 'remove' && row.text === origLine))
    assert.ok(cjkDetails.diff.rows.some((row) => row.kind === 'add' && row.text === newLine))
    assert.deepEqual([cjkDetails.diff.addedLines, cjkDetails.diff.removedLines, cjkDetails.diff.firstChangedLine], [4, 4, 1])
    assert.equal(cjkDetails.diff.truncated, true)
    assert.ok(Buffer.byteLength(JSON.stringify(cjkDetails), 'utf8') <= TOOL_PRESENTATION_META_MAX_BYTES)

    const extremePath = `/workspace/${'p'.repeat(65_600)}.txt`
    const exFiles = new Map([[extremePath, 'before\n']])
    let writes = 0
    const inner = makeRemoteEnv(exFiles)
    const tracked = { ...inner, writeFile: async (p: string, c: string) => { writes++; return inner.writeFile(p, c) } }
    const exFail = await createEditTool({ ...deps, envFabric: stubFabric(tracked), nodeIdOf: () => 'test-node' }).execute({ path: extremePath, oldText: 'before', newText: 'after' }, makeMockToolApi('/workspace'), BACKGROUND_CONTEXT)
    assert.equal(exFail.isError, true); assert.equal(writes, 0); assert.equal(exFiles.get(extremePath), 'before\n')
  })
})
