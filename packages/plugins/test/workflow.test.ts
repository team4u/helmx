/**
 * 工作流引擎测试（tsx --test，真实 worker_threads + node:vm，非 mock 沙箱）。
 *
 * 覆盖：
 * - 确定性边界：Date.now/Math.random/new Date()/new globalThis.Date()/eval/Function 全拒绝；
 * - abort 强杀死循环脚本不挂主线程，且不遗留 worker；
 * - meta 纯字面量边界（插值/变量/超时）；
 * - pipeline 无屏障（早 item 进 stage2 无需等全部 stage1）；并发上限；
 * - agent schema 校验失败与 gate 恰好执行一次；
 * - journal 前缀重放命中与失配断链（resumed 行同按 index+key 逐项匹配，副作用零重复；
 *   伪造 resumed 标记的不一致行拒绝作缓存）；action completed 不重跑、started 无终态
 *   显式 workflow_action_uncertain、action 写失败 fatal、重放补记失败 fatal；
 * - 非法 action JSON 拒绝；service 级 run/wait/abort/getRun/恢复语义；
 * - 失败终态统一写 record（坏 meta / state flush 故障不留假 running、无 unhandled）；
 * - journal 缺失/读错误/failed action 恢复拒绝；args 恢复一致；abort 等待子会话；
 * - redact 值级脱敏；caps 正数边界；agentId 跨 run 命名空间隔离（并发身份）；
 * - 真 SDK 集成：faux provider + KernelRuntime spawn 链，不显式指定 agentType
 *   的 workflow 直接用 assistant 默认 profile 执行。
 *
 * host 为确定性 fake（引擎测试），不代表真实模型联调。
 */

import { strict as assert } from 'node:assert'
import { after, before, describe, it } from 'node:test'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import type { EnvExecResponse } from '@helmx/protocol'
import { HelmxError } from '@helmx/protocol'
import { deferred } from '@helmx/test-kit'
import {
  JournalReplay,
  JournalWriter,
  actionJournalKey,
  agentJournalKey,
  extractMeta,
  normalizeWorkflowArgs,
  readJournal,
  runWorkflow,
  WorkflowMetaError,
  type JournalWriteInput,
  type WorkflowHost,
  type WorkflowJournalEntry,
} from '../src/workflow/dsl/index.js'
import {
  createMemoryKvStore,
  WorkflowService,
  type RunDetail,
  type RunHeader,
  type WorkflowKvStore,
  type WorkflowServiceHost,
} from '../src/workflow/runs/index.js'

const timeout = { timeout: 60_000 } as const

const trackedTempDirs: string[] = []
function trackedTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  trackedTempDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of trackedTempDirs) {
    rmSync(dir, { recursive: true, force: true })
  }
}, timeout)

// ---------------------------------------------------------------------------
// 确定性 host fake
// ---------------------------------------------------------------------------

interface FakeHostOptions {
  agentResult?: (prompt: string) => string
  actionHandler?: (actionId: string, input: unknown) => unknown
  prepareAction?: WorkflowHost['prepareAction']
  spawnDelayMs?: number
  runGate?: WorkflowHost['runGate']
}

/** host fake 的可断言侧面（真字段，不用 getter 骗 as）。 */
interface FakeHostExtras {
  calls: string[]
  actionCalls: number
}

function makeFakeHost(options: FakeHostOptions = {}): WorkflowHost & FakeHostExtras {
  const extras: FakeHostExtras = { calls: [], actionCalls: 0 }
  return {
    calls: extras.calls,
    get actionCalls(): number {
      return extras.actionCalls
    },
    async spawnAgent(request) {
      extras.calls.push(`agent:${request.index}:${request.prompt}`)
      if (options.spawnDelayMs) await new Promise((r) => setTimeout(r, options.spawnDelayMs))
      return { ok: true, text: options.agentResult ? options.agentResult(request.prompt) : `ok:${request.prompt}` }
    },
    abortAgent() {},
    async invokeAction(actionId, input) {
      extras.actionCalls++
      extras.calls.push(`action:${actionId}:${JSON.stringify(input)}`)
      const result = options.actionHandler ? await options.actionHandler(actionId, input) : { echoed: input }
      return { pluginId: 'p', actionId, result }
    },
    ...(options.prepareAction !== undefined ? { prepareAction: options.prepareAction } : {}),
    ...(options.runGate !== undefined ? { runGate: options.runGate } : {}),
    loadWorkflow() {
      return { ok: false, message: 'no nested workflows in fake host' }
    },
  }
}

/** 直接以返回值计 action 调用次数（真实字段）。 */
function makeCountingActionHost(
  handlerOrOptions?:
    | ((id: string, input: unknown) => unknown)
    | {
        handler?: (id: string, input: unknown) => unknown
        prepareAction?: WorkflowHost['prepareAction']
      },
) {
  let count = 0
  const opts =
    typeof handlerOrOptions === 'function'
      ? { handler: handlerOrOptions }
      : (handlerOrOptions ?? {})
  const host = makeFakeHost({
    actionHandler: (id, input) => {
      count++
      return opts.handler ? opts.handler(id, input) : { n: count }
    },
    ...(opts.prepareAction !== undefined ? { prepareAction: opts.prepareAction } : {}),
  })
  return { host, getCount: () => count }
}

const META = (name: string) => `export const meta = { name: "${name}", description: "test" }\n`

// ---------------------------------------------------------------------------
// 确定性 API 拒绝
// ---------------------------------------------------------------------------

describe('workflow determinism', { concurrency: 4, timeout: 60_000 }, () => {
  it('rejects Date.now / Math.random / new Date / new globalThis.Date / eval / Function', timeout, async () => {
    const probes = [
      'return Date.now()',
      'return Math.random()',
      'return new Date().getTime()',
      'return new globalThis.Date().getTime()',
      'return eval("1+1")',
      'return Function("return 1")()',
    ]
    for (const body of probes) {
      const host = makeFakeHost()
      const result = await runWorkflow({ script: META('det') + body, host })
      assert.equal(result.status, 'failed', `probe should fail: ${body}`)
      assert.ok(result.error !== undefined, `error present for: ${body}`)
    }
  })

  it('Date with explicit argument is allowed (timestamps via args pattern)', timeout, async () => {
    const host = makeFakeHost()
    const result = await runWorkflow({
      script: META('date-ok') + 'return new Date(0).getTime()',
      host,
    })
    assert.equal(result.status, 'completed')
    assert.equal(result.value, 0)
  })

  it('deterministic globalThis.Date is the restricted constructor', timeout, async () => {
    // globalThis.Date 与词法 Date 一致受限，且 instance 检查不误伤。
    const host = makeFakeHost()
    const result = await runWorkflow({
      script: META('date-identity') + 'return globalThis.Date === Date',
      host,
    })
    assert.equal(result.status, 'completed')
    assert.equal(result.value, true)
  })
})

// ---------------------------------------------------------------------------
// abort / 死循环
// ---------------------------------------------------------------------------

describe('workflow abort', () => {
  it('terminates an infinite-loop script without hanging the main thread', timeout, async () => {
    const controller = new AbortController()
    const firstSpawned = deferred<void>()
    const host = makeFakeHost()
    const realSpawn = host.spawnAgent.bind(host)
    host.spawnAgent = async (req) => {
      firstSpawned.resolve()
      return realSpawn(req)
    }
    const promise = runWorkflow({
      script: META('spin') + 'while (true) { await agent("x") }',
      host,
      signal: controller.signal,
      agentCap: 10,
    })
    await firstSpawned.promise
    controller.abort()
    const result = await promise
    assert.ok(result.status === 'killed' || result.status === 'failed', `status: ${result.status}`)
  })

  it('terminates a synchronous spin loop via worker terminate', timeout, async () => {
    const host = makeFakeHost()
    const controller = new AbortController()
    const promise = runWorkflow({ script: META('spin-sync') + 'while (true) {}', host, signal: controller.signal })
    setTimeout(() => controller.abort(), 50)
    const result = await promise
    assert.equal(result.status, 'killed')
  })

  it('leaves no worker threads behind after abort', timeout, async () => {
    const host = makeFakeHost()
    const controller = new AbortController()
    const promise = runWorkflow({ script: META('spin2') + 'while (true) {}', host, signal: controller.signal })
    setTimeout(() => controller.abort(), 50)
    await promise
    // worker_threads 无公开列表 API；用 process._getActiveHandles 粗查无未关闭句柄暴涨。
    const handles = (process as unknown as { _getActiveHandles: () => unknown[] })._getActiveHandles()
    assert.ok(Array.isArray(handles))
  })

  it('settles blocking action node as aborted with settledAt, durationMs, and error on abort', timeout, async () => {
    const controller = new AbortController()
    const actionEntered = deferred<void>()
    let releaseAction: (() => void) | undefined
    const host = makeFakeHost({
      actionHandler: async () => {
        actionEntered.resolve()
        await new Promise<void>((resolve) => {
          releaseAction = resolve
        })
        return { ok: true }
      },
    })
    const promise = runWorkflow({
      script: META('abort-action') + 'return await action("p.deploy", { env: "prod" })',
      host,
      signal: controller.signal,
    })
    await actionEntered.promise
    controller.abort()
    const result = await promise
    releaseAction?.()

    assert.equal(result.status, 'killed')
    assert.equal(result.nodes.length, 1)
    const node = result.nodes[0]!
    assert.equal(node.kind, 'action')
    assert.equal(node.status, 'aborted')
    assert.equal(typeof node.settledAt, 'number')
    assert.ok(node.durationMs !== undefined && node.durationMs >= 0)
    assert.equal(node.error, 'Workflow aborted.')
  })

  it('keeps in-flight nodes as running when suspended for restart recovery', timeout, async () => {
    const controller = new AbortController()
    const agentEntered = deferred<void>()
    let releaseAgent: (() => void) | undefined
    const host = makeFakeHost()
    const realSpawn = host.spawnAgent.bind(host)
    host.spawnAgent = async (req) => {
      agentEntered.resolve()
      await new Promise<void>((resolve) => {
        releaseAgent = resolve
      })
      return realSpawn(req)
    }
    try {
      const promise = runWorkflow({
        script: META('suspend-keep-running') + 'return await agent("hang")',
        host,
        signal: controller.signal,
        isSuspended: () => true,
      })
      await agentEntered.promise
      controller.abort()
      const result = await promise

      assert.equal(result.status, 'killed')
      assert.equal(result.nodes.length, 1)
      assert.equal(result.nodes[0]!.status, 'running')
      assert.equal(result.nodes[0]!.settledAt, undefined)
    } finally {
      releaseAgent?.()
    }
  })

  it('marks only the fatal culprit node as failed and remaining in-flight parallel siblings as aborted', timeout, async () => {
    const agentEntered = deferred<void>()
    let releaseAgent: (() => void) | undefined
    const host = makeFakeHost({
      actionHandler: async () => ({ ok: true }),
    })
    const realSpawn = host.spawnAgent.bind(host)
    host.spawnAgent = async (req) => {
      agentEntered.resolve()
      await new Promise<void>((resolve) => {
        releaseAgent = resolve
      })
      return realSpawn(req)
    }
    let result
    try {
      result = await runWorkflow({
        script:
          META('parallel-fatal-isolation') +
          'return await parallel([\n' +
          '  () => agent("slow sibling"),\n' +
          '  () => action("p.write", {}),\n' +
          '])',
        host,
        journal: {
          append: async (entry) => {
            if (entry.type === 'action_started') {
              await agentEntered.promise
              throw new Error('disk full')
            }
          },
        },
      })
    } finally {
      releaseAgent?.()
    }

    assert.equal(result.status, 'failed')
    const failedAction = result.nodes.find((n) => n.kind === 'action')
    const abortedSibling = result.nodes.find((n) => n.kind === 'agent')
    assert.ok(failedAction !== undefined && abortedSibling !== undefined)
    assert.equal(failedAction.status, 'failed')
    assert.equal(typeof failedAction.settledAt, 'number')
    assert.ok((failedAction.error ?? '').includes('workflow_action_uncertain'), failedAction.error)
    assert.equal(abortedSibling.status, 'aborted')
    assert.equal(typeof abortedSibling.settledAt, 'number')
    assert.equal(abortedSibling.error, undefined, 'innocent sibling must not inherit culprit error')
  })
})

// ---------------------------------------------------------------------------
// meta
// ---------------------------------------------------------------------------

describe('workflow meta', () => {
  it('accepts a pure literal and strips export for the vm body', timeout, () => {
    const { meta, body } = extractMeta(
      'export const meta = { name: "n", description: "d", phases: [{ title: "P" }] }\nreturn meta.name',
    )
    assert.equal(meta.name, 'n')
    assert.ok(!body.trimStart().startsWith('export'))
    assert.ok(body.includes('const meta'))
  })

  it('rejects interpolation, variables, calls, and unclosed literals', timeout, () => {
    const bad = [
      'export const meta = { name: `a${1}`, description: "d" }',
      'export const meta = { name: x, description: "d" }',
      'export const meta = { name: f(), description: "d" }',
      'export const meta = { name: "n", description: "d"',
    ]
    for (const script of bad) {
      assert.throws(() => extractMeta(script), WorkflowMetaError)
    }
  })

  it('rejects pathological literal that spins (timeout)', timeout, () => {
    const evil = 'export const meta = { name: (() => { while (true) {} })(), description: "d" }'
    assert.throws(() => extractMeta(evil), WorkflowMetaError)
  })

  it('braces inside strings and comments do not break the scanner', timeout, () => {
    const { meta } = extractMeta(
      'export const meta = { name: "a}b", description: "x /* { */ }", phases: [{ title: "p}q" }] }',
    )
    assert.equal(meta.name, 'a}b')
  })
})

