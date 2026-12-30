import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  ARTIFACT_READ_META_SCHEMA, ARTIFACT_REGISTER_META_SCHEMA, ASK_USER_TOOL_META_SCHEMA, BASH_TOOL_META_SCHEMA,
  EDIT_TOOL_RESULT_SCHEMA, KERNEL_TOOL_NAMES, KERNEL_TOOL_PRESENTATION_META_SCHEMAS, READ_TOOL_META_SCHEMA,
  READ_TOOL_TRUNCATION_SCHEMA, REQUEST_SCHEMAS, REQUEST_SCHEMA_PATTERNS, TOOL_DIFF_MAX_ROWS, TOOL_DIFF_MAX_ROW_CHARS,
  TOOL_PRESENTATION_META_MAX_BYTES, TOOL_PRESENTATION_META_MAX_DEPTH, TOOL_PRESENTATION_META_MAX_NODES, WRITE_TOOL_META_SCHEMA,
  s, assertBoundedPresentationMeta, assertJsonSafe, assertSchemaCompilable, validateEditToolResult, validateOrThrow,
  readToolChange, type EditToolResult, type KernelToolName, type ToolViewSpec,
} from '../src/index.js'
import { assertHelmxError, defProp } from './helpers/assert.js'

const redact = (t: string): string => t.replaceAll('SECRET', '[REDACTED]')

test('document receipts require a matching active view, resource owner and operation', () => {
  const pluginId = 'example:docs'
  const spec: ToolViewSpec = { id: 'document', toolNames: ['edit_doc'], change: 'edit' }
  const view = { pluginId, spec }
  const reference = { provider: pluginId, kind: 'doc', id: 'one', label: 'One', target: 'screen:example:docs/library' }
  const edit = { reference, path: 'one.md', replaced: true, diff: editResult().diff }
  const create = { reference, path: 'one.md', openInWorkbench: true }
  assert.equal(readToolChange(edit, view), edit)
  assert.equal(readToolChange(create, { pluginId, spec: { ...spec, change: 'create' } }), create)
  assert.equal(readToolChange(edit, undefined), undefined)
  for (const invalid of [create, { ...edit, diff: {} }, { ...edit, reference: { ...reference, provider: 'another' } },
    { ...edit, reference: { ...reference, target: 'screen:another/view' } }, { ...edit, reference: { ...reference, quote: { text: 'x' } } }]) {
    assert.equal(readToolChange(invalid, view), undefined)
  }
})

function editResult(over?: Partial<EditToolResult>): EditToolResult {
  return {
    path: '/workspace/example.ts', nodeId: 'remote-a', replaced: true,
    diff: {
      rows: [
        { kind: 'context', oldLine: 7, newLine: 7, text: 'function run() {' },
        { kind: 'remove', oldLine: 8, text: '  return 1' },
        { kind: 'add', newLine: 8, text: '  return 2' },
      ],
      addedLines: 1, removedLines: 1, firstChangedLine: 8, truncated: false,
    },
    ...over,
  }
}

test('edit presentation contract accepts valid/truncated/no-op diffs and rejects malformed or oversized payloads', () => {
  const validCases: EditToolResult[] = [
    editResult(),
    editResult({ artifactId: 'art-edit-1' }),
    editResult({ diff: { ...editResult().diff, rows: [], truncated: true } }),
    editResult({ diff: { ...editResult().diff, rows: [], addedLines: 0, removedLines: 0 } }),
  ]
  validCases.push({ ...editResult(), replaced: false, diff: { ...editResult().diff, rows: [], addedLines: 0, removedLines: 0 } })
  for (const val of validCases) {
    validateOrThrow(EDIT_TOOL_RESULT_SCHEMA, val, 'invalid edit diff result')
    assert.equal(validateEditToolResult(val).ok, true)
  }

  const addRow = { kind: 'add', newLine: 1, text: 'line' }
  const invalid: unknown[] = [
    { path: '/workspace/example.ts', nodeId: 'local', replaced: true },
    { ...editResult(), replaced: 'yes' }, { ...editResult(), nodeId: '' },
    { ...editResult(), artifactId: '' }, { ...editResult(), artifactId: 123 }, { ...editResult(), unexpected: true },
    ...[
      { kind: 'context', oldLine: 1, text: 'missing newLine' }, { kind: 'remove', oldLine: 1, newLine: 1, text: 'unexpected newLine' },
      { kind: 'add', newLine: 0, text: 'zero line' }, { kind: 'add', newLine: 1.5, text: 'fractional line' },
      { kind: 'add', newLine: Number.MAX_SAFE_INTEGER + 1, text: 'unsafe line' }, { kind: 'unknown', oldLine: 1, text: 'unknown row' },
    ].map((row) => ({ ...editResult(), diff: { ...editResult().diff, rows: [row] } })),
    { ...editResult(), diff: { ...editResult().diff, addedLines: -1 } },
    { ...editResult(), diff: { ...editResult().diff, rows: Array.from({ length: TOOL_DIFF_MAX_ROWS + 1 }, () => addRow) } },
    { ...editResult(), diff: { ...editResult().diff, rows: [{ ...addRow, text: 'x'.repeat(TOOL_DIFF_MAX_ROW_CHARS + 1) }] } },
  ]
  for (const bad of invalid) {
    assert.throws(() => validateOrThrow(EDIT_TOOL_RESULT_SCHEMA, bad, 'invalid edit diff result'), /invalid edit diff result/)
    assert.equal(validateEditToolResult(bad).ok, false)
  }
})

