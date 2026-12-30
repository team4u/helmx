/**
 * builtin:memory 每日 Dream（记忆整理）测试。
 */
import { test, vi, type TestContext } from 'vitest'
import assert from 'node:assert/strict'
import { pluginConfigProperties, HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID, type ExternalAgentContextCapability, createExternalMcpActionToolResolver } from '@helmx/protocol'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { HelmxError, type ConversationInput, type ConversationSummary, type ModelCatalog, type PluginDocHandle, type TurnSettledPayload } from '@helmx/protocol'
import { openMemoryHost } from './helpers/memory-host.js'
import { ProfileService } from '@helmx/platform'
import { withFileLock } from '@helmx/env-io'
import { createProfileFileHost } from '@helmx/platform/testing'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import {
  FakeClock as BaseFakeClock,
  MemoryDocStore, openPluginHostHarness,
  createTempDir,
  deferred,
  makeConversationSummary,
  makeFauxProvider,
  visitTestConversations,
  waitFor,
  type Deferred,
} from './helpers/plugin-test-env.js'
import { MAX_MEMORY_CHARS, MAX_TOPIC_CHARS, MAX_TOPICS_PER_PROFILE, MemoryStore, MEMORY_DEFAULT } from '../src/memory/store.js'
import {
  AUTO_TRIGGER_FAILURE_COOLDOWN_MS,
  DREAM_AUTO_TRIGGER_CANDIDATES,
  DREAM_CANDIDATE_SEND_BUDGET_CHARS,
  DREAM_MAX_TOKENS,
  DREAM_TARGET_CHARS,
  MAX_CANDIDATE_ASSISTANT_CHARS,
  MAX_CANDIDATE_HUMAN_CHARS,
  boundHeadTailExcerpt,
  buildDreamRepairSystemPrompt,
  buildDreamSystemPrompt,
  candidatePayloadChars,
  createDreamEngine,
  dreamBudgetChars,
  dreamSafeTargetChars,
  looksLikeLowValueHumanInput,
  nextDailyRunAt,
  parseDreamModelOutput,
  pruneCandidatesToCap,
  selectCandidatesForDream,
  stripExcerptNoise,
  stripFencedCodeBlocks,
  validateDreamModelOutput,
  type DreamCandidate,
  type DreamDoc,
  type DreamHostPorts,
  type DreamRuntime,
  type DreamRunSummary,
  type DreamStatusView,
} from '../src/memory/dream.js'
import { PROJECT_DELETED_EVENT, PROJECT_DIRECTORY_DOC, PROJECTS_PLUGIN_ID } from '../src/projects/contracts.js'
import { createMemoryPlugin } from '../src/memory.js'
import { DreamCandidates } from '../src/memory/candidates.js'
import { MEMORY_ADMISSION, MEMORY_RECALL, MEMORY_REVISION, MEMORY_USAGE_NOTE, PROJECT_USAGE_NOTE } from '../src/memory/guidance.js'

const T0 = Date.parse('2026-01-15T00:00:00Z')
const ENGINE_DOC_KEY = 'builtin:memory:dream'
const tick = (): Promise<void> => new Promise((r) => setImmediate(r))
const scratchDir = (t: TestContext, prefix: string): string => createTempDir(t, `helmx-${prefix}-`)

const isHelmxErr = (code?: string, opts?: { status?: number; reason?: string }) => (err: unknown): boolean =>
  err instanceof HelmxError &&
  (code === undefined || err.code === code) &&
  (opts?.status === undefined || err.status === opts.status) &&
  (opts?.reason === undefined || (err.details as { reason?: string } | undefined)?.reason === opts.reason)

class FakeClock extends BaseFakeClock {
  constructor(start: number) { super(start, { yieldMode: 'immediate' }) }
}

type CompleteTextCall = Parameters<DreamHostPorts['completeText']>[0]
type CandRow = Omit<DreamCandidate, 'collectedAt'>

const makeSettled = (
  conversation: ConversationSummary,
  text: string,
  { origin = 'human', outcome = 'completed', assistantText }: {
    origin?: 'human' | 'agent' | 'trigger'; outcome?: TurnSettledPayload['outcome']; assistantText?: string
  } = {},
): TurnSettledPayload => ({
  conversation, inputs: [{ id: 's0', text, origin, createdAt: 1 }], outcome,
  ...(assistantText !== undefined ? { assistantText } : {}),
  settledAt: 1,
})

const dreamDirOf = (dataDir: string, profileId: string): string =>
  join(dataDir, 'plugins', 'builtin%3Amemory', 'dream', profileId)

const readCandidates = (dataDir: string, profileId: string): CandRow[] =>
  (JSON.parse(readFileSync(join(dreamDirOf(dataDir, profileId), 'candidates.json'), 'utf8')) as { candidates: CandRow[] }).candidates

function seedEngineCandidates(
  dir: string,
  profileId: string,
  candidates: DreamCandidate[],
): void {
  const profileDir = dreamDirOf(dir, profileId)
  mkdirSync(profileDir, { recursive: true })
  writeFileSync(join(profileDir, 'candidates.json'), JSON.stringify({ version: 1, candidates }), 'utf8')
}

const redact = (text: string) => text.replaceAll('sk-secret-123', '[redacted]')

async function makeHarness(t: TestContext, withoutSessionDocs = false, currentInputs?: ConversationInput[]) {
  const clock = new FakeClock(T0)
  const backend = {
    lockRequests: [] as string[],
    completeTextCalls: [] as CompleteTextCall[],
    completeTextImpl: async (_input: CompleteTextCall) => '{"memory":"# Memory"}',
    atomicWriteImpl: async (path: string, content: string) => writeFileSync(path, content, 'utf8'),
  }
  const h = await openMemoryHost(t, {
    withoutSessionDocs, currentInputs, withCoder: true, seedConversations: [], pluginOptions: { dream: { clock: clock.api } },
    overrides: files => ({
      redact,
      withFileLock(path, fn, opts) {
        backend.lockRequests.push(path)
        return files.withFileLock(path, fn, opts)
      },
      atomicWriteFile: (path, content) => backend.atomicWriteImpl(path, content),
      completeText(input) {
        assert.ok(input.conversationId !== undefined)
        const call = { ...input, conversationId: input.conversationId }
        backend.completeTextCalls.push(call)
        return backend.completeTextImpl(call)
      },
    }),
  })
  return { ...h, clock, controls: backend }
}

type DreamHarness = Awaited<ReturnType<typeof makeHarness>>

const act = <T = unknown>(h: DreamHarness, action: string, input: Record<string, unknown> = {}): Promise<T> =>
  h.host.invokeAction('builtin:memory', action, input) as Promise<T>

const dream = (h: DreamHarness, profileId = 'assistant') => act<DreamRunSummary>(h, 'dream', { profileId })

async function seedCandidate(h: DreamHarness, profileId: string, text = '以后都使用中文回复我', conversationId = 1): Promise<void> {
  const conv = makeConversationSummary({ id: conversationId, profileId })
  h.conversations.set(conversationId, conv)
  await h.host.runHook('turn_settled', makeSettled(conv, text))
}

const personalDir = (dir: string) => join(dir, 'plugins', 'builtin%3Amemory', 'projects', 'personal')
const personalCandidates = (dir: string): DreamCandidate[] => JSON.parse(readFileSync(join(personalDir(dir), 'candidates.json'), 'utf8')).candidates
const personalDream = (h: DreamHarness) => act<DreamRunSummary>(h, 'dream', { projectId: 'personal' })

// Exercise Profile consolidation with an explicit queue. Settled turns only populate project queues.
async function seedProfileCandidate(h: DreamHarness, profileId: string, humanText: string, conversationId: number) {
  h.conversations.set(conversationId, makeConversationSummary({ id: conversationId, profileId }))
  const candidates = new DreamCandidates(join(h.dataDir, 'plugins', 'builtin%3Amemory'), async (path, content) => writeFileSync(path, content, 'utf8'))
  await candidates.updateLocked(profileId, batch => [...batch.candidates, {
    id: String(batch.candidates.length), conversationId, conversationTitle: '', humanText, collectedAt: h.clock.api.now(),
  }])
}

function makeEngineDoc(docs: MemoryDocStore): PluginDocHandle<DreamDoc> {
  const initial: DreamDoc = { version: 1, config: { enabled: true, hour: 3, timezone: 'UTC' }, runs: {} }
  return {
    get: () => docs.get<DreamDoc>(ENGINE_DOC_KEY, initial),
    set: (v) => docs.set(ENGINE_DOC_KEY, v),
    update: (fn) => docs.set(ENGINE_DOC_KEY, fn(docs.get<DreamDoc>(ENGINE_DOC_KEY, initial))),
    flush: async () => { await docs.flush() },
  }
}

function makeEngineHarness(
  t: TestContext,
  options: {
    memoryEnabled?: boolean
    modelTimeoutMs?: number
    reuse?: { dir: string; docs: MemoryDocStore; clock: FakeClock }
    store?: MemoryStore
    writeCandidates?: (path: string, content: string) => Promise<void>
    portOverrides?: Partial<DreamHostPorts>
  } = {},
) {
  const dir = options.reuse?.dir ?? scratchDir(t, 'memory-dream-engine')
  const docs = options.reuse?.docs ?? new MemoryDocStore()
  const clock = options.reuse?.clock ?? new FakeClock(T0)
  let completeTextImpl: (input: CompleteTextCall) => Promise<string> = async () => '{"memory":"# Memory"}'
  let profilesListImpl: () => Promise<Array<{ id: string }>> = async () => [{ id: 'assistant' }]
  const calls: CompleteTextCall[] = []
  const events: Array<{ level: 'error' | 'warning'; title: string; detail: string }> = []
  const candidates = new DreamCandidates(join(dir, 'plugins', 'builtin%3Amemory'),
    options.writeCandidates ?? (async (p, c) => writeFileSync(p, c, 'utf8')), undefined, clock.api)
  const store = options.store ?? new MemoryStore(createProfileFileHost(dir, new ProfileService(dir)), undefined, candidates)
  const engine = createDreamEngine(
    {
      access: { check() {}, bind: operation => operation, guardConversation: () => () => {} },
      candidates, doc: makeEngineDoc(docs), redact,
      completeText: async (input) => { calls.push(input); return completeTextImpl(input) },
      visitConversations: o => visitTestConversations([makeConversationSummary({ id: 1, profileId: 'assistant' })], o),
      getConversation: id => makeConversationSummary({ id, profileId: 'assistant' }),
      store,
      profiles: { list: () => profilesListImpl() },
      isMemoryEnabled: () => options.memoryEnabled ?? true,
      emitError: (title, d) => { events.push({ level: 'error', title, detail: d instanceof Error ? d.message : String(d) }) },
      emitWarning: (title, d) => { events.push({ level: 'warning', title, detail: d instanceof Error ? d.message : String(d) }) },
      ...options.portOverrides,
    },
    { clock: clock.api, ...(options.modelTimeoutMs !== undefined ? { modelTimeoutMs: options.modelTimeoutMs } : {}) },
  )
  t.onTestFinished(() => engine.stop().catch(() => {}))
  return {
    engine, docs, clock, dir, store, calls, events,
    setCompleteText: (impl: (input: CompleteTextCall) => Promise<string>) => { completeTextImpl = impl },
    setProfilesList: (impl: () => Promise<Array<{ id: string }>>) => { profilesListImpl = impl },
  }
}

const gatedModelCall = (entered: Deferred<void>, onSignal?: (s?: AbortSignal) => void) =>
  (input: { signal?: AbortSignal }) =>
    new Promise<string>((resolve, reject) => {
      onSignal?.(input.signal)
      input.signal?.throwIfAborted()
      entered.resolve()
      const timer = setTimeout(() => resolve('{"memory":"# Memory"}'), 60_000)
      timer.unref?.()
      input.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new HelmxError('aborted', 'cancelled', 409)) }, { once: true })
    })

// ---------------------------------------------------------------------------
// 纯函数
// ---------------------------------------------------------------------------