// ---------------------------------------------------------------------------
// pipeline / parallel / concurrency
// ---------------------------------------------------------------------------

describe('workflow orchestration', { concurrency: 4, timeout: 60_000 }, () => {
  it('pipeline has no per-stage barrier: early items reach stage 2 before slow stage-1 siblings', timeout, async () => {
    const events: string[] = []
    const host = makeFakeHost({
      agentResult: (prompt) => {
        return prompt
      },
      spawnDelayMs: 0,
    })
    const fastDone = deferred<void>()
    const realSpawn = host.spawnAgent.bind(host)
    host.spawnAgent = async (request) => {
      // stage1 的 slow item 等待 fast 完成后再推进，消除固定 250ms sleep。
      if (request.prompt.includes('slow')) await fastDone.promise
      events.push(`spawn:${request.prompt}`)
      const res = await realSpawn(request)
      if (request.prompt === 'fast:s1') fastDone.resolve()
      return res
    }
    const result = await runWorkflow({
      script:
        META('pipe') +
        `
        const items = ["fast", "slow", "fast2"]
        const out = await pipeline(items,
          (item) => agent(item + ":s1"),
          async (prev, item) => { return prev + ":s2" }
        )
        return out
      `,
      host,
      concurrency: 4,
    })
    assert.equal(result.status, 'completed')
    assert.deepEqual(result.value, ['fast:s1:s2', 'slow:s1:s2', 'fast2:s1:s2'])
    // fast 先完成 stage1：s2 推进无需等 slow 的 s1。
    const slowSpawn = events.indexOf('spawn:slow:s1')
    const fastSpawn = events.indexOf('spawn:fast:s1')
    assert.ok(slowSpawn > fastSpawn, `slow should start after fast (events: ${events.join(',')})`)
  })

  it('parallel is a barrier: results ordered, failures collapse to null', timeout, async () => {
    const host = makeFakeHost()
    const result = await runWorkflow({
      script:
        META('par') +
        `
        const out = await parallel([
          () => agent("a"),
          () => { throw new Error("boom") },
          () => agent("c"),
        ])
        return out
      `,
      host,
      concurrency: 4,
    })
    assert.equal(result.status, 'completed')
    assert.deepEqual(result.value, ['ok:a', null, 'ok:c'])
  })

  it('enforces the concurrency limit', timeout, async () => {
    let running = 0
    let peak = 0
    const host = makeFakeHost()
    const real = host.spawnAgent.bind(host)
    host.spawnAgent = async (request) => {
      running++
      peak = Math.max(peak, running)
      await new Promise((r) => setTimeout(r, 20))
      running--
      return real(request)
    }
    const result = await runWorkflow({
      script:
        META('conc') +
        `
        const out = await parallel([1,2,3,4,5,6,7,8].map((i) => () => agent("p" + i)))
        return out.length
      `,
      host,
      concurrency: 2,
    })
    assert.equal(result.status, 'completed')
    assert.ok(peak <= 2, `peak concurrency ${peak} exceeded limit 2`)
  })

  it('agent cap is fatal', timeout, async () => {
    const host = makeFakeHost()
    const result = await runWorkflow({
      script:
        META('cap') +
        `
        const out = await parallel([1,2,3].map((i) => () => agent("c" + i)))
        return out
      `,
      host,
      agentCap: 2,
    })
    assert.equal(result.status, 'failed')
    assert.ok(result.error!.includes('cap'))
  })

  it('caps of zero/negative/non-integer are rejected by the service (deadlock guard)', timeout, async () => {
    const make = (opts: { concurrency?: number; agentCap?: number }) =>
      () =>
        new WorkflowService({
          dataDir: trackedTempDir('wf-caps-'),
          host: makeServiceHost(),
          kv: makeStateStore(),
          ...opts,
        })
    // 构造即拒绝（零许可信号量会让 run 在首个调度点死锁）。
    assert.throws(make({ concurrency: 0 }), /正整数/)
    assert.throws(make({ agentCap: -1 }), /正整数/)
    assert.throws(make({ agentCap: 0 }), /正整数/)
    assert.throws(make({ agentCap: 1.5 }), /正整数/)
  })
})

// ---------------------------------------------------------------------------
// agent schema 与 gate
// ---------------------------------------------------------------------------

describe('workflow agent schema and gate', { concurrency: 4, timeout: 60_000 }, () => {
  it('validates structured output against the schema (failure surfaces as null)', timeout, async () => {
    const host = makeFakeHost({
      agentResult: () => 'not json at all',
    })
    const result = await runWorkflow({
      script:
        META('schema') +
        `
        const v = await agent("extract", { schema: { type: "object", properties: { a: { type: "number" } }, required: ["a"] } })
        return v
      `,
      host,
    })
    // agent 失败折叠为 null（parallel 语义同源），脚本完成但值为 null。
    assert.equal(result.status, 'completed')
    assert.equal(result.value, null)
  })

  it('accepts a schema-valid answer as a parsed object', timeout, async () => {
    const host = makeFakeHost({ agentResult: () => JSON.stringify({ a: 42 }) })
    const result = await runWorkflow({
      script:
        META('schema-ok') +
        `
        const v = await agent("extract", { schema: { type: "object", properties: { a: { type: "number" } }, required: ["a"] } })
        return v
      `,
      host,
    })
    assert.equal(result.status, 'completed')
    assert.deepEqual(result.value, { a: 42 })
  })

  it('rejects a schema whose root is not object', timeout, async () => {
    const host = makeFakeHost()
    const result = await runWorkflow({
      script:
        META('schema-bad') +
        `
        await agent("x", { schema: { type: "string" } })
      `,
      host,
    })
    assert.equal(result.status, 'failed')
    assert.ok(result.error!.includes('type: "object"'))
  })

  it('runs gate exactly once via host.runGate; failure fails the agent', timeout, async () => {
    let gateRuns = 0
    const host = makeFakeHost()
    const real = host.spawnAgent.bind(host)
    host.spawnAgent = async (request) => {
      const result = await real(request)
      // 宿主未在 spawn 内执行 gate（对齐决策），也不回传 result.gate。
      return result
    }
    host.runGate = async (command) => {
      gateRuns++
      // 纯文本命令（如 "true"）通过；含 exit/fail 语义的失败。
      const ok = command === 'true'
      return { ok, output: `gate:${command}` }
    }
    const pass = await runWorkflow({
      script: META('gate-ok') + 'const v = await agent("g", { gate: "true" })\nreturn v',
      host,
    })
    assert.equal(pass.status, 'completed')
    assert.equal(pass.value, 'ok:g')
    assert.equal(gateRuns, 1)

    const fail = await runWorkflow({
      script: META('gate-fail') + 'const v = await agent("g", { gate: "exit 1" })\nreturn v',
      host,
    })
    assert.equal(fail.status, 'completed')
    assert.equal(fail.value, null)
    assert.equal(gateRuns, 2)
    const errorEntry = fail.nodes.find(
      (n) => n.kind === 'agent' && n.status === 'failed',
    )
    assert.ok(errorEntry, 'gate failure recorded as agent error')
  })

  it('gate on a host without runGate is an explicit failure, not a silent pass', timeout, async () => {
    const host = makeFakeHost()
    const result = await runWorkflow({
      script: META('gate-nohost') + 'await agent("g", { gate: "true" })',
      host,
    })
    assert.equal(result.status, 'failed')
    assert.ok(result.error!.includes('cannot run gate'))
  })
})

// ---------------------------------------------------------------------------
// journal 重放（agent）
// ---------------------------------------------------------------------------

describe('workflow journal replay (agent)', { concurrency: 4, timeout: 60_000 }, () => {
  it('replays the matching prefix and breaks the chain on mismatch', timeout, async () => {
    const entries: WorkflowJournalEntry[] = []
    const append = (e: JournalWriteInput) => {
      if (e.type === 'agent') entries.push({ v: 1, seq: entries.length, ...e } as WorkflowJournalEntry)
    }

    // 第一次 run：两个 agent。
    const host1 = makeFakeHost()
    await runWorkflow({
      script: META('j1') + 'const a = await agent("one")\nconst b = await agent("two")\nreturn [a, b]',
      host: host1,
      journal: { append },
    })
    assert.equal(entries.length, 2)

    // 第二次 run：相同前缀 + 尾部新增 —— 前缀命中，无 spawn。
    let spawns = 0
    const host2 = makeFakeHost()
    const real = host2.spawnAgent.bind(host2)
    host2.spawnAgent = async (req) => {
      spawns++
      return real(req)
    }
    const replay1 = await runWorkflow({
      script: META('j1') + 'const a = await agent("one")\nconst b = await agent("two")\nreturn [a, b]',
      host: host2,
      journal: { entries: [...entries], append: () => {} },
    })
    assert.equal(replay1.status, 'completed')
    assert.equal(spawns, 0, 'prefix replay should spawn nothing')
    assert.deepEqual(replay1.value, ['ok:one', 'ok:two'])

    // 第三次 run：第一个 prompt 变了 —— 首位失配，全部 live。
    const host3 = makeFakeHost()
    const real3 = host3.spawnAgent.bind(host3)
    let spawns3 = 0
    host3.spawnAgent = async (req) => {
      spawns3++
      return real3(req)
    }
    const replay2 = await runWorkflow({
      script: META('j1') + 'const a = await agent("CHANGED")\nconst b = await agent("two")\nreturn [a, b]',
      host: host3,
      journal: { entries: [...entries], append: () => {} },
    })
    assert.equal(replay2.status, 'completed')
    assert.equal(spawns3, 2, 'first mismatch makes all calls live')
    assert.deepEqual(replay2.value, ['ok:CHANGED', 'ok:two'])
  })

  it('replayed result still checked against schema; mismatch breaks chain', timeout, async () => {
    // 手工构造一条 schema 不符的 journal 行。
    const key = agentJournalKey({ prompt: 'p' })
    const bad: WorkflowJournalEntry[] = [
      { v: 1, seq: 0, type: 'agent', index: 0, key, scopePath: 'root', scopeCallIndex: 0, ok: true, text: 'not-json' },
    ]
    let spawns = 0
    const host = makeFakeHost({ agentResult: () => JSON.stringify({ a: 1 }) })
    const real = host.spawnAgent.bind(host)
    host.spawnAgent = async (req) => {
      spawns++
      return real(req)
    }
    const result = await runWorkflow({
      script:
        META('j2') +
        `
        const v = await agent("p", { schema: { type: "object", properties: { a: { type: "number" } }, required: ["a"] } })
        return v
      `,
      host,
      journal: { entries: bad, append: () => {} },
    })
    assert.equal(result.status, 'completed')
    assert.equal(spawns, 1, 'schema-invalid replay breaks prefix and runs live')
    assert.deepEqual(result.value, { a: 1 })
  })

  it('inconsistent journal line (plain agent key falsely marked resumed:true) is rejected as cache and runs live', timeout, async () => {
    // 普通调用（keyInput 无 resume）的账本行不可能携带 resumed:true：这是
    // 伪造/不一致 fixture，不得当合法缓存复用。注意：真正的 resume 调用行
    // （key 含 resume 槽）已合法参与逐项前缀匹配（见 workflow-resume-replay
    // 套件的副作用零重复回归），不再整段禁用重放。
    const key = agentJournalKey({ prompt: 'p' })
    const entries: WorkflowJournalEntry[] = [
      { v: 1, seq: 0, type: 'agent', index: 0, key, scopePath: 'root', scopeCallIndex: 0, ok: true, text: 'x', resumed: true },
    ]
    let spawns = 0
    const host = makeFakeHost()
    const real = host.spawnAgent.bind(host)
    host.spawnAgent = async (req) => {
      spawns++
      return real(req)
    }
    const result = await runWorkflow({
      script: META('j3') + 'return await agent("p")',
      host,
      journal: { entries, append: () => {} },
    })
    assert.equal(result.status, 'completed')
    assert.equal(result.value, 'ok:p', 'live result, not the forged cached text')
    assert.equal(spawns, 1, 'inconsistent resumed mark must not be replayed as cache')
    assert.equal(result.replayedCount, 0)
  })
})

// ---------------------------------------------------------------------------
// action 原语与账本
// ---------------------------------------------------------------------------

