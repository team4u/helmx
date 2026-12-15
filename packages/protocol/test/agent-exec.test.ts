import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import {
  NODE_ID_PATTERN,
  NODE_ID_REGEX,
  agentTypeSyntaxError,
  assertAgentTypeSyntax,
  isValidNodeId,
  sanitizeAgentExecutionInfo,
  sanitizeAgentGateResult,
  sanitizeAgentNamespacedMeta,
} from '../src/index.js'
import { assertHelmxError, defProp } from './helpers/assert.js'

const ctx = { agentId: 'agent-x' }
const rejectsInfo = (value: unknown, match: string, code = 'execution_info_invalid'): void =>
  assertHelmxError(() => sanitizeAgentExecutionInfo(value, ctx), code, { match })

describe('sanitizeAgentExecutionInfo.meta envelope', () => {
  it('valid JSON-safe namespaces pass and are deep-cloned; explicit undefined keys are dropped', () => {
    const source: Record<string, unknown> = {
      nodeId: 'local', executionId: 'ws:p1', effectiveCwd: '/tmp/work',
      meta: {
        'builtin:workflow': { runId: 'r1', flags: [1, 'two', false, null, [3, { deep: true }]] },
        'other-plugin': { note: 'n', nested: { a: [{ b: 'c' }] } },
      },
    }
    const info = sanitizeAgentExecutionInfo(source, ctx)
    assert.deepEqual(info.meta, {
      'builtin:workflow': { runId: 'r1', flags: [1, 'two', false, null, [3, { deep: true }]] },
      'other-plugin': { note: 'n', nested: { a: [{ b: 'c' }] } },
    })
    const workflowSlot = (source['meta'] as Record<string, Record<string, unknown>>)['builtin:workflow']!
    workflowSlot['runId'] = 'mutated'
    ;(workflowSlot['flags'] as unknown[])[0] = 'mutated'
    assert.equal(info.meta?.['builtin:workflow']?.['runId'], 'r1')
    assert.equal((info.meta?.['builtin:workflow']?.['flags'] as unknown[])[0], 1)

    assert.deepEqual(sanitizeAgentExecutionInfo({ executionId: 'e', meta: { p: { keep: 1, drop: undefined } } }, ctx).meta, { p: { keep: 1 } })
    assert.deepEqual(
      sanitizeAgentExecutionInfo({ nodeId: ' node-1 ', conversationId: 7, executionId: 'e', effectiveCwd: '/abs' }, ctx),
      { nodeId: ' node-1 ', conversationId: 7, executionId: 'e', effectiveCwd: '/abs' },
    )
    let depth8: unknown = { leaf: true }
    for (let i = 0; i < 7; i += 1) depth8 = { a: depth8 }
    assert.ok(sanitizeAgentExecutionInfo({ executionId: 'e', meta: { p: depth8 } }, ctx).meta?.['p'])
  })

  it('rejects unknown/invalid top-level fields, malformed meta, non-JSON values, sparse arrays, cycles, and limit violations', () => {
    const cyclic: Record<string, unknown> = {}
    cyclic['self'] = cyclic
    const cyclicArr: unknown[] = []
    cyclicArr.push(cyclicArr)
    let deep: Record<string, unknown> = { leaf: true }
    for (let i = 0; i < 12; i += 1) deep = { nested: deep }
    const wide = Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`k${i}`, i]))
    const many = Array.from({ length: 70 }, () => Object.fromEntries(Array.from({ length: 64 }, (_, j) => [`k${j}`, j])))

    const cases: Array<[unknown, string, string?]> = [
      [{ executionId: 'e', controls: {} }, 'unknown field "controls"'],
      [{ executionId: 'e', worktree: { path: '/w' } }, 'unknown field "worktree"'],
      [{ conversationId: 5, workflowRunId: 'r1' }, 'unknown field "workflowRunId"'],
      [{ nodeId: 'local' }, 'at least one of conversationId or executionId'],
      [{}, 'at least one of conversationId or executionId'],
      ['str', 'callback payload must be an object'],
      [{ conversationId: 0 }, 'conversationId must be a positive integer'],
      [{ conversationId: 1.5 }, 'conversationId must be a positive integer'],
      [{ executionId: '' }, 'executionId must be a non-empty string'],
      [{ conversationId: 5, nodeId: '  ' }, 'nodeId must be a non-empty string'],
      [{ conversationId: 5, effectiveCwd: 'rel/path' }, 'effectiveCwd must be an absolute path'],
      [{ executionId: 'e', meta: [] }, 'must be a map from namespaces to plain objects', 'meta_invalid'],
      [{ executionId: 'e', meta: 'x' }, 'must be a map from namespaces to plain objects', 'meta_invalid'],
      [{ executionId: 'e', meta: null }, 'must be a map from namespaces to plain objects', 'meta_invalid'],
      [{ executionId: 'e', meta: { p: null } }, "the value of namespace 'p' must be a plain object", 'meta_invalid'],
      [{ executionId: 'e', meta: { p: [1] } }, "the value of namespace 'p' must be a plain object", 'meta_invalid'],
      [{ executionId: 'e', meta: { p: 'str' } }, "the value of namespace 'p' must be a plain object", 'meta_invalid'],
      [{ executionId: 'e', meta: { '  ': {} } }, 'namespace keys must be non-empty', 'meta_invalid'],
      [{ executionId: 'e', meta: { p: { fn: () => 1 } } }, 'non-JSON-safe value', 'meta_invalid'],
      [{ executionId: 'e', meta: { p: { sym: Symbol('s') } } }, 'non-JSON-safe value', 'meta_invalid'],
      [{ executionId: 'e', meta: { p: { nan: Number.NaN } } }, 'must be finite', 'meta_invalid'],
      [{ executionId: 'e', meta: { p: { inf: Number.POSITIVE_INFINITY } } }, 'must be finite', 'meta_invalid'],
      [{ executionId: 'e', meta: { p: { d: new Date(0) } } }, 'must be a plain object', 'meta_invalid'],
      [{ executionId: 'e', meta: { p: { m: new Map() } } }, 'must be a plain object', 'meta_invalid'],
      [{ executionId: 'e', meta: { p: { arr: [new Date(0)] } } }, 'must be a plain object', 'meta_invalid'],
      [{ executionId: 'e', meta: { p: { arr: [1, undefined] } } }, 'must not be undefined', 'meta_invalid'],
      [{ executionId: 'e', meta: { p: { arr: [1, , 3] } } }, 'must not be undefined', 'meta_invalid'],
      [{ executionId: 'e', meta: { p: cyclic } }, 'nesting depth exceeds', 'meta_invalid'],
      [{ executionId: 'e', meta: { p: { arr: cyclicArr } } }, 'nesting depth exceeds', 'meta_invalid'],
      [{ executionId: 'e', meta: { p: deep } }, 'nesting depth exceeds', 'meta_invalid'],
      [{ executionId: 'e', meta: { p: wide } }, 'object key count exceeds', 'meta_invalid'],
      [{ executionId: 'e', meta: { p: { s: 'x'.repeat(65_537) } } }, 'string length exceeds', 'meta_invalid'],
      [{ executionId: 'e', meta: { p: { arr: new Array(1025).fill(0) } } }, 'array length exceeds', 'meta_invalid'],
      [{ executionId: 'e', meta: { p: { many } } }, 'total meta node limit', 'meta_invalid'],
    ]
    for (const [val, reason, code] of cases) rejectsInfo(val, reason, code)
  })
})