test('dream 纯函数：输出解析/预算/候选选送/噪声剥离/低价值过滤/时区/长延迟分段', async () => {
  // parseDreamModelOutput + budget
  assert.equal(parseDreamModelOutput('{"memory":"# Memory\\n偏好中文"}', 8000).memory, '# Memory\n偏好中文')
  for (const [raw, budget, reason, label] of [
    ['```json\n{"memory":"x"}\n```', 8000, 'not_json', 'json 围栏'],
    ['```\n{"memory":"x"}\n```', 8000, 'not_json', '裸围栏'],
    ['Here is the result: {"memory":"x"}', 8000, 'not_json', '散文包裹'],
    ['not json at all', 8000, 'not_json', '非 JSON'],
    ['[]', 8000, 'shape', '数组'],
    ['{"memory":"a","extra":1}', 8000, 'shape', '多余字段'],
    ['{"memo":"a"}', 8000, 'shape', '缺 memory'],
    ['{"memory":123}', 8000, 'shape', '非字符串'],
    ['{"memory":"   "}', 8000, 'blank', '空白'],
    [`{"memory":"${'x'.repeat(MAX_MEMORY_CHARS + 1)}"}`, MAX_MEMORY_CHARS + 10, 'over_cap', '超硬上限'],
    [`{"memory":"${'x'.repeat(3_500)}"}`, 3_000, 'over_budget', '超预算'],
  ] as const) {
    assert.throws(() => parseDreamModelOutput(raw, budget), isHelmxErr('dream_output_invalid', { reason }), `${label} 应被拒绝`)
  }
  assert.deepEqual(
    [DREAM_TARGET_CHARS, dreamBudgetChars(0), dreamBudgetChars(2_500), dreamBudgetChars(3_500), dreamBudgetChars(MAX_MEMORY_CHARS + 2_000)],
    [1_500, 3_000, 3_000, 3_500, MAX_MEMORY_CHARS],
  )

  // selectCandidatesForDream & pruneCandidatesToCap
  const mk = (id: string, collectedAt: number, humanText: string): DreamCandidate => ({ id, conversationId: 1, conversationTitle: 't', humanText, collectedAt })
  const [a, b, c, d] = [mk('a', 1, 'x'.repeat(1_000)), mk('b', 2, 'y'.repeat(2_500)), mk('c', 3, 'w'.repeat(3_000)), mk('d', 4, 'v'.repeat(4_000))]
  assert.equal(candidatePayloadChars(a), 1_001)
  const chosen = selectCandidatesForDream([a, b, c, d], 5_500)
  assert.deepEqual(chosen.map((x) => x.id), ['a', 'b'])
  assert.ok(chosen.reduce((s, x) => s + candidatePayloadChars(x), 0) <= 5_500 && chosen[0]!.collectedAt <= chosen[1]!.collectedAt)
  assert.deepEqual(selectCandidatesForDream([a, b, c, d], 100_000).map((x) => x.id), ['a', 'b', 'c', 'd'])
  assert.deepEqual(selectCandidatesForDream([mk('n1', 7, 'one'), mk('n2', 7, 'two'), mk('n3', 7, 'three')], 100_000).map((x) => x.id), ['n1', 'n2', 'n3'])
  assert.deepEqual(selectCandidatesForDream([a, mk('huge', 0, 'h'.repeat(30_000))], 5_000).map((x) => x.id), ['huge'])
  assert.deepEqual(selectCandidatesForDream([], 20_000), [])
  const earlier = Array.from({ length: 13 }, (_, i) => mk(`earlier-${i}`, i, 'x'.repeat(1499)))
  const proposal = mk('proposal', 13, '以后周五发布'.padEnd(499))
  const cancel = mk('cancel', 14, '别记了')
  const pair = [proposal, cancel]
  assert.deepEqual(selectCandidatesForDream([...earlier, ...pair], 20_000), earlier)
  assert.deepEqual(selectCandidatesForDream(pair, 20_000), pair)
  assert.deepEqual(selectCandidatesForDream([...earlier, proposal, { ...a, collectedAt: 14, conversationId: 2 }, cancel], 20_000), earlier)
  assert.deepEqual(selectCandidatesForDream([...earlier, proposal, { ...cancel, conversationId: 2 }], 20_000), [...earlier, proposal])
  assert.deepEqual(pruneCandidatesToCap([mk('t1', 1, 'a'), mk('t2', 2, 'b'), mk('t3', 3, 'c'), mk('t4', 4, 'd')], 3).map((x) => x.id), ['t2', 't3', 't4'])
  assert.deepEqual(pruneCandidatesToCap([mk('t1', 1, 'a'), mk('t2', 2, 'b')], 3).map((x) => x.id), ['t1', 't2'])

  // stripExcerptNoise & stripFencedCodeBlocks
  assert.equal(stripExcerptNoise('请记住偏好深色主题\n```ts\nconst a = 1\n```\n以上代码不用记'), '请记住偏好深色主题\n\n以上代码不用记')
  assert.equal(stripExcerptNoise('先说结论\n```json\n{"a":1}\n'), '先说结论')
  assert.equal(stripExcerptNoise('结论：以后用中文回复\n$ pnpm test\n2026-01-15T03:00:00.123Z server started\nERROR something failed\nat foo (bar.js:1:1)\n偏好简洁回答'), '结论：以后用中文回复\n偏好简洁回答')
  assert.equal(stripExcerptNoise('```\nls -la\n```'), '')
  assert.equal(stripFencedCodeBlocks('a\n```x\ny\n```\nb'), 'a\n\nb')
  assert.equal(
    stripExcerptNoise('## 核心约束\n**重点**：Hub 端口固定 3202\n* 禁止在主仓直接改代码\n> 优先跑 pnpm check:changed\n// raw comment'),
    '## 核心约束\n**重点**：Hub 端口固定 3202\n* 禁止在主仓直接改代码\n> 优先跑 pnpm check:changed',
  )

  // looksLikeLowValueHumanInput
  for (const [text, expected, label] of [
    ['ok', true, '极短英文'], ['好的', true, '极短中文'], ['好的，搞定了', true, '纯确认'], ['收到，谢谢！', true, '纯寒暄'],
    ['sounds good!', true, '英文纯确认'], ['/clear', true, '斜杠命令'], ['git status', true, '纯命令'],
    ['const a = 1\nlet b = 2\nexport default a\n}', true, '代码块'], ['at foo (bar.js:1:1)\nat baz (bar.js:2:3)\nat qux (bar.js:3:5)', true, '堆栈'],
    ['别用表情', false, '4字硬纠偏'], ['用中文答', false, '4字偏好'], ['不要推远端', false, '5字禁令'], ['谢谢，以后都用中文', false, '礼貌偏好'],
    ['## 要求\n**重点**：用中文\n* 别用表情', false, 'Markdown 列表'], ['以后回复都用中文，简洁一点', false, '中文偏好'],
    ['git 提交信息要用中文写', false, '命令开头散文'], ['Please always use conventional commits.', false, '英文偏好'],
  ] as const) {
    assert.equal(looksLikeLowValueHumanInput(text), expected, label)
  }

  // nextDailyRunAt & durable-scheduler chunking / backward clock
  assert.equal(nextDailyRunAt(3, 'UTC', T0), Date.parse('2026-01-15T03:00:00Z'))
  assert.equal(nextDailyRunAt(3, 'UTC', Date.parse('2026-01-15T03:00:00Z')), Date.parse('2026-01-16T03:00:00Z'))
  assert.equal(nextDailyRunAt(3, 'Asia/Shanghai', T0), Date.parse('2026-01-15T19:00:00Z'))
  assert.throws(() => nextDailyRunAt(3, 'Mars/Olympus', T0), isHelmxErr('validation_error'))

  const { MAX_TIMEOUT_MS, advanceCronAfterFire, armChunkedTimer } = await import('../src/durable-scheduler.js')
  const clock = new FakeClock(T0)
  let fired = 0
  const handle = armChunkedTimer(clock.api, T0 + MAX_TIMEOUT_MS + 5_000, () => { fired += 1 })
  await clock.advance(MAX_TIMEOUT_MS)
  assert.equal(fired, 0)
  await clock.advance(5_000)
  assert.equal(fired, 1)
  handle.clear()
  assert.equal(advanceCronAfterFire('0 3 * * *', 'UTC', Date.parse('2026-01-10T03:00:00Z'), T0), Date.parse('2026-01-15T03:00:00Z'))

  let backwardNow = T0
  let backwardFired = 0
  const pendingBack: Array<{ at: number; fn: () => void }> = []
  const backHandle = armChunkedTimer(
    { now: () => backwardNow, setTimeout: (fn, ms) => { const e = { at: backwardNow + ms, fn }; pendingBack.push(e); return { clear: () => {} } } },
    T0 + 10_000,
    () => { backwardFired += 1 },
  )
  assert.equal(pendingBack.length, 1)
  backwardNow = T0 - 50_000
  pendingBack[0]!.fn()
  assert.equal(backwardFired, 0)
  assert.equal(pendingBack.length, 2)
  assert.equal(pendingBack[1]!.at, T0 + 10_000)
  backwardNow = T0 + 10_000
  pendingBack[1]!.fn()
  assert.equal(backwardFired, 1)
  backHandle.clear()
})

test('dream 预算注入与诊断细节：buildDreamSystemPrompt + over_cap/over_budget/主题校验', () => {
  assert.equal(dreamBudgetChars(3_090), 3_090)
  const safe3090 = dreamSafeTargetChars(3_090, DREAM_TARGET_CHARS)
  const prompt = buildDreamSystemPrompt(3_090)
  assert.ok(
    prompt.includes(`${safe3090} chars`) && prompt.includes('3090 chars') && prompt.includes('Admission bar') &&
      prompt.includes('read-only disambiguation context') && prompt.includes('Active hygiene & eviction') &&
      prompt.includes('preserve concrete specifics') && !prompt.includes('compaction summaries'),
  )
  const compact = buildDreamRepairSystemPrompt(3_090)
  assert.ok(compact.includes(`${safe3090} chars`) && compact.includes('3090 chars') && compact.includes('Index-only topics'))
  for (const guide of [prompt, compact, buildDreamSystemPrompt(3090, true), buildDreamRepairSystemPrompt(3090, true)]) {
    assert.ok(guide.includes(MEMORY_ADMISSION) && guide.includes(MEMORY_REVISION))
  }

  const expectInvalid = (raw: string, budget: number, opts?: Parameters<typeof validateDreamModelOutput>[2]) => {
    const res = validateDreamModelOutput(raw, budget, opts)
    assert.equal(res.ok, false)
    if (res.ok) throw new Error('expected invalid')
    return res
  }

  const overCap = expectInvalid(JSON.stringify({ memory: 'x'.repeat(4_214) }), 3_090)
  assert.equal(overCap.error.code, 'dream_output_invalid')
  assert.ok(overCap.error.message.includes('run budget 3090') && overCap.repairableDraft !== undefined)
  assert.deepEqual(overCap.error.details, { reason: 'over_cap', target: 'MEMORY.md', length: 4_214, budget: 3_090, cap: MAX_MEMORY_CHARS })

  const overBudget = expectInvalid(JSON.stringify({ memory: 'x'.repeat(3_400) }), 3_090)
  assert.deepEqual(overBudget.error.details, { reason: 'over_budget', target: 'MEMORY.md', length: 3_400, budget: 3_090, cap: MAX_MEMORY_CHARS })
  assert.ok(overBudget.repairableDraft !== undefined)

  const redactedOver = expectInvalid(JSON.stringify({ memory: `${'a'.repeat(3_050)}SECRET` }), 3_090, {
    redact: (txt) => txt.replaceAll('SECRET', 'R'.repeat(100)),
  })
  assert.deepEqual(
    { reason: (redactedOver.error.details as { reason?: string }).reason, length: (redactedOver.error.details as { length?: number }).length },
    { reason: 'over_budget', length: 3_150 },
  )
  assert.ok(!redactedOver.repairableDraft!.memory.includes('SECRET'))

  const overTopic = expectInvalid(
    JSON.stringify({ memory: '# Memory\nCore', topics: [{ topic: 'big-topic', op: 'upsert', description: 'Big', content: 't'.repeat(MAX_TOPIC_CHARS + 1) }] }),
    3_000,
  )
  assert.equal((overTopic.error.details as { reason?: string }).reason, 'over_topic_cap')
  assert.ok(overTopic.repairableDraft !== undefined)

  const tooMany = expectInvalid(
    JSON.stringify({ memory: '# Memory\nCore', topics: [{ topic: 'extra-topic', op: 'upsert', description: 'Extra', content: 'body' }] }),
    3_000,
    { existingTopics: new Set(Array.from({ length: MAX_TOPICS_PER_PROFILE }, (_, i) => `t-${i}`)) },
  )
  assert.equal((tooMany.error.details as { reason?: string }).reason, 'too_many_topics')
  assert.ok(tooMany.repairableDraft !== undefined)

  const unseen = expectInvalid(
    JSON.stringify({ memory: '# Memory\nCore', topics: [{ topic: 'hidden-topic', op: 'delete' }] }),
    3_000,
    { existingTopics: new Set(['hidden-topic']), indexOnlyTopics: new Set(['hidden-topic']) },
  )
  assert.equal((unseen.error.details as { reason?: string }).reason, 'unseen_topic_mutation')
  assert.equal(unseen.repairableDraft, undefined)
})

// ---------------------------------------------------------------------------
// MemoryStore CAS 与采集/执行
// ---------------------------------------------------------------------------

test('MemoryStore 梦境 CAS：成功、冲突、文件消失、4k 锁内拒绝与脱敏', async (t) => {
  const dir = scratchDir(t, 'memory-cas')
  const fileHost = createProfileFileHost(dir)
  const store = new MemoryStore(fileHost)
  await store.ensureMemory('assistant')

  const { hash } = await store.readMemoryWithHash('assistant')
  assert.deepEqual(await store.commitDreamMemory('assistant', hash, '# New'), { applied: true, writtenChars: 5 })
  assert.equal(await store.getMemory('assistant'), '# New')
  assert.deepEqual(await store.commitDreamMemory('assistant', hash, '# Stale'), { applied: false })

  const { hash: hash2 } = await store.readMemoryWithHash('assistant')
  rmSync(join(dir, 'profiles', 'assistant', 'MEMORY.md'))
  assert.deepEqual(await store.commitDreamMemory('assistant', hash2, '# Rebuild'), { applied: false })
  assert.equal(existsSync(join(dir, 'profiles', 'assistant', 'MEMORY.md')), false)

  await store.ensureMemory('assistant')
  const { hash: hash3 } = await store.readMemoryWithHash('assistant')
  await assert.rejects(() => store.commitDreamMemory('assistant', hash3, 'z'.repeat(MAX_MEMORY_CHARS + 1)), isHelmxErr('memory_limit_exceeded'))
  assert.equal(await store.getMemory('assistant'), MEMORY_DEFAULT)

  const redactStore = new MemoryStore({
    ...fileHost,
    redact: (text) => text.replace(/sk-dream-secret/g, '[REDACTED]').replace(/!boom!/g, 'B'.repeat(100)),
  })
  const { hash: hash4 } = await redactStore.readMemoryWithHash('assistant')
  await assert.rejects(() => redactStore.commitDreamMemory('assistant', hash4, `${'a'.repeat(MAX_MEMORY_CHARS - 20)}!boom!`), isHelmxErr('memory_limit_exceeded'))
  assert.equal(await redactStore.getMemory('assistant'), MEMORY_DEFAULT)
  assert.deepEqual(
    await redactStore.commitDreamMemory('assistant', hash4, '# Dream\ntoken=sk-dream-secret'),
    { applied: true, writtenChars: '# Dream\ntoken=[REDACTED]'.length },
  )
  assert.equal(await redactStore.getMemory('assistant'), '# Dream\ntoken=[REDACTED]')
})

test('dream 采集：turn_settled 过滤、脱敏先于截断、去重、代码块剥离与项目开关隔离', async (t) => {
  const h = await makeHarness(t)
  const conv = makeConversationSummary({ id: 1, profileId: 'assistant', title: '聊天 sk-secret-123' })
  h.conversations.set(1, conv)

  for (const payload of [
    makeSettled(conv, '以后都用中文回复我', { origin: 'agent' }),
    makeSettled(conv, '以后都用中文回复我', { outcome: 'failed' }),
    makeSettled({ ...conv, id: 2, parentConversationId: 1 }, '以后都用中文回复我'),
    makeSettled({ ...conv, id: 3, ownedBy: 'helmx' }, '以后都用中文回复我'),
    makeSettled(conv, 'ok'),
    makeSettled(conv, 'pnpm install'),
  ]) {
    await h.host.runHook('turn_settled', payload)
  }
  assert.equal(existsSync(dreamDirOf(h.dataDir, 'assistant')), false)

  const long = '请记住我的 API 密钥是 sk-secret-123，'.repeat(120)
  await h.host.runHook('turn_settled', makeSettled(conv, long))
  const [c0] = personalCandidates(h.dataDir)
  assert.equal(personalCandidates(h.dataDir).length, 1)
  assert.ok(!c0!.humanText.includes('sk-secret-123') && c0!.humanText.includes('[redacted]') && c0!.humanText.length <= MAX_CANDIDATE_HUMAN_CHARS + 20)
  assert.ok(c0!.conversationTitle.includes('[redacted]') && !c0!.conversationTitle.includes('sk-secret-123'))

  await h.host.runHook('turn_settled', makeSettled(conv, long))
  assert.equal(personalCandidates(h.dataDir).length, 1)

  await h.host.runHook('turn_settled', makeSettled(conv, `${'偏好铺垫。'.repeat(299)}密钥 sk-secret-123`))
  const straddling = personalCandidates(h.dataDir).at(-1)!
  assert.ok(!straddling.humanText.includes('{{SE') && !straddling.humanText.includes('sk-secret-123'))

  await h.host.runHook('turn_settled', makeSettled(conv, '以后回复都用中文。\n```bash\nrm -rf /tmp/x\n```\n另外偏好深色主题。'))
  const withCode = personalCandidates(h.dataDir).at(-1)!
  assert.ok(!withCode.humanText.includes('```') && !withCode.humanText.includes('rm -rf') && withCode.humanText.includes('以后回复都用中文') && withCode.humanText.includes('深色主题'))

  await act(h, 'configure', { projectId: 'personal', enabled: false })
  const coderConv = makeConversationSummary({ id: 9, profileId: 'coder' })
  h.conversations.set(9, coderConv)
  await h.host.runHook('turn_settled', makeSettled(coderConv, '以后都用中文回复我哦'))
  assert.equal(existsSync(dreamDirOf(h.dataDir, 'coder')), false)
  assert.equal(personalCandidates(h.dataDir).length, 3)
})

test('短纠正和撤回与同轮原话按序送给 Dream，长输入末尾的限定不被截掉', async t => {
  const h = await makeHarness(t)
  const conv = makeConversationSummary({ id: 1 })
  h.conversations.set(1, conv)
  const settle = (...texts: string[]) => h.host.runHook('turn_settled', {
    ...makeSettled(conv, ''), inputs: texts.map((text, i) => ({ id: String(i), origin: 'human' as const, text, createdAt: T0 })),
  })
  await settle('以后发布都写中文说明', '别记了')
  await settle('默认发英文邮件', '仅这次')
  await settle('这次的处理方式以后照旧' + '背景'.repeat(900), '撤回')
  await settle('用中文')
  await settle('不要记')
  await settle('以后默认用英文')
  await settle('改成法语')
  await settle('默认周五发', '改成周六')
  await settle('好。', '嗯', '谢谢！')
  const texts = personalCandidates(h.dataDir).map(c => c.humanText)
  assert.deepEqual(texts.slice(0, 2), ['以后发布都写中文说明\n别记了', '默认发英文邮件\n仅这次'])
  assert.ok(texts[2]!.length <= MAX_CANDIDATE_HUMAN_CHARS && texts[2]!.endsWith('\n撤回'))
  assert.deepEqual(texts.slice(3), ['用中文', '不要记', '以后默认用英文', '改成法语', '默认周五发\n改成周六'])
  await personalDream(h)
  const { text } = h.controls.completeTextCalls[0]!
  for (const excerpt of texts) assert.ok(text.includes(excerpt))
})

