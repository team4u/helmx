/**
 * `read editable: true` — the numbered view with a stateless revision over the shared strict snapshot
 * (`edit-revision.ts`, `file-env.ts`): revision framing, the line model (BOM / CR / LF / CRLF / empty file /
 * trailing newline), cap-bounded pagination whose complete text stays within 2000 lines / 50 KiB, local and remote
 * nodes (including symlinks and `restrictToCwd`), redaction and binary refusal, and the untouched default read.
 */
import assert from 'node:assert/strict'
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, it } from 'vitest'
import { createHash } from 'node:crypto'
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context'
import type { ExecutionEnv } from '@earendil-works/pi-durable/env'
import { READ_TOOL_META_SCHEMA, assertBoundedPresentationMeta } from '@helmx/protocol'
import { createEnvFabric } from '@helmx/envfabric'
import { createReadTool } from '../src/runtime/tools.js'
import {
  EDITABLE_PAGE_MAX_BYTES,
  EDITABLE_PAGE_MAX_LINES,
  EDITABLE_REREAD_HINT,
  REVISION_LINE_PREFIX,
  fileRevision,
  formatEditablePage,
  formatNumberedLines,
  formatRevisionLine,
  isFileRevision,
  paginateRawLines,
  splitRawLines,
  type EditablePage,
} from '../src/runtime/tools/edit-revision.js'
import { createWritableFileEnv, InvalidUtf8FileError, readStrictFileSnapshot } from '../src/runtime/tools/file-env.js'
import type { ExecutionTargetPort } from '../src/runtime/execution-ports.js'
import type { HelmxToolDeps } from '../src/runtime/tool-deps.js'
import { SecretStash, ensureDataDir } from '../src/services/index.js'
import { cleanupDir, makeTempDir } from './helpers.js'
import { makeMockToolApi, makeRecordingFileEnv, makeTestToolDeps } from './helpers/runtime-fixture.js'

const REV = 'a'.repeat(64)
const textOf = (res: { output?: unknown }): string => ((res.output as Array<{ text?: string }>)?.[0]?.text ?? '')
const page = (raw: string, request: { offset?: number; limit?: number } = {}): EditablePage => {
  const result = paginateRawLines(raw, request)
  assert.ok(!('error' in result), `expected a page, got ${JSON.stringify(result)}`)
  return result
}
const errorOf = (raw: string, request: { offset?: number; limit?: number }): string => {
  const result = paginateRawLines(raw, request)
  assert.ok('error' in result, `expected an error, got ${JSON.stringify(result)}`)
  return result.error
}

describe('fileRevision', () => {
  it('is 64 lowercase hex, deterministic, and bound to node ID, canonical path and the exact raw bytes', () => {
    const raw = '\uFEFFexport const a = 1\r\nexport const b = 2\r\n'
    const base = fileRevision('local', '/w/a.ts', raw)
    assert.match(base, /^[0-9a-f]{64}$/)
    assert.equal(fileRevision('local', '/w/a.ts', raw), base)
    assert.equal(isFileRevision(base), true)
    for (const bad of ['', 'ABC', 'g'.repeat(64), base.toUpperCase(), `${base}0`, base.slice(0, 63), 42, undefined, null]) {
      assert.equal(isFileRevision(bad), false, String(bad))
    }
    const variants = [
      fileRevision('node-2', '/w/a.ts', raw),
      fileRevision('local', '/w/b.ts', raw),
      fileRevision('local', '/w/a.ts', raw.slice(1)), // without BOM
      fileRevision('local', '/w/a.ts', raw.replace(/\r\n/g, '\n')), // LF instead of CRLF
      fileRevision('local', '/w/a.ts', raw.trimEnd()), // without the trailing newline
      fileRevision('local', '/w/a.ts', `${raw}\n`), // one more empty line
    ]
    assert.equal(new Set([base, ...variants]).size, variants.length + 1, 'every input change must change the revision')
    // Length-prefixed framing: no split of the same character stream reads two ways.
    assert.notEqual(fileRevision('ab', 'c', 'x'), fileRevision('a', 'bc', 'x'))
    assert.notEqual(fileRevision('a\n1\nb', 'c', 'x'), fileRevision('a', '1\nb\nc', 'x'))
    assert.equal(fileRevision('a', 'b', ''), createHash('sha256').update('1\na\n1\nb\n', 'utf8').digest('hex'))
    assert.equal(fileRevision('local', '/w/a.ts', raw), createHash('sha256').update(`5\nlocal\n7\n/w/a.ts\n${raw}`, 'utf8').digest('hex'))
    assert.equal(formatRevisionLine(base), `${REVISION_LINE_PREFIX}${base}`)
    assert.match(EDITABLE_REREAD_HINT, /editable: true/)
  })
})

