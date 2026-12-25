/**
 * builtin:memory 每日 Dream（记忆整理）测试。
 */
import { test, vi, type TestContext } from 'vitest'
import assert from 'node:assert/strict'
import { pluginConfigProperties, HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID, type ExternalAgentContextCapability, createExternalMcpActionToolResolver } from '@helmx/protocol'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { HelmxError, type ConversationSummary, type ModelCatalog, type PluginDocHandle, type TurnSettledPayload } from '@helmx/protocol'
import { PluginHost } from '@helmx/kernel'
import { ProfileService } from '@helmx/platform'
import { withFileLock } from '@helmx/env-io'
import { createProfileFileHost } from '@helmx/platform/testing'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import {
  FakeClock as BaseFakeClock,
  MemoryDocStore, MemoryKvStore,
  createTempDir,
  deferred,
  makeConversationSummary,
  makeFauxProvider,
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
  buildDreamCompactSystemPrompt,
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
} from '../src/memory/dream.js'
import { PROJECT_CONTEXT_CAPABILITY_ID, PROJECT_DELETED_EVENT, PROJECTS_PLUGIN_ID, type ProjectContextCapability, type Project } from '../src/projects/contracts.js'
import { createMemoryPlugin } from '../src/memory.js'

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

type CompleteTextCall = { conversationId: number; systemPrompt: string; text: string; maxTokens?: number; signal?: AbortSignal; model?: string }
type CandRow = { id: string; humanText: string; assistantText?: string; conversationTitle: string; conversationId: number }