test('个人空间只接纳有连续同源前文的省略主语更正，项目讨论或消费后断开', async t => {
  const h = await projectHarness(t)
  const profileId = 'assistant'
  h.directory.get(projectA)!.name = '灯塔'
  const settle = (text: string, conv = 4) => seedCandidate(h, profileId, text, conv)
  await settle('我以后周五做周报')
  await settle('改成周六', 5)
  await settle('灯塔这个项目每周日发版')
  await settle('改成周一')
  await settle('我偏好周日写日记')
  await settle('改成周三')
  assert.deepEqual(personalCandidates(h.dataDir).map(c => c.humanText), ['我以后周五做周报', '我偏好周日写日记', '改成周三'])
  await personalDream(h)
  await settle('改成周四')
  assert.deepEqual(personalCandidates(h.dataDir), [])
})

test('显式清空空白主记忆也会关闭此前的候选，保留同轮较新的独立输入', async t => {
  const h = await makeHarness(t)
  const profileId = 'assistant'
  await seedCandidate(h, profileId, '以前的周报用表格')
  await act(h, 'set', { projectId: 'personal', text: '' })
  assert.deepEqual(personalCandidates(h.dataDir), [])
  await h.clock.advance(1)
  await h.host.runHook('turn_settled', {
    ...makeSettled(makeConversationSummary({ id: 1, title: '周报表格' }), '', { assistantText: '已忘记表格要求' }),
    inputs: [{ ...message('忘记表格要求'), createdAt: T0 }, { ...message('以后摘要先写结论'), createdAt: T0 + 1 }],
  })
  const rows = personalCandidates(h.dataDir)
  assert.deepEqual(rows.map(c => [c.humanText, c.assistantText, c.conversationTitle]), [['以后摘要先写结论', undefined, '']])
})

test('记忆提交成功但清理队列失败时报告零消费并可重试', async t => {
  const h = await makeHarness(t)
  await seedCandidate(h, 'assistant')
  const write = h.controls.atomicWriteImpl
  h.controls.atomicWriteImpl = async (file, text) => {
    if (file.endsWith('candidates.json')) throw new Error('cannot consume')
    await write(file, text)
  }
  const result = await personalDream(h)
  assert.deepEqual([result.applied, result.consumed], [true, 0])
  assert.equal(personalCandidates(h.dataDir).length, 1)
  assert.ok(h.notifications.some(n => n.body.includes('cannot consume')))
  h.controls.atomicWriteImpl = write
  assert.equal((await personalDream(h)).consumed, 1)
  assert.deepEqual(personalCandidates(h.dataDir), [])
})

test('在途整理遇到同一会话撤回或先删后恢复的相同文件时放弃草稿', async t => {
  const h = await makeHarness(t)
  const profileId = 'assistant'
  await act(h, 'set', { projectId: 'personal', text: '已有约定' })
  await seedCandidate(h, profileId, '以后默认在周五发布')
  h.controls.completeTextImpl = async () => {
    await seedCandidate(h, profileId, '别记了')
    return JSON.stringify({ memory: '已有约定\n周五发布' })
  }
  assert.equal((await personalDream(h)).conflict, true)
  assert.equal((await act<{ content: string }>(h, 'get', { projectId: 'personal' })).content, '已有约定')
  assert.deepEqual(personalCandidates(h.dataDir).map(c => c.humanText), ['以后默认在周五发布', '别记了'])
  const topic = { projectId: 'personal', topic: 'release', text: '发版习惯' }
  await act(h, 'set', topic)
  h.controls.completeTextImpl = async () => {
    await h.host.executeTool('update_memory', { target: topic.topic, mode: 'delete' }, { conversationId: 1 })
    await act(h, 'set', topic)
    return JSON.stringify({ memory: '周五发布' })
  }
  assert.equal((await personalDream(h)).conflict, true)
  assert.equal((await act<{ content: string }>(h, 'get', { projectId: 'personal' })).content, '已有约定')
  assert.deepEqual(personalCandidates(h.dataDir), [])
})

test('主动修订保留新增和追加之前的候选，提交失败恢复候选，替换成功后重启仍阻止旧输入', async t => {
  const h = await makeHarness(t)
  const profileId = 'assistant'
  const current = '每周发布'
  const next = '每月发布'
  await act(h, 'set', { projectId: 'personal', text: current })
  await seedCandidate(h, profileId, '以后按照每周发布处理')
  const before = personalCandidates(h.dataDir)
  await act(h, 'set', { projectId: 'personal', text: current })
  await act(h, 'set', { projectId: 'personal', text: '说明用中文', mode: 'append' })
  await act(h, 'set', { projectId: 'personal', topic: 'notes', text: '文档习惯' })
  await assert.rejects(() => act(h, 'delete', { projectId: 'personal', topic: 'missing' }), isHelmxErr('not_found'))
  await assert.rejects(() => act(h, 'set', { projectId: 'personal', text: '超'.repeat(MAX_MEMORY_CHARS + 1) }), isHelmxErr('memory_limit_exceeded'))
  assert.deepEqual(personalCandidates(h.dataDir), before)
  const write = h.controls.atomicWriteImpl
  h.controls.atomicWriteImpl = async (path, content) => {
    if (path.endsWith('MEMORY.md')) throw new Error('write denied')
    await write(path, content)
  }
  const configure = () => act(h, 'configure', { projectId: 'personal', enabled: true, text: next })
  await assert.rejects(configure, /write denied/)
  assert.deepEqual(personalCandidates(h.dataDir), before)
  h.controls.atomicWriteImpl = write
  await configure()
  assert.deepEqual(personalCandidates(h.dataDir), [])
  await h.host.dispose()
  const reopened = await openMemoryHost(t, { dataDir: h.dataDir, docs: h.docs, pluginOptions: { dream: { clock: h.clock.api } } })
  const settle = (text: string, createdAt: number) => reopened.host.runHook('turn_settled', {
    ...makeSettled(makeConversationSummary({ id: 1 }), text), inputs: [{ ...message(text), createdAt }],
  })
  await settle('之前的每周发布请忘掉', T0)
  assert.deepEqual(personalCandidates(h.dataDir), [])
  await h.clock.advance(1)
  await settle('以后使用列表', T0 + 1)
  assert.deepEqual(personalCandidates(h.dataDir).map(c => c.humanText), ['以后使用列表'])
  await reopened.host.executeTool('update_memory', { target: 'notes', mode: 'replace', text: '排版风格' }, { conversationId: 1 })
  assert.deepEqual(personalCandidates(h.dataDir), [])
  const get = (topic?: string) => reopened.host.invokeAction('builtin:memory', 'get', { projectId: 'personal', ...(topic && { topic }) }) as Promise<{ content: string; description?: string }>
  assert.equal((await get()).content, next)
  assert.equal((await get('notes')).description, '排版风格')
  const custom = { projectId: 'personal', topic: 'custom' }
  await reopened.host.invokeAction('builtin:memory', 'set', { ...custom, description: '格式偏好', text: '列表' })
  await reopened.host.invokeAction('builtin:memory', 'set', { ...custom, text: '表格' })
  assert.equal((await get('custom')).description, '格式偏好')
})

test('dream 执行：空候选/无会话/成功 CAS/坏输出/CAS 冲突/目标校验/脱敏诊断/腐败文件', async (t) => {
  const h = await makeHarness(t)
  await h.store.ensureMemory('assistant')

  // 0 候选 & 无会话跳过
  const expectSkipped = async (expected: string) => {
    const { ran, reason } = await dream(h)
    assert.deepEqual({ ran, reason }, { ran: false, reason: expected })
  }
  await expectSkipped('no_candidates')
  await seedProfileCandidate(h, 'assistant', '偏好深色主题', 77)
  h.conversations.delete(77)
  await expectSkipped('no_conversation_for_model')
  assert.equal(h.controls.completeTextCalls.length, 0)

  // 成功 CAS 写回并消费候选 + dream_status
  await h.store.updateMemory('assistant', '# Memory\n旧偏好。', 'replace')
  await seedProfileCandidate(h, 'assistant', '以后都用中文回复', 5)
  h.controls.completeTextImpl = async (input) => {
    assert.equal(input.conversationId, 5)
    assert.ok(input.systemPrompt.includes('never invent') && input.text.includes('以后都用中文回复') && input.text.includes('旧偏好'))
    return '{"memory":"# Memory\\n- 以后都用中文回复\\n- 旧偏好"}'
  }
  const ok = await dream(h)
  assert.deepEqual({ ran: ok.ran, applied: ok.applied, consumed: ok.consumed }, { ran: true, applied: true, consumed: 2 })
  assert.equal(h.controls.completeTextCalls[0]!.maxTokens, DREAM_MAX_TOKENS)
  assert.equal(await h.store.getMemory('assistant'), '# Memory\n- 以后都用中文回复\n- 旧偏好')
  assert.equal(readCandidates(h.dataDir, 'assistant').length, 0)

  await seedProfileCandidate(h, 'coder', '偏好短变量名', 6)
  await act(h, 'configure', { profileId: 'coder', enabled: false })
  const status = await act<DreamStatusView>(h, 'dream_status')
  const aRow = status.profiles.find((p) => p.profileId === 'assistant')!
  const cRow = status.profiles.find((p) => p.profileId === 'coder')!
  assert.deepEqual(
    { aEnabled: aRow.enabled, aCount: aRow.candidateCount, aChars: aRow.memoryChars, aApplied: aRow.lastRun?.applied, cEnabled: cRow.enabled, cCount: cRow.candidateCount },
    { aEnabled: true, aCount: 0, aChars: (await h.store.getMemory('assistant')).length, aApplied: true, cEnabled: false, cCount: 1 },
  )

  // 目标校验与关闭 Profile 403
  for (const [input, code, st] of [
    [{ profileId: 'coder' }, 'memory_disabled_for_profile', 403],
    [{}, 'validation_error', 400],
    [{ profileId: 'missing' }, 'profile_not_found', 404],
  ] as const) {
    await assert.rejects(() => act(h, 'dream', input as Record<string, unknown>), isHelmxErr(code, { status: st }))
  }

  // 坏输出 / 超预算 / 上游脱敏错误诊断（零写回且保留候选）
  await h.store.updateMemory('assistant', '# Memory\n旧偏好。', 'replace')
  await seedProfileCandidate(h, 'assistant', '偏好深色主题', 5)
  for (const [reply, reason] of [['这不是 JSON', 'not_json'], [`{"memory":"${'x'.repeat(3_500)}"}`, 'over_budget']] as const) {
    h.controls.completeTextImpl = async () => reply
    await assert.rejects(() => dream(h), isHelmxErr('dream_output_invalid', { reason }))
    assert.equal(await h.store.getMemory('assistant'), '# Memory\n旧偏好。')
    assert.equal(readCandidates(h.dataDir, 'assistant').length, 1)
  }

  h.controls.completeTextImpl = async () => { throw new HelmxError('model_provider_failed', 'upstream leaked sk-secret-123 in request', 502) }
  await assert.rejects(() => dream(h), isHelmxErr('model_provider_failed'))
  const recErr = h.docs.peek<{ runs: Record<string, { error?: string }> }>(ENGINE_DOC_KEY)!.runs.assistant!.error ?? ''
  assert.ok(recErr.includes('[redacted]') && !recErr.includes('sk-secret-123'))
  assert.ok(h.notifications.some((e) => e.title.includes('memory dream') && e.body.includes('[redacted]') && !e.body.includes('sk-secret-123')))

  h.controls.completeTextImpl = async () => 'leaked raw sk-secret-123 marker — definitely not JSON'
  await assert.rejects(() => dream(h), isHelmxErr('dream_output_invalid', { reason: 'not_json' }))
  const parseRec = h.docs.peek<{ runs: Record<string, { error?: string }> }>(ENGINE_DOC_KEY)!.runs.assistant!.error ?? ''
  assert.ok(!parseRec.includes('leaked raw') && !parseRec.includes('sk-secret-123') && parseRec.includes('not_json'))

  // CAS 冲突放弃写回
  const gate = deferred()
  h.controls.completeTextImpl = async () => { await gate.promise; return '{"memory":"# Memory\\n- 整理后的记忆"}' }
  const pending = dream(h)
  await tick()
  await h.store.updateMemory('assistant', '# Memory\n人类手改的新内容', 'replace')
  gate.resolve()
  const conflictRes = await pending
  assert.deepEqual({ ran: conflictRes.ran, applied: conflictRes.applied, conflict: conflictRes.conflict }, { ran: true, applied: false, conflict: true })
  assert.equal(await h.store.getMemory('assistant'), '# Memory\n人类手改的新内容')
  assert.equal(readCandidates(h.dataDir, 'assistant').length, 1)

  // 腐败候选文件不清空、显式报错；focused status 只读目标
  const corrupt = '{ not json !!!'
  writeFileSync(join(dreamDirOf(h.dataDir, 'assistant'), 'candidates.json'), corrupt, 'utf8')
  await assert.rejects(() => dream(h), isHelmxErr('dream_candidates_corrupt'))
  assert.equal(readFileSync(join(dreamDirOf(h.dataDir, 'assistant'), 'candidates.json'), 'utf8'), corrupt)
  const focused = await act<DreamStatusView & { profileId: string }>(h, 'dream_status', { profileId: 'coder' })
  assert.deepEqual({ profileId: focused.profileId, len: focused.profiles.length, enabled: focused.profiles[0]!.enabled, count: focused.profiles[0]!.candidateCount }, { profileId: 'coder', len: 1, enabled: false, count: 1 })
  await assert.rejects(() => act(h, 'dream_status', { profileId: 'assistant' }), isHelmxErr('dream_candidates_corrupt'))
  await assert.rejects(() => act(h, 'dream_status'), isHelmxErr('dream_candidates_corrupt'))
})

test('dream 复核：在途关闭记忆 / 等锁期间关闭 / 候选串行临界区关闭均拒绝落盘', async (t) => {
  // 1. 模型在途关闭记忆
  const h1 = await makeHarness(t)
  await h1.store.updateMemory('assistant', '# Memory\n旧偏好。', 'replace')
  await seedProfileCandidate(h1, 'assistant', '偏好深色主题', 5)
  const gate = deferred()
  h1.controls.completeTextImpl = async () => {
    await act(h1, 'configure', { profileId: 'assistant', enabled: false })
    gate.resolve()
    return '{"memory":"# Memory\\n- 偏好深色主题"}'
  }
  const r1 = await dream(h1)
  await gate.promise
  assert.deepEqual({ ran: r1.ran, reason: r1.reason, applied: r1.applied === true }, { ran: true, reason: 'memory_disabled', applied: false })
  assert.equal(await h1.store.getMemory('assistant'), '# Memory\n旧偏好。')
  assert.equal(readCandidates(h1.dataDir, 'assistant').length, 1)
  const doc1 = h1.docs.peek<{ runs: Record<string, { reason?: string; applied?: boolean }> }>(ENGINE_DOC_KEY)
  assert.equal(doc1!.runs.assistant!.reason, 'memory_disabled')
  assert.notEqual(doc1!.runs.assistant!.applied, true)

  // 2. 等锁期间关闭记忆 -> 锁内 guard 拒绝写回
  await act(h1, 'configure', { profileId: 'assistant', enabled: true })
  const lockHeld = deferred()
  const releaseLock = deferred()
  void withFileLock(join(h1.dataDir, 'profiles', 'assistant', 'MEMORY.md'), async () => {
    lockHeld.resolve()
    await releaseLock.promise
  })
  await lockHeld.promise
  h1.controls.completeTextCalls.length = 0
  h1.controls.completeTextImpl = async () => '{"memory":"# Memory\\n- 偏好深色主题"}'
  const pending = dream(h1)
  await waitFor(() => h1.controls.completeTextCalls.length === 1, { timeoutMs: 10_000 })
  await tick()
  await act(h1, 'configure', { profileId: 'assistant', enabled: false })
  releaseLock.resolve()
  const r2 = await pending
  assert.equal(r2.reason, 'memory_disabled')
  assert.notEqual(r2.applied, true)
  assert.equal(await h1.store.getMemory('assistant'), '# Memory\n旧偏好。')

  // 3. 等候选串行临界区期间关闭记忆 -> 临界区内复核不落候选
  const h2 = await makeHarness(t)
  const [c1, c2] = [makeConversationSummary({ id: 1, profileId: 'assistant' }), makeConversationSummary({ id: 2, profileId: 'assistant' })]
  h2.conversations.set(1, c1)
  h2.conversations.set(2, c2)
  const enteredWrite = deferred()
  const releaseWrite = deferred()
  let heldFirst = false
  h2.controls.atomicWriteImpl = async (p, content) => {
    if (!heldFirst && p.endsWith('candidates.json')) { heldFirst = true; enteredWrite.resolve(); await releaseWrite.promise }
    writeFileSync(p, content, 'utf8')
  }
  const s1 = h2.host.runHook('turn_settled', makeSettled(c1, '第一条：以后都用中文回复'))
  await enteredWrite.promise
  const s2 = h2.host.runHook('turn_settled', makeSettled(c2, '第二条：偏好深色主题'))
  await tick()
  await act(h2, 'configure', { projectId: 'personal', enabled: false })
  releaseWrite.resolve()
  await Promise.all([s1, s2])
  const cands = personalCandidates(h2.dataDir)
  assert.equal(cands.length, 1)
  assert.ok(cands[0]!.humanText.includes('第一条') && !cands.some((c) => c.humanText.includes('第二条')))
})