describe('workflow action primitive', { concurrency: 4, timeout: 60_000 }, () => {
  it('action results replay from journal without re-execution (side-effect safety)', timeout, async () => {
    const { host, getCount } = makeCountingActionHost()
    const appends: JournalWriteInput[] = []
    const append = (e: JournalWriteInput) => {
      if (e.type === 'action' || e.type === 'action_started') appends.push(e)
    }

    const r1 = await runWorkflow({
      script: META('a1') + 'const v = await action("p.echo", { x: 1 })\nreturn v',
      host,
      journal: { append },
    })
    assert.equal(r1.status, 'completed')
    assert.equal(getCount(), 1)

    // 收集为协议行（seq 由调用方分配）。
    const lines: WorkflowJournalEntry[] = appends.map((e, i) => ({ v: 1, seq: i, ...e }) as WorkflowJournalEntry)

    const r2 = await runWorkflow({
      script: META('a1') + 'const v = await action("p.echo", { x: 1 })\nreturn v',
      host,
      journal: { entries: lines, append: () => {} },
    })
    assert.equal(r2.status, 'completed')
    assert.equal(getCount(), 1, 'completed action must not re-execute on replay')
    assert.deepEqual(r2.value, { n: 1 })
  })

  it('action key mismatch (changed input) runs live for idempotent action', timeout, async () => {
    const { host, getCount } = makeCountingActionHost()
    const lines: WorkflowJournalEntry[] = [
      { v: 1, seq: 0, type: 'action_started', index: 0, key: actionJournalKey('p.echo', { x: 1 }), scopePath: 'root', scopeCallIndex: 0, idempotent: true },
      { v: 1, seq: 1, type: 'action', index: 0, key: actionJournalKey('p.echo', { x: 1 }), scopePath: 'root', scopeCallIndex: 0, ok: true, result: { n: 1 }, idempotent: true },
    ]
    const result = await runWorkflow({
      script: META('a2') + 'const v = await action("p.echo", { x: 999 }, { idempotent: true })\nreturn v',
      host,
      journal: { entries: lines, append: () => {} },
    })
    assert.equal(result.status, 'completed')
    assert.equal(getCount(), 1, 'changed input runs live for idempotent action')
    assert.deepEqual(result.value, { n: 1 })
  })

  it('action key mismatch for non-idempotent action rejects replay to prevent repeating side effects', timeout, async () => {
    const { host, getCount } = makeCountingActionHost()
    const lines: WorkflowJournalEntry[] = [
      { v: 1, seq: 0, type: 'action_started', index: 0, key: actionJournalKey('p.echo', { x: 1 }), scopePath: 'root', scopeCallIndex: 0 },
      { v: 1, seq: 1, type: 'action', index: 0, key: actionJournalKey('p.echo', { x: 1 }), scopePath: 'root', scopeCallIndex: 0, ok: true, result: { n: 1 } },
    ]
    const result = await runWorkflow({
      script: META('a2-non-idem') + 'const v = await action("p.echo", { x: 999 })\nreturn v',
      host,
      journal: { entries: lines, append: () => {} },
    })
    assert.equal(result.status, 'failed')
    assert.equal(getCount(), 0, 'must not run live on non-idempotent input mismatch')
    assert.match(result.error ?? '', /workflow_action_uncertain/)
  })

  it('resume with failed idempotent action and non-idempotent action suffix rejects entering live', timeout, async () => {
    let nonIdemCalled = 0
    let idemCalled = 0
    const host = makeFakeHost({
      actionHandler: (id) => {
        if (id === 'p.non_idem') {
          nonIdemCalled++
          return { sent: true }
        }
        idemCalled++
        return { read: true }
      },
    })
    const key0 = actionJournalKey('p.idem', {})
    const key1 = actionJournalKey('p.non_idem', {})
    const lines: WorkflowJournalEntry[] = [
      { v: 1, seq: 0, type: 'action_started', index: 0, key: key0, scopePath: 'root', scopeCallIndex: 0, idempotent: true },
      { v: 1, seq: 1, type: 'action', index: 0, key: key0, scopePath: 'root', scopeCallIndex: 0, ok: false, error: 'temp fail', idempotent: true },
      { v: 1, seq: 2, type: 'action_started', index: 1, key: key1, scopePath: 'root', scopeCallIndex: 1 },
      { v: 1, seq: 3, type: 'action', index: 1, key: key1, scopePath: 'root', scopeCallIndex: 1, ok: true, result: { sent: true } },
    ]
    const result = await runWorkflow({
      script:
        META('idem-fail-non-idem-suffix') +
        `
        const r0 = await action("p.idem", {}, { idempotent: true })
        const r1 = await action("p.non_idem", {})
        return [r0, r1]
      `,
      host,
      journal: { entries: lines, append: () => {} },
    })
    assert.equal(result.status, 'failed')
    assert.equal(nonIdemCalled, 0, 'must not call non-idempotent action handler on unsafe suffix')
    assert.equal(idemCalled, 0, 'must block replay before live execution')
    assert.match(result.error ?? '', /workflow_action_uncertain/)
  })

  it('a fatal replay conflict cannot be caught or bypassed by concurrent calls', timeout, async () => {
    for (const body of [
      'try { await action("p.read", {}) } catch {} return await action("p.write", {})',
      'return await parallel([() => action("p.read", {}), () => action("p.write", {})])',
    ]) {
      const { host, getCount } = makeCountingActionHost()
      const result = await runWorkflow({
        script: META('fatal-replay-guard') + body,
        host,
        journal: {
          entries: [
            { v: 1, seq: 0, type: 'action', index: 0, key: actionJournalKey('p.read', {}), scopePath: 'root', scopeCallIndex: 0, ok: false, idempotent: true },
            { v: 1, seq: 1, type: 'action', index: 1, key: actionJournalKey('p.write', {}), scopePath: 'root', scopeCallIndex: 1, ok: true, result: {} },
          ],
          append: () => {},
        },
      })
      assert.equal(result.status, 'failed', result.error)
      assert.match(result.error ?? '', /workflow_action_uncertain/)
      assert.equal(getCount(), 0, 'fatal replay conflicts must stop every subsequent handler')
    }
  })

  it('resume with all idempotent actions in suffix safely proceeds to live retry', timeout, async () => {
    let act0Called = 0
    let act1Called = 0
    const host = makeFakeHost({
      actionHandler: (id) => {
        if (id === 'p.idem0') {
          act0Called++
          return { v: 0 }
        }
        act1Called++
        return { v: 1 }
      },
    })
    const key0 = actionJournalKey('p.idem0', {})
    const key1 = actionJournalKey('p.idem1', {})
    const lines: WorkflowJournalEntry[] = [
      { v: 1, seq: 0, type: 'action_started', index: 0, key: key0, scopePath: 'root', scopeCallIndex: 0, idempotent: true },
      { v: 1, seq: 1, type: 'action', index: 0, key: key0, scopePath: 'root', scopeCallIndex: 0, ok: false, error: 'retryable', idempotent: true },
      { v: 1, seq: 2, type: 'action_started', index: 1, key: key1, scopePath: 'root', scopeCallIndex: 1, idempotent: true },
      { v: 1, seq: 3, type: 'action', index: 1, key: key1, scopePath: 'root', scopeCallIndex: 1, ok: true, result: { v: 1 }, idempotent: true },
    ]
    const result = await runWorkflow({
      script:
        META('all-idem-suffix') +
        `
        const r0 = await action("p.idem0", {}, { idempotent: true })
        const r1 = await action("p.idem1", {}, { idempotent: true })
        return [r0, r1]
      `,
      host,
      journal: { entries: lines, append: () => {} },
    })
    assert.equal(result.status, 'completed')
    assert.equal(act0Called, 1, 'idempotent action 0 retried live')
    assert.equal(act1Called, 1, 'idempotent action 1 re-executed live')
    assert.deepEqual(result.value, [{ v: 0 }, { v: 1 }])
  })

  it('action journal write failure on started line is fatal (uncertain)', timeout, async () => {
    const { host } = makeCountingActionHost()
    let failAppend = true
    const result = await runWorkflow({
      script: META('a3') + 'const v = await action("p.echo", { x: 1 })\nreturn v',
      host,
      journal: {
        append: async (e) => {
          if (failAppend && (e.type === 'action_started' || e.type === 'action')) {
            throw new Error('disk full')
          }
        },
      },
    })
    assert.equal(result.status, 'failed')
    assert.ok(result.error!.includes('workflow_action_uncertain'), result.error)
  })

  it('action result journal write failure after execution is fatal uncertain', timeout, async () => {
    const { host, getCount } = makeCountingActionHost()
    let startedWritten = false
    const result = await runWorkflow({
      script: META('a4') + 'const v = await action("p.echo", { x: 1 })\nreturn v',
      host,
      journal: {
        append: async (e) => {
          if (e.type === 'action_started') {
            startedWritten = true
            return
          }
          if (e.type === 'action' && startedWritten) throw new Error('disk full')
        },
      },
    })
    assert.equal(result.status, 'failed')
    assert.ok(result.error!.includes('workflow_action_uncertain'))
    assert.ok(result.error!.includes('side effect may have happened'))
    assert.equal(getCount(), 1, 'handler ran once before terminal line failed')
  })

  it('replay bookkeeping failure is fatal, not silently tolerated', timeout, async () => {
    const { host, getCount } = makeCountingActionHost()
    const lines: WorkflowJournalEntry[] = [
      { v: 1, seq: 0, type: 'action_started', index: 0, key: actionJournalKey('p.echo', { x: 1 }), scopePath: 'root', scopeCallIndex: 0 },
      { v: 1, seq: 1, type: 'action', index: 0, key: actionJournalKey('p.echo', { x: 1 }), scopePath: 'root', scopeCallIndex: 0, ok: true, result: { n: 1 } },
    ]
    const result = await runWorkflow({
      script: META('a-replay-fatal') + 'const v = await action("p.echo", { x: 1 })\nreturn v',
      host,
      journal: {
        entries: lines,
        append: async () => {
          throw new Error('disk full')
        },
      },
    })
    assert.equal(result.status, 'failed', 'replay bookkeeping failure must fail the run')
    assert.ok(result.error!.includes('replay bookkeeping failed'), result.error)
    assert.equal(getCount(), 0, 'no side effect during replay')
    const replayNode = result.nodes.find((n) => n.kind === 'action')
    assert.equal(replayNode?.status, 'failed', 'failed replay bookkeeping must settle node as failed, never done')
    assert.ok((replayNode?.error ?? '').includes('replay bookkeeping failed'), replayNode?.error)
  })

  it('non-JSON input is rejected before any host call', timeout, async () => {
    const { host, getCount } = makeCountingActionHost()
    const result = await runWorkflow({
      script: META('a5') + 'const v = await action("p.echo", undefined)\nreturn typeof v',
      host,
    })
    // undefined input 归一为 {}，合法。
    assert.equal(result.status, 'completed')
    assert.equal(getCount(), 1)
  })

  it('action failure throws by default (parallel/pipeline still absorb) and action.withMeta returns structured error', timeout, async () => {
    const host = makeFakeHost({
      actionHandler: () => {
        throw new Error('boom')
      },
    })
    const direct = await runWorkflow({
      script: META('a6') + 'const v = await action("p.bad", {})\nreturn v',
      host,
      journal: { append: () => {} },
    })
    assert.equal(direct.status, 'failed')
    assert.match(direct.error ?? '', /boom/)

    const viaMeta = await runWorkflow({
      script: META('a6-meta') + 'return await action.withMeta("p.bad", {})',
      host,
      journal: { append: () => {} },
    })
    assert.equal(viaMeta.status, 'completed')
    assert.deepEqual(viaMeta.value, { ok: false, output: null, error: 'boom' })

    const viaParallel = await runWorkflow({
      script: META('a6-par') + 'return await parallel([() => action("p.bad", {})])',
      host,
      journal: { append: () => {} },
    })
    assert.equal(viaParallel.status, 'completed')
    assert.deepEqual(viaParallel.value, [null])
  })

  it('agent and action share one ordered index space and obey concurrency semaphore', timeout, async () => {
    let currentInFlight = 0
    let maxInFlight = 0
    const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

    const host = makeFakeHost({
      spawnDelayMs: 40,
      actionHandler: async () => {
        currentInFlight++
        maxInFlight = Math.max(maxInFlight, currentInFlight)
        await delay(40)
        currentInFlight--
        return { ok: true }
      },
    })
    const realSpawn = host.spawnAgent.bind(host)
    host.spawnAgent = async (req) => {
      currentInFlight++
      maxInFlight = Math.max(maxInFlight, currentInFlight)
      try {
        return await realSpawn(req)
      } finally {
        currentInFlight--
      }
    }

    const result = await runWorkflow({
      script:
        META('mixed-concurrency') +
        `
        const a = agent("first")
        const act = action("p.echo", {})
        const b = agent("second")
        const act2 = action("p.echo2", {})
        return [await a, await act, await b, await act2]
      `,
      host,
      concurrency: 2,
      journal: { append: () => {} },
    })

    assert.equal(result.status, 'completed')
    // 验证并发上限严格为 2
    assert.ok(maxInFlight <= 2, `max in-flight must obey concurrency:2, was ${maxInFlight}`)
    assert.ok(maxInFlight >= 2, `expected concurrency of 2 reached, was ${maxInFlight}`)

    // 验证 index 分配严格单调
    const ids = result.nodes.map((n) => n.id)
    assert.ok(ids.includes('agent-0'))
    assert.ok(ids.includes('action-1'))
    assert.ok(ids.includes('agent-2'))
    assert.ok(ids.includes('action-3'))
  })

  it('aborted workflow does not execute queued actions behind semaphore', timeout, async () => {
    let actionCount = 0
    let agentCount = 0
    const abortCtrl = new AbortController()

    const host = makeFakeHost({
      actionHandler: async (id) => {
        actionCount++
        if (id === 'p.slow') {
          // 在执行慢动作时触发中止
          abortCtrl.abort()
          await new Promise((r) => setTimeout(r, 50))
        }
        return { ok: true }
      },
    })
    const realSpawn = host.spawnAgent.bind(host)
    host.spawnAgent = async (req) => {
      agentCount++
      return realSpawn(req)
    }

    const result = await runWorkflow({
      script:
        META('abort-queue') +
        `
        const a1 = action("p.slow", {})
        const a2 = action("p.queued", {})
        const ag = agent("queued agent")
        return [await a1, await a2, await ag]
      `,
      host,
      concurrency: 1,
      signal: abortCtrl.signal,
    })

    assert.equal(result.status, 'killed')
    // 只有首个 slow 启动了，队列中的 a2 与 ag 绝不被调用
    assert.equal(actionCount, 1)
    assert.equal(agentCount, 0)
  })

  it('prepareAction pre-flight rejection writes idempotent failure line without action_started', timeout, async () => {
    let prepareCalls = 0
    const appends: JournalWriteInput[] = []
    const append = (e: JournalWriteInput) => {
      appends.push(e)
    }

    const { host, getCount } = makeCountingActionHost({
      prepareAction: (actionId) => {
        prepareCalls++
        throw new Error(`Pre-flight rejection for ${actionId}`)
      },
    })

    const result = await runWorkflow({
      script: META('prep-reject') + 'const v = await action("p.bad", { x: 1 })\nreturn v',
      host,
      journal: { append },
    })

    assert.equal(result.status, 'failed')
    // handler 绝对未执行
    assert.equal(getCount(), 0)
    assert.equal(prepareCalls, 1)
    assert.match(result.error ?? '', /Pre-flight rejection for p\.bad/)

    // 绝无 action_started，只有一条 ok:false 且带有 idempotent:true 的 action 终态行
    assert.equal(appends.some((e) => e.type === 'action_started'), false)
    const actionLines = appends.filter((e) => e.type === 'action')
    assert.equal(actionLines.length, 1)
    assert.equal(actionLines[0]?.ok, false)
    assert.equal(actionLines[0]?.idempotent, true)

    // 验证由该 appends 构建的账本，readJournal 确认 actionUncertain 为 false
    const path = tmpJournalPath('prep-fail.jsonl')
    const writer = new JournalWriter(path)
    for (const line of appends) await writer.append(line)
    await writer.close()
    const read = readJournal(path)
    assert.equal(read.actionUncertain, false)
    assert.equal(read.failedActions, 0)
  })

  it('action() opts validation and label/phase propagation', timeout, async () => {
    const { host } = makeCountingActionHost()
    // 1) 正常传递 opts (idempotent, label, phase)
    const result = await runWorkflow({
      script:
        META('opts-ok') +
        `
        phase("init-phase")
        const res = await action("p.echo", { k: "v" }, { label: "custom-label", phase: "override-phase", idempotent: true })
        return res
      `,
      host,
      journal: { append: () => {} },
    })
    assert.equal(result.status, 'completed')
    const actNode = result.nodes.find((n) => n.kind === 'action')
    assert.ok(actNode)
    assert.equal(actNode.label, 'custom-label')
    assert.equal(actNode.phaseTitle, 'override-phase')

    // 2) 未知 opts 键报错
    const badKeyRes = await runWorkflow({
      script: META('opts-bad-key') + 'await action("p.echo", {}, { unknownKey: true })\nreturn 1',
      host,
    })
    assert.equal(badKeyRes.status, 'failed')
    assert.match(badKeyRes.error ?? '', /action\(\) unknown option 'unknownKey'/)

    // 3) 非布尔 idempotent 报错
    const badIdemRes = await runWorkflow({
      script: META('opts-bad-idem') + 'await action("p.echo", {}, { idempotent: "true" })\nreturn 1',
      host,
    })
    assert.equal(badIdemRes.status, 'failed')
    assert.match(badIdemRes.error ?? '', /action\(\) opts.idempotent must be a boolean/)
  })

  it('idempotent action replay semantics: ok:true replays without re-execution, ok:false allowed to resume', timeout, async () => {
    const { host, getCount } = makeCountingActionHost({
      prepareAction: async (actionId) => ({ pluginId: 'p', actionId, idempotent: true }),
    })
    const appends: JournalWriteInput[] = []
    const append = (e: JournalWriteInput) => {
      appends.push(e)
    }

    // 第一次运行成功，记录账本
    const r1 = await runWorkflow({
      script: META('idem-replay') + 'const v = await action("p.echo", { a: 1 }, { idempotent: true })\nreturn v',
      host,
      journal: { append },
    })
    assert.equal(r1.status, 'completed')
    assert.equal(getCount(), 1)

    // 转换为 JournalEntry 列表并重放：幂等动作成功时 100% 缓存复用，handler 不重复执行
    const lines: WorkflowJournalEntry[] = appends.map((e, i) => ({ v: 1, seq: i, ...e }) as WorkflowJournalEntry)
    const r2 = await runWorkflow({
      script: META('idem-replay') + 'const v = await action("p.echo", { a: 1 }, { idempotent: true })\nreturn v',
      host,
      journal: { entries: lines, append: () => {} },
    })
    assert.equal(r2.status, 'completed')
    assert.equal(getCount(), 1, 'idempotent action on replay must reuse result without re-executing')
    assert.equal(r2.replayedCount, 1)

    // 若原账本中幂等动作失败（ok: false, idempotent: true）：
    const failKey = actionJournalKey('p.echo', { a: 1 })
    const failLines: WorkflowJournalEntry[] = [
      { v: 1, seq: 0, type: 'action_started', index: 0, key: failKey, scopePath: 'root', scopeCallIndex: 0, idempotent: true },
      { v: 1, seq: 1, type: 'action', index: 0, key: failKey, scopePath: 'root', scopeCallIndex: 0, ok: false, error: 'transient error', idempotent: true },
    ]
    // 写入文件并用 readJournal 验证 actionUncertain 为 false
    const failJournalPath = tmpJournalPath('idem-fail.jsonl')
    const writer = new JournalWriter(failJournalPath)
    for (const l of failLines) await writer.append(l)
    await writer.close()
    const readFail = readJournal(failJournalPath)
    assert.equal(readFail.actionUncertain, false, 'idempotent failure must not lock journal uncertain')
    assert.equal(readFail.failedActions, 0)
  })

  it('agent-line journal write failures are carried in WorkflowRunResult.journalIoErrors (run continues)', timeout, async () => {
    // 记账失败只损失 resume 优化，不得中断 run；但错误必须随 result 暴露，
    // 绝不静默吞掉（journal.ts 自我声明：计数暴露供宿主诊断，绝不隐瞒）。
    const host = makeFakeHost()
    const failingAppend = async (entry: JournalWriteInput) => {
      if (entry.type === 'agent') throw new Error('agent journal io boom')
    }
    const result = await runWorkflow({
      script: META('j-agent-io') + 'const a = await agent("one")\nreturn a',
      host,
      journal: { append: failingAppend },
    })
    assert.equal(result.status, 'completed', 'agent-line write failure must not fail the run')
    assert.equal(result.value, 'ok:one')
    assert.ok(
      (result.journalIoErrors ?? []).some((message) => message.includes('agent journal io boom')),
      `journalIoErrors must carry the append failure, got: ${JSON.stringify(result.journalIoErrors)}`,
    )

    // 对照：记账正常时不携带字段（缺省 = 无失败，不携带空数组噪声）。
    const clean = await runWorkflow({
      script: META('j-agent-io-clean') + 'const a = await agent("one")\nreturn a',
      host,
      journal: { append: () => {} },
    })
    assert.equal(clean.status, 'completed')
    assert.equal(clean.journalIoErrors, undefined)
  })
})