test('schema validator rejects $async and malformed JSON Schema declarations with invalid_plugin_schema', () => {
  assertSchemaCompilable(EDIT_TOOL_RESULT_SCHEMA)
  const badSchemas: unknown[] = [
    null, 'not-an-object', [], { type: 'object', $async: true },
    { type: 'object', properties: { nested: { type: 'string', $async: true } } },
    { type: 'not-a-type' }, { type: ['string', 'quux'] }, { type: 'string', pattern: '[unclosed' },
    { type: 'object', required: 'not-an-array' }, { type: 'array', minItems: -1 },
  ]
  for (const bad of badSchemas) {
    assertHelmxError(() => assertSchemaCompilable(bad as never), 'invalid_plugin_schema', { status: 500 })
    assertHelmxError(() => validateOrThrow(bad as never, {}, 'bad schema'), 'invalid_plugin_schema', { status: 500 })
  }
})

test('assertBoundedPresentationMeta: enforces 64 KiB UTF-8 byte cap, depth 12, 2000 nodes, DAG cloning, and null-proto', () => {
  assert.deepEqual([TOOL_PRESENTATION_META_MAX_BYTES, TOOL_PRESENTATION_META_MAX_DEPTH, TOOL_PRESENTATION_META_MAX_NODES], [65_536, 12, 2_000])

  const exactAscii = { s: 'a'.repeat(TOOL_PRESENTATION_META_MAX_BYTES - 8) }
  assert.equal(Buffer.byteLength(JSON.stringify(exactAscii), 'utf8'), TOOL_PRESENTATION_META_MAX_BYTES)
  assert.deepEqual(assertBoundedPresentationMeta(exactAscii), exactAscii)
  assertHelmxError(
    () => assertBoundedPresentationMeta({ s: 'a'.repeat(TOOL_PRESENTATION_META_MAX_BYTES - 7) }, { label: 'tool demo' }),
    'invalid_tool_result',
    { status: 500, match: 'max byte size' },
  )

  const cjkOver = { s: '中'.repeat(21_843) }
  assert.ok(cjkOver.s.length < TOOL_PRESENTATION_META_MAX_BYTES)
  assertHelmxError(() => assertBoundedPresentationMeta(cjkOver), 'invalid_tool_result', { match: 'max byte size' })
  const cjkFit = { s: '中'.repeat(21_842) }
  assert.deepEqual(assertBoundedPresentationMeta(cjkFit), cjkFit)

  const makeNested = (depth: number, leaf: unknown): Record<string, unknown> => {
    let cur: unknown = leaf
    for (let i = 0; i < depth - 1; i += 1) cur = { next: cur }
    return cur as Record<string, unknown>
  }
  const atLimit = makeNested(TOOL_PRESENTATION_META_MAX_DEPTH, { leaf: 'ok' })
  assert.deepEqual(assertBoundedPresentationMeta(atLimit), atLimit)
  for (const leaf of [{ leaf: 'too deep' }, [1]]) {
    assertHelmxError(() => assertBoundedPresentationMeta(makeNested(TOOL_PRESENTATION_META_MAX_DEPTH + 1, leaf)), 'invalid_tool_result', { match: 'max nesting depth' })
  }

  const exactNodes = { items: Array.from({ length: TOOL_PRESENTATION_META_MAX_NODES - 2 }, (_, i) => i) }
  assert.equal((assertBoundedPresentationMeta(exactNodes)['items'] as number[]).length, TOOL_PRESENTATION_META_MAX_NODES - 2)
  assertHelmxError(
    () => assertBoundedPresentationMeta({ items: Array.from({ length: TOOL_PRESENTATION_META_MAX_NODES - 1 }, (_, i) => i) }),
    'invalid_tool_result',
    { match: 'max node count' },
  )

  const shared = { tag: 'x' }
  const dag = assertBoundedPresentationMeta({ a: shared, b: shared })
  assert.deepEqual(dag, { a: { tag: 'x' }, b: { tag: 'x' } })
  assert.notEqual(dag['a'], shared)
  assert.notEqual(dag['a'], dag['b'])

  const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, { ok: true })
  assert.deepEqual(assertBoundedPresentationMeta(nullProto), { ok: true })
})