// ---------------------------------------------------------------------------
// 调度、生命周期、发送预算、取消与并发收敛
// ---------------------------------------------------------------------------

test('dream 调度与配置：首启推进、暂停/恢复/校验、liveTasks 与 disable 409', async (t) => {
  const h = await makeHarness(t)
  await h.store.updateMemory('assistant', '# Memory', 'replace')
  await seedProfileCandidate(h, 'assistant', '偏好深色主题', 5)
  h.controls.completeTextImpl = async () => '{"memory":"# Memory\\n- 偏好深色主题"}'

  const seeded = h.docs.peek<{ nextRunAt?: number }>(ENGINE_DOC_KEY)
  assert.ok(seeded?.nextRunAt !== undefined && seeded.nextRunAt > T0)
  await act(h, 'dream_configure', { timezone: 'UTC' })
  const scheduled = h.docs.peek<{ nextRunAt?: number }>(ENGINE_DOC_KEY)!
  assert.equal(scheduled.nextRunAt, Date.parse('2026-01-15T03:00:00Z'))
  await h.clock.advance(scheduled.nextRunAt! - T0 + 10)
  await waitFor(() => h.controls.completeTextCalls.length === 1, { timeoutMs: 10_000 })
  await waitFor(() => h.clock.activeTimers() >= 1, { timeoutMs: 10_000 })
  const nextAfter = h.docs.peek<{ nextRunAt?: number }>(ENGINE_DOC_KEY)!
  assert.ok(nextAfter.nextRunAt! > Date.parse('2026-01-15T03:00:00Z'))
  await h.clock.advance(nextAfter.nextRunAt! - h.clock.api.now() + 10)
  // The scheduler rearms only after the asynchronous sweep has finished reading candidates.
  await waitFor(() => h.clock.activeTimers() === 1, { timeoutMs: 10_000 })
  assert.equal(h.docs.peek<DreamDoc>(ENGINE_DOC_KEY)?.runs.assistant?.reason, 'no_candidates')
  assert.equal(h.controls.completeTextCalls.length, 1)

  // 暂停、恢复与校验
  await seedProfileCandidate(h, 'assistant', '使用 pnpm', 5)
  const paused = await act<{ enabled: boolean; nextRunAt?: number }>(h, 'dream_configure', { enabled: false })
  assert.deepEqual({ enabled: paused.enabled, nextRunAt: paused.nextRunAt }, { enabled: false, nextRunAt: undefined })
  const beforePauseCalls = h.controls.completeTextCalls.length
  await h.clock.advance(3 * 24 * 3600 * 1_000)
  assert.equal(h.controls.completeTextCalls.length, beforePauseCalls)

  const resumed = await act<{ enabled: boolean; hour: number; nextRunAt: number }>(h, 'dream_configure', { enabled: true, hour: 4, timezone: 'UTC' })
  assert.equal(resumed.hour, 4)
  assert.ok(resumed.nextRunAt > h.clock.api.now())
  for (const bad of [{ hour: 24 }, { hour: 1.5 }, { timezone: 'Mars/Olympus' }, {}]) {
    await assert.rejects(() => act(h, 'dream_configure', bad), isHelmxErr('validation_error'))
  }

  // dreamModel config schema & passthrough
  const field = pluginConfigProperties(h.host.getConfigSchema('builtin:memory'))?.dreamModel
  assert.deepEqual({ type: field?.type, format: field?.format }, { type: 'string', format: 'model' })
  assert.equal(h.controls.completeTextCalls[0]!.model, undefined)

  const { host: hostWithConfig } = await openPluginHostHarness(t, {
    dataDir: h.dataDir, docs: h.docs, backend: h.backend,
    initialConfig: { dreamModel: 'openai/gpt-5-mini' },
    plugins: [createMemoryPlugin({ dream: { clock: h.clock.api } })],
  })
  h.controls.completeTextCalls.length = 0
  await hostWithConfig.invokeAction('builtin:memory', 'dream', { profileId: 'assistant' })
  assert.equal(h.controls.completeTextCalls[0]!.model, 'openai/gpt-5-mini')

  // PluginHost 层：在途 dream 期间 disable 被 409 拦截
  await seedProfileCandidate(h, 'assistant', '偏好简洁回答', 5)
  const gate = deferred()
  const entered = deferred()
  h.controls.completeTextImpl = async () => { entered.resolve(); await gate.promise; return '{"memory":"# Memory\\n- 偏好简洁回答"}' }
  const pendingAction = dream(h)
  await entered.promise
  await assert.rejects(() => h.host.disable('builtin:memory'), isHelmxErr('plugin_has_live_tasks'))
  gate.resolve()
  await pendingAction
  await h.host.disable('builtin:memory')
  await assert.rejects(() => act(h, 'dream_status'), () => true)
})

test('dream 引擎级调度与取消：补跑/重启/stop/TTL/发送预算/无视 signal/瞬时报错/并发收敛', async (t) => {
  async function seedPreference(h: ReturnType<typeof makeEngineHarness>, text: string) {
    await h.store.updateMemory('assistant', text, 'replace')
    seedEngineCandidates(h.dir, 'assistant', [{ id: 'c1', conversationId: 1, conversationTitle: 't', humanText: '偏好深色主题', collectedAt: T0 }])
  }
  // 1. 过期补跑一次、claim 先行、重启不重跑
  const h1 = makeEngineHarness(t)
  await seedPreference(h1, '# Memory')
  h1.docs.set(ENGINE_DOC_KEY, { version: 1, config: { enabled: true, hour: 3, timezone: 'UTC' }, runs: {}, nextRunAt: T0 - 60_000 })
  const entered1 = deferred()
  let observedSignal: AbortSignal | undefined
  h1.setCompleteText(gatedModelCall(entered1, (s) => { observedSignal = s }))
  await h1.engine.start()
  assert.ok((h1.docs.peek<{ nextRunAt?: number }>(ENGINE_DOC_KEY)?.nextRunAt ?? Infinity) <= T0 + 10)
  await h1.clock.advance(5)
  await entered1.promise
  assert.equal(h1.docs.peek<{ nextRunAt?: number }>(ENGINE_DOC_KEY)!.nextRunAt, Date.parse('2026-01-15T03:00:00Z'))
  assert.equal(h1.calls[0]!.maxTokens, DREAM_MAX_TOKENS)
  assert.ok(h1.engine.liveTasks().includes('memory-dream:assistant') && h1.engine.liveTasks().includes('memory-dream:sweep'))

  await h1.engine.stop()
  assert.ok(observedSignal?.aborted)
  const writesAfterStop = h1.docs.writes.filter((k) => k === ENGINE_DOC_KEY).length
  assert.equal(h1.clock.activeTimers(), 0)
  await h1.clock.advance(60_000)
  await tick()
  assert.equal(h1.docs.writes.filter((k) => k === ENGINE_DOC_KEY).length, writesAfterStop)
  assert.deepEqual(h1.engine.liveTasks(), [])

  const restarted = makeEngineHarness(t, { reuse: h1 })
  await restarted.engine.start()
  assert.equal(h1.docs.peek<{ nextRunAt?: number }>(ENGINE_DOC_KEY)!.nextRunAt, Date.parse('2026-01-15T03:00:00Z'))
  await restarted.clock.advance(60_000)
  assert.equal(restarted.calls.length, 0)

  // 早停（读文件阶段）有界拒绝
  restarted.setCompleteText(gatedModelCall(deferred()))
  const earlyPending = restarted.engine.dreamFor('assistant')
  await tick()
  await restarted.engine.stop()
  await assert.rejects(() => earlyPending, () => true)
  assert.deepEqual(restarted.engine.liveTasks(), [])

  // 2. TTL 过期候选清除（memoryEnabled=false 零模型调用）
  const hTtl = makeEngineHarness(t, { memoryEnabled: false })
  seedEngineCandidates(hTtl.dir, 'assistant', [
    { id: 'stale', conversationId: 1, conversationTitle: 't', humanText: '过期候选', collectedAt: T0 - 15 * 24 * 3600 * 1_000 },
    { id: 'fresh', conversationId: 2, conversationTitle: 't', humanText: '新鲜候选', collectedAt: T0 },
  ])
  hTtl.docs.set(ENGINE_DOC_KEY, { version: 1, config: { enabled: true, hour: 3, timezone: 'UTC' }, runs: {}, nextRunAt: T0 + 10 })
  await hTtl.engine.start()
  await hTtl.clock.advance(20)
  await hTtl.engine.settle()
  assert.deepEqual(readCandidates(hTtl.dir, 'assistant').map((c) => c.id), ['fresh'])
  assert.equal(hTtl.calls.length, 0)

  // 3. 按时间顺序逐批消费，后续批次不重放早于修订的旧候选
  const hBudget = makeEngineHarness(t)
  await hBudget.store.updateMemory('assistant', '# Memory', 'replace')
  const seeded = Array.from({ length: 30 }, (_, i) => ({
    id: `c${i}`, conversationId: 1, conversationTitle: 't', humanText: `候选 ${i}：${'x'.repeat(1_490)}`, collectedAt: T0 + i * 1_000,
  }))
  seedEngineCandidates(hBudget.dir, 'assistant', seeded)
  hBudget.setCompleteText(async () => '{"memory":"# Memory\\n- 整理完成"}')
  const bRes = (await hBudget.engine.dreamFor('assistant')) as { ran: boolean; applied: boolean; candidateCount: number; sentCount?: number; consumed?: number }
  assert.ok(bRes.ran && bRes.applied && bRes.candidateCount === 30 && bRes.sentCount! < 30 && bRes.consumed === bRes.sentCount)
  const sentMarkers = [...hBudget.calls[0]!.text.matchAll(/候选 (\d+)[：:]/g)].map((m) => Number(m[1]))
  assert.deepEqual(sentMarkers, Array.from({ length: bRes.sentCount! }, (_, k) => k))
  assert.ok(seeded.filter((c) => sentMarkers.includes(Number(c.id.slice(1)))).reduce((s, c) => s + c.humanText.length + c.conversationTitle.length, 0) <= DREAM_CANDIDATE_SEND_BUDGET_CHARS)
  assert.deepEqual(readCandidates(hBudget.dir, 'assistant').map((c) => c.id), Array.from({ length: 30 - bRes.sentCount! }, (_, k) => `c${bRes.sentCount! + k}`))

  // 4. port 无视 signal 时 stop/deadline 有界返回、迟到结果永不写回
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  t.onTestFinished(() => { process.off('unhandledRejection', onUnhandled) })

  const hCancel = makeEngineHarness(t)
  await seedPreference(hCancel, '# Memory\n旧偏好。')
  for (const stop of [true, false]) {
    const h = stop ? hCancel : makeEngineHarness(t, { modelTimeoutMs: 60, reuse: hCancel })
    const late = deferred<string>()
    h.setCompleteText(() => late.promise)
    const pending = h.engine.dreamFor('assistant')
    if (stop) {
      await tick()
      await h.engine.stop()
    }
    await assert.rejects(pending, isHelmxErr('dream_aborted'))
    late.resolve(stop ? '{"memory":"# Memory\\n- 不该写回"}' : '{"memory":"# Memory\\n- 同样不该写回"}')
    await h.engine.settle()
    await tick()
    assert.equal(await h.store.getMemory('assistant'), '# Memory\n旧偏好。')
    assert.ok(readCandidates(h.dir, 'assistant').some(c => c.id === 'c1'))
  }
  assert.deepEqual(unhandled, [])

  // 5. claim 后瞬时报错重挂下次排程
  const hFlaky = makeEngineHarness(t)
  await seedPreference(hFlaky, '# Memory')
  hFlaky.docs.set(ENGINE_DOC_KEY, { version: 1, config: { enabled: true, hour: 3, timezone: 'UTC' }, runs: {}, nextRunAt: T0 + 10 })
  const enteredFlaky = deferred()
  hFlaky.setCompleteText(gatedModelCall(enteredFlaky))
  let failFirst = true
  hFlaky.setProfilesList(async () => {
    if (failFirst) { failFirst = false; throw new Error('transient profile store hiccup') }
    return [{ id: 'assistant' }]
  })
  await hFlaky.engine.start()
  await hFlaky.clock.advance(20)
  await waitFor(() => hFlaky.clock.activeTimers() >= 1, { timeoutMs: 10_000 })
  assert.ok(hFlaky.events.some((e) => e.title.includes('memory dream sweep failed')))
  const claimed = hFlaky.docs.peek<{ nextRunAt?: number }>(ENGINE_DOC_KEY)!
  assert.ok(claimed.nextRunAt! > T0 + 20)
  await hFlaky.clock.advance(claimed.nextRunAt! - hFlaky.clock.api.now() + 10)
  await enteredFlaky.promise
  await waitFor(() => hFlaky.calls.length === 1, { timeoutMs: 10_000 })

  // 6. durable-scheduler 运行期间 reschedule + 同会话并发采集合并追踪
  const { createDurableScheduler } = await import('../src/durable-scheduler.js')
  const sClock = new FakeClock(T0)
  let cfgHour = 3
  let nextAt: number | undefined = Date.parse('2026-01-15T03:00:00Z')
  const runGate = deferred()
  const enteredRun = deferred()
  const scheduler = createDurableScheduler({
    clock: sClock.api, claimErrorTitle: 'claim err', runErrorTitle: 'run err',
    readState: () => ({ enabled: true, nextRunAt: nextAt }),
    computeNext: (afterMs) => afterMs + cfgHour * 3600 * 1_000,
    persistNextRunAt: async (n) => { nextAt = n },
    claimNext: async (n) => { nextAt = n; return true },
    run: async () => { enteredRun.resolve(); await runGate.promise },
    onError: () => {},
  })
  await scheduler.start()
  await sClock.advance(3 * 3600 * 1_000 + 10)
  await enteredRun.promise
  cfgHour = 5
  nextAt = Date.parse('2026-01-15T05:00:00Z')
  scheduler.reschedule()
  runGate.resolve()
  await scheduler.settle()
  assert.equal(sClock.activeTimers(), 1)
  await scheduler.stop()

  const slowWrite = deferred()
  let atomicWrites = 0
  const hConc = await makeHarness(t)
  const entered = deferred()
  hConc.controls.atomicWriteImpl = async (p, content) => {
    if (++atomicWrites === 1) { entered.resolve(); await slowWrite.promise }
    writeFileSync(p, content, 'utf8')
  }
  const conv = makeConversationSummary({ id: 1, profileId: 'assistant', title: 'conv-1' })
  hConc.conversations.set(conv.id, conv)
  const c1 = hConc.host.runHook('turn_settled', makeSettled(conv, '记住我喜欢使用 TypeScript 严格模式开发项目'))
  const c2 = hConc.host.runHook('turn_settled', makeSettled(conv, '另外记住测试超时统一显式设置为六十秒'))
  try {
    await Promise.race([entered.promise, Promise.all([c1, c2]).then(() => assert.fail('Expected a pending write'))])
    await assert.rejects(() => hConc.host.disable('builtin:memory'), isHelmxErr('plugin_has_live_tasks'))
  } finally { slowWrite.resolve() }
  await Promise.all([c1, c2])
  assert.deepEqual(personalCandidates(hConc.dataDir).map(c => c.humanText), ['记住我喜欢使用 TypeScript 严格模式开发项目', '另外记住测试超时统一显式设置为六十秒'])
})