const makeSettled = (
  conversation: ConversationSummary,
  inputs: Array<{ text: string; origin: 'human' | 'agent' | 'trigger' }>,
  outcome: TurnSettledPayload['outcome'] = 'completed',
  assistantText?: string,
): TurnSettledPayload => ({
  conversation,
  inputs: inputs.map((input, i) => ({ id: `s${i}`, text: input.text, origin: input.origin, createdAt: 1 })),
  outcome,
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
  candidates: Array<{ id: string; conversationId: number; conversationTitle: string; humanText: string; collectedAt: number }>,
): void {
  const profileDir = dreamDirOf(dir, profileId)
  mkdirSync(profileDir, { recursive: true })
  writeFileSync(join(profileDir, 'candidates.json'), JSON.stringify({ version: 1, candidates }), 'utf8')
}

async function makeHarness(t: TestContext, options: { startMs?: number } = {}) {
  const dataDir = scratchDir(t, 'memory-dream')
  const docs = new MemoryDocStore()
  const clock = new FakeClock(options.startMs ?? T0)
  const profiles = new ProfileService(dataDir)
  await profiles.ensureDefault()
  await profiles.save({ id: 'coder', name: 'coder', tags: [] })

  const listeners = new Map<string, Set<(payload: unknown) => unknown>>()
  const backend = {
    lockRequests: [] as string[],
    completeTextCalls: [] as CompleteTextCall[],
    completeTextImpl: async (_input: CompleteTextCall) => '{"memory":"# Memory"}',
    conversations: new Map<number, ConversationSummary>(),
    atomicWriteImpl: undefined as ((path: string, content: string) => Promise<void>) | undefined,
    events: [] as Array<{ level?: string; title: string; body: string }>,
    async dispatchEvent(type: string, payload: unknown) {
      for (const l of listeners.get(type) ?? []) await l(payload)
    },
  }
  const files = createProfileFileHost(dataDir, profiles)
  const kv = new MemoryKvStore()
  const host = new PluginHost({
    kv, buildProvider: createPluginBuildProvider(),
    dataDir,
    docs,
    host: {
      ...files,
      withFileLock<T>(path: string, fn: () => Promise<T>, opts?: { signal?: AbortSignal }) {
        backend.lockRequests.push(path)
        return files.withFileLock(path, fn, opts)
      },
      redact: (text: string) => text.replaceAll('sk-secret-123', '[redacted]'),
      atomicWriteFile: async (path: string, content: string) =>
        backend.atomicWriteImpl ? backend.atomicWriteImpl(path, content) : writeFileSync(path, content, 'utf8'),
      completeText: async (input: CompleteTextCall) => {
        backend.completeTextCalls.push(input)
        return backend.completeTextImpl(input)
      },
      listConversations: (f?: { profileId?: string; topLevelOnly?: boolean }) =>
        [...backend.conversations.values()].filter(
          (c) => (f?.profileId === undefined || c.profileId === f.profileId) && (!f?.topLevelOnly || c.parentConversationId === undefined),
        ),
      getConversation: (id: number) => {
        const found = backend.conversations.get(id)
        if (!found) throw new HelmxError('not_found', `conversation ${id} not found`, 404, { conversationId: id })
        return found
      },
      onEvent: (type: string, listener: (payload: unknown) => unknown) => {
        const set = listeners.get(type) ?? new Set()
        listeners.set(type, set)
        set.add(listener)
        return () => { set.delete(listener) }
      },
      emitEvent: (type: string, payload: unknown) => {
        if (type === 'notification') backend.events.push(payload as { level?: string; title: string; body: string })
      },
    } as never,
  })
  await host.register(createMemoryPlugin({ dream: { clock: clock.api } }), { enabled: true })
  t.onTestFinished(() => host.dispose().catch(() => {}))
  return { host, docs, kv, clock, dataDir, store: new MemoryStore(createProfileFileHost(dataDir, profiles)), backend }
}

type DreamHarness = Awaited<ReturnType<typeof makeHarness>>

const act = <T = unknown>(h: DreamHarness, action: string, input: Record<string, unknown> = {}): Promise<T> =>
  h.host.invokeAction('builtin:memory', action, input) as Promise<T>

async function seedCandidate(h: DreamHarness, profileId: string, text = '以后都使用中文回复我', conversationId = 1): Promise<void> {
  const conv = makeConversationSummary({ id: conversationId, profileId })
  h.backend.conversations.set(conversationId, conv)
  await h.host.runHook('turn_settled', makeSettled(conv, [{ text, origin: 'human' }]) as never)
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
    startMs?: number
    memoryEnabled?: boolean
    modelTimeoutMs?: number
    reuse?: { dir: string; docs: MemoryDocStore; clock: FakeClock }
    store?: MemoryStore
    portOverrides?: Partial<DreamHostPorts>
  } = {},
) {
  const dir = options.reuse?.dir ?? scratchDir(t, 'memory-dream-engine')
  const docs = options.reuse?.docs ?? new MemoryDocStore()
  const clock = options.reuse?.clock ?? new FakeClock(options.startMs ?? T0)
  let memoryEnabled = options.memoryEnabled ?? true
  let completeTextImpl: (input: CompleteTextCall) => Promise<string> = async () => '{"memory":"# Memory"}'
  let profilesListImpl: () => Promise<Array<{ id: string }>> = async () => [{ id: 'assistant' }]
  const calls: CompleteTextCall[] = []
  const events: Array<{ level: 'error' | 'warning'; title: string; detail: string }> = []
  const store = options.store ?? new MemoryStore(createProfileFileHost(dir, new ProfileService(dir)))
  const engine = createDreamEngine(
    {
      dataDir: join(dir, 'plugins', 'builtin%3Amemory'),
      doc: makeEngineDoc(docs),
      redact: (text) => text.replaceAll('sk-secret-123', '[redacted]'),
      atomicWriteFile: async (p, c) => { writeFileSync(p, c, 'utf8') },
      completeText: async (input) => { calls.push(input); return completeTextImpl(input) },
      listConversations: () => [makeConversationSummary({ id: 1, profileId: 'assistant' })],
      store,
      profiles: { list: () => profilesListImpl() },
      isMemoryEnabled: () => memoryEnabled,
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
    setMemoryEnabled: (enabled: boolean) => { memoryEnabled = enabled },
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
  assert.deepEqual(chosen.map((x) => x.id), ['a', 'd'])
  assert.ok(chosen.reduce((s, x) => s + candidatePayloadChars(x), 0) <= 5_500 && chosen[0]!.collectedAt <= chosen[1]!.collectedAt)
  assert.deepEqual(selectCandidatesForDream([a, b, c, d], 100_000).map((x) => x.id), ['a', 'b', 'c', 'd'])
  assert.deepEqual(selectCandidatesForDream([mk('n1', 7, 'one'), mk('n2', 7, 'two'), mk('n3', 7, 'three')], 100_000).map((x) => x.id), ['n1', 'n2', 'n3'])
  assert.deepEqual(selectCandidatesForDream([a, mk('huge', 9, 'h'.repeat(30_000))], 5_000).map((x) => x.id), ['huge'])
  assert.deepEqual(selectCandidatesForDream([], 20_000), [])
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
  const compact = buildDreamCompactSystemPrompt(3_090)
  assert.ok(compact.includes(`${safe3090} chars`) && compact.includes('3090 chars') && compact.includes('Index-only topics'))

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

test('dream 采集：turn_settled 过滤、脱敏先于截断、去重、代码块剥离与 Profile 开关隔离', async (t) => {
  const h = await makeHarness(t)
  const conv = makeConversationSummary({ id: 1, profileId: 'assistant', title: '聊天 sk-secret-123' })
  h.backend.conversations.set(1, conv)

  for (const payload of [
    makeSettled(conv, [{ text: '以后都用中文回复我', origin: 'agent' }]),
    makeSettled(conv, [{ text: '以后都用中文回复我', origin: 'human' }], 'failed'),
    makeSettled({ ...conv, id: 2, parentConversationId: 1 }, [{ text: '以后都用中文回复我', origin: 'human' }]),
    makeSettled({ ...conv, id: 3, ownedBy: 'helmx' }, [{ text: '以后都用中文回复我', origin: 'human' }]),
    makeSettled(conv, [{ text: 'ok', origin: 'human' }]),
    makeSettled(conv, [{ text: 'pnpm install', origin: 'human' }]),
  ]) {
    await h.host.runHook('turn_settled', payload as never)
  }
  assert.equal(existsSync(dreamDirOf(h.dataDir, 'assistant')), false)

  const long = '请记住我的 API 密钥是 sk-secret-123，'.repeat(120)
  await h.host.runHook('turn_settled', makeSettled(conv, [{ text: long, origin: 'human' }]) as never)
  const [c0] = readCandidates(h.dataDir, 'assistant')
  assert.equal(readCandidates(h.dataDir, 'assistant').length, 1)
  assert.ok(!c0!.humanText.includes('sk-secret-123') && c0!.humanText.includes('[redacted]') && c0!.humanText.length <= MAX_CANDIDATE_HUMAN_CHARS + 20)
  assert.ok(c0!.conversationTitle.includes('[redacted]') && !c0!.conversationTitle.includes('sk-secret-123'))

  await h.host.runHook('turn_settled', makeSettled(conv, [{ text: long, origin: 'human' }]) as never)
  assert.equal(readCandidates(h.dataDir, 'assistant').length, 1)

  await h.host.runHook('turn_settled', makeSettled(conv, [{ text: `${'偏好铺垫。'.repeat(299)}密钥 sk-secret-123`, origin: 'human' }]) as never)
  const straddling = readCandidates(h.dataDir, 'assistant').at(-1)!
  assert.ok(!straddling.humanText.includes('{{SE') && !straddling.humanText.includes('sk-secret-123'))

  await h.host.runHook('turn_settled', makeSettled(conv, [{ text: '以后回复都用中文。\n```bash\nrm -rf /tmp/x\n```\n另外偏好深色主题。', origin: 'human' }]) as never)
  const withCode = readCandidates(h.dataDir, 'assistant').at(-1)!
  assert.ok(!withCode.humanText.includes('```') && !withCode.humanText.includes('rm -rf') && withCode.humanText.includes('以后回复都用中文') && withCode.humanText.includes('深色主题'))

  await act(h, 'configure', { profileId: 'coder', enabled: false })
  const coderConv = makeConversationSummary({ id: 9, profileId: 'coder' })
  h.backend.conversations.set(9, coderConv)
  await h.host.runHook('turn_settled', makeSettled(coderConv, [{ text: '以后都用中文回复我哦', origin: 'human' }]) as never)
  assert.equal(existsSync(dreamDirOf(h.dataDir, 'coder')), false)
})

test('dream 执行：空候选/无会话/成功 CAS/坏输出/CAS 冲突/目标校验/脱敏诊断/腐败文件', async (t) => {
  const h = await makeHarness(t)
  await h.store.ensureMemory('assistant')

  // 0 候选 & 无会话跳过
  assert.deepEqual(
    await act<{ ran: boolean; reason?: string }>(h, 'dream', { profileId: 'assistant' }).then((r) => ({ ran: r.ran, reason: r.reason })),
    { ran: false, reason: 'no_candidates' },
  )
  await seedCandidate(h, 'assistant', '偏好深色主题', 77)
  h.backend.conversations.delete(77)
  assert.deepEqual(
    await act<{ ran: boolean; reason?: string }>(h, 'dream', { profileId: 'assistant' }).then((r) => ({ ran: r.ran, reason: r.reason })),
    { ran: false, reason: 'no_conversation_for_model' },
  )
  assert.equal(h.backend.completeTextCalls.length, 0)

  // 成功 CAS 写回并消费候选 + dream_status
  await h.store.updateMemory('assistant', '# Memory\n旧偏好。', 'replace')
  await seedCandidate(h, 'assistant', '以后都用中文回复', 5)
  h.backend.completeTextImpl = async (input) => {
    assert.equal(input.conversationId, 5)
    assert.ok(input.systemPrompt.includes('never invent') && input.text.includes('以后都用中文回复') && input.text.includes('旧偏好'))
    return '{"memory":"# Memory\\n- 以后都用中文回复\\n- 旧偏好"}'
  }
  const ok = await act<{ ran: boolean; applied: boolean; consumed?: number }>(h, 'dream', { profileId: 'assistant' })
  assert.deepEqual({ ran: ok.ran, applied: ok.applied, consumed: ok.consumed }, { ran: true, applied: true, consumed: 2 })
  assert.equal(h.backend.completeTextCalls[0]!.maxTokens, DREAM_MAX_TOKENS)
  assert.equal(await h.store.getMemory('assistant'), '# Memory\n- 以后都用中文回复\n- 旧偏好')
  assert.equal(readCandidates(h.dataDir, 'assistant').length, 0)

  await seedCandidate(h, 'coder', '偏好短变量名', 6)
  await act(h, 'configure', { profileId: 'coder', enabled: false })
  const status = await act<{ profiles: Array<{ profileId: string; enabled: boolean; candidateCount: number; memoryChars: number | null; lastRun?: { applied?: boolean } }> }>(h, 'dream_status')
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
  await seedCandidate(h, 'assistant', '偏好深色主题', 5)
  for (const [reply, reason] of [['这不是 JSON', 'not_json'], [`{"memory":"${'x'.repeat(3_500)}"}`, 'over_budget']] as const) {
    h.backend.completeTextImpl = async () => reply
    await assert.rejects(() => act(h, 'dream', { profileId: 'assistant' }), isHelmxErr('dream_output_invalid', { reason }))
    assert.equal(await h.store.getMemory('assistant'), '# Memory\n旧偏好。')
    assert.equal(readCandidates(h.dataDir, 'assistant').length, 1)
  }

  h.backend.completeTextImpl = async () => { throw new HelmxError('model_provider_failed', 'upstream leaked sk-secret-123 in request', 502) }
  await assert.rejects(() => act(h, 'dream', { profileId: 'assistant' }), isHelmxErr('model_provider_failed'))
  const recErr = h.docs.peek<{ runs: Record<string, { error?: string }> }>(ENGINE_DOC_KEY)!.runs.assistant!.error ?? ''
  assert.ok(recErr.includes('[redacted]') && !recErr.includes('sk-secret-123'))
  assert.ok(h.backend.events.some((e) => e.title.includes('memory dream') && e.body.includes('[redacted]') && !e.body.includes('sk-secret-123')))

  h.backend.completeTextImpl = async () => 'leaked raw sk-secret-123 marker — definitely not JSON'
  await assert.rejects(() => act(h, 'dream', { profileId: 'assistant' }), isHelmxErr('dream_output_invalid', { reason: 'not_json' }))
  const parseRec = h.docs.peek<{ runs: Record<string, { error?: string }> }>(ENGINE_DOC_KEY)!.runs.assistant!.error ?? ''
  assert.ok(!parseRec.includes('leaked raw') && !parseRec.includes('sk-secret-123') && parseRec.includes('not_json'))

  // CAS 冲突放弃写回
  const gate = deferred()
  h.backend.completeTextImpl = async () => { await gate.promise; return '{"memory":"# Memory\\n- 整理后的记忆"}' }
  const pending = act<{ ran: boolean; applied?: boolean; conflict?: boolean }>(h, 'dream', { profileId: 'assistant' })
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
  await assert.rejects(() => act(h, 'dream', { profileId: 'assistant' }), isHelmxErr('dream_candidates_corrupt'))
  assert.equal(readFileSync(join(dreamDirOf(h.dataDir, 'assistant'), 'candidates.json'), 'utf8'), corrupt)
  const focused = await act<{ profileId: string; profiles: Array<{ profileId: string; enabled: boolean; candidateCount: number }> }>(h, 'dream_status', { profileId: 'coder' })
  assert.deepEqual({ profileId: focused.profileId, len: focused.profiles.length, enabled: focused.profiles[0]!.enabled, count: focused.profiles[0]!.candidateCount }, { profileId: 'coder', len: 1, enabled: false, count: 1 })
  await assert.rejects(() => act(h, 'dream_status', { profileId: 'assistant' }), isHelmxErr('dream_candidates_corrupt'))
  await assert.rejects(() => act(h, 'dream_status'), isHelmxErr('dream_candidates_corrupt'))
})

test('dream 复核：在途关闭记忆 / 等锁期间关闭 / 候选串行临界区关闭均拒绝落盘', async (t) => {
  // 1. 模型在途关闭记忆
  const h1 = await makeHarness(t)
  await h1.store.updateMemory('assistant', '# Memory\n旧偏好。', 'replace')
  await seedCandidate(h1, 'assistant', '偏好深色主题', 5)
  const gate = deferred()
  h1.backend.completeTextImpl = async () => {
    await act(h1, 'configure', { profileId: 'assistant', enabled: false })
    gate.resolve()
    return '{"memory":"# Memory\\n- 偏好深色主题"}'
  }
  const r1 = await act<{ ran: boolean; applied?: boolean; reason?: string }>(h1, 'dream', { profileId: 'assistant' })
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
  h1.backend.completeTextCalls.length = 0
  h1.backend.completeTextImpl = async () => '{"memory":"# Memory\\n- 偏好深色主题"}'
  const pending = act<{ reason?: string; applied?: boolean }>(h1, 'dream', { profileId: 'assistant' })
  await waitFor(() => h1.backend.completeTextCalls.length === 1, { timeoutMs: 10_000 })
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
  h2.backend.conversations.set(1, c1)
  h2.backend.conversations.set(2, c2)
  const enteredWrite = deferred()
  const releaseWrite = deferred()
  let heldFirst = false
  h2.backend.atomicWriteImpl = async (p, content) => {
    if (!heldFirst) { heldFirst = true; enteredWrite.resolve(); await releaseWrite.promise }
    writeFileSync(p, content, 'utf8')
  }
  const s1 = h2.host.runHook('turn_settled', makeSettled(c1, [{ text: '第一条：以后都用中文回复', origin: 'human' }]) as never)
  await enteredWrite.promise
  const s2 = h2.host.runHook('turn_settled', makeSettled(c2, [{ text: '第二条：偏好深色主题', origin: 'human' }]) as never)
  await tick()
  await act(h2, 'configure', { profileId: 'assistant', enabled: false })
  releaseWrite.resolve()
  await Promise.all([s1, s2])
  const cands = readCandidates(h2.dataDir, 'assistant')
  assert.equal(cands.length, 1)
  assert.ok(cands[0]!.humanText.includes('第一条') && !cands.some((c) => c.humanText.includes('第二条')))
})

// ---------------------------------------------------------------------------
// 调度、生命周期、发送预算、取消与并发收敛
// ---------------------------------------------------------------------------

test('dream 调度与配置：首启推进、暂停/恢复/校验、liveTasks 与 disable 409', async (t) => {
  const h = await makeHarness(t, { startMs: T0 })
  await h.store.updateMemory('assistant', '# Memory', 'replace')
  await seedCandidate(h, 'assistant', '偏好深色主题', 5)
  h.backend.completeTextImpl = async () => '{"memory":"# Memory\\n- 偏好深色主题"}'

  const seeded = h.docs.peek<{ nextRunAt?: number }>(ENGINE_DOC_KEY)
  assert.ok(seeded?.nextRunAt !== undefined && seeded.nextRunAt > T0)
  await act(h, 'dream_configure', { timezone: 'UTC' })
  const scheduled = h.docs.peek<{ nextRunAt?: number }>(ENGINE_DOC_KEY)!
  assert.equal(scheduled.nextRunAt, Date.parse('2026-01-15T03:00:00Z'))
  await h.clock.advance(scheduled.nextRunAt! - T0 + 10)
  await waitFor(() => h.backend.completeTextCalls.length === 1, { timeoutMs: 10_000 })
  await waitFor(() => h.clock.activeTimers() >= 1, { timeoutMs: 10_000 })
  const nextAfter = h.docs.peek<{ nextRunAt?: number }>(ENGINE_DOC_KEY)!
  assert.ok(nextAfter.nextRunAt! > Date.parse('2026-01-15T03:00:00Z'))
  await h.clock.advance(nextAfter.nextRunAt! - (T0 + 10) + 10)
  await tick()
  assert.equal(h.backend.completeTextCalls.length, 1)

  // 暂停、恢复与校验
  await seedCandidate(h, 'assistant', '使用 pnpm', 5)
  const paused = await act<{ enabled: boolean; nextRunAt?: number }>(h, 'dream_configure', { enabled: false })
  assert.deepEqual({ enabled: paused.enabled, nextRunAt: paused.nextRunAt }, { enabled: false, nextRunAt: undefined })
  const beforePauseCalls = h.backend.completeTextCalls.length
  await h.clock.advance(3 * 24 * 3600 * 1_000)
  assert.equal(h.backend.completeTextCalls.length, beforePauseCalls)

  const resumed = await act<{ enabled: boolean; hour: number; nextRunAt: number }>(h, 'dream_configure', { enabled: true, hour: 4, timezone: 'UTC' })
  assert.equal(resumed.hour, 4)
  assert.ok(resumed.nextRunAt > h.clock.api.now())
  for (const bad of [{ hour: 24 }, { hour: 1.5 }, { timezone: 'Mars/Olympus' }, {}]) {
    await assert.rejects(() => act(h, 'dream_configure', bad), isHelmxErr('validation_error'))
  }

  // dreamModel config schema & passthrough
  const field = pluginConfigProperties(h.host.getConfigSchema('builtin:memory'))?.dreamModel
  assert.deepEqual({ type: field?.type, format: field?.format }, { type: 'string', format: 'model' })
  assert.equal(h.backend.completeTextCalls[0]!.model, undefined)

  const dreamCfg = new Map<string, Record<string, unknown>>([['builtin:memory', { dreamModel: 'openai/gpt-5-mini' }]])
  const hostWithConfig = new PluginHost({
    buildProvider: createPluginBuildProvider(),
    dataDir: h.dataDir,
    docs: h.docs,
    config: { get: (id) => dreamCfg.get(id) ?? {}, set: async (id, val) => { dreamCfg.set(id, val) } },
    host: (h.host as unknown as { options: { host: unknown } }).options.host as never,
  })
  t.onTestFinished(() => hostWithConfig.dispose().catch(() => {}))
  await hostWithConfig.register(createMemoryPlugin({ dream: { clock: h.clock.api } }), { enabled: true })
  h.backend.completeTextCalls.length = 0
  await hostWithConfig.invokeAction('builtin:memory', 'dream', { profileId: 'assistant' })
  assert.equal(h.backend.completeTextCalls[0]!.model, 'openai/gpt-5-mini')

  // PluginHost 层：在途 dream 期间 disable 被 409 拦截
  await seedCandidate(h, 'assistant', '偏好简洁回答', 5)
  const gate = deferred()
  h.backend.completeTextImpl = async () => { await gate.promise; return '{"memory":"# Memory\\n- 偏好简洁回答"}' }
  const pendingAction = act(h, 'dream', { profileId: 'assistant' })
  await tick()
  await assert.rejects(() => h.host.disable('builtin:memory'), isHelmxErr('plugin_has_live_tasks'))
  gate.resolve()
  await pendingAction
  await h.host.disable('builtin:memory')
  await assert.rejects(() => act(h, 'dream_status'), () => true)
})

test('dream 引擎级调度与取消：补跑/重启/stop/TTL/发送预算/无视 signal/瞬时报错/并发收敛', async (t) => {
  // 1. 过期补跑一次、claim 先行、重启不重跑
  const h1 = makeEngineHarness(t, { startMs: T0 })
  await h1.store.updateMemory('assistant', '# Memory', 'replace')
  seedEngineCandidates(h1.dir, 'assistant', [{ id: 'c1', conversationId: 1, conversationTitle: 't', humanText: '偏好深色主题', collectedAt: T0 }])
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

  const restarted = makeEngineHarness(t, { reuse: { dir: h1.dir, docs: h1.docs, clock: h1.clock } })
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
  const hTtl = makeEngineHarness(t, { startMs: T0, memoryEnabled: false })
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

  // 3. 发送预算 ~20k 整条新近优先、仅消费已发送
  const hBudget = makeEngineHarness(t, { startMs: T0 })
  await hBudget.store.updateMemory('assistant', '# Memory', 'replace')
  const seeded = Array.from({ length: 30 }, (_, i) => ({
    id: `c${i}`, conversationId: 1, conversationTitle: 't', humanText: `候选 ${i}：${'x'.repeat(1_490)}`, collectedAt: T0 + i * 1_000,
  }))
  seedEngineCandidates(hBudget.dir, 'assistant', seeded)
  hBudget.setCompleteText(async () => '{"memory":"# Memory\\n- 整理完成"}')
  const bRes = (await hBudget.engine.dreamFor('assistant')) as { ran: boolean; applied: boolean; candidateCount: number; sentCount?: number; consumed?: number }
  assert.ok(bRes.ran && bRes.applied && bRes.candidateCount === 30 && bRes.sentCount! < 30 && bRes.consumed === bRes.sentCount)
  const sentMarkers = [...hBudget.calls[0]!.text.matchAll(/候选 (\d+)[：:]/g)].map((m) => Number(m[1]))
  assert.deepEqual(sentMarkers, Array.from({ length: bRes.sentCount! }, (_, k) => 30 - bRes.sentCount! + k))
  assert.ok(seeded.filter((c) => sentMarkers.includes(Number(c.id.slice(1)))).reduce((s, c) => s + c.humanText.length + c.conversationTitle.length, 0) <= DREAM_CANDIDATE_SEND_BUDGET_CHARS)
  assert.deepEqual(readCandidates(hBudget.dir, 'assistant').map((c) => c.id), Array.from({ length: 30 - bRes.sentCount! }, (_, k) => `c${k}`))

  // 4. port 无视 signal 时 stop/deadline 有界返回、迟到结果永不写回
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  t.onTestFinished(() => { process.off('unhandledRejection', onUnhandled) })

  const hCancel = makeEngineHarness(t, { startMs: T0 })
  await hCancel.store.updateMemory('assistant', '# Memory\n旧偏好。', 'replace')
  seedEngineCandidates(hCancel.dir, 'assistant', [{ id: 'c1', conversationId: 1, conversationTitle: 't', humanText: '偏好深色主题', collectedAt: T0 }])
  let late1: ((v: string) => void) | undefined
  hCancel.setCompleteText(() => new Promise<string>((r) => { late1 = r }))
  const pCancel = hCancel.engine.dreamFor('assistant')
  await tick()
  await hCancel.engine.stop()
  await assert.rejects(() => pCancel, isHelmxErr('dream_aborted'))
  late1?.('{"memory":"# Memory\\n- 不该写回"}')
  await hCancel.engine.settle()
  await tick()
  assert.equal(await hCancel.store.getMemory('assistant'), '# Memory\n旧偏好。')
  assert.equal(readCandidates(hCancel.dir, 'assistant').some((c) => c.id === 'c1'), true)

  const hTimeout = makeEngineHarness(t, { startMs: T0, modelTimeoutMs: 60, reuse: { dir: hCancel.dir, docs: hCancel.docs, clock: hCancel.clock } })
  let late2: ((v: string) => void) | undefined
  hTimeout.setCompleteText(() => new Promise<string>((r) => { late2 = r }))
  await assert.rejects(() => hTimeout.engine.dreamFor('assistant'), isHelmxErr('dream_aborted'))
  late2?.('{"memory":"# Memory\\n- 同样不该写回"}')
  await hTimeout.engine.settle()
  await tick()
  assert.equal(await hTimeout.store.getMemory('assistant'), '# Memory\n旧偏好。')
  assert.deepEqual(unhandled, [])

  // 5. claim 后瞬时报错重挂下次排程
  const hFlaky = makeEngineHarness(t, { startMs: T0 })
  await hFlaky.store.updateMemory('assistant', '# Memory', 'replace')
  seedEngineCandidates(hFlaky.dir, 'assistant', [{ id: 'c1', conversationId: 1, conversationTitle: 't', humanText: '偏好深色主题', collectedAt: T0 }])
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
  const hConc = makeEngineHarness(t, {
    portOverrides: {
      atomicWriteFile: async (p, content) => {
        if (++atomicWrites === 1) await slowWrite.promise
        writeFileSync(p, content, 'utf8')
      },
    },
  })
  const conv = makeConversationSummary({ id: 1, profileId: 'assistant', title: 'conv-1' })
  const c1 = hConc.engine.collectFromSettledTurn(makeSettled(conv, [{ text: '记住我喜欢使用 TypeScript 严格模式开发项目', origin: 'human' }]) as never)
  const c2 = hConc.engine.collectFromSettledTurn(makeSettled(conv, [{ text: '另外记住测试超时统一显式设置为六十秒', origin: 'human' }]) as never)
  assert.ok(hConc.engine.liveTasks().includes('memory-dream-collect:1'))
  slowWrite.resolve()
  await Promise.all([c1, c2])
  await hConc.engine.settle()
  assert.deepEqual(hConc.engine.liveTasks(), [])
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
  await seedCandidate(h, 'assistant', '新增部署端口约定：Hub 运行在 3202，Web 运行在 3201。', 5)

  let round = 0
  h.backend.completeTextImpl = async (input) => {
    if (++round === 1) {
      assert.ok(input.systemPrompt.includes('3090 chars') && input.text.includes('strict limit: 3090 chars'))
      return JSON.stringify({ memory: `# Memory\n${'m'.repeat(4_214)}` })
    }
    assert.ok(
      input.systemPrompt.includes('compacting an oversized memory consolidation draft') &&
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
  const res = await act<{ ran: boolean; applied: boolean; topicsUpserted?: number; topicCount?: number }>(h, 'dream', { profileId: 'assistant' })
  assert.deepEqual({ round, ran: res.ran, applied: res.applied, topicsUpserted: res.topicsUpserted, topicCount: res.topicCount }, { round: 2, ran: true, applied: true, topicsUpserted: 1, topicCount: 8 })
  assert.equal(await h.store.getMemory('assistant'), '# Memory\n- Baseline rule (compacted)')
  assert.ok((await h.store.getTopic('assistant', 'ports')).content.includes('Hub 3202'))
  assert.equal(readCandidates(h.dataDir, 'assistant').length, 0)

  // 非可修复坏输出不触发第二轮
  await seedCandidate(h, 'assistant', '另一条长期偏好', 5)
  h.backend.completeTextCalls.length = 0
  h.backend.completeTextImpl = async () => 'not json'
  await assert.rejects(() => act(h, 'dream', { profileId: 'assistant' }), isHelmxErr('dream_output_invalid', { reason: 'not_json' }))
  assert.equal(h.backend.completeTextCalls.length, 1)
  assert.ok(h.backend.events.some((e) => e.level === 'warning' && e.title.includes('skipped write-back')))

  // 多文件 CAS 冲突
  await h.store.updateTopic('assistant', 'infra', { description: 'Infra', text: '# Infra\nOld line', mode: 'replace' })
  const entered = deferred()
  const gate = deferred()
  h.backend.completeTextImpl = async () => {
    entered.resolve()
    await gate.promise
    return JSON.stringify({ memory: '# Memory\nCore updated', topics: [{ topic: 'infra', op: 'upsert', description: 'Infra', content: '# Infra\nDream line' }] })
  }
  const pending = act<{ conflict?: boolean; applied?: boolean }>(h, 'dream', { profileId: 'assistant' })
  await entered.promise
  await h.store.updateTopic('assistant', 'infra', { text: '# Infra\nHuman edit', mode: 'replace' })
  gate.resolve()
  const conflictRes = await pending
  assert.deepEqual({ conflict: conflictRes.conflict, applied: conflictRes.applied }, { conflict: true, applied: false })
  assert.equal((await h.store.getTopic('assistant', 'infra')).content, '# Infra\nHuman edit')
  assert.equal(h.backend.events.at(-1)?.level, 'warning')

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

  const h = await makeHarness(t, { startMs: T0 })
  await h.store.updateMemory('assistant', '# Memory', 'replace')
  const conv = makeConversationSummary({ id: 5, profileId: 'assistant', title: '长会话架构讨论' })
  h.backend.conversations.set(5, conv)
  await h.host.runHook(
    'turn_settled',
    makeSettled(conv, [{ text: '以后都按这个方案走，先给结论再展开细节', origin: 'human' }], 'completed', '采用方案 B：先输出三行结论，再附详细论证。') as never,
  )
  assert.ok(readCandidates(h.dataDir, 'assistant')[0]!.assistantText?.includes('采用方案 B'))

  h.backend.completeTextImpl = async (input) => {
    assert.ok(input.text.includes('assistant (disambiguation context only — NOT a fact source):') && input.text.includes('采用方案 B'))
    return JSON.stringify({ memory: '# Memory\n- 回复先给结论再展开细节', topics: [] })
  }
  const res = await act<{ ran: boolean; applied?: boolean }>(h, 'dream', { profileId: 'assistant' })
  assert.deepEqual({ ran: res.ran, applied: res.applied }, { ran: true, applied: true })
  assert.ok((await h.store.getMemory('assistant')).includes('回复先给结论再展开细节'))

  // 积满触发 / 冷却 / 单飞唯一通知 / stop 静默
  const h2 = makeEngineHarness(t, { startMs: T0 })
  await h2.store.updateMemory('assistant', '# Memory', 'replace')
  seedEngineCandidates(
    h2.dir,
    'assistant',
    Array.from({ length: DREAM_AUTO_TRIGGER_CANDIDATES - 1 }, (_, i) => ({
      id: `seed-${i}`, conversationId: 1, conversationTitle: 't', humanText: `旧偏好 ${i}`, collectedAt: T0 + i,
    })),
  )
  h2.setCompleteText(async () => 'invalid-json-output')
  const conv1 = makeConversationSummary({ id: 1, profileId: 'assistant' })
  await h2.engine.collectFromSettledTurn(makeSettled(conv1, [{ text: '第 32 条新偏好规则', origin: 'human' }]) as never)
  await waitFor(() => h2.calls.length === 1 && h2.events.length === 1, { timeoutMs: 10_000 })
  assert.equal(h2.events[0]!.level, 'warning')

  await h2.engine.collectFromSettledTurn(makeSettled(conv1, [{ text: '冷却期内的第 33 条规则', origin: 'human' }]) as never)
  await h2.engine.settle()
  assert.equal(h2.calls.length, 1)

  await h2.clock.advance(AUTO_TRIGGER_FAILURE_COOLDOWN_MS + 1_000)
  const modelGate = deferred()
  h2.setCompleteText(async () => { await modelGate.promise; throw new Error('upstream 503') })
  const p1 = h2.engine.dreamFor('assistant', 'schedule').catch((e) => e)
  const p2 = h2.engine.dreamFor('assistant', 'manual').catch((e) => e)
  modelGate.resolve()
  await Promise.all([p1, p2])
  assert.equal(h2.events.length, 2)
  assert.equal(h2.events[1]!.level, 'error')
  assert.ok(!h2.events[1]!.title.includes('failed unexpectedly'))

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
    startMs: T0,
    portOverrides: {
      getDreamModel: () => configuredDreamModel,
      listModels: () => listModelsImpl(),
      listConversations: () => [makeConversationSummary({ id: 1, profileId: 'assistant', model: 'acp/fake/m1' })],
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
    await plugins.invokeAction('builtin:memory', 'set', { profileId: 'assistant', text: '# Memory\n旧偏好。' })
    faux.setResponses([fauxAssistantMessage('好的。')])
    const conv = await app.kernel.conversations.createConversation({ profileId: 'assistant', title: '偏好' })
    await app.kernel.conversations.submitInput(conv.id, '以后都用中文回复我，回答保持简洁。', { origin: 'human' })
    await app.kernel.conversations.waitForIdle(conv.id)
    await waitFor(
      async () => ((await plugins.invokeAction('builtin:memory', 'dream_status', {})) as { profiles: Array<{ profileId: string; candidateCount: number }> }).profiles.find((p) => p.profileId === 'assistant')?.candidateCount! > 0,
      { timeoutMs: 20_000 },
    )
    faux.setResponses([fauxAssistantMessage('{"memory":"# Memory\\n- 以后都用中文回复我，回答保持简洁。"}')])
    const result = (await plugins.invokeAction('builtin:memory', 'dream', { profileId: 'assistant' })) as { ran: boolean; applied: boolean }
    assert.ok(result.ran && result.applied)
    assert.ok(((await plugins.invokeAction('builtin:memory', 'get', { profileId: 'assistant' })) as { content: string }).content.includes('以后都用中文回复我'))
  } finally {
    await app.close()
  }
})

const projectA = '39131589-247d-45d3-86df-4b467696f150'
const projectB = '81ee55c6-2f5f-401d-a937-72422bc12cf6'
interface ProjectStatus {
  projectId: string
  globalEnabled: boolean
  config: { enabled: boolean; hour: number }
  nextRunAt?: number
  projects: Array<{
    projectId: string; candidateCount: number; enabled: boolean; autoEnabled: boolean; lastRun?: { applied?: boolean; trigger: string; reason?: string }
    lastChange?: { before: string; after: string; truncated: boolean; at: number }
  }>
  running: string[]
}

async function projectHarness(t: TestContext) {
  const h = await makeHarness(t)
  const directory = new Map<string, Project>()
  for (const id of [projectA, projectB]) directory.set(id, { id, name: id, createdAt: T0, updatedAt: T0, resources: [] })
  const membership = new Map([[1, projectA], [2, projectA], [3, projectB]])
  await h.host.register({
    id: PROJECTS_PLUGIN_ID, name: 'Projects',
    definePlugin(ctx) {
      ctx.provide<ProjectContextCapability>(PROJECT_CONTEXT_CAPABILITY_ID, {
        get: (id) => directory.get(id), list: () => [...directory.values()],
        resolve: (id) => directory.get(membership.get(id) ?? ''),
      })
    },
  }, { enabled: true })
  await h.host.reconcile()
  const status = (projectId = projectA) => act<ProjectStatus>(h, 'dream_status', { projectId })
  const read = (projectId = projectA) => act<{ content: string }>(h, 'get', { projectId })
  const dir = (id: string) => join(h.dataDir, 'plugins', 'builtin%3Amemory', 'projects', id)
  const pause = (paused: boolean) => act(h, 'dream_configure', { projectId: projectA, enabled: !paused })
  return { ...h, membership, directory, status, read, dir, pause }
}

test('项目 Memory 共用 CRUD、配额和工具，原生与 ACP 顶层按来源注入，显式目标优先', async (t) => {
  const h = await projectHarness(t)
  const projectId = projectA
  const conv = makeConversationSummary({ id: 1, profileId: 'assistant' })
  h.backend.conversations.set(1, conv)
  h.backend.conversations.set(2, makeConversationSummary({ id: 2, profileId: 'coder' }))
  const tool = (input: Record<string, unknown>, conversationId = 1) => h.host.executeTool('update_memory', { mode: 'replace', ...input }, { conversationId })
  const get = (input: Record<string, unknown>) => h.host.invokeAction('builtin:memory', 'get', input, { conversationId: 1 }) as Promise<{ profileId?: string; projectId?: string; content: string }>
  const saved = await tool({ text: '项目约定' }) as { output: string; presentationMeta: unknown }
  assert.deepEqual(JSON.parse(saved.output), { projectId, target: 'MEMORY.md', updated: true, length: 4 })
  assert.deepEqual(saved.presentationMeta, { projectId, target: 'MEMORY.md', changed: true })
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
    for (const needle of ['profile memory: assistant', '通用偏好', `project memory: ${projectId}`, '项目约定', '发布约定', 'scope="project"']) assert.ok(text.includes(needle))
    assert.ok(!text.includes('仅按需加载正文'))
  }
  assert.ok(!acp.some((s) => s.text.includes('update_memory')))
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
  h.backend.lockRequests.length = 0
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
    await waitFor(() => h.backend.lockRequests.filter((p) => p === path).length === pending.length)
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
  await seedCandidate(h, 'assistant', '今后请使用简体中文', 4)
  writeFileSync(dirname(h.dir(projectA)), 'not a directory')
  await h.clock.advance(3 * 3600_000 + 1)
  await waitFor(() => h.clock.activeTimers() >= 1)
  assert.equal(await h.store.getMemory('assistant'), '# Memory')
  assert.equal(readCandidates(h.dataDir, 'assistant').length, 0)
  assert.equal(h.backend.events.length, 1)
  assert.match(h.backend.events[0]!.title, /project directory scan failed/)
})

test('Profile Dream 优先用最近的非项目会话，避开更新的项目 ACP 会话', async (t) => {
  const h = await projectHarness(t)
  const profileId = 'assistant'
  await h.store.updateMemory(profileId, '旧版本', 'replace')
  await seedCandidate(h, profileId, '以后请用简体中文', 4)
  h.backend.conversations.set(5, makeConversationSummary({ id: 5, profileId, updatedAt: 10 }))
  h.backend.conversations.set(1, makeConversationSummary({ id: 1, profileId, updatedAt: 20, model: 'acp/fake/m1' }))
  h.backend.completeTextImpl = async ({ conversationId }) => {
    if (conversationId === 1) throw new HelmxError('acp_stateless_completion_unsupported', 'unsupported', 409)
    return '{"memory":"简体中文"}'
  }
  assert.ok((await act<{ applied: boolean }>(h, 'dream', { profileId })).applied)
  assert.deepEqual(h.backend.completeTextCalls.map((call) => call.conversationId), [5])
  assert.equal(await h.store.getMemory(profileId), '简体中文')
})

test('项目 Dream 固定候选归属，跨角色合并，暂停后仍可手动整理，最近变更含 L1 且不被空跑覆盖', async (t) => {
  const h = await projectHarness(t)
  const projectId = projectA
  await h.pause(true)
  await act(h, 'configure', { profileId: 'assistant', enabled: false })
  await seedCandidate(h, 'assistant', '项目发布默认需要两人复核', 1)
  await seedCandidate(h, 'coder', '此项目先审查后发布', 2)
  const conv = h.backend.conversations.get(1)!
  for (const payload of [makeSettled(conv, [{ text: '不要写入代理消息', origin: 'agent' }]),
    makeSettled({ ...conv, parentConversationId: 9 }, [{ text: '不要写入子会话', origin: 'human' }])]) {
    await h.host.runHook('turn_settled', payload as never)
  }
  h.membership.set(1, projectB)
  await seedCandidate(h, 'assistant', '第二个项目独立偏好', 1)
  const status = await h.status()
  assert.equal(status.projectId, projectId)
  assert.ok(!('profiles' in status) && !('profileId' in status))
  assert.deepEqual([status.config.enabled, status.nextRunAt, status.projects[0]!.candidateCount, (await h.status(projectB)).projects[0]!.candidateCount], [false, undefined, 2, 1])
  assert.deepEqual((await act<{ profiles: unknown[] }>(h, 'dream_status')).profiles, [])
  await act(h, 'set', { projectId, topic: 'policy', text: '原有约定' })
  h.backend.completeTextImpl = async () => JSON.stringify({ memory: '发布约定', topics: [{ op: 'upsert', topic: 'policy', content: '两人复核', description: '流程' }] })
  const result = await act<{ projectId: string; applied: boolean }>(h, 'dream', { projectId })
  assert.equal(result.projectId, projectId)
  assert.ok(result.applied && !('profileId' in result))
  const call = h.backend.completeTextCalls[0]!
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
  h.backend.completeTextImpl = async () => JSON.stringify({ memory: '发布约定', topics: [{ op: 'delete', topic: 'policy' }] })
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
  assert.equal(h.backend.completeTextCalls.length, 0)
  await h.clock.advance(3 * 3600_000 + 1)
  await waitFor(() => h.clock.activeTimers() >= 1)
  assert.deepEqual(h.backend.completeTextCalls.map((c) => c.conversationId), [3])
  assert.equal((await h.status(projectB)).projects[0]!.lastRun?.trigger, 'schedule')
  await h.pause(false)
  const entered = deferred<void>()
  const gate = deferred<void>()
  h.backend.completeTextImpl = async () => { entered.resolve(); await gate.promise; return '{"memory":"自动整理"}' }
  await seedCandidate(h, 'assistant', '积满恢复后触发', 1)
  await entered.promise
  await withFileLock(join(h.dir(projectId), 'MEMORY.md'), async () => {
    gate.resolve()
    await tick()
    assert.deepEqual((await h.status()).running, [projectId])
    assert.deepEqual((await act<{ running: string[] }>(h, 'dream_status')).running, [])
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
  const h = await projectHarness(t)
  const projectId = projectA
  await seedCandidate(h, 'assistant', '项目中的独立偏好', 1)
  await h.pause(true)
  await act(h, 'set', { projectId: projectB, text: '另一个项目' })
  await h.backend.dispatchEvent(PROJECT_DELETED_EVENT, { projectId })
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
  await seedCandidate(h, 'assistant', '独立会话的角色记忆', 4)
  assert.equal(readCandidates(h.dataDir, 'assistant').length, 1)
})

test('项目 Dream 的 16k 对比预览保留每篇长主题中间的实际变化并标明截断', async (t) => {
  const h = await projectHarness(t)
  await seedCandidate(h, 'assistant')
  const topics = ['one', 'two', 'three']
  const content = (value: string) => 'a'.repeat(3900) + value + 'b'.repeat(3900)
  for (const topic of topics) {
    await act(h, 'set', { projectId: projectA, topic, description: '规则', text: content(`old-${topic}`) })
  }
  h.backend.completeTextImpl = async () => JSON.stringify({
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
  h.backend.completeTextImpl = async () => {
    await act(h, 'set', { projectId, topic: 'edited', text: '人工编辑' })
    return '{"memory":"不可覆盖"}'
  }
  assert.equal((await act<{ conflict: boolean }>(h, 'dream', { projectId })).conflict, true)
  assert.equal((await h.status()).projects[0]!.candidateCount, 1)
  assert.equal((await h.status()).projects[0]!.lastChange, undefined)
  assert.equal((await act<{ content: string }>(h, 'get', { projectId, topic: 'edited' })).content, '人工编辑')
  h.backend.completeTextImpl = async () => JSON.stringify({
    memory: MEMORY_DEFAULT, topics: ['one', 'two', 'three'].map((topic) => ({ op: 'upsert', topic, description: '规则', content: 'a'.repeat(7999) })),
  })
  await act(h, 'dream', { projectId })
  const { lastChange } = (await h.status()).projects[0]!
  assert.ok(lastChange && lastChange.after.length <= 16_000 && lastChange.after.includes('memory/three.md'))
  await seedCandidate(h, 'assistant', '请确认项目发布约定', 1)
  const entered = deferred<void>()
  h.backend.completeTextImpl = gatedModelCall(entered)
  const pending = assert.rejects(() => act(h, 'dream', { projectId }), isHelmxErr('dream_aborted'))
  await entered.promise
  h.directory.delete(projectId)
  await h.backend.dispatchEvent(PROJECT_DELETED_EVENT, { projectId })
  await pending
  assert.ok(!existsSync(h.dir(projectId)) && !h.kv.get('builtin:memory', 'projects', projectId))
  await assert.rejects(() => h.read(), isHelmxErr('project_not_found'))
})