describe('splitRawLines & pagination', () => {
  it('numbers lines like the edit engine: CR, LF and CRLF end a line, BOM is hidden, empty is one empty line, no trailing empty line', () => {
    for (const [raw, expected] of [
      ['', ['']],
      ['\n', ['']],
      ['\r\n', ['']],
      ['\r', ['']],
      ['a', ['a']],
      ['a\n', ['a']],
      ['a\n\n', ['a', '']],
      ['a\n\n\n', ['a', '', '']],
      ['a\r\nb\r\n', ['a', 'b']],
      ['a\rb', ['a', 'b']],
      ['a\r\n\r\nb', ['a', '', 'b']],
      ['a\rb\nc\r\nd', ['a', 'b', 'c', 'd']],
      ['\uFEFFa\nb', ['a', 'b']],
      ['\uFEFF', ['']],
      ['\uFEFF\n', ['']],
      ['a\uFEFFb\nc', ['a\uFEFFb', 'c']],
    ] as const) {
      assert.deepEqual(splitRawLines(raw), expected, JSON.stringify(raw))
    }
    assert.equal(formatNumberedLines(40, ['x', '', 'y']), '40 | x\n41 | \n42 | y')
  })

  it('pages from the 1-based offset with limit, names the continuation, and rejects bad paging arguments', () => {
    const raw = 'one\ntwo\nthree\nfour\n'
    const whole = page(raw)
    assert.deepEqual(whole, { startLine: 1, lines: ['one', 'two', 'three', 'four'], totalLines: 4, totalBytes: Buffer.byteLength(raw) })
    assert.equal(formatEditablePage(REV, whole), `Revision: ${REV}\n1 | one\n2 | two\n3 | three\n4 | four`)

    const middle = page(raw, { offset: 2, limit: 2 })
    assert.equal(middle.startLine, 2)
    assert.deepEqual(middle.lines, ['two', 'three'])
    assert.equal(middle.nextOffset, 4)
    assert.equal(middle.truncation, undefined)
    assert.equal(formatEditablePage(REV, middle), `Revision: ${REV}\n2 | two\n3 | three\n1 more lines in file. Use offset=4 to continue.`)

    const last = page(raw, { offset: 4 })
    assert.deepEqual(last.lines, ['four'])
    assert.equal(last.nextOffset, undefined)
    const empty = page('')
    assert.deepEqual(empty.lines, [''])
    assert.equal(empty.totalLines, 1)
    assert.equal(formatEditablePage(REV, empty), `Revision: ${REV}\n1 | `)

    assert.equal(errorOf(raw, { offset: 5 }), 'Offset 5 is beyond end of file (4 lines total)')
    assert.equal(errorOf('', { offset: 2 }), 'Offset 2 is beyond end of file (1 lines total)')
    for (const [request, field] of [[{ offset: 0 }, 'offset'], [{ offset: -3 }, 'offset'], [{ offset: 1.5 }, 'offset'], [{ limit: 0 }, 'limit'], [{ limit: -1 }, 'limit'], [{ limit: 2.5 }, 'limit']] as const) {
      assert.match(errorOf(raw, request), new RegExp(`^invalid_arguments: ${field} must be a positive integer`))
    }
  })

  it('cuts on whole lines at the 2000-line cap and keeps header and continuation inside it', () => {
    const lines = Array.from({ length: 2500 }, (_, i) => `L${i + 1}`)
    const raw = `${lines.join('\n')}\n`
    const first = page(raw)
    assert.equal(first.startLine, 1)
    assert.deepEqual(first.lines, lines.slice(0, EDITABLE_PAGE_MAX_LINES - 2))
    assert.equal(first.nextOffset, EDITABLE_PAGE_MAX_LINES - 1)
    assert.deepEqual(first.truncation, {
      truncated: true, truncatedBy: 'lines', totalLines: 2500, totalBytes: Buffer.byteLength(raw),
      outputLines: EDITABLE_PAGE_MAX_LINES - 2, outputBytes: Buffer.byteLength(formatNumberedLines(1, first.lines)), maxLines: 2000, maxBytes: 51_200,
    })
    const text = formatEditablePage(REV, first)
    const textLines = text.split('\n')
    assert.equal(textLines.length, EDITABLE_PAGE_MAX_LINES)
    assert.ok(Buffer.byteLength(text) <= EDITABLE_PAGE_MAX_BYTES)
    assert.equal(textLines[0], `Revision: ${REV}`)
    assert.equal(textLines[1], '1 | L1')
    assert.equal(textLines[1998], '1998 | L1998')
    assert.equal(textLines[1999], 'Showing lines 1-1998 of 2500. Use offset=1999 to continue.')

    const second = page(raw, { offset: 1999 })
    assert.equal(second.startLine, 1999)
    assert.deepEqual(second.lines, lines.slice(1998))
    assert.equal(second.nextOffset, undefined)
    assert.equal(second.truncation, undefined)
    assert.equal(formatEditablePage(REV, second).split('\n').at(-1), '2500 | L2500')

    // Header + 1999 lines is exactly the cap: a file of that size needs no continuation line; one line more does.
    const fits = page(lines.slice(0, 1999).join('\n'))
    assert.equal(fits.lines.length, 1999)
    assert.equal(fits.nextOffset, undefined)
    assert.equal(formatEditablePage(REV, fits).split('\n').length, EDITABLE_PAGE_MAX_LINES)
    const over = page(lines.slice(0, 2000).join('\n'))
    assert.equal(over.lines.length, 1998)
    assert.equal(over.nextOffset, 1999)
    assert.equal(over.truncation?.truncatedBy, 'lines')
  })

  it('stops on whole lines at the 50 KiB byte cap (numbered text, header included) and names the byte limit', () => {
    const raw = Array.from({ length: 1000 }, (_, i) => `${i + 1}:${'x'.repeat(96)}`).join('\n') + '\n'
    const first = page(raw)
    assert.equal(first.truncation?.truncatedBy, 'bytes')
    assert.equal(first.truncation?.outputLines, first.lines.length)
    assert.equal(first.nextOffset, first.lines.length + 1)
    assert.ok(first.lines.length > 400 && first.lines.length < 500, `unexpected page size ${first.lines.length}`)
    const text = formatEditablePage(REV, first)
    assert.ok(Buffer.byteLength(text) <= EDITABLE_PAGE_MAX_BYTES)
    assert.equal(text.split('\n').at(-1), `Showing lines 1-${first.lines.length} of 1000 (50.0KB limit). Use offset=${first.nextOffset} to continue.`)
    assert.equal(first.truncation?.outputBytes, Buffer.byteLength(formatNumberedLines(1, first.lines)))
    // The next line would not have fit next to the header and the reserved continuation line.
    assert.ok(Buffer.byteLength(text) + first.lines.length + 100 > EDITABLE_PAGE_MAX_BYTES - 192 + 100 * 2)

    const second = page(raw, { offset: first.nextOffset })
    assert.equal(second.truncation?.truncatedBy, 'bytes')
    assert.ok(Buffer.byteLength(formatEditablePage(REV, second)) <= EDITABLE_PAGE_MAX_BYTES)
    assert.equal(second.startLine, first.lines.length + 1)

    // A smaller limit wins before the caps and is reported as a plain continuation, not truncation.
    const ten = page(raw, { limit: 10 })
    assert.equal(ten.lines.length, 10)
    assert.equal(ten.truncation, undefined)
    assert.equal(formatEditablePage(REV, ten).split('\n').at(-1), '990 more lines in file. Use offset=11 to continue.')
  })

  it('shows only the head of a first line that cannot fit, cut on a character boundary, and says so', () => {
    const raw = `${'é'.repeat(40_000)}\nsecond\n`
    const first = page(raw)
    assert.equal(first.truncation?.firstLineExceedsLimit, true)
    assert.equal(first.truncation?.truncatedBy, 'bytes')
    assert.equal(first.truncation?.outputLines, 1)
    assert.deepEqual(first.lines, ['é'.repeat(first.lines[0]!.length)])
    assert.equal(first.lines[0]!.length, 25_464)
    assert.equal(first.truncation?.outputBytes, Buffer.byteLength(`1 | ${first.lines[0]}`))
    assert.deepEqual(first.firstLineExceedsLimit, { lineBytes: 80_000, shownBytes: 50_928 })
    assert.equal(first.nextOffset, 2)
    const text = formatEditablePage(REV, first)
    assert.ok(Buffer.byteLength(text) <= EDITABLE_PAGE_MAX_BYTES)
    assert.equal(text.split('\n').length, 3)
    assert.equal(text.split('\n').at(-1), 'Line 1 is 78.1KB, more than the 50.0KB limit; showing its first 49.7KB only. Use offset=2 to continue after it.')
    assert.equal(formatEditablePage(REV, page(raw, { offset: 2 })), `Revision: ${REV}\n2 | second`)

    // Alone in the file the long line still gets its explanation, without an offset to continue with.
    const alone = page('x'.repeat(60_000))
    assert.equal(alone.nextOffset, undefined)
    assert.equal(alone.firstLineExceedsLimit?.lineBytes, 60_000)
    assert.equal(formatEditablePage(REV, alone).split('\n').at(-1), 'Line 1 is 58.6KB, more than the 50.0KB limit; showing its first 49.7KB only.')

    // A first line that fits the byte cap is never cut; the page then ends before the next, oversized line.
    const exact = page(`${'y'.repeat(50_900)}\n${'z'.repeat(60_000)}\n`)
    assert.deepEqual(exact.lines, ['y'.repeat(50_900)])
    assert.equal(exact.firstLineExceedsLimit, undefined)
    assert.equal(exact.nextOffset, 2)
    assert.equal(exact.truncation?.truncatedBy, 'bytes')
    assert.equal(exact.truncation?.firstLineExceedsLimit, undefined)
    assert.equal(exact.truncation?.outputLines, 1)
    assert.ok(Buffer.byteLength(formatEditablePage(REV, exact)) <= EDITABLE_PAGE_MAX_BYTES)
  })

  it('bounds every page, whatever the offset, so the harness never cuts the continuation line', () => {
    const raw = Array.from({ length: 3000 }, (_, i) => `${i + 1}: ${'ä'.repeat(30 + (i % 7))}`).join('\r\n')
    for (let offset = 1; offset <= 3000; offset += 97) {
      const p = page(raw, { offset, ...(offset % 3 === 0 ? { limit: 5 } : {}) })
      const text = formatEditablePage(REV, p)
      assert.ok(Buffer.byteLength(text) <= EDITABLE_PAGE_MAX_BYTES, `offset ${offset}: ${Buffer.byteLength(text)} bytes`)
      assert.ok(text.split('\n').length <= EDITABLE_PAGE_MAX_LINES, `offset ${offset}: too many lines`)
      assert.equal(p.startLine, offset)
    }
  })
})