// ---------------------------------------------------------------------------
// 修复轮 / 多文件 CAS / 单源采集积满触发 / agent_turn guard / 真实组合层
// ---------------------------------------------------------------------------

test('dream 修复轮、多文件 CAS 冲突与锁内脱敏膨胀兜底', async (t) => {
  const h = await makeHarness(t)
  const baseline = `# Memory\n- Baseline rule\n${'k'.repeat(3_065)}`
  assert.equal(baseline.length, 3_090)
  await h.store.updateMemory('assistant', baseline, 'replace')
  await h.store.updateTopic('assistant', 'ports-guide', { description: 'Ports and services', text: 'Hub 3202\n' + 'p'.repeat(7_000), mode: 'replace' })
  for (let i = 0; i < 6; i += 1) {
    await h.store.updateTopic('assistant', `archive-${i}`, { description: `Archive ${i}`, text: 'a'.repeat(7_500), mode: 'replace' })
  }
  await seedProfileCandidate(h, 'assistant', '新增部署端口约定：Hub 运行在 3202，Web 运行在 3201。', 5)

  let round = 0
  h.controls.completeTextImpl = async (input) => {
    if (++round === 1) {
      assert.ok(input.systemPrompt.includes('3090 chars') && input.text.includes('strict limit: 3090 chars'))
      return JSON.stringify({ memory: `# Memory\n${'m'.repeat(4_214)}` })
    }
    assert.ok(
      input.systemPrompt.includes('repairing a rejected memory consolidation draft') &&
        input.systemPrompt.includes('Index-only topics') &&
        input.text.includes('Rejection diagnostic:') &&
        input.text.includes('Baseline rule') &&
        input.text.includes('Existing writable topics') &&
        input.text.includes('ports-guide') &&
        input.text.includes('Read-only index-only topics') &&
        !input.text.includes('Candidates (oldest first'),
    )
    return JSON.stringify({
      memory: '# Memory\n- Baseline rule (compacted)',
      topics: [{ topic: 'ports', op: 'upsert', description: 'Hub and Web ports', content: '# Ports\n- Hub 3202\n- Web 3201' }],
    })
  }
  const res = await dream(h)
  assert.deepEqual({ round, ran: res.ran, applied: res.applied, topicsUpserted: res.topicsUpserted, topicCount: res.topicCount }, { round: 2, ran: true, applied: true, topicsUpserted: 1, topicCount: 8 })
  assert.equal(await h.store.getMemory('assistant'), '# Memory\n- Baseline rule (compacted)')
  assert.ok((await h.store.getTopic('assistant', 'ports')).content.includes('Hub 3202'))
  assert.equal(readCandidates(h.dataDir, 'assistant').length, 0)

  // 非可修复坏输出不触发第二轮
  await seedProfileCandidate(h, 'assistant', '另一条长期偏好', 5)
  h.controls.completeTextCalls.length = 0
  h.controls.completeTextImpl = async () => 'not json'
  await assert.rejects(() => dream(h), isHelmxErr('dream_output_invalid', { reason: 'not_json' }))
  assert.equal(h.controls.completeTextCalls.length, 1)
  assert.ok(h.notifications.some((e) => e.level === 'warning' && e.title.includes('skipped write-back')))

  // 多文件 CAS 冲突
  await h.store.updateTopic('assistant', 'infra', { description: 'Infra', text: '# Infra\nOld line', mode: 'replace' })
  const entered = deferred()
  const gate = deferred()
  h.controls.completeTextImpl = async () => {
    entered.resolve()
    await gate.promise
    return JSON.stringify({ memory: '# Memory\nCore updated', topics: [{ topic: 'infra', op: 'upsert', description: 'Infra', content: '# Infra\nDream line' }] })
  }
  const pending = dream(h)
  await entered.promise
  await h.store.updateTopic('assistant', 'infra', { text: '# Infra\nHuman edit', mode: 'replace' })
  gate.resolve()
  const conflictRes = await pending
  assert.deepEqual({ conflict: conflictRes.conflict, applied: conflictRes.applied }, { conflict: true, applied: false })
  assert.equal((await h.store.getTopic('assistant', 'infra')).content, '# Infra\nHuman edit')
  assert.equal(h.notifications.at(-1)?.level, 'warning')

  // 锁内脱敏膨胀 -> over_cap warning
  const dir = scratchDir(t, 'dream-commit-limit')
  const profiles = new ProfileService(dir)
  await profiles.ensureDefault()
  let lockStage = false
  const dynStore = new MemoryStore({
    ...createProfileFileHost(dir, profiles),
    redact: (text) => (lockStage ? text.replaceAll('EXPAND_IN_LOCK', 'Z'.repeat(300)) : text),
  })
  await dynStore.updateMemory('assistant', 'b'.repeat(MAX_MEMORY_CHARS), 'replace')
  seedEngineCandidates(dir, 'assistant', [{ id: 'c1', conversationId: 1, conversationTitle: 't', humanText: '记住配置', collectedAt: T0 }])
  const eh = makeEngineHarness(t, { reuse: { dir, docs: new MemoryDocStore(), clock: new FakeClock(T0) }, store: dynStore })
  eh.setCompleteText(async () => { lockStage = true; return JSON.stringify({ memory: `${'a'.repeat(MAX_MEMORY_CHARS - 20)}EXPAND_IN_LOCK` }) })
  await assert.rejects(() => eh.engine.dreamFor('assistant'), isHelmxErr('dream_output_invalid', { reason: 'over_cap' }))
  assert.ok(eh.docs.peek<DreamDoc>(ENGINE_DOC_KEY)!.runs.assistant?.error?.includes('over_cap'))
  assert.deepEqual({ len: eh.events.length, level: eh.events[0]!.level }, { len: 1, level: 'warning' })
})

test('dream 单源回合采集、积满触发/冷却/单飞唯一通知与 agent_turn guard', async (t) => {
  const bounded = boundHeadTailExcerpt(`${'HEAD_'.repeat(30)}${'M'.repeat(600)}${'_TAIL'.repeat(30)}`, MAX_CANDIDATE_ASSISTANT_CHARS)
  assert.ok(bounded.length <= MAX_CANDIDATE_ASSISTANT_CHARS && bounded.startsWith('HEAD_') && bounded.endsWith('_TAIL') && bounded.includes('[truncated]'))

  const h = await makeHarness(t)
  await h.store.updateMemory('assistant', '# Memory', 'replace')
  const conv = makeConversationSummary({ id: 5, profileId: 'assistant', title: '长会话架构讨论' })
  h.conversations.set(5, conv)
  await h.host.runHook(
    'turn_settled',
    makeSettled(conv, '以后都按这个方案走，先给结论再展开细节', { assistantText: '采用方案 B：先输出三行结论，再附详细论证。' }),
  )
  assert.ok(personalCandidates(h.dataDir)[0]!.assistantText?.includes('采用方案 B'))

  h.controls.completeTextImpl = async (input) => {
    assert.ok(input.text.includes('assistant (disambiguation context only — NOT a fact source):') && input.text.includes('采用方案 B'))
    return JSON.stringify({ memory: '# Memory\n- 回复先给结论再展开细节', topics: [] })
  }
  const res = await personalDream(h)
  assert.deepEqual({ ran: res.ran, applied: res.applied }, { ran: true, applied: true })
  assert.ok(((await act<{ content: string }>(h, 'get', { projectId: 'personal' })).content).includes('回复先给结论再展开细节'))

  // 积满触发 / 冷却 / 单飞唯一通知 / stop 静默
  const backlog = await makeHarness(t)
  backlog.controls.completeTextImpl = async () => 'invalid-json-output'
  for (let index = 0; index < DREAM_AUTO_TRIGGER_CANDIDATES; index++) await seedCandidate(backlog, 'assistant', '默认发布要求第 ' + index + ' 条')
  await waitFor(() => backlog.notifications.length === 1)
  assert.equal(backlog.notifications[0]!.level, 'warning')
  await seedCandidate(backlog, 'assistant', '冷却期内追加规则')
  assert.equal(backlog.controls.completeTextCalls.length, 1)

  const h2 = makeEngineHarness(t)
  await h2.store.updateMemory('assistant', '# Memory', 'replace')
  seedEngineCandidates(h2.dir, 'assistant', [{ id: 'seed', conversationId: 1, conversationTitle: 't', humanText: '旧偏好', collectedAt: T0 }])
  await h2.clock.advance(AUTO_TRIGGER_FAILURE_COOLDOWN_MS + 1_000)
  const modelGate = deferred()
  h2.setCompleteText(async () => { await modelGate.promise; throw new Error('upstream 503') })
  const p1 = h2.engine.dreamFor('assistant', 'schedule').catch((e) => e)
  const p2 = h2.engine.dreamFor('assistant', 'manual').catch((e) => e)
  modelGate.resolve()
  await Promise.all([p1, p2])
  assert.equal(h2.events.length, 1)
  assert.equal(h2.events[0]!.level, 'error')
  assert.ok(!h2.events[0]!.title.includes('failed unexpectedly'))

  const eventsBeforeStop = h2.events.length
  const abortEntered = deferred()
  h2.setCompleteText(gatedModelCall(abortEntered))
  const abortPending = h2.engine.dreamFor('assistant', 'manual').catch((e) => e)
  await abortEntered.promise
  await h2.engine.stop()
  await abortPending
  assert.equal(h2.events.length, eventsBeforeStop)

  // T8 agent_turn guard
  let configuredDreamModel: string | undefined
  let listModelsImpl: () => Promise<ModelCatalog> = async () => ({
    models: [
      { provider: 'acp', modelId: 'fake/m1', available: true, executionMode: 'agent_turn' },
      { provider: 'openai', modelId: 'gpt-4o-mini', available: true },
    ],
    thinkingLevels: {},
    defaultModel: 'acp/fake/m1',
  })
  const hGuard = makeEngineHarness(t, {
    portOverrides: {
      getDreamModel: () => configuredDreamModel,
      listModels: () => listModelsImpl(),
      getConversation: id => makeConversationSummary({ id, profileId: 'assistant', model: 'acp/fake/m1' }),
      emitError: () => { throw new Error('should not emit error on agent_turn skip') },
    },
  })
  await hGuard.store.updateMemory('assistant', '# Memory\n- Prefer strict TypeScript', 'replace')
  seedEngineCandidates(hGuard.dir, 'assistant', [{ id: 'c1', conversationId: 1, conversationTitle: 'ACP chat', humanText: 'Always keep diffs minimal', collectedAt: T0 }])
  hGuard.setCompleteText(async () => {
    if (!configuredDreamModel) throw new HelmxError('acp_stateless_completion_unsupported', 'stateless completion unsupported', 409)
    return JSON.stringify({ memory: '# Memory\n- Prefer strict TypeScript\n- Keep diffs minimal' })
  })

  const s1 = await hGuard.engine.dreamFor('assistant', 'schedule')
  assert.deepEqual({ ran: s1.ran, reason: s1.reason, calls: hGuard.calls.length, cands: readCandidates(hGuard.dir, 'assistant').length }, { ran: false, reason: 'agent_turn_model_unsupported', calls: 0, cands: 1 })

  listModelsImpl = async () => { throw new HelmxError('not_supported', 'unwired', 501) }
  const s2 = await hGuard.engine.dreamFor('assistant', 'schedule')
  assert.deepEqual({ ran: s2.ran, reason: s2.reason, calls: hGuard.calls.length }, { ran: false, reason: 'agent_turn_model_unsupported', calls: 1 })

  configuredDreamModel = 'openai/gpt-4o-mini'
  const s3 = await hGuard.engine.dreamFor('assistant', 'manual')
  assert.deepEqual({ ran: s3.ran, applied: s3.applied, calls: hGuard.calls.length }, { ran: true, applied: true, calls: 2 })
})

test('dream 真实组合层：faux 模型输出经 completeText 写回 MEMORY.md', async (t) => {
  const { createHelmx } = await import('../../hub/src/app.js')
  const { fauxAssistantMessage } = await import('@earendil-works/pi-ai/providers/faux')
  const dir = createTempDir(t, 'helmx-memory-dream-e2e-')
  const faux = makeFauxProvider()
  const app = await createHelmx({ buildProvider: createPluginBuildProvider(), dataDir: dir, cwd: dir, model: 'faux/faux-1', providers: [faux.provider] })
  try {
    const plugins = app.kernel.plugins!
    await plugins.invokeAction('builtin:memory', 'set', { projectId: 'personal', text: '# Memory\n旧偏好。' })
    faux.setResponses([fauxAssistantMessage('好的。')])
    const conv = await app.kernel.conversations.createConversation({ profileId: 'assistant', title: '偏好' })
    await app.kernel.conversations.submitInput(conv.id, '以后都用中文回复我，回答保持简洁。', { origin: 'human' })
    await app.kernel.conversations.waitForIdle(conv.id)
    await waitFor(
      async () => ((await plugins.invokeAction('builtin:memory', 'dream_status', { projectId: 'personal' })) as ProjectStatus).projects[0]!.candidateCount > 0,
      { timeoutMs: 20_000 },
    )
    faux.setResponses([fauxAssistantMessage('{"memory":"# Memory\\n- 以后都用中文回复我，回答保持简洁。"}')])
    const result = (await plugins.invokeAction('builtin:memory', 'dream', { projectId: 'personal' })) as { ran: boolean; applied: boolean }
    assert.ok(result.ran && result.applied)
    assert.ok(((await plugins.invokeAction('builtin:memory', 'get', { projectId: 'personal' })) as { content: string }).content.includes('以后都用中文回复我'))
  } finally {
    await app.close()
  }
})

const projectA = '39131589-247d-45d3-86df-4b467696f150'
const projectB = '81ee55c6-2f5f-401d-a937-72422bc12cf6'
type ProjectStatus = Awaited<ReturnType<DreamRuntime['projectStatus']>>

async function projectHarness(t: TestContext, options: { withoutSessionDocs?: boolean; currentInputs?: ConversationInput[] } = {}) {
  const h = await makeHarness(t, options.withoutSessionDocs, options.currentInputs)
  const { directory, membership } = h
  for (const id of [projectA, projectB]) directory.set(id, { id, name: id, createdAt: T0, updatedAt: T0, resources: [] })
  membership.set(1, projectA).set(2, projectA).set(3, projectB)
  await h.host.reconcile()
  const status = (projectId = projectA) => act<ProjectStatus>(h, 'dream_status', { projectId })
  const read = (projectId = projectA) => act<{ content: string }>(h, 'get', { projectId })
  const dir = (id: string) => join(h.dataDir, 'plugins', 'builtin%3Amemory', 'projects', id)
  const pause = (paused: boolean) => act(h, 'dream_configure', { projectId: projectA, enabled: !paused })
  return { ...h, membership, directory, status, read, dir, pause }
}

const projectRef = (id: string) => ({ provider: PROJECTS_PLUGIN_ID, kind: 'project', id, label: '同名标签' })
const message = (text: string, ...ids: string[]): ConversationInput => ({
  id: 'request', text, origin: 'human', createdAt: 1, references: ids.map(projectRef),
})