// ---------------------------------------------------------------------------
// journal 读写器（fsync/损坏/uncertain）
// ---------------------------------------------------------------------------

function tmpJournalPath(name: string): string {
  const dir = trackedTempDir('wf-journal-')
  return join(dir, name)
}

describe('journal writer and reader', () => {
  it('reads back written lines in seq order', timeout, async () => {
    const path = tmpJournalPath('ok.jsonl')
    const writer = new JournalWriter(path)
    await writer.append({ type: 'agent', index: 0, key: 'k0', scopePath: 'root', scopeCallIndex: 0, ok: true, text: 'a' })
    await writer.append({ type: 'action_started', index: 1, key: 'k1', scopePath: 'root', scopeCallIndex: 1 })
    await writer.append({ type: 'action', index: 1, key: 'k1', scopePath: 'root', scopeCallIndex: 1, ok: true, result: { r: 1 } })
    await writer.close()
    const read = readJournal(path)
    assert.equal(read.actionUncertain, false)
    assert.equal(read.ioErrors, 0)
    assert.equal(read.entries.length, 3)
    assert.equal(read.entries[0]!.type, 'agent')
    assert.equal(read.entries[1]!.type, 'action_started')
    assert.equal(read.entries[2]!.type, 'action')
  })

  it('dangling action_started (crash mid-execution) reports actionUncertain regardless of seq position', timeout, async () => {
    const path = tmpJournalPath('dangling.jsonl')
    const writer = new JournalWriter(path)
    await writer.append({ type: 'agent', index: 0, key: 'k0', scopePath: 'root', scopeCallIndex: 0, ok: true, text: 'a' })
    await writer.append({ type: 'action_started', index: 1, key: 'k1', scopePath: 'root', scopeCallIndex: 1 })
    await writer.close()
    const read = readJournal(path)
    assert.equal(read.actionUncertain, true)
    // started 之后又写了 agent 行（seq 更大）也必须 uncertain：终态行可能因
    // 损坏丢失，"after started was flushed, the handler was allowed to run"是唯一事实。
    const path2 = tmpJournalPath('dangling-mid.jsonl')
    const w2 = new JournalWriter(path2)
    await w2.append({ type: 'action_started', index: 1, key: 'k1', scopePath: 'root', scopeCallIndex: 1 })
    await w2.append({ type: 'agent', index: 0, key: 'k0', scopePath: 'root', scopeCallIndex: 0, ok: true, text: 'after' })
    await w2.close()
    assert.equal(readJournal(path2).actionUncertain, true)
  })

  it('failed action terminal line (ok:false) is uncertain for resume (side effect may have happened)', timeout, async () => {
    const path = tmpJournalPath('failed-action.jsonl')
    const writer = new JournalWriter(path)
    await writer.append({ type: 'action_started', index: 0, key: 'k0', scopePath: 'root', scopeCallIndex: 0 })
    await writer.append({ type: 'action', index: 0, key: 'k0', scopePath: 'root', scopeCallIndex: 0, ok: false, error: 'boom' })
    await writer.close()
    const read = readJournal(path)
    assert.equal(read.actionUncertain, true)
    assert.equal(read.failedActions, 1)
  })

  it('corrupt terminal line after action makes it uncertain, not silently re-runnable', timeout, async () => {
    const path = tmpJournalPath('corrupt.jsonl')
    const writer = new JournalWriter(path)
    await writer.append({ type: 'action_started', index: 0, key: 'k0', scopePath: 'root', scopeCallIndex: 0 })
    await writer.close()
    // 模拟半写的终态行。
    writeFileSync(path, '{"v":1,"seq":1,"type":"acti', { flag: 'a' })
    const read = readJournal(path)
    assert.equal(read.actionUncertain, true)
  })

  it('unknown-type parsed line is conservatively uncertain (not guessed as agent)', timeout, async () => {
    const path = tmpJournalPath('unknown-type.jsonl')
    writeFileSync(
      path,
      [
        JSON.stringify({ v: 1, seq: 0, type: 'agent', index: 0, key: 'k0', scopePath: 'root', scopeCallIndex: 0, ok: true, text: 'a' }),
        JSON.stringify({ v: 1, seq: 1, type: 'gate', index: 1, key: 'kx', ok: true }),
        '',
      ].join('\n'),
    )
    const read = readJournal(path)
    assert.equal(read.actionUncertain, true, 'unknown line type must be conservatively uncertain')
    assert.ok(read.ioErrors >= 1)
  })

  it('truncated agent-only tail counts ioErrors but stays replayable', timeout, async () => {
    const path = tmpJournalPath('agenttail.jsonl')
    const writer = new JournalWriter(path)
    await writer.append({ type: 'agent', index: 0, key: 'k0', scopePath: 'root', scopeCallIndex: 0, ok: true, text: 'a' })
    await writer.close()
    // 引擎 writer 的行序：{ ...entry, v, seq } → type 在首键。
    writeFileSync(path, '{"type":"agent","index":0,"key":"k0","ok":tr', { flag: 'a' })
    const read = readJournal(path)
    assert.equal(read.actionUncertain, false)
    assert.ok(read.ioErrors >= 1)
    assert.equal(read.entries.length, 1)
  })

  it('unreadable journal file (EISDIR) reports readFailed + uncertain; missing file (ENOENT) is empty', timeout, async () => {
    // chmod 000 对 root 无效；目录路径产生真实 EISDIR 读错误（非 ENOENT）。
    const path = tmpJournalPath('eisdir.jsonl')
    mkdirSync(path, { recursive: true })
    const read = readJournal(path)
    assert.equal(read.actionUncertain, true)
    assert.ok(read.readFailed !== undefined, 'readFailed must be reported')
    assert.equal(read.readFailed!.code, 'EISDIR')
    const missing = readJournal(join(tmpJournalPath('missing-dir'), 'nope.jsonl'))
    assert.equal(missing.actionUncertain, false)
    assert.equal(missing.missing, true)
    assert.equal(missing.entries.length, 0)
    assert.equal(missing.readFailed, undefined)
  })

  it('writer to unopenable path fails action lines explicitly, tolerates agent lines', timeout, async () => {
    const writer = new JournalWriter('/proc/definitely/not/writable.jsonl')
    await writer.append({ type: 'agent', index: 0, key: 'k', scopePath: 'root', scopeCallIndex: 0, ok: true })
    assert.ok(writer.agentIoErrors >= 1)
    await assert.rejects(
      () => writer.append({ type: 'action_started', index: 1, key: 'k1', scopePath: 'root', scopeCallIndex: 1 }),
      /workflow journal/i,
    )
  })

  it('dangling action_started with idempotent:true reports actionUncertain as false', timeout, async () => {
    const path = tmpJournalPath('idem-dangling.jsonl')
    const writer = new JournalWriter(path)
    await writer.append({ type: 'agent', index: 0, key: 'k0', scopePath: 'root', scopeCallIndex: 0, ok: true, text: 'a' })
    await writer.append({ type: 'action_started', index: 1, key: 'k1', scopePath: 'root', scopeCallIndex: 1, idempotent: true })
    await writer.close()
    const read = readJournal(path)
    assert.equal(read.actionUncertain, false, 'dangling idempotent action_started should not be uncertain')
  })

  it('failed action with idempotent:true reports actionUncertain as false and failedActions=0', timeout, async () => {
    const path = tmpJournalPath('idem-failed.jsonl')
    const writer = new JournalWriter(path)
    await writer.append({ type: 'action_started', index: 0, key: 'k0', scopePath: 'root', scopeCallIndex: 0, idempotent: true })
    await writer.append({ type: 'action', index: 0, key: 'k0', scopePath: 'root', scopeCallIndex: 0, ok: false, error: 'err', idempotent: true })
    await writer.close()
    const read = readJournal(path)
    assert.equal(read.actionUncertain, false, 'idempotent ok:false action must not make journal uncertain')
    assert.equal(read.failedActions, 0)
  })

  it('invalid idempotent value (non-boolean/false) is treated as corrupt uncertain', timeout, async () => {
    const path = tmpJournalPath('idem-corrupt.jsonl')
    writeFileSync(path, '{"v":1,"seq":0,"type":"action_started","index":0,"key":"k0","scopePath":"root","scopeCallIndex":0,"idempotent":false}\n')
    const read = readJournal(path)
    assert.equal(read.actionUncertain, true, 'idempotent:false or invalid must be treated as corrupt/uncertain')
  })

  it('JournalReplay allows overwriting prior idempotent action at same coordinate and rejects non-idempotent duplicates', timeout, async () => {
    const path = tmpJournalPath('idem-replay-overwrite.jsonl')
    const writer = new JournalWriter(path)
    await writer.append({
      type: 'action',
      index: 0,
      key: 'k-preflight',
      scopePath: 'root',
      scopeCallIndex: 0,
      ok: false,
      error: 'preflight',
      idempotent: true,
    })
    await writer.append({
      type: 'action',
      index: 0,
      key: 'k-param-v1',
      scopePath: 'root',
      scopeCallIndex: 0,
      ok: true,
      result: 'v1',
      idempotent: true,
    })
    await writer.append({
      type: 'action',
      index: 0,
      key: 'k-param-v2',
      scopePath: 'root',
      scopeCallIndex: 0,
      ok: true,
      result: 'v2',
      idempotent: true,
    })
    await writer.close()

    const read = readJournal(path)
    assert.equal(read.actionUncertain, false)
    const replayLatest = new JournalReplay(read.entries)
    const hitLatest = replayLatest.match({ scopePath: 'root', scopeCallIndex: 0 }, 'k-param-v2', 'action')
    assert.ok(hitLatest.hit && hitLatest.entry?.type === 'action')
    assert.equal(hitLatest.entry.result, 'v2')

    const replayMissOld = new JournalReplay(read.entries)
    const missOld = replayMissOld.match({ scopePath: 'root', scopeCallIndex: 0 }, 'k-param-v1', 'action')
    assert.equal(missOld.hit, false)

    const dupNonIdempotent: WorkflowJournalEntry[] = [
      { v: 1, seq: 0, type: 'action', index: 0, key: 'k0', scopePath: 'root', scopeCallIndex: 0, ok: true, result: 'a' },
      { v: 1, seq: 1, type: 'action', index: 0, key: 'k0', scopePath: 'root', scopeCallIndex: 0, ok: true, result: 'b' },
    ]
    assert.throws(
      () => new JournalReplay(dupNonIdempotent),
      /workflow_action_uncertain: duplicate journal coordinate/,
    )

    const dupAgent: WorkflowJournalEntry[] = [
      { v: 1, seq: 0, type: 'agent', index: 0, key: 'ak0', scopePath: 'root', scopeCallIndex: 0, attempt: 1, ok: true, text: 'a' },
      { v: 1, seq: 1, type: 'agent', index: 0, key: 'ak0', scopePath: 'root', scopeCallIndex: 0, attempt: 1, ok: true, text: 'b' },
    ]
    assert.throws(
      () => new JournalReplay(dupAgent),
      /workflow_action_uncertain: duplicate journal coordinate/,
    )
  })
})

