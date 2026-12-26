/**
 * DSL agent(prompt, { attachments }) 全链路回归：
 * worker/host 边界校验、初调与 label resume 透传、v2 journal key 固定槽、replay 命中/失配与 WorkflowService 适配器。
 */
import { strict as assert } from 'node:assert'
import { describe, it } from 'vitest'
import { HelmxError } from '@helmx/protocol'
import { agentJournalKey } from '../src/workflow/dsl/index.js'
import { META, runAudited } from './helpers/workflow-dsl-harness.js'
import { makeWorkflowServiceEnv } from './helpers/workflow-plugin-host-harness.js'

describe('workflow agent attachments: worker & host boundary', () => {
  it.each([
    ['non-array', '{ attachments: "art-1" }', /attachments.*array/],
    ['non-string items', '{ attachments: [1, 2] }', /attachments/],
    ['empty string', '{ attachments: [""] }', /attachments/],
    ['blank string', '{ attachments: ["  "] }', /attachments/],
    ['mixed empty', '{ attachments: ["art-1", ""] }', /attachments/],
    ['mixed number', '{ attachments: ["a", 42] }', /attachments/],
    ['unknown key', '{ attachment: ["x"] }', /not a recognised option/],
  ])('rejects invalid input (%s) before host dispatch', async (_label, optsLiteral, pattern) => {
    const res = await runAudited(`${META('att-bad')}return await agent("p", ${optsLiteral})`)
    assert.equal(res.status, 'failed')
    assert.match(res.error ?? '', pattern)
    assert.equal(res.spawns.length, 0)
  })

  const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false }
  it.each([
    { name: 'empty', attachments: [] },
    { name: 'schema', attachments: ['art-1', 'art-2'], schema },
    { name: 'gate', attachments: ['art-g'], gate: 'true' },
  ])('forwards attachments with $name verbatim', async ({ name, ...opts }) => {
    const result = await runAudited(`${META(`att-${name}`)}return await agent("p", ${JSON.stringify(opts)})`)
    assert.equal(result.status, 'completed', result.error)
    assert.equal(result.spawns.length, 1)
    const { prompt, attachments, schema, gate } = result.spawns[0]!
    assert.deepEqual({ prompt, attachments, schema: schema?.schema, gate }, { prompt: 'p', schema: undefined, gate: undefined, ...opts })
    assert.equal(result.gates.length, Number(name === 'gate'))
  })
})

describe('workflow agent attachments: resume path', () => {
  it('forwards this turn attachments without auto-carrying originals and preserves gate combo', async () => {
    const audit = await runAudited(
      `${META('att-resume')}` +
      'const a = await agent("first", { label: "a", attachments: ["art-orig"] })\n' +
      'const b = await agent("again", { resume: "a" })\n' +
      'const c = await agent("more", { resume: "a", attachments: ["art-new"], gate: "true" })\n' +
      'return [a, b, c]',
    )
    assert.equal(audit.status, 'completed', audit.error)
    assert.deepEqual(audit.spawns[0]!.attachments, ['art-orig'])
    assert.equal(audit.resumes.length, 2)
    assert.equal(audit.resumes[0]!.attachments, undefined)
    assert.deepEqual(audit.resumes[1]!.attachments, ['art-new'])
    assert.equal(audit.gates.length, 1)
  })

  it.each([
    ['model', '"m"'],
    ['agentType', '"m"'],
    ['isolation', '"worktree"'],
    ['effort', '"low"'],
  ])('resume mutual exclusion still rejects %s', async (opt, value) => {
    const res = await runAudited(`${META(`att-res-${opt}`)}await agent("first", { label: "a" })\nreturn await agent("again", { resume: "a", ${opt}: ${value} })`)
    assert.equal(res.status, 'failed')
    assert.match(res.error ?? '', new RegExp(`resume and opts.${opt} are mutually exclusive`))
    assert.equal(res.resumes.length, 0)
  })
})

describe('workflow agent attachments: journal key & replay', () => {
  it('key distinguishes presence/ID/order and v2 fixed slots prevent schema collision', () => {
    const base = { prompt: 'p', label: 'l' }
    const keys = [undefined, [], ['art-1'], ['art-2'], ['art-2', 'art-1']].map((attachments) => agentJournalKey({ ...base, attachments }))
    assert.equal(new Set(keys).size, keys.length)

    const combos: Array<{ attachments?: string[]; schema?: string }> = [
      {}, { attachments: [] }, { attachments: ['a'] }, { attachments: ['a', 'b'] },
      { schema: '{"type":"object"}' }, { attachments: [], schema: '{"type":"object"}' },
      { attachments: ['a'], schema: '{"type":"object"}' }, { schema: '{"type":"array"}' }, { attachments: ['a'], schema: '{"type":"array"}' },
    ]
    assert.equal(new Set(combos.map((c) => agentJournalKey({ prompt: 'p', ...c }))).size, combos.length)
  })

  it('replay hits only on identical attachments and misses on change/reorder/remove/empty', async () => {
    const script = (ids?: string[]) =>
      `${META('att-replay')}return await agent("p", { ${ids === undefined ? '' : `attachments: ${JSON.stringify(ids)}, `}label: "pl" })`
    const first = await runAudited(script(['art-1']))
    assert.equal(first.status, 'completed')
    for (const variant of [['art-1'], ['art-2'], ['art-2', 'art-1'], undefined, []]) {
      const result = await runAudited(script(variant), first.entries)
      const hit = variant?.length === 1 && variant[0] === 'art-1'
      assert.deepEqual([result.status, result.replayedCount, result.spawns.length], ['completed', Number(hit), Number(!hit)])
    }
  })
})

describe('workflow agent attachments: service adapter', () => {
  it('forwards attachments on spawn & label resume, and surfaces artifact_forbidden on node', async (t) => {
    const spawns: Array<{ prompt: string; attachments?: string[]; resume?: string }> = []
    const { service } = makeWorkflowServiceEnv(t, async (req) => {
      if (req.attachments?.includes('foreign')) {
        throw new HelmxError('artifact_forbidden', '产物 foreign 越权挂载', 403)
      }
      spawns.push(req)
      req.onResolved?.({ conversationId: 1 + spawns.length })
      return `text:${req.prompt}`
    }, undefined, undefined, 'wf-att-svc-')

    // 1) 初调 + resume 透传
    const s1 = await service.run({
      conversationId: 1,
      script:
        `${META('att-svc-resume')}` +
        'const a = await agent("first", { label: "a", attachments: ["art-1", "art-2"] })\n' +
        'const b = await agent("again", { resume: "a", attachments: ["art-new"] })\nreturn [a, b]',
    })
    await service.wait(s1.id)
    assert.equal(service.getRun(s1.id).status, 'completed')
    assert.equal(spawns.length, 2)
    assert.deepEqual(spawns[0]!.attachments, ['art-1', 'art-2'])
    assert.ok(spawns[1]!.resume !== undefined)
    assert.deepEqual(spawns[1]!.attachments, ['art-new'])

    // 2) artifact_forbidden 浮现在节点错误（不吞错）
    const s2 = await service.run({
      conversationId: 1,
      script: `${META('att-svc-deny')}return await agent("p", { attachments: ["foreign"] })`,
    })
    await service.wait(s2.id)
    const run = service.getRun(s2.id)
    assert.equal(run.status, 'completed')
    const node = run.nodes?.find((n) => n.kind === 'agent')
    assert.equal(node?.status, 'failed')
    assert.match(node?.error ?? '', /artifact_forbidden/)
  })
})