test('assertBoundedPresentationMeta: rejects non-plain objects, prototype keys, cycles, non-JSON values, and enforces redact + schema', () => {
  class Box { value = 1 }
  const sparse = [1, , 3]
  for (const bad of [
    null, undefined, 'str', 123, true, [1, 2], new Date(), new Map(), new Set(), new Box(), () => {},
    { n: Number.NaN }, { n: Number.POSITIVE_INFINITY }, { n: Number.NEGATIVE_INFINITY },
    { undef: undefined }, { list: [undefined] }, { list: sparse },
    { d: new Date() }, { m: new Map() }, { box: new Box() }, { fn: () => {} }, { sym: Symbol('s') }, { big: 1n },
  ]) {
    assertHelmxError(() => assertBoundedPresentationMeta(bad), 'invalid_tool_result', { status: 500 })
  }

  const nullProtoWithKey = Object.create(null) as Record<string, unknown>
  nullProtoWithKey['__proto__'] = 1
  for (const bad of [
    JSON.parse('{"__proto__":{"polluted":true}}'),
    JSON.parse('{"nested":{"__proto__":1}}'),
    { constructor: { bad: true } },
    { nested: { prototype: {} } },
    defProp({}, '__proto__', { value: { polluted: true }, enumerable: false }),
    nullProtoWithKey,
  ]) {
    assertHelmxError(() => assertBoundedPresentationMeta(bad), 'invalid_tool_result', { match: 'prototype key' })
  }

  const selfCycle: Record<string, unknown> = {}
  selfCycle['self'] = selfCycle
  const a: Record<string, unknown> = {}
  const b: Record<string, unknown> = { a }
  a['b'] = b
  const cyclicArr: unknown[] = []
  cyclicArr.push(cyclicArr)
  for (const cyclic of [selfCycle, a, { arr: cyclicArr }]) {
    assertHelmxError(() => assertBoundedPresentationMeta(cyclic), 'invalid_tool_result', { match: 'circular reference' })
  }

  const schema = {
    type: 'object',
    properties: { badge: { type: 'string' }, count: { type: 'integer' } },
    required: ['badge', 'count'],
    additionalProperties: false,
  }
  assert.deepEqual(assertBoundedPresentationMeta({ badge: 'tok=SECRET', count: 2 }, { redact, schema }), { badge: 'tok=[REDACTED]', count: 2 })
  assertHelmxError(() => assertBoundedPresentationMeta({ badge: 'ok', count: 'bad' }, { redact, schema }), 'invalid_tool_result', { match: 'presentationMetaSchema' })
  assertHelmxError(() => assertBoundedPresentationMeta({ badge: 'ok', count: 1 }, { schema: { type: 'object', $async: true } }), 'invalid_plugin_schema', { status: 500 })
  assertHelmxError(() => assertBoundedPresentationMeta({ SECRET_1: 'a', SECRET_2: 'b' }, { redact: (t) => t.replace(/SECRET_\d/, 'DUP') }), 'redacted_key_conflict', { status: 500 })
  assertHelmxError(() => assertBoundedPresentationMeta({ safeKey: 'a' }, { redact: (t) => (t === 'safeKey' ? '__proto__' : t) }), 'invalid_tool_result', { match: 'prototype key' })
  assertHelmxError(() => assertBoundedPresentationMeta({ s: 'X' }, { maxBytes: 12, redact: (t) => t.replaceAll('X', 'EXPANDED_VALUE') }), 'invalid_tool_result', { match: 'max byte size' })
})