function spyFabric(base: ExecutionTargetPort, calls: string[]): ExecutionTargetPort {
  const watched = new Set(['readBinaryFile', 'readTextFile', 'openBinaryReader'])
  const wrap = (env: ExecutionEnv): ExecutionEnv => new Proxy(env, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target)
      if (typeof value !== 'function') return value
      if (typeof prop === 'string' && watched.has(prop)) {
        return (...args: unknown[]) => { calls.push(prop); return (value as (...a: unknown[]) => unknown).apply(target, args) }
      }
      return (value as (...a: unknown[]) => unknown).bind(target)
    },
  })
  return { ...base, envFor: (nodeId, cwd) => wrap(base.envFor(nodeId, cwd)) }
}

describe('read editable: true on the local node (real filesystem)', () => {
  let rootDir: string
  const calls: string[] = []
  let fabric: ExecutionTargetPort
  beforeAll(async () => {
    rootDir = await makeTempDir('helmx-read-editable-')
    fabric = spyFabric(createEnvFabric({}).execution, calls)
  })
  afterAll(async () => { await cleanupDir(rootDir) })

  const deps = async (stash = new SecretStash(), overrides: Partial<HelmxToolDeps> = {}): Promise<HelmxToolDeps> => {
    await ensureDataDir(rootDir)
    return { ...(await makeTestToolDeps(rootDir, { envFabric: fabric })), redact: (t) => stash.redact(t), ...overrides }
  }

  it('returns the Revision header, 1-based numbered lines and an unprefixed body whose revision covers the raw bytes', async () => {
    const raw = '\uFEFFconst a = 1\r\nconst b = 2\r\n'
    const file = join(rootDir, 'crlf-bom.ts')
    writeFileSync(file, raw, 'utf8')
    const tool = createReadTool(await deps())
    const res = await tool.execute({ path: 'crlf-bom.ts', editable: true }, makeMockToolApi(rootDir), BACKGROUND_CONTEXT)
    assert.equal(res.isError, undefined)
    const revision = fileRevision('local', realpathSync(file), raw)
    assert.equal(textOf(res), `Revision: ${revision}\n1 | const a = 1\n2 | const b = 2`)
    assert.deepEqual(res.structuredOutput, { path: file, nodeId: 'local', revision, content: 'const a = 1\nconst b = 2' })
    assert.deepEqual(res.details, { path: file, nodeId: 'local' })
    assertBoundedPresentationMeta(res.details, { label: 'read', redact: (t) => t, schema: READ_TOOL_META_SCHEMA })
    assert.equal(isFileRevision(revision), true)
    assert.deepEqual(calls, ['readBinaryFile'])

    // The revision is exactly what the edit side computes from its own snapshot of the same file.
    const env = fabric.envFor('local', rootDir)
    const snapshot = await readStrictFileSnapshot(env, file, BACKGROUND_CONTEXT)
    assert.equal(snapshot.text, raw)
    assert.equal(fileRevision('local', await env.canonicalPath(file, BACKGROUND_CONTEXT).then((r) => (r.ok ? r.value : '')), snapshot.text), revision)
    const editEnv = createWritableFileEnv(env)
    assert.equal(fileRevision('local', realpathSync(file), (await editEnv.readFileSnapshot(realpathSync(file), BACKGROUND_CONTEXT)).text), revision)
    // BOM and line endings are part of the revision: LF / no-BOM twins of the same text differ.
    assert.notEqual(fileRevision('local', realpathSync(file), 'const a = 1\nconst b = 2\n'), revision)

    calls.length = 0
    const paginated = await tool.execute({ path: 'crlf-bom.ts', editable: true, offset: 2 }, makeMockToolApi(rootDir), BACKGROUND_CONTEXT)
    assert.equal(textOf(paginated), `Revision: ${revision}\n2 | const b = 2`)
    assert.equal((paginated.structuredOutput as { revision: string }).revision, revision)
    assert.equal((paginated.structuredOutput as { content: string }).content, 'const b = 2')
    assert.deepEqual(calls, ['readBinaryFile'])
  })

  it('treats an empty file as one empty line and a trailing newline as the end of the last line', async () => {
    writeFileSync(join(rootDir, 'empty.txt'), '')
    writeFileSync(join(rootDir, 'blank.txt'), '\n')
    writeFileSync(join(rootDir, 'cr-only.txt'), 'a\rb\r')
    const tool = createReadTool(await deps())
    const empty = await tool.execute({ path: 'empty.txt', editable: true }, makeMockToolApi(rootDir), BACKGROUND_CONTEXT)
    const emptyRevision = fileRevision('local', join(rootDir, 'empty.txt'), '')
    assert.equal(textOf(empty), `Revision: ${emptyRevision}\n1 | `)
    assert.equal((empty.structuredOutput as { content: string }).content, '')
    assert.equal(empty.details && (empty.details as { truncation?: unknown }).truncation, undefined)
    const blank = await tool.execute({ path: 'blank.txt', editable: true }, makeMockToolApi(rootDir), BACKGROUND_CONTEXT)
    assert.equal(textOf(blank).split('\n').length, 2)
    assert.equal(textOf(blank).split('\n')[1], '1 | ')
    const cr = await tool.execute({ path: 'cr-only.txt', editable: true }, makeMockToolApi(rootDir), BACKGROUND_CONTEXT)
    assert.equal(textOf(cr), `Revision: ${fileRevision('local', join(rootDir, 'cr-only.txt'), 'a\rb\r')}\n1 | a\n2 | b`)
  })

  it('numbers a symlink through its real path in the revision while keeping the lexical display path', async () => {
    const real = join(rootDir, 'real-target.txt')
    writeFileSync(real, 'via link\n')
    symlinkSync(real, join(rootDir, 'link.txt'))
    const tool = createReadTool(await deps())
    const res = await tool.execute({ path: 'link.txt', editable: true }, makeMockToolApi(rootDir), BACKGROUND_CONTEXT)
    const revision = fileRevision('local', realpathSync(real), 'via link\n')
    assert.equal(textOf(res), `Revision: ${revision}\n1 | via link`)
    assert.equal((res.structuredOutput as { path: string }).path, join(rootDir, 'link.txt'))
    assert.notEqual(revision, fileRevision('local', join(rootDir, 'link.txt'), 'via link\n'))
    // The same bytes read as another node yield a different revision (the node ID is part of it).
    const anyNode: ExecutionTargetPort = { ...fabric, isOnline: () => true, nodePlatformOf: () => process.platform, envFor: (_nodeId, cwd) => fabric.envFor('local', cwd) }
    const other = await createReadTool({ ...(await deps()), envFabric: anyNode, nodeIdOf: () => 'other-node' })
      .execute({ path: 'link.txt', editable: true }, makeMockToolApi(rootDir), BACKGROUND_CONTEXT)
    assert.equal(other.isError, undefined, textOf(other))
    assert.notEqual((other.structuredOutput as { revision: string }).revision, revision)
    assert.equal((other.structuredOutput as { nodeId: string }).nodeId, 'other-node')
    assert.equal(textOf(other).split('\n')[1], '1 | via link')
  })

  it('paginates with offset/limit under both caps, keeps one revision across pages, and reports cap truncation in details', async () => {
    const lines = Array.from({ length: 2500 }, (_, i) => `L${i + 1}`)
    writeFileSync(join(rootDir, 'big.txt'), `${lines.join('\n')}\n`)
    const dense = Array.from({ length: 1000 }, () => 'd'.repeat(100))
    writeFileSync(join(rootDir, 'dense.txt'), `${dense.join('\n')}\n`)
    const tool = createReadTool(await deps())
    const revision = fileRevision('local', join(rootDir, 'big.txt'), `${lines.join('\n')}\n`)

    const first = await tool.execute({ path: 'big.txt', editable: true }, makeMockToolApi(rootDir), BACKGROUND_CONTEXT)
    const firstText = textOf(first)
    assert.ok(firstText.startsWith(`Revision: ${revision}\n`))
    assert.equal(firstText.split('\n').length, EDITABLE_PAGE_MAX_LINES)
    assert.equal(firstText.split('\n').at(-1), 'Showing lines 1-1998 of 2500. Use offset=1999 to continue.')
    const firstOut = first.structuredOutput as { content: string; revision: string; truncation: Record<string, unknown> }
    assert.equal(firstOut.revision, revision)
    assert.equal(firstOut.content, lines.slice(0, 1998).join('\n'))
    assert.deepEqual(firstOut.truncation, {
      truncated: true, truncatedBy: 'lines', totalLines: 2500, totalBytes: Buffer.byteLength(`${lines.join('\n')}\n`),
      outputLines: 1998, outputBytes: Buffer.byteLength(formatNumberedLines(1, lines.slice(0, 1998))), maxLines: 2000, maxBytes: 51_200,
    })
    assert.deepEqual(first.details, { path: join(rootDir, 'big.txt'), nodeId: 'local', truncation: firstOut.truncation })
    assertBoundedPresentationMeta(first.details, { label: 'read', redact: (t) => t, schema: READ_TOOL_META_SCHEMA })
    assert.equal(first.diagnostics, undefined)

    const second = await tool.execute({ path: 'big.txt', editable: true, offset: 1999 }, makeMockToolApi(rootDir), BACKGROUND_CONTEXT)
    assert.equal(textOf(second), `Revision: ${revision}\n${lines.slice(1998).map((l, i) => `${1999 + i} | ${l}`).join('\n')}`)
    assert.equal((second.structuredOutput as { truncation?: unknown }).truncation, undefined)

    const window = await tool.execute({ path: 'big.txt', editable: true, offset: 10, limit: 3 }, makeMockToolApi(rootDir), BACKGROUND_CONTEXT)
    assert.equal(textOf(window), `Revision: ${revision}\n10 | ${lines[9]}\n11 | ${lines[10]}\n12 | ${lines[11]}\n2488 more lines in file. Use offset=13 to continue.`)
    assert.equal((window.structuredOutput as { content: string }).content, lines.slice(9, 12).join('\n'))
    assert.equal((window.details as { truncation?: unknown }).truncation, undefined)

    const denseRes = await tool.execute({ path: 'dense.txt', editable: true }, makeMockToolApi(rootDir), BACKGROUND_CONTEXT)
    const denseOut = denseRes.structuredOutput as { content: string; truncation: { truncatedBy: string; outputLines: number } }
    assert.equal(denseOut.truncation.truncatedBy, 'bytes')
    assert.equal(denseOut.content.split('\n').length, denseOut.truncation.outputLines)
    assert.ok(Buffer.byteLength(textOf(denseRes)) <= EDITABLE_PAGE_MAX_BYTES)
    assert.match(textOf(denseRes).split('\n').at(-1)!, /^Showing lines 1-\d+ of 1000 \(50\.0KB limit\)\. Use offset=\d+ to continue\.$/)

    const beyond = await tool.execute({ path: 'big.txt', editable: true, offset: 2501 }, makeMockToolApi(rootDir), BACKGROUND_CONTEXT)
    assert.equal(beyond.isError, true)
    assert.equal(textOf(beyond), 'read_failed: Offset 2501 is beyond end of file (2500 lines total)')
    const badLimit = await tool.execute({ path: 'big.txt', editable: true, limit: 0 }, makeMockToolApi(rootDir), BACKGROUND_CONTEXT)
    assert.equal(textOf(badLimit), 'read_failed: invalid_arguments: limit must be a positive integer, got 0')
  })

  it('shows the head of an oversized first line and continues after it', async () => {
    writeFileSync(join(rootDir, 'long-line.txt'), `${'z'.repeat(70_000)}\nafter\n`)
    const tool = createReadTool(await deps())
    const res = await tool.execute({ path: 'long-line.txt', editable: true }, makeMockToolApi(rootDir), BACKGROUND_CONTEXT)
    const out = res.structuredOutput as { content: string; truncation: { firstLineExceedsLimit?: boolean; outputBytes: number } }
    assert.equal(out.truncation.firstLineExceedsLimit, true)
    assert.ok(out.content.startsWith('zzzz') && out.content.length < 70_000 && !out.content.includes('\n'))
    assert.equal(textOf(res).split('\n').at(-1), `Line 1 is 68.4KB, more than the 50.0KB limit; showing its first 49.7KB only. Use offset=2 to continue after it.`)
    assert.equal((res.details as { truncation: { firstLineExceedsLimit?: boolean } }).truncation.firstLineExceedsLimit, true)
    assertBoundedPresentationMeta(res.details, { label: 'read', redact: (t) => t, schema: READ_TOOL_META_SCHEMA })
    const after = await tool.execute({ path: 'long-line.txt', editable: true, offset: 2 }, makeMockToolApi(rootDir), BACKGROUND_CONTEXT)
    assert.equal(textOf(after).split('\n').at(-1), '2 | after')
  })

  it('refuses editable when a registered secret is in the file (even across lines), redacts the refusal, and keeps the default read working', async () => {
    // Each fixture secret is assembled once and shared by the file, the stash and the leak checks.
    const SECRET = ['sk-live', '1234567890'].join('-')
    const MULTI = ['-----BEGIN KEY-----', 'MULTI', 'LINE', '-----END KEY-----'].join('\n')
    const stash = new SecretStash()
    stash.addRedaction(SECRET)
    stash.addRedaction(MULTI)
    const tool = createReadTool(await deps(stash))
    writeFileSync(join(rootDir, 'secret.env'), `API_KEY=${SECRET}\nNEXT=1\n`)
    writeFileSync(join(rootDir, 'multiline.txt'), `pre\n${MULTI}\npost\n`)
    writeFileSync(join(rootDir, 'marker.txt'), 'note = [REDACTED] literal marker\n')

    const single = await tool.execute({ path: 'secret.env', editable: true }, makeMockToolApi(rootDir), BACKGROUND_CONTEXT)
    assert.equal(single.isError, true)
    assert.equal(textOf(single), `read_failed: editable_unavailable: ${join(rootDir, 'secret.env')} contains redacted content; the editable view must show the exact file text that edit matches. Re-read without editable: true.`)
    assert.equal(JSON.stringify(single).includes(SECRET), false)
    assert.equal(single.structuredOutput, undefined)

    const multi = await tool.execute({ path: 'multiline.txt', editable: true }, makeMockToolApi(rootDir), BACKGROUND_CONTEXT)
    assert.equal(multi.isError, true)
    assert.ok(textOf(multi).startsWith('read_failed: editable_unavailable:'))
    for (const part of ['BEGIN KEY', 'MULTI', 'LINE\n', 'END KEY']) assert.equal(JSON.stringify(multi).includes(part), false, part)

    // A literal marker that is not a registered secret is left alone and shown verbatim.
    const marker = await tool.execute({ path: 'marker.txt', editable: true }, makeMockToolApi(rootDir), BACKGROUND_CONTEXT)
    assert.equal(marker.isError, undefined)
    assert.equal(textOf(marker).split('\n')[1], '1 | note = [REDACTED] literal marker')

    // The default read stays the path for such files: same redaction, content delivered verbatim.
    const plain = await tool.execute({ path: 'secret.env' }, makeMockToolApi(rootDir), BACKGROUND_CONTEXT)
    assert.equal(plain.isError, undefined)
    assert.equal((plain.structuredOutput as { content: string }).content, 'API_KEY=[REDACTED]\nNEXT=1\n')
    assert.equal(textOf(plain).includes('Revision:'), false)
  })

  it('refuses binary, NUL-containing and invalid UTF-8 files for editable while the default read still handles images', async () => {
    const tool = createReadTool(await deps())
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
    writeFileSync(join(rootDir, 'pixel.png'), png)
    writeFileSync(join(rootDir, 'nul.txt'), Buffer.from('a\0b\nc\n', 'latin1'))
    writeFileSync(join(rootDir, 'latin1.txt'), Buffer.from('caf\xe9\n', 'latin1'))

    const image = await tool.execute({ path: 'pixel.png', editable: true }, makeMockToolApi(rootDir), BACKGROUND_CONTEXT)
    assert.equal(image.isError, true)
    assert.equal(textOf(image), `read_failed: editable_unavailable: ${join(rootDir, 'pixel.png')} is not UTF-8 text (binary or invalid bytes); editable: true reads UTF-8 text only. Use the default read for other files.`)
    const nul = await tool.execute({ path: 'nul.txt', editable: true }, makeMockToolApi(rootDir), BACKGROUND_CONTEXT)
    assert.equal(textOf(nul), `read_failed: editable_unavailable: ${join(rootDir, 'nul.txt')} contains NUL bytes (binary); editable: true reads UTF-8 text only. Use the default read for other files.`)
    const latin = await tool.execute({ path: 'latin1.txt', editable: true }, makeMockToolApi(rootDir), BACKGROUND_CONTEXT)
    assert.ok(textOf(latin).startsWith(`read_failed: editable_unavailable: ${join(rootDir, 'latin1.txt')} is not UTF-8 text`))
    for (const res of [image, nul, latin]) { assert.equal(res.structuredOutput, undefined); assert.equal(res.details, undefined) }

    // The default read is unchanged: images still come back as image blocks and strict decoding still names the file.
    const defaultImage = await tool.execute({ path: 'pixel.png' }, makeMockToolApi(rootDir), BACKGROUND_CONTEXT)
    assert.equal((defaultImage.output as Array<{ type: string }>)[0]?.type, 'image')
    assert.equal((defaultImage.details as { mimeType: string }).mimeType, 'image/png')
    const env = fabric.envFor('local', rootDir)
    await assert.rejects(() => readStrictFileSnapshot(env, join(rootDir, 'latin1.txt'), BACKGROUND_CONTEXT), (e: unknown) => e instanceof InvalidUtf8FileError && e.path === join(rootDir, 'latin1.txt') && /invalid UTF-8 bytes/.test(e.message))
  })

  it('honours restrictToCwd, directories, missing files, and abort like the default read', async () => {
    const tool = createReadTool(await deps(new SecretStash(), { restrictToCwdOf: async () => true }))
    const outside = await tool.execute({ path: '../../etc/passwd', editable: true }, makeMockToolApi(rootDir), BACKGROUND_CONTEXT)
    assert.equal(outside.isError, true)
    assert.ok(textOf(outside).includes('path_outside_workspace'))
    const cwdItself = await tool.execute({ path: '.', editable: true }, makeMockToolApi(rootDir), BACKGROUND_CONTEXT)
    assert.equal(cwdItself.isError, true)
    assert.ok(textOf(cwdItself).includes('path_outside_workspace'))
    mkdirSync(join(rootDir, 'sub'))
    const dir = await tool.execute({ path: 'sub', editable: true }, makeMockToolApi(rootDir), BACKGROUND_CONTEXT)
    assert.equal(dir.isError, true)
    assert.ok(textOf(dir).includes('is directory'))
    const missing = await tool.execute({ path: 'no-such-file.txt', editable: true }, makeMockToolApi(rootDir), BACKGROUND_CONTEXT)
    assert.equal(missing.isError, true)
    assert.ok(textOf(missing).startsWith('read_failed: ENOENT') && textOf(missing).includes('no-such-file.txt'), textOf(missing))
    const inside = await tool.execute({ path: 'crlf-bom.ts', editable: true }, makeMockToolApi(rootDir), BACKGROUND_CONTEXT)
    assert.equal(inside.isError, undefined)
    assert.ok(textOf(inside).startsWith('Revision: '))

    writeFileSync(join(rootDir, 'abort-editable.txt'), 'hello\n')
    const ac = new AbortController()
    const reason = new Error('close during editable read')
    await assert.rejects(
      () => tool.execute({ path: 'abort-editable.txt', editable: true } as never, { ...(makeMockToolApi(rootDir) as unknown as Record<string, unknown>), agent: async () => { ac.abort(reason); return { cwd: rootDir } } } as never, { abortSignal: ac.signal } as unknown as Context),
      (e: unknown) => e === reason,
    )
  })

  it('keeps the default read untouched: no snapshot overhead, no revision, editable: false identical, and the new parameter advertised', async () => {
    const tool = createReadTool(await deps())
    const parameters = tool.parameters as { properties: Record<string, { type: string }>; required: string[] }
    assert.deepEqual(Object.keys(parameters.properties).sort(), ['editable', 'limit', 'offset', 'path'])
    assert.equal(parameters.properties.editable!.type, 'boolean')
    assert.deepEqual(parameters.required, ['path'])
    assert.match(tool.description, /editable: true[\s\S]*Revision: <sha256>[\s\S]*UTF-8 text only/)

    calls.length = 0
    const plain = await tool.execute({ path: 'crlf-bom.ts' }, makeMockToolApi(rootDir), BACKGROUND_CONTEXT)
    assert.deepEqual(calls, ['openBinaryReader'])
    assert.equal(textOf(plain), 'const a = 1\r\nconst b = 2\r\n')
    assert.equal((plain.structuredOutput as { revision?: unknown }).revision, undefined)
    calls.length = 0
    const off = await tool.execute({ path: 'crlf-bom.ts', editable: false }, makeMockToolApi(rootDir), BACKGROUND_CONTEXT)
    assert.deepEqual(calls, ['openBinaryReader'])
    assert.deepEqual(off.structuredOutput, plain.structuredOutput)
    calls.length = 0
    const on = await tool.execute({ path: 'crlf-bom.ts', editable: true }, makeMockToolApi(rootDir), BACKGROUND_CONTEXT)
    assert.deepEqual(calls, ['readBinaryFile'])
    assert.notEqual(textOf(on), textOf(plain))
    assert.equal(tool.replay, 'safe')
  })
})