describe('sanitizeAgentGateResult (gate result contract)', () => {
  it('accepts minimal/full/signalled payloads and rejects malformed, unknown, or mistyped fields', () => {
    for (const [input, expected] of [
      [{ ok: true, output: 'done' }, { ok: true, output: 'done' }],
      [{ ok: false, output: 'oops', exitCode: 3, timedOut: false }, { ok: false, output: 'oops', exitCode: 3, timedOut: false }],
      [{ ok: false, output: 'killed', exitCode: null, timedOut: true }, { ok: false, output: 'killed', exitCode: null, timedOut: true }],
    ] as const) {
      assert.deepEqual(sanitizeAgentGateResult(input, ctx), expected)
    }
    assert.equal(sanitizeAgentGateResult({ ok: false, output: '', exitCode: -1 }, ctx).exitCode, -1)

    for (const bad of ['str', null, [], 42, { output: 'x' }, { ok: 1, output: 'x' }, { ok: true }]) {
      assertHelmxError(() => sanitizeAgentGateResult(bad, ctx), 'gate_result_invalid')
    }
    assertHelmxError(() => sanitizeAgentGateResult({ ok: true, output: 'x', signal: 'SIGKILL' }, ctx), 'gate_result_invalid', { match: 'must not carry unknown fields' })
    for (const badExit of [1.5, '3', true, {}, Number.NaN]) {
      assertHelmxError(() => sanitizeAgentGateResult({ ok: false, output: '', exitCode: badExit as never }, ctx), 'gate_result_invalid', { match: 'exitCode' })
    }
    assertHelmxError(() => sanitizeAgentGateResult({ ok: false, output: '', timedOut: 'yes' as never }, ctx), 'gate_result_invalid', { match: 'timedOut' })
  })
})