test('assertBoundedPresentationMeta: inspects Reflect.ownKeys and rejects symbols, non-enumerables, accessors, and array extras', () => {
  const nullProto = (entries?: Record<string, unknown>) => Object.assign(Object.create(null) as Record<PropertyKey, unknown>, entries)

  // 1. Symbol own keys + secret redaction in symbol description
  const nullProtoSym = nullProto({ ok: true })
  nullProtoSym[Symbol('nullProto')] = 1
  for (const bad of [
    { ok: true, [Symbol('tag')]: 'v' },
    defProp({ ok: true }, Symbol('hidden'), { value: 'v', enumerable: false }),
    { ok: true, [Symbol.toStringTag]: 'Custom' },
    nullProtoSym,
    { nested: { [Symbol('deep')]: 'x' } },
  ]) {
    assertHelmxError(() => assertBoundedPresentationMeta(bad), 'invalid_tool_result', { status: 500, match: 'symbol key' })
  }
  assertHelmxError(() => assertBoundedPresentationMeta({ [Symbol('SECRET_TAG')]: 1 }, { redact }), 'invalid_tool_result', { match: '[REDACTED]', notInclude: ['SECRET'] })

  // 2. Non-enumerable own string keys (including getter never invoked & secret key redaction)
  let getterCalled = false
  const boomGet = () => { getterCalled = true; return 'forged' }
  for (const bad of [
    defProp({ ok: true }, 'hidden', { value: 'SECRET', enumerable: false }),
    { inner: defProp({ a: 1 }, 'hidden', { value: 2, enumerable: false }) },
    defProp(nullProto({ ok: true }), 'hidden', { value: 3, enumerable: false }),
    defProp({ ok: true }, 'toJSON', { value: () => ({ forged: true }), enumerable: false }),
    defProp({ ok: true }, 'lazy', { get: boomGet, enumerable: false }),
  ]) {
    assertHelmxError(() => assertBoundedPresentationMeta(bad), 'invalid_tool_result', { status: 500, match: 'non-enumerable' })
  }
  assert.equal(getterCalled, false)
  assertHelmxError(
    () => assertBoundedPresentationMeta(defProp({ ok: true }, 'SECRET_FIELD', { value: 'SECRET_VALUE', enumerable: false }), { redact }),
    'invalid_tool_result',
    { notInclude: ['SECRET'], check: (err) => assert.equal(JSON.stringify(err.details ?? {}).includes('SECRET'), false) },
  )

  // 3. Enumerable accessors on objects and arrays (never invoked, key name redacted)
  for (const bad of [
    defProp({ ok: true }, 'badge', { get: boomGet, enumerable: true }),
    { inner: defProp({ ok: true }, 'badge', { get: boomGet, enumerable: true }) },
    defProp(nullProto({ ok: true }), 'badge', { get: boomGet, enumerable: true }),
    defProp({ ok: true }, 'dropMe', { set() {}, enumerable: true }),
    { list: defProp([1, 2], '0', { get: boomGet, enumerable: true }) },
  ]) {
    assertHelmxError(() => assertBoundedPresentationMeta(bad), 'invalid_tool_result', { status: 500, match: 'accessor' })
  }
  assertHelmxError(
    () => assertBoundedPresentationMeta(defProp({ ok: true }, 'SECRET_GETTER', { get: boomGet, enumerable: true }), { redact }),
    'invalid_tool_result',
    { match: 'accessor', notInclude: ['SECRET'], check: (err) => assert.equal(JSON.stringify(err.details ?? {}).includes('SECRET'), false) },
  )
  assert.equal(getterCalled, false)

  // 4. Arrays: extra props, symbol keys, prototype keys, non-enumerable element, Array subclass
  for (const badArr of [
    Object.assign([1, 2], { extra: 'SECRET' }),
    defProp([1, 2], 'hidden', { value: 'SECRET', enumerable: false }),
    defProp([1, 2], '01', { value: 9, enumerable: true }),
    Object.assign([] as unknown[], { tag: 'x' }),
  ]) {
    assertHelmxError(() => assertBoundedPresentationMeta({ list: badArr }, { redact }), 'invalid_tool_result', {
      status: 500, match: 'extra own property', notInclude: ['SECRET'],
    })
  }
  const arrEnumSym = [1] as unknown[] & Record<symbol, unknown>
  arrEnumSym[Symbol('arrTag')] = 'x'
  for (const badArr of [arrEnumSym, defProp([1], Symbol('arrHidden'), { value: 'x', enumerable: false })]) {
    assertHelmxError(() => assertBoundedPresentationMeta({ list: badArr }), 'invalid_tool_result', { match: 'symbol key' })
  }
  for (const badArr of [
    defProp([1], '__proto__', { value: { polluted: true }, enumerable: false }),
    Object.assign([1], { constructor: { bad: true } }),
  ]) {
    assertHelmxError(() => assertBoundedPresentationMeta({ list: badArr }), 'invalid_tool_result', { match: 'prototype key' })
  }
  assertHelmxError(() => assertBoundedPresentationMeta({ list: defProp([1, 2], '0', { get: boomGet, enumerable: false }) }), 'invalid_tool_result', { match: 'non-enumerable' })
  assert.equal(getterCalled, false)

  class CustomArray extends Array {}
  const subArr = new CustomArray()
  subArr.push(1, 2)
  assertHelmxError(() => assertBoundedPresentationMeta({ list: subArr }), 'invalid_tool_result', { match: 'non-plain array' })

  assert.deepEqual(
    assertBoundedPresentationMeta({ ok: true, '0': 'zero', list: [1, { nested: 'SECRET' }] }, { redact }),
    { ok: true, '0': 'zero', list: [1, { nested: '[REDACTED]' }] },
  )
})