interface RemoteFixture {
  calls: string[]
  fabric: ExecutionTargetPort
}

function makeRemote(files: Map<string, Uint8Array>, opts: { platform?: string; online?: boolean; canonical?: (path: string) => string; withoutBinary?: boolean } = {}): RemoteFixture {
  const calls: string[] = []
  const canonical = opts.canonical ?? ((p: string) => p)
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  const notFound = (path: string) => ({ ok: false as const, error: { code: 'not_found', message: `ENOENT: ${path}` } })
  const record = <T>(method: string, path: string, run: () => T): T => { calls.push(`${method}:${path}`); return run() }
  const env = {
    id: 'remote:rec-node',
    absolutePath: async (path: string) => ({ ok: true, value: path }),
    joinPath: async (parts: string[]) => ({ ok: true, value: parts.join('\\') }),
    canonicalPath: async (path: string, _ctx: Context) => record('canonicalPath', path, () => ({ ok: true as const, value: canonical(path) })),
    exists: async (path: string) => record('exists', path, () => ({ ok: true as const, value: files.has(path) })),
    fileInfo: async (path: string) => record('fileInfo', path, () => {
      const bytes = files.get(path)
      return bytes === undefined ? notFound(path) : { ok: true as const, value: { kind: 'file' as const, size: bytes.byteLength } }
    }),
    readTextFile: async (path: string) => record('readTextFile', path, () => {
      const bytes = files.get(path)
      if (bytes === undefined) return notFound(path)
      try { return { ok: true as const, value: decoder.decode(bytes) } } catch { return { ok: false as const, error: { code: 'invalid', message: 'invalid UTF-8' } } }
    }),
    ...(opts.withoutBinary ? {} : {
      readBinaryFile: async (path: string) => record('readBinaryFile', path, () => {
        const bytes = files.get(path)
        return bytes === undefined ? notFound(path) : { ok: true as const, value: bytes }
      }),
    }),
    openBinaryReader: async (path: string) => { calls.push(`openBinaryReader:${path}`); throw new Error('the default read path must not be reached') },
  }
  const online = opts.online ?? true
  const fabric = {
    hubPlatform: () => process.platform,
    envFor: () => env as never,
    envForTarget: () => env as never,
    isOnline: () => online,
    waitForOnline: () => Promise.resolve(online),
    getNodeHubUrl: () => undefined,
    nodePlatformOf: (nodeId: string) => (nodeId === 'local' ? process.platform : opts.platform),
    openTunnel: () => { throw new Error('unused') },
    inspectPathUsage: () => { throw new Error('unused') },
    evictConversation: () => undefined,
  } as never as ExecutionTargetPort
  return { calls, fabric }
}

