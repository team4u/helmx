/**
 * DSL agent(prompt, { attachments }) 全链路回归：
 * worker/host 边界校验、初调与 label resume 透传、v2 journal key 固定槽、replay 命中/失配与 WorkflowService 适配器。
 */
import { strict as assert } from 'node:assert'
import { describe, it } from 'vitest'
import { HelmxError } from '@helmx/protocol'
import { agentJournalKey, runWorkflow, type JournalWriteInput, type WorkflowHost } from '../src/workflow/dsl/index.js'
import { makeWorkflowServiceEnv } from './helpers/workflow-plugin-host-harness.js'

const META = (name: string) => `export const meta = { name: "${name}", description: "test" }\n`

interface HostAudit {
  spawns: Array<{ prompt: string; attachments?: string[]; schema?: unknown; gate?: string }>
  resumes: Array<{ prompt: string; attachments?: string[] }>
  gateRuns: number
}

function makeAuditHost(): WorkflowHost & { audit(): HostAudit } {
  const state: HostAudit = { spawns: [], resumes: [], gateRuns: 0 }
  return {
    async spawnAgent(req) {
      state.spawns.push({
        prompt: req.prompt,
        ...(req.attachments !== undefined ? { attachments: [...req.attachments] } : {}),
        ...(req.schema !== undefined ? { schema: req.schema.schema } : {}),
        ...(req.gate !== undefined ? { gate: req.gate } : {}),
      })
      return { ok: true, text: `ok:${req.prompt}` }
    },
    abortAgent() {},
    async resumeAgent(_agentId, prompt, opts) {
      state.resumes.push({ prompt, ...(opts?.attachments !== undefined ? { attachments: [...opts.attachments] } : {}) })
      opts?.onResolved?.({ conversationId: 1 })
      return { ok: true, text: `resumed:${prompt}` }
    },
    async runGate(cmd) { state.gateRuns++; return { ok: true, output: `gate:${cmd}` } },
    async invokeAction() { throw new Error('no actions in audit host') },
    loadWorkflow() { return { ok: false, message: 'no nested workflows' } },
    audit: () => structuredClone(state),
  }
}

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
    const host = makeAuditHost()
    const res = await runWorkflow({ script: `${META('att-bad')}return await agent("p", ${optsLiteral})`, host, journal: { append: () => {} } })
    assert.equal(res.status, 'failed')
    assert.match(res.error ?? '', pattern)
    assert.equal(host.audit().spawns.length, 0)
  })

  it('forwards empty array, IDs + schema, and IDs + gate verbatim', async () => {
    const hEmpty = makeAuditHost()
    const rEmpty = await runWorkflow({ script: `${META('att-empty')}return await agent("p", { attachments: [] })`, host: hEmpty, journal: { append: () => {} } })
    assert.equal(rEmpty.status, 'completed', rEmpty.error)
    assert.deepEqual(hEmpty.audit().spawns, [{ prompt: 'p', attachments: [] }])

    const hSchema = makeAuditHost()
    const rSchema = await runWorkflow({
      script: `${META('att-schema')}return await agent("p", { attachments: ["art-1", "art-2"], schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false } })`,
      host: hSchema, journal: { append: () => {} },
    })
    assert.equal(rSchema.status, 'completed', rSchema.error)
    assert.deepEqual(hSchema.audit().spawns[0]!.attachments, ['art-1', 'art-2'])
    assert.ok(hSchema.audit().spawns[0]!.schema)

    const hGate = makeAuditHost()
    const rGate = await runWorkflow({
      script: `${META('att-gate')}return await agent("p", { attachments: ["art-g"], gate: "true" })`,
      host: hGate, journal: { append: () => {} },
    })
    assert.equal(rGate.status, 'completed', rGate.error)
    assert.equal(hGate.audit().spawns[0]!.gate, 'true')
    assert.equal(hGate.audit().gateRuns, 1)
  })
})

describe('workflow agent attachments: resume path', () => {
  it('forwards this turn attachments without auto-carrying originals and preserves gate combo', async () => {
    const host = makeAuditHost()
    const res = await runWorkflow({
      script:
        `${META('att-resume')}` +
        'const a = await agent("first", { label: "a", attachments: ["art-orig"] })\n' +
        'const b = await agent("again", { resume: "a" })\n' +
        'const c = await agent("more", { resume: "a", attachments: ["art-new"], gate: "true" })\n' +
        'return [a, b, c]',
      host, journal: { append: () => {} },
    })
    assert.equal(res.status, 'completed', res.error)
    const audit = host.audit()
    assert.deepEqual(audit.spawns[0]!.attachments, ['art-orig'])
    assert.equal(audit.resumes.length, 2)
    assert.equal(audit.resumes[0]!.attachments, undefined)
    assert.deepEqual(audit.resumes[1]!.attachments, ['art-new'])
    assert.equal(audit.gateRuns, 1)
  })

  it.each([
    ['model', '"m"'],
    ['agentType', '"m"'],
    ['isolation', '"worktree"'],
    ['effort', '"low"'],
  ])('resume mutual exclusion still rejects %s', async (opt, value) => {
    const host = makeAuditHost()
    const res = await runWorkflow({
      script: `${META(`att-res-${opt}`)}await agent("first", { label: "a" })\nreturn await agent("again", { resume: "a", ${opt}: ${value} })`,
      host, journal: { append: () => {} },
    })
    assert.equal(res.status, 'failed')
    assert.match(res.error ?? '', new RegExp(`resume and opts.${opt} are mutually exclusive`))
    assert.equal(host.audit().resumes.length, 0)
  })
})

describe('workflow agent attachments: journal key & replay', () => {
  it('key distinguishes presence/ID/order and v2 fixed slots prevent schema collision', () => {
    const base = { prompt: 'p', label: 'l' }
    const keys = [
      agentJournalKey(base),
      agentJournalKey({ ...base, attachments: [] }),
      agentJournalKey({ ...base, attachments: ['art-1'] }),
      agentJournalKey({ ...base, attachments: ['art-2'] }),
      agentJournalKey({ ...base, attachments: ['art-2', 'art-1'] }),
    ]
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
    const appends: JournalWriteInput[] = []
    const host1 = makeAuditHost()
    assert.equal((await runWorkflow({ script: script(['art-1']), host: host1, journal: { append: (e) => { appends.push(e) } } })).status, 'completed')
    const entries = appends.map((e, seq) => ({ v: 1 as const, seq, ...e }))

    const hHit = makeAuditHost()
    const hit = await runWorkflow({ script: script(['art-1']), host: hHit, journal: { entries, append: () => {} } })
    assert.deepEqual([hit.status, hit.replayedCount, hHit.audit().spawns.length], ['completed', 1, 0])

    for (const variant of [['art-2'], ['art-2', 'art-1'], undefined, []] as Array<string[] | undefined>) {
      const hMiss = makeAuditHost()
      const miss = await runWorkflow({ script: script(variant), host: hMiss, journal: { entries, append: () => {} } })
      assert.deepEqual([miss.status, hMiss.audit().spawns.length], ['completed', 1])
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
      spawns.push({
        prompt: req.prompt,
        ...(req.attachments !== undefined ? { attachments: [...req.attachments] } : {}),
        ...(req.resume !== undefined ? { resume: req.resume } : {}),
      })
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