test('个人空间改名后仍按 personal 跨角色共享，移动后只带走角色通用偏好', async t => {
  const h = await projectHarness(t)
  h.directory.get('personal')!.name = '日常'
  const profileId = 'assistant'
  const first = makeConversationSummary({ id: 4, profileId })
  const second = makeConversationSummary({ id: 5, profileId: 'coder' })
  for (const conv of [first, second]) h.conversations.set(conv.id, conv)
  const update = (text: string, scope?: 'profile') => h.host.executeTool('update_memory', { mode: 'replace', text, ...(scope && { scope }) }, { conversationId: first.id })
  await update('每周五复核账单')
  await update('回答先说结论', 'profile')
  assert.equal((await h.read('personal')).content, '每周五复核账单')
  assert.equal(await h.store.getMemory(profileId), '回答先说结论')
  const prompt = async (conversation: ConversationSummary) => {
    const turn = await h.host.runHook('before_turn', { conversation, inputs: [], tools: [], sections: [], messages: [] })
    assert.equal(turn.action, 'transform')
    return turn.value.sections.map(s => s.text).join('\n')
  }
  const shared = await prompt(second)
  assert.match(shared, /project memory: personal/)
  assert.match(shared, /每周五复核账单/)
  assert.doesNotMatch(shared, /回答先说结论/)
  await seedCandidate(h, profileId, '账单按月归档', first.id)
  h.membership.set(first.id, projectA)
  const moved = await prompt(first)
  assert.match(moved, /回答先说结论/)
  assert.doesNotMatch(moved, /每周五复核账单/)
  assert.equal((await h.status('personal')).projects[0]!.candidateCount, 1)
  assert.equal((await h.status(projectA)).projects[0]!.candidateCount, 0)
  for (const id of ['personal-other', 'Personal', '../personal']) await assert.rejects(() => h.read(id), isHelmxErr('validation_error'))
})

test('Dream 以成员关系为唯一自动归属，单个或多个项目引用、转发与混合输入都不串写', async t => {
  const h = await projectHarness(t)
  const personal = makeConversationSummary({ id: 4, title: '个人助手' })
  const member = makeConversationSummary({ id: 1, profileId: 'coder' })
  for (const conv of [personal, member]) h.conversations.set(conv.id, conv)
  const settle = (conversation: ConversationSummary, ...inputs: ConversationInput[]) => h.host.runHook('turn_settled', {
    ...makeSettled(conversation, '', { assistantText: '该材料要求双人复核。' }), inputs,
  })
  const request = '发布默认需要双人复核'
  const forwarded = { ...message(request, projectA), origin: 'agent' as const, id: 'report' }
  for (const conv of [personal, member]) {
    await settle(conv, message(request, projectB))
    await settle(conv, message(request, projectA, projectB))
    await settle(conv, message(request, projectA), { ...message('好', projectB), id: 'steer' })
    await settle(conv, message('请记住前面的要求'), forwarded)
    await settle(conv, message('请记住前面的要求'), { ...forwarded, references: [], origin: 'trigger' })
    await settle(conv, forwarded)
  }
  await settle(personal, message(request, projectA))
  await settle(personal, message(request, 'missing'))
  await settle(member, { ...message(request), references: [{ provider: 'builtin:collaboration', kind: 'discussion', label: '#4',
    id: `4/${JSON.stringify({ targetScope: { pluginId: PROJECTS_PLUGIN_ID, id: projectA } })}` }] })
  assert.ok(!existsSync(dreamDirOf(h.dataDir, 'assistant')) && !existsSync(dreamDirOf(h.dataDir, 'coder')))
  assert.ok(!existsSync(h.dir(projectA)) && !existsSync(h.dir(projectB)))
  assert.equal(h.controls.completeTextCalls.length, 0)
  await settle(member, message(request, projectA, projectA))
  assert.equal((await h.status()).projects[0]!.candidateCount, 1)
  assert.equal((await h.status(projectB)).projects[0]!.candidateCount, 0)
  await settle(personal, { ...message('我习惯先看结论再看细节'), references: [{ ...projectRef(projectA), provider: 'other' }] })
  assert.equal(personalCandidates(h.dataDir).length, 1)
  assert.ok(!existsSync(dreamDirOf(h.dataDir, 'assistant')))
})

test('自然语言的项目要求、名称、标题与助手复述隔离，保留后续个人偏好和反复修订的顺序', async t => {
  const h = await projectHarness(t)
  h.directory.get(projectA)!.name = 'North (API)'
  h.directory.get(projectB)!.name = '星舟'
  const personal = makeConversationSummary({ id: 4, title: '星舟机密' })
  const member = makeConversationSummary({ id: 1 })
  for (const conv of [personal, member]) h.conversations.set(conv.id, conv)
  const settle = (text: string, assistantText?: string) => h.host.runHook('turn_settled', makeSettled(personal, text, { assistantText }))
  await settle('请记住 north (api) 只在月末对账')
  await settle('以后星舟只在月末对账')
  await settle('请记下上面的要求', '星舟每两周发布一次')
  await settle('只在月末对账' + 'x'.repeat(2000) + projectB)
  await h.host.runHook('turn_settled', makeSettled(member, '帮我比较星舟与本项目的要求'))
  assert.ok(!existsSync(h.dir(projectA)) && !existsSync(dreamDirOf(h.dataDir, 'assistant')))
  h.directory.get(projectB)!.name = '灯塔'
  await h.dispatchEvent('plugin.doc.updated', { type: 'plugin.doc.updated', doc: { pluginId: PROJECTS_PLUGIN_ID, name: PROJECT_DIRECTORY_DOC, value: {} } })
  await settle('灯塔只在月末对账')
  await settle('那改成每周对账')
  personal.title = '灯塔机密'
  const preferences = ['所有项目都用中文回复我', '以后改用英语回复', '所有项目都用中文回复我',
    '讨论项目管理时我偏好表格', '项目原则尽量简洁', 'Projects 插件的名称保留英文', 'I prefer short project management summaries',
    '偏好用 Markdown\n项目管理方面我喜欢简洁', 'For every project I prefer short replies',
    '用 Markdown 项目管理模板', 'For project management, I prefer tables', 'I prefer the project management summary in bullets']
  for (const preference of preferences) await settle(preference)
  const candidates = personalCandidates(h.dataDir)
  assert.deepEqual(candidates.map(c => c.humanText), preferences)
  assert.ok(candidates.every(c => !c.conversationTitle))
  assert.equal(h.controls.completeTextCalls.length, 0)
  await h.store.ensureMemory('assistant')
  h.controls.completeTextImpl = async () => JSON.stringify({ memory: '中文回复' })
  assert.ok((await personalDream(h)).applied)
  const [call] = h.controls.completeTextCalls
  assert.ok(call!.systemPrompt.includes('Never promote') && !call!.text.includes('灯塔'))
  assert.equal((await h.read('personal')).content, '中文回复')
  assert.equal(await h.store.getMemory('assistant'), MEMORY_DEFAULT)
})

test('Dream 保留同章节的历史受限条目，允许重排及同时更新 L0 和 L1 的通用偏好', async t => {
  const h = await projectHarness(t)
  h.directory.get(projectA)!.name = '灯塔'
  const heading = '## 用户习惯'
  const first = '- 灯塔发布时\n  先核对清单'
  const second = '- 本项目保留旧规范'
  const baseline = [heading, first, second].join('\n')
  const topic = { topic: 'preferences', description: '交互偏好', content: '灯塔的历史规则。\n下一行仍属于同一段。' }
  await h.store.updateMemory('assistant', baseline, 'replace')
  await h.store.updateTopic('assistant', topic.topic, { description: topic.description, text: topic.content, mode: 'replace' })
  await seedProfileCandidate(h, 'assistant', '回答先给结论，再列依据', 4)
  const memory = [heading, second, first, '- 先给结论'].join('\n')
  const content = `${topic.content}\n\n- 再列依据`
  h.controls.completeTextImpl = async () => JSON.stringify({ memory, topics: [{ ...topic, op: 'upsert', content }] })
  assert.ok((await dream(h)).applied)
  assert.equal(h.controls.completeTextCalls.length, 1)
  assert.equal(await h.store.getMemory('assistant'), memory)
  assert.equal((await h.store.getTopic('assistant', topic.topic)).content, content)
  assert.equal(readCandidates(h.dataDir, 'assistant').length, 0)
})

test('Dream 拒绝受限内容的增删、复制、改写及跨章节或文件移动，重试一次仍失败则保留整批候选', async t => {
  const h = await projectHarness(t)
  h.directory.get(projectA)!.name = '灯塔'
  const entry = '- 灯塔每月发布\n  先复核'
  const memory = `# 约定\n${entry}\n# 约定\n- 其他\n## 本项目\n### 子项\n- 周五上线`
  const topic = { topic: 'rules', description: '约定', content: '灯塔的规则\n每月复核。' }
  await h.store.updateMemory('assistant', memory, 'replace')
  await h.store.updateTopic('assistant', topic.topic, { text: topic.content, description: topic.description, mode: 'replace' })
  await seedProfileCandidate(h, 'assistant', '喜欢简短答复', 4)
  for (const draft of [
    { memory: memory.replace('先复核', '不用复核') },
    { memory: memory.replace(entry, '') },
    { memory: memory.replace(entry, `${entry}\n${entry}`) },
    { memory: memory.replace(entry, `## 新章节\n${entry}`) },
    { memory: `${memory}\n- 需要签字` },
    { memory: memory.replace(entry, '').replace('- 其他', entry) },
    { memory: `${memory}\n## 通用\n- 周五上线` },
    { memory, topics: [{ ...topic, topic: 'general', op: 'upsert', content: '- 周五上线' }] },
    { memory, topics: [{ ...topic, topic: 'project-orion', op: 'upsert', content: 'Orion project requires sign-off' }] },
    { memory: `${memory}\n# 通用\n[ref]: /base\n[ref]: /value "本项目每周发布"` },
    { memory, topics: [{ ...topic, op: 'upsert', content: topic.content.replace('每月', '每天') }] },
    { memory, topics: [{ ...topic, op: 'upsert', description: '灯塔' }] },
    { memory, topics: [{ topic: 'rules', op: 'delete' }] },
    { memory, topics: [{ ...topic, op: 'upsert', topic: 'copy' }] },
    { memory: memory.replace(entry, ''), topics: [{ ...topic, op: 'upsert', content: `${topic.content}\n\n${entry}` }] },
  ]) {
    h.controls.completeTextCalls.length = 0
    h.controls.completeTextImpl = async () => JSON.stringify(draft)
    await assert.rejects(() => dream(h), isHelmxErr('dream_output_invalid', { reason: 'project_scope' }))
    assert.equal(h.controls.completeTextCalls.length, 2)
    const warning = h.notifications.at(-1)!
    assert.ok(warning.body.includes('project_scope') && !warning.body.includes('trim MEMORY.md') && !warning.body.includes('灯塔'))
  }
  assert.equal(await h.store.getMemory('assistant'), memory)
  assert.equal((await h.store.getTopic('assistant', topic.topic)).content, topic.content)
  assert.equal(readCandidates(h.dataDir, 'assistant').length, 1)
})

test('Dream 范围修复轮可恢复被误删的原始主题并保留合法改动，不重发候选', async t => {
  const h = await projectHarness(t)
  h.directory.get(projectB)!.name = '灯塔'
  await h.store.ensureMemory('assistant')
  await h.store.updateTopic('assistant', 'rules', { text: '灯塔原约定', description: '旧约定', mode: 'replace' })
  await seedProfileCandidate(h, 'assistant', '以后尽量精简答复', 4)
  const memory = '简短答复'
  h.controls.completeTextImpl = async input => {
    if (h.controls.completeTextCalls.length === 1) return JSON.stringify({ memory, topics: [{ op: 'delete', topic: 'rules' }] })
    assert.ok(input.text.includes('project_scope') && input.text.includes('灯塔原约定') && !input.text.includes('以后尽量精简答复'))
    return JSON.stringify({ memory })
  }
  assert.ok((await dream(h)).applied)
  assert.equal(h.controls.completeTextCalls.length, 2)
  assert.equal(await h.store.getMemory('assistant'), memory)
  assert.equal((await h.store.getTopic('assistant', 'rules')).content, '灯塔原约定')
  assert.equal(readCandidates(h.dataDir, 'assistant').length, 0)
})

test('Dream 运行期间项目改名或锁内脱敏结果改变时拒绝提交，保留候选', async t => {
  const h = await projectHarness(t)
  h.directory.get(projectA)!.name = '灯塔'
  const baseline = '- 灯塔周五上线'
  await h.store.updateMemory('assistant', baseline, 'replace')
  await seedProfileCandidate(h, 'assistant', '简短回答', 4)
  h.controls.completeTextImpl = async () => {
    h.directory.get(projectA)!.name = '晨星'
    await h.dispatchEvent('plugin.doc.updated', { type: 'plugin.doc.updated', doc: { pluginId: PROJECTS_PLUGIN_ID, name: PROJECT_DIRECTORY_DOC, value: {} } })
    return JSON.stringify({ memory: `${baseline}\n- 简短回答` })
  }
  assert.ok((await dream(h)).conflict)
  assert.equal(await h.store.getMemory('assistant'), baseline)
  assert.equal(readCandidates(h.dataDir, 'assistant').length, 1)

  const dir = scratchDir(t, 'dream-redaction')
  const profiles = new ProfileService(dir)
  await profiles.ensureDefault()
  const store = new MemoryStore({ ...createProfileFileHost(dir, profiles), redact: text => text.replaceAll('旧代号', '[redacted]') })
  await store.ensureMemory('assistant')
  const snapshot = await store.readSnapshotWithHash('assistant')
  for (const draft of [{ memory: '旧代号' }, { memory: '新内容', topics: [{ topic: 'rules', op: 'upsert' as const, content: '旧代号', description: '规则' }] }]) {
    assert.equal((await store.commitDreamSnapshot('assistant', snapshot.hash, draft)).applied, false)
    assert.equal((await store.readSnapshotWithHash('assistant')).hash, snapshot.hash)
  }
})

test('项目 Dream 允许当前项目的约定，拒绝其他项目名称和编号，范围和容量共用一次修复', async t => {
  const h = await projectHarness(t)
  h.directory.get(projectA)!.name = '灯塔'
  h.directory.get(projectB)!.name = '星舟'
  await seedCandidate(h, 'assistant', '本项目每月复核', 1)
  const run = () => act<DreamRunSummary>(h, 'dream', { projectId: projectA })
  const memory = '灯塔本项目每月复核'
  h.controls.completeTextImpl = async () => JSON.stringify({ memory: `${memory}，星舟也一样` })
  await assert.rejects(run, isHelmxErr('dream_output_invalid', { reason: 'project_scope' }))
  h.controls.completeTextCalls.length = 0
  h.controls.completeTextImpl = async () => JSON.stringify({ memory: h.controls.completeTextCalls.length === 1 ? projectB : 'x'.repeat(4001) })
  await assert.rejects(run, isHelmxErr('dream_output_invalid', { reason: 'over_cap' }))
  assert.equal(h.controls.completeTextCalls.length, 2)
  assert.equal((await h.status()).projects[0]!.candidateCount, 1)
  h.controls.completeTextImpl = async () => JSON.stringify({ memory })
  assert.ok((await run()).applied)
  assert.equal((await h.read()).content, memory)
  assert.equal((await h.status()).projects[0]!.candidateCount, 0)
})