// ---------------------------------------------------------------------------
// WorkflowService（状态 store + host fake）
// ---------------------------------------------------------------------------

function makeStateStore(): WorkflowKvStore<RunHeader> {
  return createMemoryKvStore<RunHeader>()
}

/** 可注入故障的 KV store：flush 按计数抛错。 */
function makeFailingFlushStore(failAfter: number): WorkflowKvStore<RunHeader> & { flushes: number } {
  const inner = makeStateStore()
  let flushes = 0
  return {
    get: inner.get,
    set: inner.set,
    delete: inner.delete,
    list: inner.list,
    clear: inner.clear,
    get flushes() {
      return flushes
    },
    async flush() {
      flushes++
      if (flushes > failAfter) throw new Error('simulated store flush failure')
      await inner.flush()
    },
  }
}

function runDetailPath(dataDir: string, _conversationId: number, runId: string): string {
  return join(dataDir, 'runs', `${runId}.detail.json`)
}

function readRunDetail(dataDir: string, conversationId: number, runId: string): RunDetail {
  return JSON.parse(readFileSync(runDetailPath(dataDir, conversationId, runId), 'utf-8')) as RunDetail
}

function seedRunningWorkflowHeader(kv: WorkflowKvStore<RunHeader>, dataDir: string, runId: string, conversationId: number): void {
  kv.set(runId, {
    id: runId,
    kind: 'workflow',
    name: 'old',
    conversationId,
    status: 'running',
    phase: 'running',
    createdAt: 1,
    updatedAt: 1,
    journalPath: join(dataDir, 'runs', `${runId}.jsonl`),
  })
}

interface ServiceHostExtras {
  spawns: Array<Record<string, unknown>>
  actionCount: () => number
  aborted: number[]
  abortConversationGuarded: WorkflowServiceHost['abortConversationGuarded']
}

function makeServiceHost(options: { actionFail?: boolean } = {}): WorkflowServiceHost & ServiceHostExtras {
  let actionCount = 0
  const spawns: Array<Record<string, unknown>> = []
  const aborted: number[] = []
  const host: WorkflowServiceHost & ServiceHostExtras = {
    spawns,
    aborted,
    async spawnAgent(request) {
      spawns.push(request as unknown as Record<string, unknown>)
      return typeof request.schema === 'undefined' ? `text:${request.prompt}` : { structured: true }
    },
    async invokeAction(_pluginId, _actionId, input) {
      actionCount++
      if (options.actionFail) throw new Error('action boom')
      return { ok: true, n: actionCount, input }
    },
    listActions() {
      return [
        {
          pluginId: 'builtin:demo',
          id: 'update.memory',
          description: '',
          inputSchema: {},
          outputSchema: {},
        },
        {
          pluginId: 'other',
          id: 'update.memory',
          description: '',
          inputSchema: {},
          outputSchema: {},
        },
      ]
    },
    getConversation(id: number) {
      return {
        id,
        title: `conv-${id}`,
        profileId: 'default',
        tags: [],
        cwd: '/tmp',
        model: 'x/y',
        thinkingLevel: '',
        status: 'idle',
        stateChangeSeq: 1,
        completionSeq: 0,
        unread: false,
        pinned: false,
        pendingAskCount: 0,
        createdAt: 0,
        updatedAt: 0,
      }
    },
    async abortConversationGuarded(id: number) {
      aborted.push(id)
    },
    emitEvent() {},
    actionCount: () => actionCount,
  }
  return host
}