describe('sanitizeAgentNamespacedMeta (standalone entry, same contract)', () => {
  it('handles undefined/valid inputs and rejects prototype keys, symbols, uninvoked accessors, non-enumerables, and namespace bombs', () => {
    const metaCtx = { ...ctx, field: 'meta' }
    assert.deepEqual(sanitizeAgentNamespacedMeta(undefined, metaCtx), {})
    assert.deepEqual(sanitizeAgentNamespacedMeta({ p: { a: [1, { b: null }] } }, metaCtx), { p: { a: [1, { b: null }] } })

    const own = (k: string, value: unknown) => defProp({}, k, { value, enumerable: true, writable: true, configurable: true })
    for (const k of ['__proto__', 'constructor', 'prototype']) {
      assertHelmxError(() => sanitizeAgentNamespacedMeta(own(k, { x: 1 }), metaCtx), 'meta_invalid', { match: 'forbidden prototype key' })
      assertHelmxError(() => sanitizeAgentNamespacedMeta({ p: own(k, 1) }, metaCtx), 'meta_invalid', { match: 'forbidden prototype key' })
      assertHelmxError(() => sanitizeAgentNamespacedMeta({ p: { nested: [own(k, { polluted: true })] } }, metaCtx), 'meta_invalid')
    }

    const sym = Symbol('hidden')
    for (const bad of [{ [sym]: { ok: true } }, { p: { [sym]: 1 } }]) {
      assertHelmxError(() => sanitizeAgentNamespacedMeta(bad, metaCtx), 'meta_invalid', { match: 'symbol key' })
    }

    let getterCalled = false
    const getFn = () => { getterCalled = true; return { ok: true } }
    for (const bad of [
      defProp({}, 'ns', { get: getFn, enumerable: true }),
      { p: defProp({}, 'bad', { get: getFn, enumerable: true }) },
    ]) {
      assertHelmxError(() => sanitizeAgentNamespacedMeta(bad, metaCtx), 'meta_invalid', { match: 'accessor' })
    }
    assert.equal(getterCalled, false)

    assertHelmxError(() => sanitizeAgentNamespacedMeta(defProp({}, 'ns', { value: { ok: true }, enumerable: false }), metaCtx), 'meta_invalid', { match: 'non-enumerable' })
    const tooMany = Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`ns${i}`, { ok: true }]))
    assertHelmxError(() => sanitizeAgentNamespacedMeta(tooMany, metaCtx), 'meta_invalid', { match: 'namespace count exceeds' })
    assert.equal(({} as Record<string, unknown>)['polluted'], undefined)
  })
})