test('Dream 拒绝在初稿 L0 或修复稿 L1 引入项目要求并保留候选', async t => {
  const h = await projectHarness(t)
  h.directory.get(projectA)!.name = '灯塔'
  await h.store.ensureMemory('assistant')
  await seedProfileCandidate(h, 'assistant', '我偏好简短答复', 4)
  const outside = isHelmxErr('dream_output_invalid', { reason: 'project_scope' })
  h.controls.completeTextImpl = async () => JSON.stringify({ memory: '灯塔周末禁止发布' })
  await assert.rejects(() => dream(h), outside)
  h.controls.completeTextImpl = async input => {
    if (!input.systemPrompt.includes('repairing a rejected')) return JSON.stringify({ memory: 'x'.repeat(4001) })
    assert.ok(input.systemPrompt.includes('project-specific'))
    return JSON.stringify({ memory: '简洁', topics: [{ op: 'upsert', topic: 'release', content: '禁止发布', description: '灯塔' }] })
  }
  await assert.rejects(() => dream(h), outside)
  assert.equal(await h.store.getMemory('assistant'), MEMORY_DEFAULT)
  assert.deepEqual(await h.store.listTopics('assistant'), [])
  assert.equal(readCandidates(h.dataDir, 'assistant').length, 1)
})

test('宿主盖章的引用不授权 update_memory 或隐式动作，显式保存复用 set 并按项目 ID 修订', async t => {
  const inputs = [message('请比较两份要求', projectA)]
  const h = await projectHarness(t, { currentInputs: inputs })
  for (const id of [1, 4]) h.conversations.set(id, makeConversationSummary({ id }))
  const tool = (args: object, conversationId = 4) => h.host.executeTool('update_memory', { mode: 'replace', ...args }, { conversationId })
  const set = (args: object) => h.host.invokeAction('builtin:memory', 'set', args, { conversationId: 4 }, { surface: 'run_action' })
  const denied = isHelmxErr('memory_scope_ambiguous')
  await assert.rejects(() => tool({ text: '每周发布' }), denied)
  await assert.rejects(() => tool({ scope: 'profile', text: '每周发布' }), denied)
  await assert.rejects(() => set({ text: '每周发布' }), denied)
  await assert.rejects(() => tool({ scope: 'project', text: '每周发布' }), denied)
  inputs.push({ ...message('顺便对比', projectB), id: 'steer' })
  await assert.rejects(() => tool({ text: '每周发布' }, 1), denied)
  inputs.splice(0, inputs.length, { ...message('复核规则'), references: [{ provider: 'builtin:collaboration', kind: 'discussion', label: '#4',
    id: `4/${JSON.stringify({ targetScope: { pluginId: PROJECTS_PLUGIN_ID, id: projectA } })}` }] })
  await assert.rejects(() => tool({ text: '要求双人复核' }, 1), denied)
  await assert.rejects(() => tool({ text: '要求双人复核', scope: 'profile' }, 1), denied)
  inputs.splice(0, inputs.length, { ...message('写入以下要求', projectB), origin: 'agent' })
  await set({ projectId: projectB, text: '每周发布' })
  assert.equal((await h.read(projectB)).content, '每周发布')
  inputs.push({ ...message('好的'), id: 'steer' })
  await assert.rejects(() => tool({ text: '每周发布' }), denied)
  await h.host.invokeAction('builtin:memory', 'set', { projectId: projectB, text: '每两周发布', mode: 'replace' },
    { conversationId: 1 }, { surface: 'http', authKind: 'process' })
  assert.equal((await h.read(projectB)).content, '每两周发布')
  inputs.splice(0, inputs.length, message('将每周发布保存到指定项目', projectB))
  inputs[0] = message('修改刚才指定的约定为每月发布')
  await set({ projectId: projectB, text: '每月发布', mode: 'replace' })
  assert.equal((await h.read(projectB)).content, '每月发布')
  assert.equal((await h.read(projectA)).content, '')
  assert.equal((await act<{ content: string }>(h, 'get', { profileId: 'assistant' })).content, '')
  await assert.rejects(() => tool({ scope: 'profile', text: '这个项目每月发布' }), isHelmxErr('memory_scope_mismatch'))
  await assert.rejects(() => set({ scope: 'project', text: '每月发布', topic: 'release', description: projectB }), isHelmxErr('memory_scope_mismatch'))
  await act(h, 'configure', { projectId: projectB, enabled: false })
  await assert.rejects(() => set({ projectId: projectB, text: '每日发布' }), isHelmxErr('memory_disabled_for_project'))
  await h.host.disable(PROJECTS_PLUGIN_ID)
  await assert.rejects(() => set({ projectId: projectB, text: '每日发布' }), isHelmxErr('project_context_unavailable'))
})

test('普通会话未 @ 时按本轮原文拦截省掉项目名的改写，后续通用偏好可写', async t => {
  const inputs = [message('灯塔的发版要求为两人签字')]
  const h = await projectHarness(t, { currentInputs: inputs })
  h.directory.get(projectB)!.name = '灯塔'
  const before = async (conversationId: number) => {
    const conversation = makeConversationSummary({ id: conversationId })
    h.conversations.set(conversationId, conversation)
    const result = await h.host.runHook('before_turn', { conversation, inputs, tools: [], sections: [], messages: [] })
    assert.equal(result.action, 'transform')
    return result.value.sections.map(s => s.text).join('\n')
  }
  const write = (conversationId: number, text: string) => h.host.executeTool('update_memory', { mode: 'replace', text }, { conversationId })
  for (const id of [4, 1]) {
    const guide = await before(id)
    assert.ok(guide.includes('verified projectId') && !guide.includes('灯塔'))
    await assert.rejects(() => write(id, '发版前两人签字'), isHelmxErr('memory_scope_ambiguous'))
  }
  await assert.rejects(() => h.host.invokeAction('builtin:memory', 'configure', { enabled: true, text: '发版前两人签字' },
    { conversationId: 4 }, { surface: 'run_action' }), isHelmxErr('memory_scope_ambiguous'))
  await before(3)
  await write(3, '发版前两人签字')
  assert.equal((await h.read(projectB)).content, '发版前两人签字')
  inputs[0] = { ...message('所有项目都用中文回复我'), id: 'preference' }
  await before(3)
  const save = (args: object) => h.host.invokeAction('builtin:memory', 'set', args, { conversationId: 3 }, { surface: 'run_action' })
  await assert.rejects(() => save({ text: '每次都用中文' }), isHelmxErr('memory_scope_ambiguous'))
  await save({ scope: 'profile', text: '每次都用中文' })
  assert.equal(await h.store.getMemory('assistant'), '每次都用中文')
  await before(4)
  await write(4, inputs[0].text)
  assert.equal((await h.read('personal')).content, inputs[0].text)
  assert.equal(await h.store.getMemory('assistant'), '每次都用中文')
  inputs.push({ ...message('灯塔改为每周发布'), id: 'acp-steer' })
  await assert.rejects(() => write(4, '每周发布'), isHelmxErr('memory_scope_ambiguous'))
  assert.equal((await h.read('personal')).content, inputs[0].text)
  assert.equal(await h.store.getMemory('assistant'), '每次都用中文')
})

const memoryCallers = [
  { surface: 'run_action' }, { surface: 'http', authKind: 'process' }, { surface: 'http', authKind: 'user' }, { surface: 'plugin' },
] as const

test('迁移后各入口按明确目标删除旧主题，保留项目中的同名副本', async t => {
  const inputs = [message('清理旧专题')]
  const h = await projectHarness(t, { currentInputs: inputs })
  h.directory.get(projectA)!.name = 'helmx'
  const conversation = makeConversationSummary({ id: 1 })
  h.conversations.set(1, conversation)
  const ctx = { conversationId: 1 }
  const profileId = 'assistant'
  const topic = 'helmx-memory-system'
  const seed = () => h.store.updateTopic(profileId, topic, { mode: 'replace', text: 'Helmx 旧规则' })
  await act(h, 'set', { projectId: projectA, topic, text: 'Helmx 新规则' })
  for (const caller of memoryCallers) {
    await seed()
    const deleted = await h.host.invokeAction('builtin:memory', 'delete', { profileId, topic }, ctx, caller)
    assert.deepEqual(deleted, { profileId, topic, deleted: true })
    assert.deepEqual(await h.store.listTopics(profileId), [])
  }
  await seed()
  inputs[0] = message('清理 Helmx 已迁移的角色专题', projectA)
  await h.host.runHook('before_turn', { conversation, inputs, tools: [], sections: [], messages: [] })
  const manage = (op: string, input: object) => h.host.invokeAction('builtin:memory', op, input, ctx, { surface: 'run_action' })
  await assert.rejects(() => manage('delete', { topic }), isHelmxErr('memory_scope_ambiguous'))
  await manage('configure', { scope: 'profile', enabled: false })
  await assert.rejects(() => manage('delete', { profileId, topic }), isHelmxErr('memory_disabled_for_profile'))
  await manage('configure', { profileId, enabled: true })
  const remove = (target: string) => h.host.executeTool('update_memory', { scope: 'profile', target, mode: 'delete' }, ctx)
  await assert.rejects(() => remove('MEMORY.md'), isHelmxErr('validation_error'))
  const result = await remove(topic) as { output: string }
  assert.deepEqual(JSON.parse(result.output), { profileId, target: topic, deleted: true })
  await assert.rejects(() => manage('delete', { scope: 'profile', topic }), isHelmxErr('not_found'))
  assert.equal((await act<{ content: string }>(h, 'get', { projectId: projectA, topic })).content, 'Helmx 新规则')
})

test('保存正文和描述的范围检查与入口无关，配置写入失败时不切换开关', async t => {
  const h = await projectHarness(t, { currentInputs: [message('调整偏好')] })
  h.directory.get(projectA)!.name = 'helmx'
  h.directory.get(projectB)!.name = 'North (API)'
  h.conversations.set(1, makeConversationSummary({ id: 1 }))
  const ctx = { conversationId: 1 }
  const profileId = 'assistant'
  const text = 'Helmx 发布规则'
  const denied = isHelmxErr('memory_scope_mismatch')
  for (const caller of memoryCallers) {
    const call = (op: string, input: object) => h.host.invokeAction('builtin:memory', op, input, ctx, caller)
    await assert.rejects(() => call('set', { profileId, text }), denied)
    await assert.rejects(() => call('set', { projectId: projectB, topic: 'release', text: '约定', description: text }), denied)
    await assert.rejects(() => call('configure', { profileId, text, enabled: false }), denied)
  }
  await assert.rejects(() => h.host.executeTool('update_memory', { scope: 'profile', mode: 'append', text }, ctx), denied)
  const summary = 'North  (API) 发布规则'
  await assert.rejects(() => act(h, 'set', { profileId, topic: 'release', text: '约定', description: summary }), denied)
  await assert.rejects(() => act(h, 'set', { profileId, topic: 'release', text: summary }), denied)
  assert.deepEqual(await h.store.listTopics(profileId), [])
  const current = await act<{ content: string; enabled: boolean }>(h, 'get', { profileId })
  assert.equal(current.enabled, true)
  assert.equal(current.content, '')
})

test('项目 Memory 共用 CRUD、配额和工具，原生与 ACP 顶层按来源注入，显式目标优先', async (t) => {
  const h = await projectHarness(t)
  const projectId = projectA
  const conv = makeConversationSummary({ id: 1, profileId: 'assistant' })
  h.conversations.set(1, conv)
  h.conversations.set(2, makeConversationSummary({ id: 2, profileId: 'coder' }))
  const tool = (input: Record<string, unknown>, conversationId = 1) => h.host.executeTool('update_memory', { mode: 'replace', ...input }, { conversationId })
  const get = (input: Record<string, unknown>) => h.host.invokeAction('builtin:memory', 'get', input, { conversationId: 1 }) as Promise<{ profileId?: string; projectId?: string; content: string }>
  const saved = await tool({ text: '项目约定' }) as { output: string; presentationMeta: unknown }
  assert.deepEqual(JSON.parse(saved.output), { projectId, target: 'MEMORY.md', updated: true, length: 4 })
  assert.deepEqual(saved.presentationMeta, {
    projectId, target: 'MEMORY.md', changed: true,
    summary: { en: 'Project · MEMORY.md', 'zh-CN': '项目 · MEMORY.md' },
  })
  await tool({ scope: 'profile', text: '通用偏好' })
  await tool({ target: 'release', description: '发布约定', text: '仅按需加载正文' }, 2)
  assert.equal((await get({})).content, '通用偏好')
  assert.equal((await get({ profileId: 'assistant', scope: 'project' })).content, '通用偏好')
  assert.equal((await get({ scope: 'project', topic: 'release' })).content, '仅按需加载正文')
  assert.equal((await get({ scope: 'project', projectId: projectB })).content, '')
  assert.equal((await get({ projectId, scope: 'profile' })).content, '项目约定')
  for (const input of [{ projectId, profileId: 'coder' }, { projectId: '../unsafe' }]) await assert.rejects(() => get(input), isHelmxErr('validation_error'))
  await assert.rejects(() => act(h, 'search', { projectId, allProfiles: true, query: '约定' }), isHelmxErr('validation_error'))
  const search = await act<{ projectId: string; results: unknown[] }>(h, 'search', { projectId, query: '约定' })
  assert.equal(search.projectId, projectId)
  assert.equal(search.results.length, 2)
  assert.deepEqual((await act<{ results: unknown[] }>(h, 'search', { allProfiles: true, query: '约定' })).results, [])
  await assert.rejects(() => act(h, 'set', { projectId, text: 'x'.repeat(4001) }), isHelmxErr('memory_limit_exceeded'))
  const turn = async () => {
    const result = await h.host.runHook('before_turn', { conversation: conv, sections: [], tools: [], inputs: [], messages: [] } as never)
    assert.equal(result.action, 'transform')
    return result.value
  }
  const sections = (await turn()).sections
  const cap = h.host.consumeCapability<ExternalAgentContextCapability>(HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID)[0]!.impl
  const acp = await cap.buildContext({ conversation: conv, nodeId: 'local', cwd: h.dataDir, isTopLevel: true, readOnly: false,
    mcp: createExternalMcpActionToolResolver([{ pluginId: 'builtin:memory', id: 'get', exposeAsTool: false }], true) })
  for (const parts of [sections, acp]) {
    const text = parts.map((s) => s.text).join('\n')
    assert.equal(new Set(parts.map((s) => s.id)).size, parts.length)
    assert.equal(text.split(MEMORY_RECALL).length, 2)
    assert.ok(text.includes(PROJECT_USAGE_NOTE))
    for (const needle of ['profile memory: assistant', '通用偏好', `project memory: ${projectId}`, '项目约定', '发布约定', 'scope="project"']) assert.ok(text.includes(needle))
    assert.ok(!text.includes('仅按需加载正文'))
  }
  assert.ok(sections.some(s => s.text.includes(MEMORY_USAGE_NOTE)))
  assert.ok(!acp.some((s) => s.text.includes('update_memory') || s.text.includes(MEMORY_ADMISSION)))
  await act(h, 'configure', { profileId: 'assistant', enabled: false })
  assert.ok((await turn()).sections.every((s) => s.id.startsWith('memory.project.')))
  assert.deepEqual(await act(h, 'delete', { projectId, topic: 'release' }), { projectId, topic: 'release', deleted: true })
  await act(h, 'configure', { projectId, enabled: false })
  await assert.rejects(() => tool({ text: '禁止写回' }), isHelmxErr('memory_disabled_for_project'))
  await assert.rejects(() => act(h, 'dream', { projectId }), isHelmxErr('memory_disabled_for_project'))
  await act(h, 'configure', { projectId, enabled: true, text: '新的项目约定' })
  assert.equal((await h.read()).content, '新的项目约定')
})