describe('read editable: true on remote nodes', () => {
  let rootDir: string
  beforeAll(async () => { rootDir = await makeTempDir('helmx-read-editable-remote-') })
  afterAll(async () => { await cleanupDir(rootDir) })

  it('reads one snapshot from the canonical remote path and revisions (nodeId, that path, raw bytes)', async () => {
    const raw = '\uFEFF# win\r\nvalue = 1\r\n'
    const files = new Map<string, Uint8Array>([['D:\\proj\\note.md', Buffer.from(raw, 'utf8')], ['D:\\real\\target.md', Buffer.from('via link\n')]])
    const remote = makeRemote(files, { platform: 'win32', canonical: (p) => (p === 'D:\\proj\\link.md' ? 'D:\\real\\target.md' : p) })
    const deps = await makeTestToolDeps(join(rootDir, 'win'), { envFabric: remote.fabric, nodeIdOf: () => 'win-node' })
    const tool = createReadTool(deps)

    const res = await tool.execute({ path: 'note.md', editable: true }, makeMockToolApi('/mnt/d/proj', 7), BACKGROUND_CONTEXT)
    const revision = fileRevision('win-node', 'D:\\proj\\note.md', raw)
    assert.equal(res.isError, undefined)
    assert.equal(textOf(res), `Revision: ${revision}\n1 | # win\n2 | value = 1`)
    assert.deepEqual(res.structuredOutput, { path: 'D:\\proj\\note.md', nodeId: 'win-node', revision, content: '# win\nvalue = 1' })
    assert.deepEqual(res.details, { path: 'D:\\proj\\note.md', nodeId: 'win-node' })
    assertBoundedPresentationMeta(res.details, { label: 'read', redact: (t) => t, schema: READ_TOOL_META_SCHEMA })
    assert.deepEqual(remote.calls, ['canonicalPath:D:\\proj\\note.md', 'fileInfo:D:\\proj\\note.md', 'readBinaryFile:D:\\proj\\note.md'])

    // The edit side's snapshot of the same path produces the same revision.
    const env = remote.fabric.envFor('win-node', '/mnt/d/proj')
    const snapshot = await createWritableFileEnv(env).readFileSnapshot('D:\\proj\\note.md', BACKGROUND_CONTEXT)
    assert.equal(fileRevision('win-node', 'D:\\proj\\note.md', snapshot.text), revision)
    assert.notEqual(revision, fileRevision('local', 'D:\\proj\\note.md', raw))
    assert.notEqual(revision, fileRevision('win-node', 'D:\\proj\\other.md', raw))

    remote.calls.length = 0
    const link = await tool.execute({ path: 'link.md', editable: true }, makeMockToolApi('/mnt/d/proj', 7), BACKGROUND_CONTEXT)
    assert.equal(textOf(link), `Revision: ${fileRevision('win-node', 'D:\\real\\target.md', 'via link\n')}\n1 | via link`)
    assert.equal((link.structuredOutput as { path: string }).path, 'D:\\real\\target.md')
    assert.deepEqual(remote.calls, ['canonicalPath:D:\\proj\\link.md', 'fileInfo:D:\\real\\target.md', 'readBinaryFile:D:\\real\\target.md'])
  })

  it('paginates a large remote file, keeps the revision across pages, and falls back to readTextFile without readBinaryFile', async () => {
    const lines = Array.from({ length: 2300 }, (_, i) => `row ${i + 1}`)
    const raw = `${lines.join('\n')}\n`
    const files = new Map<string, Uint8Array>([['/srv/app/log.txt', Buffer.from(raw, 'utf8')]])
    const deps = await makeTestToolDeps(join(rootDir, 'posix'), { envFabric: makeRemote(files, { platform: 'linux' }).fabric, nodeIdOf: () => 'posix-node' })
    const revision = fileRevision('posix-node', '/srv/app/log.txt', raw)
    const first = await createReadTool(deps).execute({ path: 'log.txt', editable: true }, makeMockToolApi('/srv/app', 8), BACKGROUND_CONTEXT)
    assert.equal(textOf(first).split('\n').length, EDITABLE_PAGE_MAX_LINES)
    assert.equal(textOf(first).split('\n').at(-1), 'Showing lines 1-1998 of 2300. Use offset=1999 to continue.')
    assert.equal((first.structuredOutput as { revision: string }).revision, revision)
    const second = await createReadTool(deps).execute({ path: 'log.txt', editable: true, offset: 1999, limit: 5 }, makeMockToolApi('/srv/app', 8), BACKGROUND_CONTEXT)
    assert.equal(textOf(second), `Revision: ${revision}\n${lines.slice(1998, 2003).map((l, i) => `${1999 + i} | ${l}`).join('\n')}\n297 more lines in file. Use offset=2004 to continue.`)

    const textOnly = makeRemote(files, { platform: 'linux', withoutBinary: true })
    const textDeps = await makeTestToolDeps(join(rootDir, 'posix-text'), { envFabric: textOnly.fabric, nodeIdOf: () => 'posix-node' })
    const viaText = await createReadTool(textDeps).execute({ path: 'log.txt', editable: true, offset: 2300, limit: 2 }, makeMockToolApi('/srv/app', 8), BACKGROUND_CONTEXT)
    assert.equal(textOf(viaText), `Revision: ${revision}\n2300 | row 2300`)
    assert.ok(textOnly.calls.includes('readTextFile:/srv/app/log.txt') && !textOnly.calls.some((c) => c.startsWith('readBinaryFile')))
  })

  it('refuses remote binary content, redacted files and offline nodes explicitly, never touching local disk', async () => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
    // One constant feeds the file, the stash and the leak check, so the fixture cannot drift apart.
    const SECRET = ['remote', 'fixture', 'token', '9f3c'].join('-')
    const tokenText = `token=${SECRET}\n`
    const files = new Map<string, Uint8Array>([['/srv/app/pixel.png', png], ['/srv/app/token.txt', Buffer.from(tokenText)]])
    const remote = makeRemote(files, { platform: 'linux' })
    const stash = new SecretStash()
    stash.addRedaction(SECRET)
    const deps = await makeTestToolDeps(join(rootDir, 'refuse'), { envFabric: remote.fabric, nodeIdOf: () => 'posix-node' })
    const tool = createReadTool({ ...deps, redact: (t) => stash.redact(t) })
    const bin = await tool.execute({ path: 'pixel.png', editable: true }, makeMockToolApi('/srv/app', 9), BACKGROUND_CONTEXT)
    assert.equal(textOf(bin), 'read_failed: editable_unavailable: /srv/app/pixel.png is not UTF-8 text (binary or invalid bytes); editable: true reads UTF-8 text only. Use the default read for other files.')
    const secret = await tool.execute({ path: 'token.txt', editable: true }, makeMockToolApi('/srv/app', 9), BACKGROUND_CONTEXT)
    assert.equal(textOf(secret), 'read_failed: editable_unavailable: /srv/app/token.txt contains redacted content; the editable view must show the exact file text that edit matches. Re-read without editable: true.')
    assert.equal(JSON.stringify(secret).includes(SECRET), false)
    // The default read still serves the redacted remote file (through the shared text-only recording env).
    const sharedToken = makeRecordingFileEnv({ files: new Map([['/srv/app/token.txt', tokenText]]), canonical: (p) => p, missingFileInfoAsNotFound: true })
    const plain = await createReadTool({ ...deps, redact: (t) => stash.redact(t), envFabric: { ...deps.envFabric, envFor: () => sharedToken.env as never } as never })
      .execute({ path: 'token.txt' }, makeMockToolApi('/srv/app', 9), BACKGROUND_CONTEXT)
    assert.equal(plain.isError, undefined, textOf(plain))
    assert.equal(textOf(plain), 'token=[REDACTED]\n')

    const offline = makeRemote(new Map(), { platform: 'linux', online: false })
    const offDeps = await makeTestToolDeps(join(rootDir, 'offline'), { envFabric: offline.fabric, nodeIdOf: () => 'off-node' })
    const off = await createReadTool(offDeps).execute({ path: '/srv/app/token.txt', editable: true }, makeMockToolApi('/srv/app', 9), BACKGROUND_CONTEXT)
    assert.equal(off.isError, true)
    assert.ok(textOf(off).startsWith("node_offline: node 'off-node' is offline; cannot read remote file"))
    assert.deepEqual(offline.calls, [])

    // The shared recording helper (text-only env) also serves the editable view unchanged.
    const shared = makeRecordingFileEnv({ files: new Map([['/srv/app/shared.md', 'shared\n']]), canonical: (p) => p, missingFileInfoAsNotFound: true })
    const sharedDeps = await makeTestToolDeps(join(rootDir, 'shared'), { envFabric: makeRemote(new Map(), { platform: 'linux' }).fabric, nodeIdOf: () => 'shared-node' })
    const sharedRes = await createReadTool({ ...sharedDeps, envFabric: { ...sharedDeps.envFabric, envFor: () => shared.env as never } as never }).execute({ path: 'shared.md', editable: true }, makeMockToolApi('/srv/app', 9), BACKGROUND_CONTEXT)
    assert.equal(textOf(sharedRes), `Revision: ${fileRevision('shared-node', '/srv/app/shared.md', 'shared\n')}\n1 | shared`)
  })
})