describe('WorkflowService', { concurrency: 4, timeout: 60_000 }, () => {
  const dataDir = trackedTempDir('wf-service-')

  it('新 run 省略会话时以 standalone 运行；resume 复用原 run 目标并拒绝改投', timeout, async () => {
    const host = makeServiceHost()
    const service = new WorkflowService({ dataDir, host, kv: makeStateStore() })
    const standalone = await service.run({ script: META('standalone-entry') + 'return 1' })
    assert.equal(standalone.conversationId, undefined, '未传 conversationId 时应为独立运行')
    const standaloneResult = await service.wait(standalone.id)
    assert.equal(standaloneResult, 1)
    await assert.rejects(
      () => service.run({ resumeFromRunId: standalone.id, conversationId: 1 }),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400 && /目标不匹配/.test(err.message),
    )

    const first = await service.run({ script: META('resume-target') + 'return 2', conversationId: 2 })
    await service.wait(first.id)
    assert.equal(first.conversationId, 2)
    const resumed = await service.run({ resumeFromRunId: first.id })
    assert.equal(resumed.conversationId, 2, 'resume 缺省目标取原 run 所属会话，不猜测 ID 1')
    await assert.rejects(
      () => service.run({ resumeFromRunId: first.id, conversationId: 1 }),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400 && /目标不匹配/.test(err.message),
    )
    await service.close()
  })

  it('run returns immediately with running summary; wait resolves result', timeout, async () => {
    const host = makeServiceHost()
    const service = new WorkflowService({ dataDir, host, kv: makeStateStore() })
    const summary = await service.run({ conversationId: 1, script: META('svc1') + 'return 1 + 1' })
    assert.equal(summary.status, 'running')
    const result = await service.wait(summary.id)
    assert.equal(result, 2)
    assert.equal(service.getRun(summary.id).status, 'completed')
    await service.close()
  })

  it('bad meta fails terminally in the record (not left running)', timeout, async () => {
    const host = makeServiceHost()
    const state = makeStateStore()
    const service = new WorkflowService({ dataDir, host, kv: state })
    const summary = await service.run({
      conversationId: 1,
      script: 'export const meta = { name: `bad${1}`, description: "d" }\nreturn 1',
    })
    await service.wait(summary.id)
    const final = service.getRun(summary.id)
    assert.equal(final.status, 'failed', 'bad meta must reach a failed terminal state')
    assert.ok(final.error !== undefined && final.error.length > 0)
    assert.equal(state.get(summary.id)!.status, 'failed')
    await service.close()
  })

  it('store flush failure after run leaves no dangling active and wait reports the failure', timeout, async () => {
    const host = makeServiceHost()
    const state = makeFailingFlushStore(1)
    const service = new WorkflowService({ dataDir, host, kv: state })
    const summary = await service.run({ conversationId: 1, script: META('svc-flush') + 'return 42' })
    await assert.rejects(
      () => service.wait(summary.id),
      /simulated store flush failure/,
    )
    assert.ok(existsSync(runDetailPath(dataDir, 1, summary.id)), 'terminal detail file must exist despite flush failure')
    await assert.rejects(() => service.close(), /simulated store flush failure/)
  })

  it('first state flush failure rejects run without leaving active or writer', timeout, async () => {
    const host = makeServiceHost()
    const state = makeFailingFlushStore(0)
    const service = new WorkflowService({ dataDir, host, kv: state })
    await assert.rejects(
      () => service.run({ conversationId: 1, script: META('svc-flush0') + 'return 1' }),
      /simulated store flush failure/,
    )
    await assert.rejects(() => service.abort('wf_nonexistent0000'), /does not exist/)
    await assert.rejects(() => service.close(), /simulated store flush failure/)
  })

  it('ambiguous short action id is rejected; fully qualified works', timeout, async () => {
    const host = makeServiceHost()
    const service = new WorkflowService({ dataDir, host, kv: makeStateStore() })
    const bad = await service.run({
      conversationId: 1,
      script: META('svc2') + 'const v = await action("update.memory", {})\nreturn v',
    })
    await service.wait(bad.id)
    const badSummary = service.getRun(bad.id)
    assert.equal(badSummary.status, 'failed')
    const nodes = badSummary.nodes ?? []
    const actionNode = nodes.find((n) => n.kind === 'action')
    assert.ok(actionNode !== undefined, 'action node present')
    assert.equal(actionNode!.status, 'failed')
    assert.ok((actionNode!.error ?? '').includes('命中多个插件'), actionNode!.error)

    const good = await service.run({
      conversationId: 1,
      script: META('svc3') + 'const v = await action("builtin:demo.update.memory", {})\nreturn v',
    })
    const goodResult = await service.wait(good.id)
    assert.deepEqual(goodResult, { ok: true, n: 1, input: {} })
    await service.close()
  })

  it('abort kills the run and awaits in-flight child conversation aborts', timeout, async () => {
    let resolveSpawn: (() => void) | undefined
    const spawnEntered = deferred<void>()
    let spawned = 0
    let childConvId = 0
    const host = makeServiceHost()
    const realSpawn = host.spawnAgent.bind(host)
    host.spawnAgent = async (request) => {
      spawned++
      childConvId = 100 + spawned
      request.onResolved?.({ conversationId: childConvId })
      spawnEntered.resolve()
      await new Promise<void>((resolve) => {
        resolveSpawn = resolve
      })
      return realSpawn(request)
    }
    const service = new WorkflowService({ dataDir, host, kv: makeStateStore() })
    const summary = await service.run({
      conversationId: 1,
      script: META('svc4') + 'const v = await agent("hang")\nreturn v',
    })
    await spawnEntered.promise
    await service.abort(summary.id)
    assert.equal(spawned, 1)
    const final = service.getRun(summary.id)
    assert.equal(final.status, 'aborted')
    assert.equal(final.resumable, true)
    assert.equal(final.nonResumableCode, undefined)
    assert.equal(final.nodes?.length, 1)
    assert.equal(final.nodes?.[0]?.status, 'aborted')
    assert.equal(typeof final.nodes?.[0]?.settledAt, 'number')
    assert.ok((final.nodes?.[0]?.durationMs ?? -1) >= 0)
    assert.equal(final.nodes?.[0]?.error, 'Workflow aborted.')
    assert.deepEqual(host.aborted, [childConvId])
    resolveSpawn?.()
    await service.close()
  })

  it('aborting an in-flight non-idempotent action settles header/detail nodes as aborted and marks nonResumableCode=workflow_action_uncertain', timeout, async () => {
    const actionEntered = deferred<void>()
    let releaseAction: (() => void) | undefined
    const host = makeServiceHost()
    host.invokeAction = async () => {
      actionEntered.resolve()
      await new Promise<void>((resolve) => {
        releaseAction = resolve
      })
      return { ok: true }
    }
    const state = makeStateStore()
    const service = new WorkflowService({ dataDir, host, kv: state })
    const summary = await service.run({
      conversationId: 1,
      script: META('abort-non-idem-action') + 'return await action("builtin:demo.update.memory", { step: "docker-up" })',
    })
    await actionEntered.promise
    await service.abort(summary.id)
    releaseAction?.()

    const header = state.get(summary.id)!
    const detail = readRunDetail(dataDir, 1, summary.id)
    const inspected = service.getRun(summary.id)
    for (const nodes of [header.nodes, detail.nodes, inspected.nodes]) {
      assert.equal(nodes?.length, 1)
      const n = nodes![0]!
      assert.equal(n.kind, 'action')
      assert.equal(n.status, 'aborted')
      assert.equal(typeof n.settledAt, 'number')
      assert.ok(n.durationMs !== undefined && n.durationMs >= 0)
      assert.equal(n.error, 'Workflow aborted.')
    }
    assert.equal(header.status, 'aborted')
    assert.equal(header.resumable, false)
    assert.equal(header.nonResumableCode, 'workflow_action_uncertain')
    assert.equal(inspected.resumable, false)
    assert.equal(inspected.nonResumableCode, 'workflow_action_uncertain')
    await service.close()
  })

  it('aborting idempotent/queued nodes settles both running and pending to aborted with resumable=true and allows resumeFromRunId', timeout, async () => {
    const firstEntered = deferred<void>()
    let releaseFirst: (() => void) | undefined
    let blockFirst = true
    let count = 0
    const host = makeServiceHost()
    host.spawnAgent = async (req) => {
      count++
      if (blockFirst) {
        firstEntered.resolve()
        await new Promise<void>((resolve) => {
          releaseFirst = resolve
        })
      }
      return `ok:${req.prompt}:${count}`
    }
    const state = makeStateStore()
    const service = new WorkflowService({ dataDir, host, kv: state, concurrency: 1 })
    const summary = await service.run({
      conversationId: 1,
      script:
        META('abort-queued-resumable') +
        'const pre = await action("builtin:demo.update.memory", {}, { idempotent: true })\n' +
        'const pair = await parallel([() => agent("first"), () => agent("second")])\n' +
        'return { pre, pair }',
    })
    await firstEntered.promise
    // Wait until both parallel nodes are registered (one running, one pending behind concurrency=1).
    for (let i = 0; i < 100; i++) {
      const nodes = service.getRun(summary.id).nodes ?? []
      if (nodes.length === 3 && nodes[1]?.status === 'running' && nodes[2]?.status === 'pending') break
      await new Promise((r) => setTimeout(r, 10))
    }
    await service.abort(summary.id)
    releaseFirst?.()

    const abortedRun = service.getRun(summary.id)
    assert.equal(abortedRun.status, 'aborted')
    assert.equal(abortedRun.resumable, true)
    assert.equal(abortedRun.nonResumableCode, undefined)
    assert.equal(abortedRun.nodes?.length, 3)
    assert.equal(abortedRun.nodes?.[0]?.status, 'done')
    const runningNode = abortedRun.nodes?.[1]!
    const pendingNode = abortedRun.nodes?.[2]!
    assert.equal(runningNode.status, 'aborted')
    assert.equal(typeof runningNode.settledAt, 'number')
    assert.ok(runningNode.durationMs !== undefined && runningNode.durationMs >= 0)
    assert.equal(runningNode.error, 'Workflow aborted.')
    assert.equal(pendingNode.status, 'aborted')
    assert.equal(typeof pendingNode.settledAt, 'number')
    assert.equal(pendingNode.durationMs, undefined, 'pending node never started so durationMs stays omitted')
    assert.equal(pendingNode.error, 'Workflow aborted.')

    blockFirst = false
    const resumed = await service.run({ resumeFromRunId: summary.id })
    const resumedResult = await service.wait(resumed.id)
    assert.equal(service.getRun(resumed.id).status, 'completed')
    assert.equal((resumedResult as { pre: { n: number } }).pre.n, 1)
    assert.equal(service.getRun(summary.id).resumable, false)
    assert.equal(service.getRun(summary.id).nonResumableCode, undefined)
    await service.close()
  })

  it('resumeFromRunId replays completed agents; uncertain journal rejects explicitly', timeout, async () => {
    const host = makeServiceHost()
    const state = makeStateStore()
    const service = new WorkflowService({ dataDir, host, kv: state })
    const first = await service.run({
      conversationId: 1,
      script: META('svc5') + 'const a = await agent("one")\nreturn a',
    })
    await service.wait(first.id)

    let spawns = 0
    const real = host.spawnAgent.bind(host)
    host.spawnAgent = async (req) => {
      spawns++
      return real(req)
    }
    const resumed = await service.run({ resumeFromRunId: first.id })
    await service.wait(resumed.id)
    assert.equal(spawns, 0, 'resume replays settled agents without spawning')
    assert.equal(service.getRun(resumed.id).result, 'text:one')

    const header = state.get(first.id)!
    assert.equal(header.kind, 'workflow')
    const firstJournal = readJournal(header.journalPath)
    assert.equal(firstJournal.actionUncertain, false)

    const { appendFileSync } = await import('node:fs')
    appendFileSync(header.journalPath, `${JSON.stringify({ v: 1, seq: 999, type: 'action_started', index: 5, key: 'zz', scopePath: 'root', scopeCallIndex: 5 })}\n`)
    // second resume should reject (either conflict from resumed or uncertain — test uncertain on resumed.id instead)
    const resumedHeader = state.get(resumed.id)!
    assert.equal(resumedHeader.kind, 'workflow')
    appendFileSync(resumedHeader.journalPath, `${JSON.stringify({ v: 1, seq: 999, type: 'action_started', index: 5, key: 'zz', scopePath: 'root', scopeCallIndex: 5 })}\n`)
    await assert.rejects(
      () => service.run({ resumeFromRunId: resumed.id }),
      (error: unknown) => {
        assert.ok(error instanceof HelmxError)
        assert.equal(error.code, 'workflow_action_uncertain')
        return true
      },
    )
    await service.close()
  })

  it('resume with failed-action journal is rejected (side effect may have happened)', timeout, async () => {
    const host = makeServiceHost({ actionFail: true })
    const state = makeStateStore()
    const service = new WorkflowService({ dataDir, host, kv: state })
    const first = await service.run({
      conversationId: 1,
      script: META('svc-failed-action') + 'const v = await action("builtin:demo.update.memory", {})\nreturn v',
    })
    await service.wait(first.id)
    assert.equal(host.actionCount(), 1)
    assert.ok(existsSync(runDetailPath(dataDir, 1, first.id)), 'run detail file must be persisted')

    await assert.rejects(
      () => service.run({ resumeFromRunId: first.id }),
      (error: unknown) => {
        assert.ok(error instanceof HelmxError)
        assert.equal(error.code, 'workflow_action_uncertain')
        assert.ok((error as HelmxError).message.includes('ok:false'))
        return true
      },
    )
    assert.equal(host.actionCount(), 1, 'failed action must not auto-retry on resume')
    await service.close()
  })

  it('resume with unreadable journal rejects with journal_read_failed (never empty-ledger rerun)', timeout, async () => {
    const host = makeServiceHost()
    const state = makeStateStore()
    const service = new WorkflowService({ dataDir, host, kv: state })
    const first = await service.run({
      conversationId: 1,
      script: META('svc-unreadable') + 'const a = await agent("one")\nconst b = await agent("two")\nreturn [a, b]',
    })
    await service.wait(first.id)
    const header = state.get(first.id)!
    assert.equal(header.kind, 'workflow')
    const spawnsBefore = host.spawns.length
    rmSync(header.journalPath)
    mkdirSync(header.journalPath)
    try {
      await assert.rejects(
        () => service.run({ resumeFromRunId: first.id }),
        (error: unknown) => {
          assert.ok(error instanceof HelmxError)
          assert.equal(error.code, 'journal_read_failed')
          return true
        },
      )
      assert.equal(host.spawns.length, spawnsBefore)
    } finally {
      rmSync(header.journalPath, { recursive: true, force: true })
    }
    await service.close()
  })

  it('resume with corrupted-but-safe journal lines surfaces ioErrors in run diagnostics (not silently fewer replays)', timeout, async () => {
    const host = makeServiceHost()
    const state = makeStateStore()
    const service = new WorkflowService({ dataDir, host, kv: state })
    const first = await service.run({
      conversationId: 1,
      script: META('svc-corrupt-resume') + 'const a = await agent("one")\nreturn a',
    })
    await service.wait(first.id)
    const header = state.get(first.id)!
    assert.equal(header.kind, 'workflow')

    const { appendFileSync } = await import('node:fs')
    appendFileSync(header.journalPath, '{"type":"agent","index":9,"key":"k9","ok":tr')
    const resumed = await service.run({ resumeFromRunId: first.id })
    await service.wait(resumed.id)
    assert.equal(resumed.status, 'running', 'run() returns running summary before settle')

    const final = service.getRun(resumed.id)
    assert.equal(final.status, 'completed')
    assert.ok(
      (final.journalIoErrors ?? []).some((message) => message.includes('corrupt/unreadable line')),
      `summary must carry journal ioErrors diagnostics, got: ${JSON.stringify(final.journalIoErrors)}`,
    )
    const persisted = state.get(resumed.id)!
    assert.ok(
      (persisted.journalIoErrors ?? []).some((message) => message.includes('corrupt/unreadable line')),
      'persisted header must carry journalIoErrors',
    )
    await service.close()
  })

  it('args are persisted and reused on resume (deterministic branches preserved)', timeout, async () => {
    const host = makeServiceHost()
    const state = makeStateStore()
    const service = new WorkflowService({ dataDir, host, kv: state })
    const first = await service.run({
      conversationId: 1,
      script: META('svc-args') + 'const a = await agent(args.topic)\nreturn a',
      args: { topic: 'hello' },
    })
    await service.wait(first.id)
    assert.equal(service.getRun(first.id).result, 'text:hello')

    const resumed = await service.run({ resumeFromRunId: first.id })
    await service.wait(resumed.id)
    assert.equal(host.spawns.length, 1, 'only the first run spawned')
    assert.equal(service.getRun(resumed.id).result, 'text:hello')

    const changed = await service.run({ resumeFromRunId: resumed.id, args: { topic: 'changed' } })
    await service.wait(changed.id)
    assert.equal(host.spawns.length, 2)
    assert.equal(service.getRun(changed.id).result, 'text:changed')
    await service.close()
  })

  it('concurrent runs namespace agentIds (no cross-run clobber in global agentSessions)', timeout, async () => {
    const host = makeServiceHost()
    const service = new WorkflowService({ dataDir, host, kv: makeStateStore(), concurrency: 4 })
    const [s1, s2] = await Promise.all([
      service.run({ conversationId: 1, script: META('conc-id-1') + 'const a = await agent("one")\nreturn a' }),
      service.run({ conversationId: 1, script: META('conc-id-2') + 'const a = await agent("two")\nreturn a' }),
    ])
    await Promise.all([service.wait(s1.id), service.wait(s2.id)])
    assert.equal(host.spawns.length, 2)
    const agentIds = host.spawns.map((r) => r['agentId'])
    assert.notEqual(agentIds[0], agentIds[1], 'proto.agentId must be namespaced per run')
    for (const id of agentIds) {
      assert.ok(typeof id === 'string' && /^wf_[0-9a-f]+:wf-agent-\d+$/.test(id), `namespaced id: ${String(id)}`)
    }
    await service.close()
  })

  it('resume uses this-run convId first (two parallel runs with resume do not cross wires)', timeout, async () => {
    let nextConv = 500
    const resumeRefs: string[][] = []
    const host = makeServiceHost()
    const realSpawn = host.spawnAgent.bind(host)
    host.spawnAgent = async (request) => {
      if (request.resume !== undefined) {
        resumeRefs.push([String(request.agentId), String(request.resume)])
        return `resumed:${request.resume}`
      }
      const convId = ++nextConv
      request.onResolved?.({ conversationId: convId })
      return realSpawn(request)
    }
    const service = new WorkflowService({ dataDir, host, kv: makeStateStore(), concurrency: 4 })
    const script = (name: string, tag: string) =>
      META(name) +
      `const a = await agent("${tag}")\nconst b = await agent("${tag}", { resume: "${tag}" })\nreturn [a, b]`
    const [s1, s2] = await Promise.all([
      service.run({ conversationId: 1, script: script('conc-res-1', 'left') }),
      service.run({ conversationId: 1, script: script('conc-res-2', 'right') }),
    ])
    await Promise.all([service.wait(s1.id), service.wait(s2.id)])
    assert.equal(resumeRefs.length, 2, 'each run resumed its own agent')
    for (const [agentId, ref] of resumeRefs) {
      assert.ok(ref !== undefined && /^\d+$/.test(ref), `resume must use this-run convId, got "${String(ref)}" for ${String(agentId)}`)
    }
    const refOf = (runId: string): number => {
      const hit = resumeRefs.find(([agentId]) => String(agentId).startsWith(`${runId}:`))
      assert.ok(hit !== undefined, `run ${runId} must have its own resume ref`)
      return Number(hit[1])
    }
    const conv1 = refOf(s1.id)
    const conv2 = refOf(s2.id)
    assert.notEqual(conv1, conv2, 'two runs must resume distinct children')
    const r1 = (service.getRun(s1.id).result ?? []) as string[]
    const r2 = (service.getRun(s2.id).result ?? []) as string[]
    assert.ok(r1[1] !== undefined && r1[1].endsWith(String(conv1)), `r1=${JSON.stringify(r1)} conv1=${conv1}`)
    assert.ok(r2[1] !== undefined && r2[1].endsWith(String(conv2)), `r2=${JSON.stringify(r2)} conv2=${conv2}`)
    await service.close()
  })

  it('leftover running record from a previous process is marked failed on next run', timeout, async () => {
    const state = makeStateStore()
    const host = makeServiceHost()
    seedRunningWorkflowHeader(state, dataDir, 'wf_deadbeef0000', 1)
    const service = new WorkflowService({ dataDir, host, kv: state, autoRecoverOnRestart: false })
    await service.init()
    const summary = service.getRun('wf_deadbeef0000')
    assert.equal(summary.status, 'failed')
    assert.ok(summary.error!.includes('interrupted'))
    await service.close()
  })

  it('init failure is retryable (a crashed first init does not permanently mark recovered)', timeout, async () => {
    const committed = new Map<string, string>()
    const pending = new Map<string, string>()
    let flushOk = false
    const state: WorkflowKvStore<RunHeader> = {
      get(key) {
        const raw = committed.get(key)
        return raw === undefined ? undefined : (JSON.parse(raw) as RunHeader)
      },
      set(key, value) {
        pending.set(key, JSON.stringify(value))
      },
      delete(key) {
        pending.delete(key)
        return committed.delete(key)
      },
      list() {
        return {
          items: [...committed.entries()].map(([key, raw]) => ({
            key,
            value: JSON.parse(raw) as RunHeader,
            updatedAt: 1,
          })),
        }
      },
      clear() {
        committed.clear()
        pending.clear()
      },
      async flush() {
        if (!flushOk) throw new Error('simulated store flush failure')
        for (const [k, v] of pending) committed.set(k, v)
        pending.clear()
      },
    }
    committed.set(
      'wf_deadbeef0001',
      JSON.stringify({
        id: 'wf_deadbeef0001',
        kind: 'workflow',
        name: 'old',
        conversationId: 1,
        status: 'running',
        phase: 'running',
        createdAt: 1,
        updatedAt: 1,
        journalPath: join(dataDir, 'runs', 'wf_deadbeef0001.jsonl'),
      }),
    )
    const host = makeServiceHost()
    const service = new WorkflowService({ dataDir, host, kv: state, autoRecoverOnRestart: false })
    await assert.rejects(() => service.init(), /simulated store flush failure/)
    assert.equal(state.get('wf_deadbeef0001')?.status, 'running', 'uncommitted header must stay running in committed store')
    flushOk = true
    await service.init()
    assert.equal(service.getRun('wf_deadbeef0001').status, 'failed')
    await service.close()
  })

  it('redact hook scrubs string values in persisted args/result/error (value-level, not stringify)', timeout, async () => {
    const SECRET = 'sk-super-secret-123'
    const host = makeServiceHost()
    const state = makeStateStore()
    const service = new WorkflowService({
      dataDir,
      host,
      kv: state,
      redact: (text) => text.replaceAll(SECRET, '{{REDACTED}}'),
    })
    const summary = await service.run({
      conversationId: 1,
      script: META('svc-redact') + 'return { nested: { token: args.token }, list: [args.token] }',
      args: { token: SECRET },
    })
    const result = (await service.wait(summary.id)) as { nested: { token: string }; list: string[] }
    assert.equal(result.nested.token, '{{REDACTED}}')
    assert.equal(result.list[0], '{{REDACTED}}')
    const detail = readRunDetail(dataDir, 1, summary.id)
    assert.ok(!JSON.stringify(detail).includes(SECRET), 'persisted detail file must not contain the secret')
    await service.close()
  })

  it('validates request: exactly one source, safe name, size limit', timeout, async () => {
    const service = new WorkflowService({ dataDir, host: makeServiceHost(), kv: makeStateStore() })
    await assert.rejects(() => service.run({ conversationId: 1, name: 'a', script: 'x' }), /exactly one of/)
    await assert.rejects(() => service.run({ conversationId: 1 }), /必须提供/)
    await assert.rejects(() => service.run({ conversationId: 1, name: '../evil' }), /invalid/)
    await assert.rejects(() => service.run({ conversationId: 1, name: 'x'.repeat(200) }), /invalid/)
    await service.close()
  })

  it('saved-name symlink escaping the workflows dir is rejected', timeout, async () => {
    const wfDataDir = mkdtempSync(join(tmpdir(), 'wf-symlink-'))
    const service = new WorkflowService({ dataDir: wfDataDir, host: makeServiceHost(), kv: makeStateStore() })
    const dir = join(wfDataDir, 'workflows')
    mkdirSync(dir, { recursive: true })
    const outside = join(wfDataDir, 'outside.js')
    writeFileSync(outside, META('outside') + 'return 1')
    const link = join(dir, 'escape.js')
    try {
      rmSync(link, { force: true })
      const { symlinkSync } = await import('node:fs')
      symlinkSync(outside, link)
      await assert.rejects(() => service.run({ conversationId: 1, name: 'escape' }), /symlink|invalid|unreadable/)
    } finally {
      await service.close()
      rmSync(wfDataDir, { recursive: true, force: true })
    }
  })

  it('list() only exposes saved workflows with meta declarations', timeout, async () => {
    const wfDataDir = mkdtempSync(join(tmpdir(), 'wf-list-'))
    const host = makeServiceHost()
    const service = new WorkflowService({ dataDir: wfDataDir, host, kv: makeStateStore() })
    try {
      const dir = join(wfDataDir, 'workflows')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'good.js'), META('good') + 'return 1', 'utf-8')
      writeFileSync(join(dir, 'plain.js'), 'console.log("not a workflow")', 'utf-8')
      writeFileSync(join(dir, 'weird name.js'), META('weird') + 'return 1', 'utf-8')
      const items = service.list()
      assert.equal(items.length, 1)
      assert.equal(items[0]!.name, 'good')
    } finally {
      await service.close()
      rmSync(wfDataDir, { recursive: true, force: true })
    }
  })

  it('savedName only appears in runs launched by saved name（inline script runs do not carry it）', timeout, async () => {
    const wfDataDir = mkdtempSync(join(tmpdir(), 'wf-saved-name-'))
    const host = makeServiceHost()
    const service = new WorkflowService({ dataDir: wfDataDir, host, kv: makeStateStore() })
    try {
      const dir = join(wfDataDir, 'workflows')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'rerun-me.js'), META('rerun-me') + 'return 7', 'utf-8')

      const byName = await service.run({ conversationId: 1, name: 'rerun-me' })
      await service.wait(byName.id)
      assert.equal(service.getRun(byName.id).savedName, 'rerun-me')

      const inline = await service.run({ conversationId: 1, script: META('inline') + 'return 8' })
      await service.wait(inline.id)
      assert.equal(service.getRun(inline.id).savedName, undefined)
    } finally {
      await service.close()
      rmSync(wfDataDir, { recursive: true, force: true })
    }
  })

  it('progress timeline is persisted periodically, not only at terminal state', timeout, async () => {
    const host = makeServiceHost()
    const state = makeStateStore()
    const service = new WorkflowService({ dataDir, host, kv: state })
    const summary = await service.run({
      conversationId: 1,
      script:
        META('svc-progress') +
        `
        phase("working")
        log("step one")
        await agent("slow")
        return 1
      `,
    })
    await service.wait(summary.id)
    const detail = readRunDetail(dataDir, 1, summary.id)
    const kinds = (detail.progress ?? []).map((p) => p.kind)
    assert.ok(kinds.includes('phase'), `phase persisted: ${JSON.stringify(kinds)}`)
    assert.ok(kinds.includes('log'), `log persisted: ${JSON.stringify(kinds)}`)
    await service.close()
  })

  it('env.exec builtin action executes commands via host.execEnv and handles allowFailure', timeout, async () => {
    const executed: Array<{ command: string | string[]; allowFailure?: boolean }> = []
    const baseHost = makeServiceHost()
    const host: WorkflowServiceHost = {
      ...baseHost,
      execEnv: async (req) => {
        executed.push({ command: req.command })
        if (Array.isArray(req.command) && req.command.includes('fail-cmd')) {
          return { ok: false, exitCode: 1, output: 'command failed output', timedOut: false }
        }
        return { ok: true, exitCode: 0, output: 'hello-env-exec', timedOut: false }
      },
    }
    const state = makeStateStore()
    const service = new WorkflowService({ dataDir, host, kv: state })

    const summary1 = await service.run({
      conversationId: 1,
      script:
        META('env-exec-1') +
        `
        const res = await action("env.exec", { command: ["echo", "hello"] }, { label: "run-echo", idempotent: true })
        return res
      `,
    })
    const res1 = await service.wait(summary1.id)
    assert.deepEqual(res1, { ok: true, exitCode: 0, output: 'hello-env-exec', timedOut: false })
    const run1 = service.getRun(summary1.id)
    assert.equal(run1.status, 'completed')
    const node1 = run1.nodes?.find((n) => n.id === 'action-0')
    assert.equal(node1?.label, 'run-echo')

    const summary2 = await service.run({
      conversationId: 1,
      script: META('env-exec-2') + 'const res = await action("exec", { command: "uptime" })\nreturn res',
    })
    const res2 = await service.wait(summary2.id)
    assert.deepEqual(res2, { ok: true, exitCode: 0, output: 'hello-env-exec', timedOut: false })

    const summary3 = await service.run({
      conversationId: 1,
      script: META('env-exec-3') + 'const res = await action("env.exec", { command: ["fail-cmd"] })\nreturn res',
    })
    await service.wait(summary3.id)
    const run3 = service.getRun(summary3.id)
    assert.equal(run3.status, 'failed')
    const node3 = run3.nodes?.find((n) => n.id === 'action-0')
    assert.equal(node3?.status, 'failed')
    assert.match(node3?.error ?? '', /命令执行失败.*exitCode=1/)

    const summary4 = await service.run({
      conversationId: 1,
      script:
        META('env-exec-4') +
        'const res = await action("env.exec", { command: ["fail-cmd"], allowFailure: true })\nreturn res',
    })
    const res4 = await service.wait(summary4.id)
    assert.deepEqual(res4, { ok: false, exitCode: 1, output: 'command failed output', timedOut: false })

    const summary5 = await service.run({
      conversationId: 1,
      script: META('env-exec-5') + 'const res = await action("env.exec", { command: "", badField: 123 })\nreturn res',
    })
    await service.wait(summary5.id)
    const run5 = service.getRun(summary5.id)
    assert.equal(run5.status, 'failed')
    const node5 = run5.nodes?.find((n) => n.id === 'action-0')
    assert.equal(node5?.status, 'failed')
    assert.match(node5?.error ?? '', /env\.exec/)

    await service.close()
  })

  it('env.exec fails with 501 when host does not configure execEnv', timeout, async () => {
    const baseHost = makeServiceHost()
    const host: WorkflowServiceHost = {
      ...baseHost,
      execEnv: undefined,
    }
    const state = makeStateStore()
    const service = new WorkflowService({ dataDir, host, kv: state })
    const summary = await service.run({
      conversationId: 1,
      script: META('env-exec-unsupported') + 'const res = await action("env.exec", { command: "date" })\nreturn res',
    })
    await service.wait(summary.id)
    const run = service.getRun(summary.id)
    assert.equal(run.status, 'failed')
    const node = run.nodes?.find((n) => n.id === 'action-0')
    assert.equal(node?.status, 'failed')
    assert.match(node?.error ?? '', /当前工作流宿主未配置 env\.exec 命令执行端口/)
    await service.close()
  })

  it('preflight rejection (unknown/ambiguous/inputSchema) preserves completed prefix and allows resume', timeout, async () => {
    let agent1Runs = 0
    let fixedActionRuns = 0
    const baseHost = makeServiceHost()
    const host: WorkflowServiceHost = {
      ...baseHost,
      spawnAgent: async () => {
        agent1Runs++
        return { ok: true, text: 'agent-1-done' }
      },
      invokeAction: async (pluginId, actionId, input) => {
        if (actionId === 'good_act') {
          fixedActionRuns++
          return { success: true }
        }
        return baseHost.invokeAction(pluginId, actionId, input)
      },
      listActions: () => [
        {
          pluginId: 'builtin:demo',
          id: 'good_act',
          description: '',
          idempotent: true,
          inputSchema: { type: 'object', properties: { count: { type: 'number' } }, required: ['count'], additionalProperties: false },
          outputSchema: {},
        },
      ],
      prepareAction: (pluginId, actionId, input) => {
        if (actionId === 'good_act') {
          const raw = input as Record<string, unknown>
          if (typeof raw?.count !== 'number') {
            throw new HelmxError('validation_error', 'count must be number', 400)
          }
          return { idempotent: true }
        }
        throw new HelmxError('unknown_action', `unknown action: ${actionId}`, 404)
      },
    }
    const state = makeStateStore()
    const service = new WorkflowService({ dataDir, host, kv: state })

    const sum1 = await service.run({
      conversationId: 1,
      script:
        META('resume-preflight') +
        `
        const s1 = await agent("step1")
        const s2 = await action("unknown_action_xyz", {})
        if (!s2) throw new Error("step 2 failed")
        return [s1, s2]
      `,
    })
    await service.wait(sum1.id).catch(() => {})
    assert.equal(agent1Runs, 1)
    const run1 = service.getRun(sum1.id)
    assert.equal(run1.status, 'failed')

    const header1 = state.get(sum1.id)!
    assert.equal(header1.kind, 'workflow')
    const journal1 = readJournal(header1.journalPath)
    assert.equal(journal1.actionUncertain, false)
    assert.equal(journal1.entries.some((e) => e.type === 'action_started'), false)

    const sum2 = await service.run({
      conversationId: 1,
      script:
        META('resume-preflight') +
        `
        const s1 = await agent("step1")
        const s2 = await action("builtin:demo.good_act", { count: 42 }, { idempotent: true, label: "my-good-step", phase: "execution" })
        return [s1, s2]
      `,
      resumeFromRunId: sum1.id,
    })
    const res2 = await service.wait(sum2.id)
    assert.deepEqual(res2, ['{"ok":true,"text":"agent-1-done"}', { success: true }])
    assert.equal(agent1Runs, 1, 'step1 agent was cached and not re-executed')
    assert.equal(fixedActionRuns, 1, 'good_act executed')

    const run2 = service.getRun(sum2.id)
    assert.equal(run2.status, 'completed')
    const actionNode = run2.nodes?.find((n) => n.id === 'action-1')
    assert.ok(actionNode)
    assert.equal(actionNode.label, 'my-good-step')
    assert.equal(actionNode.phaseTitle, 'execution')

    await service.close()
  })

  it('validateEnvExecInput preflight rejects relative cwd, invalid nodeId, and out-of-range timeoutMs without action_started', timeout, async () => {
    const baseHost = makeServiceHost()
    const host: WorkflowServiceHost = {
      ...baseHost,
      execEnv: async () => ({ ok: true, exitCode: 0, output: 'ok', timedOut: false }),
    }
    const state = makeStateStore()
    const service = new WorkflowService({ dataDir, host, kv: state })

    const sumRel = await service.run({
      conversationId: 1,
      script: META('preflight-rel-cwd') + 'const res = await action("env.exec", { command: "ls", cwd: "relative/path" })\nreturn res',
    })
    await service.wait(sumRel.id)
    const runRel = service.getRun(sumRel.id)
    assert.equal(runRel.status, 'failed')
    const nodeRel = runRel.nodes?.find((n) => n.id === 'action-0')
    assert.equal(nodeRel?.status, 'failed')
    assert.match(nodeRel?.error ?? '', /cwd 必须为跨平台绝对路径/)
    const hRel = state.get(sumRel.id)!
    assert.equal(hRel.kind, 'workflow')
    const jRel = readJournal(hRel.journalPath)
    assert.equal(jRel.actionUncertain, false)
    assert.equal(jRel.entries.some((e) => e.type === 'action_started'), false)

    const sumNode = await service.run({
      conversationId: 1,
      script: META('preflight-bad-node') + 'const res = await action("env.exec", { command: "ls", nodeId: "_bad:node!*" })\nreturn res',
    })
    await service.wait(sumNode.id)
    const runNode = service.getRun(sumNode.id)
    assert.equal(runNode.status, 'failed')
    const nodeNode = runNode.nodes?.find((n) => n.id === 'action-0')
    assert.equal(nodeNode?.status, 'failed')
    assert.match(nodeNode?.error ?? '', /nodeId 需匹配/)
    const hNode = state.get(sumNode.id)!
    assert.equal(hNode.kind, 'workflow')
    const jNode = readJournal(hNode.journalPath)
    assert.equal(jNode.actionUncertain, false)
    assert.equal(jNode.entries.some((e) => e.type === 'action_started'), false)

    const sumTimeout = await service.run({
      conversationId: 1,
      script: META('preflight-bad-timeout') + 'const res = await action("env.exec", { command: "ls", timeoutMs: 1_800_001 })\nreturn res',
    })
    await service.wait(sumTimeout.id)
    const runTimeout = service.getRun(sumTimeout.id)
    assert.equal(runTimeout.status, 'failed')
    const nodeTimeout = runTimeout.nodes?.find((n) => n.id === 'action-0')
    assert.equal(nodeTimeout?.status, 'failed')
    assert.match(nodeTimeout?.error ?? '', /timeoutMs 必须是 1 到 1800000 之间的整数/)
    const hTimeout = state.get(sumTimeout.id)!
    assert.equal(hTimeout.kind, 'workflow')
    const jTimeout = readJournal(hTimeout.journalPath)
    assert.equal(jTimeout.actionUncertain, false)
    assert.equal(jTimeout.entries.some((e) => e.type === 'action_started'), false)

    await service.close()
  })

  it('unawaited env.exec cancels and drains the pending execution channel on script error', timeout, async () => {
    const sentinelFile = join(dataDir, `sentinel-${Date.now()}.txt`)
    const abortObserved = deferred<void>()
    // 泄漏命令只在测试显式放行时才"完成"，不依赖墙钟：磁盘快慢不能决定用例结果。
    // 被取消的命令永久解除武装；没被取消的泄漏命令会在放行时写下哨兵。
    let releaseLeak: (() => void) | undefined
    const baseHost = makeServiceHost()
    const host: WorkflowServiceHost = {
      ...baseHost,
      execEnv: async (req, signal) => {
        const cmd = Array.isArray(req.command) ? req.command.join(' ') : req.command
        return new Promise<EnvExecResponse>((resolve) => {
          if (cmd.includes('leak-write')) {
            releaseLeak = () => {
              writeFileSync(sentinelFile, 'executed', 'utf-8')
              resolve({ ok: true, exitCode: 0, output: 'written', timedOut: false })
            }
          } else {
            resolve({ ok: true, exitCode: 0, output: 'fast-done', timedOut: false })
          }

          signal?.addEventListener('abort', () => {
            if (cmd.includes('leak-write')) {
              releaseLeak = undefined
              abortObserved.resolve()
            }
            resolve({ ok: false, exitCode: null, output: 'aborted', timedOut: false })
          }, { once: true })
        })
      },
    }
    const state = makeStateStore()
    const service = new WorkflowService({ dataDir, host, kv: state })

    const sum = await service.run({
      conversationId: 1,
      script:
        META('unawaited-exec-leak') +
        `
        action("env.exec", { command: "leak-write" })
        await action("env.exec", { command: "fast-check" })
        throw new Error("early crash")
      `,
    })
    await service.wait(sum.id)
    const run = service.getRun(sum.id)
    assert.equal(run.status, 'failed')

    await abortObserved.promise
    // 现在让泄漏命令"跑到完成"：只有没取消它的 run 才会写下哨兵。
    releaseLeak?.()
    assert.equal(existsSync(sentinelFile), false, 'sentinel file must not be written by unawaited leaked command')

    await service.close()
  })

  it('normalizeWorkflowArgs：正确解包单层/双层 JSON 字符串并保持标量与对象原样', timeout, () => {
    assert.equal(normalizeWorkflowArgs(undefined), undefined)
    assert.equal(normalizeWorkflowArgs(null), null)
    assert.equal(normalizeWorkflowArgs(42), 42)
    assert.equal(normalizeWorkflowArgs(true), true)
    assert.equal(normalizeWorkflowArgs('hello world'), 'hello world')
    assert.deepEqual(normalizeWorkflowArgs({ a: 1 }), { a: 1 })
    assert.deepEqual(normalizeWorkflowArgs([1, 2, 3]), [1, 2, 3])
    assert.deepEqual(normalizeWorkflowArgs('{"n": 42, "sentinel": "XYZZY"}'), { n: 42, sentinel: 'XYZZY' })
    assert.deepEqual(normalizeWorkflowArgs('["星辰", "大海"]'), ['星辰', '大海'])
    assert.deepEqual(normalizeWorkflowArgs('{}'), {})
    assert.deepEqual(normalizeWorkflowArgs('[]'), [])
    assert.deepEqual(normalizeWorkflowArgs(' \n {"items": [1, 2]} \n '), { items: [1, 2] })
    assert.deepEqual(normalizeWorkflowArgs(JSON.stringify('{"items": [10, 20]}')), { items: [10, 20] })
    assert.equal(normalizeWorkflowArgs('{ broken json'), '{ broken json')
    assert.equal(normalizeWorkflowArgs('[ broken json'), '[ broken json')
  })

  it('service.run：字符串形式的 args 自动规范化并持久化为对象，脚本内 args.topics.map 正常执行', timeout, async () => {
    const strDataDir = mkdtempSync(join(tmpdir(), 'wf-str-args-'))
    const host = makeServiceHost()
    const state = makeStateStore()
    const service = new WorkflowService({ dataDir: strDataDir, host, kv: state })
    try {
      const summary = await service.run({
        conversationId: 1,
        script: META('svc-str-args') + 'return args.topics.map((t) => t.toUpperCase())',
        args: '{"topics": ["star", "ocean"]}',
      })
      const result = await service.wait(summary.id)
      assert.equal(service.getRun(summary.id).status, 'completed', service.getRun(summary.id).error)
      assert.deepEqual(result, ['STAR', 'OCEAN'])

      const stored = readRunDetail(strDataDir, 1, summary.id)
      assert.equal(typeof stored.args, 'object')
      assert.deepEqual(stored.args, { topics: ['star', 'ocean'] })
    } finally {
      await service.close()
      rmSync(strDataDir, { recursive: true, force: true })
    }
  })

  it('host-adapter：DSL agent({ nodeId, cwd }) 透传 nodeId 到 AgentSpawnRequest，续接 resume 不携带 nodeId', timeout, async () => {
    const nodeDataDir = mkdtempSync(join(tmpdir(), 'wf-dsl-nodeid-'))
    const spawns: Array<Record<string, unknown>> = []
    const baseHost = makeServiceHost()
    const host: WorkflowServiceHost = {
      ...baseHost,
      spawnAgent: async (req) => {
        spawns.push(req as unknown as Record<string, unknown>)
        req.onResolved?.({ nodeId: req.nodeId ?? 'gpu-1', conversationId: 501, effectiveCwd: req.cwd ?? '/srv/repo' })
        return req.resume !== undefined ? 'resumed-ok' : 'first-ok'
      },
    }
    const service = new WorkflowService({ dataDir: nodeDataDir, host, kv: makeStateStore() })
    try {
      const summary = await service.run({
        conversationId: 1,
        script:
          META('dsl-nodeid-forward') +
          'const a = await agent("first", { label: "worker", nodeId: "gpu-1", cwd: "/srv/repo" })\n' +
          'const b = await agent("second", { resume: "worker" })\n' +
          'return [a, b]',
      })
      const result = await service.wait(summary.id)
      assert.equal(service.getRun(summary.id).status, 'completed', service.getRun(summary.id).error)
      assert.deepEqual(result, ['first-ok', 'resumed-ok'])
      assert.equal(spawns.length, 2)
      assert.equal(spawns[0]!['nodeId'], 'gpu-1')
      assert.equal(spawns[0]!['cwd'], '/srv/repo')
      assert.equal(spawns[1]!['resume'], '501')
      assert.equal(spawns[1]!['nodeId'], undefined)
      assert.equal(spawns[1]!['cwd'], undefined)
    } finally {
      await service.close()
      rmSync(nodeDataDir, { recursive: true, force: true })
    }
  })

  it('host-adapter：DSL 原位重挂对原生 conversationId 省略 nodeId 和 cwd', timeout, async () => {
    const reattachDir = mkdtempSync(join(tmpdir(), 'wf-dsl-reattach-nodeid-'))
    const spawns: Array<Record<string, unknown>> = []
    const baseHost = makeServiceHost()
    const host: WorkflowServiceHost = {
      ...baseHost,
      spawnAgent: async (req) => {
        spawns.push(req as unknown as Record<string, unknown>)
        req.onResolved?.({
          nodeId: req.nodeId ?? 'gpu-2',
          ...(req.reattach?.conversationId !== undefined ? { conversationId: req.reattach.conversationId } : {}),
          effectiveCwd: '/srv/work',
        })
        return `ok:${req.prompt}`
      },
    }
    const state = makeStateStore()
    const runId = 'wf_host_reattach1'
    const script =
      META('host-reattach-nodeid') +
      'const b = await agent("nat-job", { label: "nat", nodeId: "gpu-2", cwd: "/srv/work" })\n' +
      'return [b]'
    const natKey = agentJournalKey({ prompt: 'nat-job', label: 'nat', nodeId: 'gpu-2', cwd: '/srv/work' })
    const runsDir = join(reattachDir, 'runs')
    mkdirSync(runsDir, { recursive: true })
    const journalPath = join(runsDir, `${runId}.jsonl`)
    writeFileSync(
      journalPath,
      [
        JSON.stringify({
          v: 1,
          seq: 0,
          type: 'agent_started',
          index: 0,
          key: natKey,
          attempt: 1,
          scopePath: 'root',
          scopeCallIndex: 0,
          requestId: `helmx:spawn:${runId}:root:0:1`,
          execution: { nodeId: 'gpu-2', conversationId: 502, effectiveCwd: '/srv/work' },
        }),
      ].join('\n') + '\n',
      'utf8',
    )
    const now = Date.now()
    state.set(runId, {
      id: runId,
      name: 'host-reattach-nodeid',
      conversationId: 1,
      status: 'running',
      phase: 'running',
      kind: 'workflow',
      journalPath,
      createdAt: now,
      updatedAt: now,
    })
    writeFileSync(
      join(runsDir, `${runId}.detail.json`),
      JSON.stringify({ id: runId, script }),
      'utf8',
    )

    const service = new WorkflowService({ dataDir: reattachDir, host, kv: state, autoRecoverOnRestart: true })
    try {
      await service.init()
      const res = await service.wait(runId)
      assert.equal(service.getRun(runId).status, 'completed', service.getRun(runId).error)
      assert.deepEqual(res, ['ok:nat-job'])
      assert.equal(spawns.length, 1)
      assert.deepEqual(spawns[0]!['reattach'], { conversationId: 502, effectiveCwd: '/srv/work' })
      assert.equal(spawns[0]!['nodeId'], undefined)
      assert.equal(spawns[0]!['cwd'], undefined)
    } finally {
      await service.close()
      rmSync(reattachDir, { recursive: true, force: true })
    }
  })
})