test('kernel builtin tool presentationMeta schemas and KERNEL_TOOL_NAMES stay aligned and strict', () => {
  const expectedTools: readonly KernelToolName[] = [
    'bash', 'read', 'write', 'edit', 'read_artifact', 'register_artifact', 'run_action', 'ask_user', 'load_skill',
  ]
  assert.deepEqual([...KERNEL_TOOL_NAMES], [...expectedTools])
  assert.equal(new Set(KERNEL_TOOL_NAMES).size, KERNEL_TOOL_NAMES.length)
  assertSchemaCompilable(READ_TOOL_TRUNCATION_SCHEMA)
  for (const [name, schema] of Object.entries(KERNEL_TOOL_PRESENTATION_META_SCHEMAS)) {
    assert.ok((KERNEL_TOOL_NAMES as readonly string[]).includes(name), `schema tool "${name}" must belong to KERNEL_TOOL_NAMES`)
    assertSchemaCompilable(schema)
  }
  assert.deepEqual(KERNEL_TOOL_PRESENTATION_META_SCHEMAS, {
    read: READ_TOOL_META_SCHEMA, write: WRITE_TOOL_META_SCHEMA, edit: EDIT_TOOL_RESULT_SCHEMA,
    bash: BASH_TOOL_META_SCHEMA, register_artifact: ARTIFACT_REGISTER_META_SCHEMA,
    read_artifact: ARTIFACT_READ_META_SCHEMA, ask_user: ASK_USER_TOOL_META_SCHEMA, run_action: s.anyObject(),
  })

  const schemaCases: Array<[Record<string, unknown>, unknown[], unknown[]]> = [
    [READ_TOOL_META_SCHEMA, [
      { path: '/a.ts', nodeId: 'local' },
      { path: '/a.ts', nodeId: 'local', truncation: { truncated: true, truncatedBy: 'lines', totalLines: 3000, totalBytes: 90_000, outputLines: 2000, outputBytes: 48_000, lastLinePartial: false, firstLineExceedsLimit: false, maxLines: 2000, maxBytes: 51_200 } },
      { path: '/img.png', nodeId: 'remote-1', mimeType: 'image/png', imageUnsupportedByModel: 'text-only' },
    ], [
      { path: '/a.ts', nodeId: 'local', content: 'leak' },
      { path: '/img.png', nodeId: 'local', mimeType: '' },
    ]],
    [WRITE_TOOL_META_SCHEMA, [
      { path: '/a.ts', nodeId: 'local', bytesWritten: 42 },
      { path: '/a.ts', nodeId: 'local', bytesWritten: 42, artifactId: 'art-1' },
    ], []],
    [BASH_TOOL_META_SCHEMA, [
      { ok: true, exitCode: 0, timedOut: false, nodeId: 'local', cwd: '/work' },
      { ok: false, exitCode: null, timedOut: true },
    ], [
      { ok: true, exitCode: 0, timedOut: false, output: 'stdout' },
    ]],
    [ARTIFACT_REGISTER_META_SCHEMA, [
      { artifactId: 'a1', path: '/f.txt', nodeId: 'local', name: 'f.txt', size: 10, mimeType: 'text/plain' },
    ], [
      { artifactId: 'a1', path: '/f.txt', nodeId: 'local', name: 'f.txt', size: 10, mimeType: 'text/plain', extra: true },
    ]],
    [ARTIFACT_READ_META_SCHEMA, [
      { id: 'a1', offset: 0, nextOffset: 4096, bytes: 4096 },
      { id: 'a1', offset: 4096, bytes: 0 },
      { id: 'a1', query: 'needle', matchCount: 3, truncatedMatches: true },
      { id: 'a1', query: 'needle', matchCount: 0 },
    ], [
      { id: 'a1', offset: 0, nextOffset: 4096, bytes: 4096, chunk: 'duplicated-body' },
      { id: 'a1', offset: 0, query: 'needle', matchCount: 1, bytes: 0 },
    ]],
    [ASK_USER_TOOL_META_SCHEMA, [
      { title: 'Clarify', questionCount: 1, outcome: 'answered', items: [{ id: 'db', question: 'Which DB?', answer: 'postgres' }] },
      { title: 'Clarify', questionCount: 2, outcome: 'superseded' },
    ], [
      { title: 'Clarify', questionCount: 0, outcome: 'answered' },
    ]],
  ]
  for (const [schema, valids, invalids] of schemaCases) {
    for (const ok of valids) assertBoundedPresentationMeta(ok, { schema })
    for (const bad of invalids) assert.throws(() => assertBoundedPresentationMeta(bad, { schema }))
  }
})