describe('NODE_ID_* and agentTypeSyntaxError / assertAgentTypeSyntax', () => {
  it('validates NODE_ID_PATTERN / NODE_ID_REGEX / isValidNodeId across valid and invalid node IDs', () => {
    assert.equal(NODE_ID_PATTERN, '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$')
    assert.equal(NODE_ID_REGEX.source, NODE_ID_PATTERN)
    const schemaRegex = new RegExp(NODE_ID_PATTERN)
    for (const valid of ['local', 'a', '0', 'node-1', 'gpu_01.east', `n${'x'.repeat(127)}`]) {
      assert.deepEqual([isValidNodeId(valid), NODE_ID_REGEX.test(valid), schemaRegex.test(valid)], [true, true, true], valid)
    }
    for (const bad of ['', ' ', ' local', 'local ', '-bad', '.bad', '_bad', 'a/b', 'a:b', 'a b', 'node\n1', `n${'x'.repeat(128)}`, null, undefined, 123, true, {}, ['local']]) {
      assert.equal(isValidNodeId(bad), false, String(bad))
    }
  })

  it('validates agentType union contract and emits targeted diagnostics for tier/<id>, @<profile>, invalid strings, and non-strings', () => {
    assert.doesNotThrow(() => assertAgentTypeSyntax(undefined))
    for (const valid of ['', 'assistant', 'a', '0', 'code-2', `p${'x'.repeat(63)}`, 'herdr:agy', 'herdr:agy@lx', 'external:agent', 'test:unclaimed']) {
      assert.equal(agentTypeSyntaxError(valid), undefined, valid)
      assert.doesNotThrow(() => assertAgentTypeSyntax(valid))
    }

    for (const tierRef of ['tier/reviewer', 'tier/coder', 'tier/scout']) {
      const msg = agentTypeSyntaxError(tierRef)
      assert.ok(msg && msg.includes(tierRef) && msg.includes('tier/<id>') && msg.includes('model') && msg.includes('<available_profiles>') && !msg.toLowerCase().includes('illegal profile id'))
      assertHelmxError(() => assertAgentTypeSyntax(tierRef), 'validation_error', {
        status: 400, check: (err) => { assert.equal(err.message, msg); assert.equal((err.details as { agentType?: unknown })?.agentType, tierRef) },
      })
    }

    for (const [raw, bare] of [['@lx', 'lx'], ['@assistant', 'assistant'], ['@code-2', 'code-2']] as const) {
      const msg = agentTypeSyntaxError(raw)
      assert.ok(msg && msg.includes(raw) && msg.includes('@') && msg.includes(`'${bare}'`))
      assertHelmxError(() => assertAgentTypeSyntax(raw), 'validation_error', { status: 400, check: (err) => assert.equal(err.message, msg) })
    }

    for (const bad of ['openai/gpt-5', 'tier/', ':agy', 'herdr:', 'herdr: agy', 'a b', '   ', 'UPPER', '../etc', '@UPPER', `p${'x'.repeat(64)}`]) {
      const msg = agentTypeSyntaxError(bad)
      assert.ok(msg && msg.includes('a-z, 0-9, hyphen') && msg.includes('<namespace>:<kind>') && msg.includes('model'))
      assertHelmxError(() => assertAgentTypeSyntax(bad), 'validation_error', {
        status: 400, check: (err) => { assert.equal(err.message, msg); assert.equal((err.details as { agentType?: unknown })?.agentType, bad) },
      })
    }

    for (const bad of [null, 123, true, false, {}, ['assistant']]) {
      assertHelmxError(() => assertAgentTypeSyntax(bad), 'validation_error', {
        status: 400, match: 'agentType must be a string',
        check: (err) => assert.equal((err.details as { agentType?: unknown })?.agentType, bad),
      })
    }
  })
})