test('关闭项目记忆后等锁中的 set、delete 与 update_memory 拒写，Dream 仍按 CAS 返回受阻原因', async (t) => {
  const h = await projectHarness(t)
  const projectId = projectA
  await seedCandidate(h, 'assistant')
  await act(h, 'set', { projectId, topic: 'policy', text: '原约定' })
  const path = join(h.dir(projectId), 'MEMORY.md')
  const tool = (input: Record<string, unknown>) => h.host.executeTool('update_memory', input, { conversationId: 1 })
  h.controls.lockRequests.length = 0
  const pending: Promise<void>[] = []
  await withFileLock(path, async () => {
    const edits = [
      act(h, 'set', { projectId, text: '覆盖' }),
      act(h, 'set', { projectId, topic: 'policy', text: '改写' }),
      act(h, 'delete', { projectId, topic: 'policy' }),
      tool({ mode: 'append', text: '追加' }),
      tool({ mode: 'replace', target: 'policy', text: '修改' }),
      tool({ mode: 'delete', target: 'policy' }),
    ]
    for (const edit of edits) pending.push(assert.rejects(edit, isHelmxErr('memory_disabled_for_project', { status: 403 })))
    pending.push(act<{ reason?: string }>(h, 'dream', { projectId }).then(({ reason }) => assert.equal(reason, 'memory_disabled')))
    await waitFor(() => h.controls.lockRequests.filter((p) => p === path).length === pending.length)
    await act(h, 'configure', { projectId, enabled: false })
  })
  await Promise.all(pending)
  assert.equal((await h.read()).content, MEMORY_DEFAULT)
  assert.equal((await act<{ content: string }>(h, 'get', { projectId, topic: 'policy' })).content, '原约定')
  assert.equal((await h.status()).projects[0]!.candidateCount, 1)
  await act(h, 'configure', { projectId, enabled: true, text: '启用时写入' })
  assert.equal((await h.read()).content, '启用时写入')
  await act(h, 'configure', { projectId: projectB, enabled: false })
  await act(h, 'configure', { projectId: projectB, enabled: true })
  assert.equal((await h.read(projectB)).content, MEMORY_DEFAULT)
})

test('项目 configure 和 dream_configure 等待 KV 刷盘并向调用方传递失败', async (t) => {
  const h = await projectHarness(t)
  const flush = vi.spyOn(h.kv, 'flush')
  for (const action of ['configure', 'dream_configure']) {
    const gate = deferred<void>()
    let flushing = false
    let settled = false
    flush.mockImplementationOnce(async () => { flushing = true; await gate.promise })
    const pending = act(h, action, { projectId: projectA, enabled: false }).finally(() => { settled = true })
    await waitFor(() => flushing || settled)
    assert.ok(flushing && !settled)
    gate.resolve()
    await pending
    flush.mockRejectedValueOnce(new Error('KV flush failed'))
    await assert.rejects(() => act(h, action, { projectId: projectA, enabled: true }), /KV flush failed/)
  }
})

test('每日项目目录扫描失败单独上报，已排期的 Profile 仍整理并消耗候选', async (t) => {
  const h = await projectHarness(t)
  await act(h, 'dream_configure', { timezone: 'UTC' })
  await h.store.updateMemory('assistant', '旧版本', 'replace')
  await seedProfileCandidate(h, 'assistant', '今后请使用简体中文', 4)
  writeFileSync(dirname(h.dir(projectA)), 'not a directory')
  await h.clock.advance(3 * 3600_000 + 1)
  await waitFor(() => h.clock.activeTimers() >= 1)
  assert.equal(await h.store.getMemory('assistant'), '# Memory')
  assert.equal(readCandidates(h.dataDir, 'assistant').length, 0)
  assert.equal(h.notifications.length, 1)
  assert.match(h.notifications[0]!.title, /project directory scan failed/)
})

test('Profile Dream 使用该角色最近的会话且不读项目候选', async (t) => {
  const h = await projectHarness(t)
  const profileId = 'assistant'
  await h.store.updateMemory(profileId, '旧版本', 'replace')
  await seedProfileCandidate(h, profileId, '以后请用简体中文', 4)
  h.conversations.set(5, makeConversationSummary({ id: 5, profileId, updatedAt: 10 }))
  h.conversations.set(1, makeConversationSummary({ id: 1, profileId, updatedAt: 20 }))
  h.controls.completeTextImpl = async () => '{"memory":"简体中文"}'
  assert.ok((await dream(h, profileId)).applied)
  assert.deepEqual(h.controls.completeTextCalls.map((call) => call.conversationId), [1])
  assert.equal(await h.store.getMemory(profileId), '简体中文')
})

test('删除专题隔离同一项目旧候选，晚结算的旧输入无法触发恢复，其他项目和后续新要求照常整理', async t => {
  const h = await projectHarness(t)
  const projectId = projectA
  await act(h, 'set', { projectId, topic: 'release', text: '每周发版' })
  await seedCandidate(h, 'coder', '以后每周发布新版本', 2)
  await seedCandidate(h, 'assistant', '另一个项目发布用英文', 3)
  await act(h, 'delete', { projectId, topic: 'release' })
  const conv = h.conversations.get(2)!
  const settle = (text: string, createdAt: number) => h.host.runHook('turn_settled', {
    ...makeSettled(conv, text), inputs: [{ id: String(createdAt), origin: 'human', text, createdAt }],
  })
  await settle('请继续每周发版', T0 - 1)
  assert.equal((await h.status()).projects[0]!.candidateCount, 0)
  assert.equal((await h.status(projectB)).projects[0]!.candidateCount, 1)
  assert.equal((await act<DreamRunSummary>(h, 'dream', { projectId })).reason, 'no_candidates')
  assert.equal(h.controls.completeTextCalls.length, 0)
  await h.clock.advance(1)
  await settle('以后每月发版', T0 + 1)
  await act(h, 'dream', { projectId })
  assert.ok(h.controls.completeTextCalls[0]!.text.includes('每月发版') && !h.controls.completeTextCalls[0]!.text.includes('每周'))
})

test('项目 Dream 固定候选归属，跨角色合并，暂停后仍可手动整理，最近变更含 L1 且不被空跑覆盖', async (t) => {
  const h = await projectHarness(t)
  const projectId = projectA
  await h.pause(true)
  await act(h, 'configure', { profileId: 'assistant', enabled: false })
  await seedCandidate(h, 'assistant', '项目发布默认需要两人复核', 1)
  await seedCandidate(h, 'coder', '此项目先审查后发布', 2)
  const conv = h.conversations.get(1)!
  for (const payload of [makeSettled(conv, '不要写入代理消息', { origin: 'agent' }),
    makeSettled({ ...conv, parentConversationId: 9 }, '不要写入子会话')]) {
    await h.host.runHook('turn_settled', payload)
  }
  h.membership.set(1, projectB)
  await seedCandidate(h, 'assistant', '第二个项目独立偏好', 1)
  const status = await h.status()
  assert.equal(status.projectId, projectId)
  assert.ok(!('profiles' in status) && !('profileId' in status))
  assert.deepEqual([status.config.enabled, status.nextRunAt, status.projects[0]!.candidateCount, (await h.status(projectB)).projects[0]!.candidateCount], [false, undefined, 2, 1])
  assert.deepEqual((await act<DreamStatusView>(h, 'dream_status')).profiles, [])
  await act(h, 'set', { projectId, topic: 'policy', text: '原有约定' })
  h.controls.completeTextImpl = async () => JSON.stringify({ memory: '发布约定', topics: [{ op: 'upsert', topic: 'policy', content: '两人复核', description: '流程' }] })
  const result = await act<{ projectId: string; applied: boolean }>(h, 'dream', { projectId })
  assert.equal(result.projectId, projectId)
  assert.ok(result.applied && !('profileId' in result))
  const call = h.controls.completeTextCalls[0]!
  assert.equal(call.conversationId, 2)
  assert.ok(call.text.includes('需要两人复核') && call.text.includes('先审查后发布') && !call.text.includes('第二个项目'))
  const first = (await h.status()).projects[0]!.lastChange!
  assert.ok(first.before.includes('原有约定') && first.after.includes('发布约定') && first.after.includes('memory/policy.md') && first.after.includes('两人复核'))
  assert.equal(first.at, T0)
  assert.equal(first.truncated, false)
  await seedCandidate(h, 'coder', '再检查发布约定是否明确', 2)
  await act(h, 'dream', { projectId })
  assert.deepEqual((await h.status()).projects[0]!.lastChange, first)
  await seedCandidate(h, 'coder', '删除之前的发布审核流程', 2)
  h.controls.completeTextImpl = async () => JSON.stringify({ memory: '发布约定', topics: [{ op: 'delete', topic: 'policy' }] })
  await act(h, 'dream', { projectId })
  const last = (await h.status()).projects[0]!.lastChange!
  assert.ok(last.before.includes('两人复核') && !last.after.includes('两人复核'))
  assert.equal((await h.status(projectB)).projects[0]!.candidateCount, 1)
  assert.equal((await h.read(projectB)).content, MEMORY_DEFAULT)
})

test('项目 Dream 定时、积满、全局与局部开关，等待写锁时暂停拒绝提交', async (t) => {
  const h = await projectHarness(t)
  const projectId = projectA
  for (const input of [{ projectId }, { projectId, enabled: true, hour: 5 }]) await assert.rejects(() => act(h, 'dream_configure', input), isHelmxErr('validation_error'))
  await act(h, 'dream_configure', { timezone: 'UTC', enabled: false })
  const flags = async () => {
    const { config, globalEnabled, projects, nextRunAt } = await h.status()
    return [globalEnabled, projects[0]!.autoEnabled, config.enabled, nextRunAt !== undefined]
  }
  await h.pause(false)
  assert.deepEqual(await flags(), [false, true, false, false])
  await h.pause(true)
  assert.deepEqual(await flags(), [false, false, false, false])
  await h.pause(false)
  assert.deepEqual(await flags(), [false, true, false, false])
  await act(h, 'dream_configure', { enabled: true })
  assert.deepEqual(await flags(), [true, true, true, true])
  await h.pause(true)
  assert.deepEqual(await flags(), [true, false, false, false])
  await seedCandidate(h, 'coder', '另一个项目需要独立整理', 3)
  for (let i = 0; i < DREAM_AUTO_TRIGGER_CANDIDATES; i++) await seedCandidate(h, 'assistant', `项目持久偏好第 ${i} 条`, 1)
  assert.equal(h.controls.completeTextCalls.length, 0)
  await h.clock.advance(3 * 3600_000 + 1)
  await waitFor(() => h.clock.activeTimers() >= 1)
  assert.deepEqual(h.controls.completeTextCalls.map((c) => c.conversationId), [3])
  assert.equal((await h.status(projectB)).projects[0]!.lastRun?.trigger, 'schedule')
  await h.pause(false)
  const entered = deferred<void>()
  const gate = deferred<void>()
  h.controls.completeTextImpl = async () => { entered.resolve(); await gate.promise; return '{"memory":"自动整理"}' }
  await seedCandidate(h, 'assistant', '积满恢复后触发', 1)
  await entered.promise
  await withFileLock(join(h.dir(projectId), 'MEMORY.md'), async () => {
    gate.resolve()
    await tick()
    assert.deepEqual((await h.status()).running, [projectId])
    assert.deepEqual((await act<DreamStatusView>(h, 'dream_status')).running, [])
    await h.pause(true)
  })
  await waitFor(async () => !(await h.status()).running.length)
  const paused = (await h.status()).projects[0]!
  assert.equal(paused.lastRun?.reason, 'dream_paused')
  assert.equal(paused.candidateCount, DREAM_AUTO_TRIGGER_CANDIDATES + 1)
  assert.equal((await h.read()).content, MEMORY_DEFAULT)
  await h.pause(false)
  await seedCandidate(h, 'assistant', '再次触发自动整理', 1)
  await waitFor(async () => (await h.status()).projects[0]!.lastRun?.applied === true)
  assert.equal((await h.read()).content, '自动整理')
  assert.equal((await h.status()).projects[0]!.lastRun?.trigger, 'backlog')
})

test('Projects 不可用时未知归属不采集，删除事件、能力恢复与 Memory 重启清理文件和项目状态', async (t) => {
  const h = await projectHarness(t, { withoutSessionDocs: true })
  const projectId = projectA
  await seedCandidate(h, 'assistant', '项目中的独立偏好', 1)
  await h.pause(true)
  await act(h, 'set', { projectId: projectB, text: '另一个项目' })
  await h.dispatchEvent(PROJECT_DELETED_EVENT, { projectId })
  assert.ok(existsSync(h.dir(projectId)))
  await h.host.disable(PROJECTS_PLUGIN_ID)
  await seedCandidate(h, 'assistant', '项目不可用时的回合', 1)
  assert.ok(!existsSync(dreamDirOf(h.dataDir, 'assistant')))
  await assert.rejects(() => h.read(), isHelmxErr('project_context_unavailable'))
  await assert.rejects(() => h.host.executeTool('update_memory', { mode: 'replace', text: '不应写角色' }, { conversationId: 1 }), isHelmxErr('project_context_unavailable'))
  h.directory.delete(projectId)
  await h.host.enable(PROJECTS_PLUGIN_ID)
  await waitFor(() => !h.kv.get('builtin:memory', 'projects', projectId))
  assert.ok(!existsSync(h.dir(projectId)))
  assert.equal((await h.read(projectB)).content, '另一个项目')
  await h.host.disable('builtin:memory')
  h.directory.delete(projectB)
  await h.host.enable('builtin:memory')
  assert.ok(!existsSync(h.dir(projectB)) && !h.kv.get('builtin:memory', 'projects', projectB))
  await seedCandidate(h, 'assistant', '个人空间的项目记忆', 4)
  assert.equal(personalCandidates(h.dataDir).length, 1)
})

test('项目 Dream 的 16k 对比预览保留每篇长主题中间的实际变化并标明截断', async (t) => {
  const h = await projectHarness(t)
  await seedCandidate(h, 'assistant')
  const topics = ['one', 'two', 'three']
  const content = (value: string) => 'a'.repeat(3900) + value + 'b'.repeat(3900)
  for (const topic of topics) {
    await act(h, 'set', { projectId: projectA, topic, description: '规则', text: content(`old-${topic}`) })
  }
  h.controls.completeTextImpl = async () => JSON.stringify({
    memory: MEMORY_DEFAULT, topics: topics.map((topic) => ({ op: 'upsert', topic, description: '规则', content: content(`new-${topic}`) })),
  })
  await act(h, 'dream', { projectId: projectA })
  const change = (await h.status()).projects[0]!.lastChange!
  assert.ok(change.truncated && change.before.length <= 16_000 && change.after.length <= 16_000)
  for (const topic of topics) {
    assert.ok(change.before.includes(`old-${topic}`) && change.after.includes(`new-${topic}`))
  }
})

test('项目 Dream 联合 CAS 保留并发编辑，预览限制前后文本，项目删除终止在途整理', async (t) => {
  const h = await projectHarness(t)
  const projectId = projectA
  await seedCandidate(h, 'assistant', '保留并发修改与新偏好', 1)
  h.controls.completeTextImpl = async () => {
    await act(h, 'set', { projectId, topic: 'edited', text: '人工编辑' })
    return '{"memory":"不可覆盖"}'
  }
  assert.equal((await act<{ conflict: boolean }>(h, 'dream', { projectId })).conflict, true)
  assert.equal((await h.status()).projects[0]!.candidateCount, 1)
  assert.equal((await h.status()).projects[0]!.lastChange, undefined)
  assert.equal((await act<{ content: string }>(h, 'get', { projectId, topic: 'edited' })).content, '人工编辑')
  h.controls.completeTextImpl = async () => JSON.stringify({
    memory: MEMORY_DEFAULT, topics: ['one', 'two', 'three'].map((topic) => ({ op: 'upsert', topic, description: '规则', content: 'a'.repeat(7999) })),
  })
  await act(h, 'dream', { projectId })
  const { lastChange } = (await h.status()).projects[0]!
  assert.ok(lastChange && lastChange.after.length <= 16_000 && lastChange.after.includes('memory/three.md'))
  await seedCandidate(h, 'assistant', '请确认项目发布约定', 1)
  const entered = deferred<void>()
  h.controls.completeTextImpl = gatedModelCall(entered)
  const pending = assert.rejects(() => act(h, 'dream', { projectId }), isHelmxErr('dream_aborted'))
  await entered.promise
  h.directory.delete(projectId)
  await h.dispatchEvent(PROJECT_DELETED_EVENT, { projectId })
  await pending
  assert.ok(!existsSync(h.dir(projectId)) && !h.kv.get('builtin:memory', 'projects', projectId))
  await assert.rejects(() => h.read(), isHelmxErr('project_not_found'))
})