test('assertJsonSafe and REQUEST_SCHEMAS: shared strict JSON validation and compilable HTTP request schemas', () => {
  assert.deepEqual(
    assertJsonSafe({ token: 'SECRET', nested: [1, { SECRET_KEY: 'ok' }] }, { path: 'payload', requirePlainObject: true, redact }),
    { token: '[REDACTED]', nested: [1, { '[REDACTED]_KEY': 'ok' }] },
  )

  let getterCalled = false
  const withGetter = defProp({ ok: true }, 'bad', { get() { getterCalled = true; return 1 }, enumerable: true })
  assertHelmxError(() => assertJsonSafe(withGetter, { path: 'meta', requirePlainObject: true }), 'validation_error', { status: 400, match: 'accessor' })
  assert.equal(getterCalled, false)
  assertHelmxError(() => assertJsonSafe([1, 2], { path: 'meta', requirePlainObject: true }), 'validation_error', { match: 'plain JSON object' })
  assertHelmxError(() => assertJsonSafe({ n: Number.NaN }, { path: 'output', code: 'invalid_tool_result', status: 500 }), 'invalid_tool_result', { status: 500 })

  for (const schema of Object.values(REQUEST_SCHEMAS)) assertSchemaCompilable(schema)
  assert.ok(REQUEST_SCHEMA_PATTERNS.id.test('plugin:demo_1'))

  const reqCases: Array<[keyof typeof REQUEST_SCHEMAS, unknown[], unknown[]]> = [
    ['conversationInput', [
      { text: 'hello', whenBusy: 'steer' },
      { text: 'hello', model: 'tier/fast', thinkingLevel: 'high' },
    ], [
      { text: 'hello', model: 'invalid-no-slash' },
      { text: 'hello', thinkingLevel: 'ultra' },
      { text: 'hello', unknown: 1 },
    ]],
    ['pluginConfigPut', [
      { values: { group: { mode: 'fast', tags: [{ name: 'beta' }], count: 2, empty: null } } },
    ], [
      { values: ['wrong'] },
    ]],
    ['authPassword', [{ password: 'secret' }], [{ password: 'secret', extra: 1 }]],
    ['actionInvoke', [], [{ input: {}, conversationId: Number.MAX_SAFE_INTEGER + 1 }]],
    ['envExec', [
      { command: 'ls', env: { ['E'.repeat(128)]: 'ok' } },
    ], [
      { command: 'ls', conversationId: Number.MAX_SAFE_INTEGER + 1 },
      { command: 'ls', env: { ['E'.repeat(129)]: 'too-long' } },
    ]],
  ]
  for (const [key, valids, invalids] of reqCases) {
    for (const ok of valids) assert.doesNotThrow(() => validateOrThrow(REQUEST_SCHEMAS[key], ok, key))
    for (const bad of invalids) assertHelmxError(() => validateOrThrow(REQUEST_SCHEMAS[key], bad, key), 'validation_error')
  }
})
