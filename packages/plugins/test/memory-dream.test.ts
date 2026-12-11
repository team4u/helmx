/**
 * builtin:memory 每日 Dream（记忆整理）测试。
 *
 * 覆盖：纯函数校验/噪声剥离/时区/长延迟分段、MemoryStore CAS & 脱敏、候选采集过滤/脱敏/去重、
 * dream 执行/修复轮/CAS 冲突/多文件冲突、调度/claim/重启/TTL/取消/并发收敛、compaction 联动与真实组合层。
 */
import { test, type TestContext } from 'vitest'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HelmxError, type ConversationSummary, type PluginDocHandle, type TurnSettledPayload } from '@helmx/protocol'
import { PluginHost } from '@helmx/kernel'
import { ProfileService } from '@helmx/platform'
import { withFileLock } from '@helmx/env-io'
import { createProfileFileHost } from '@helmx/platform/testing'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { MemoryDocStore, makeConversationSummary, waitFor, type Deferred, deferred } from './helpers/plugin-test-env.js'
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
  extractCompactionSummaryText,
  looksLikeLowValueHumanInput,
  nextDailyRunAt,
  parseDreamModelOutput,
  pruneCandidatesToCap,
  selectCandidatesForDream,
  stripExcerptNoise,
  stripFencedCodeBlocks,
  validateDreamModelOutput,
  type DreamCandidate,
  type DreamClock,
  type DreamDoc,
  type DreamHostPorts,
} from '../src/memory/dream.js'
import { createMemoryPlugin } from '../src/memory.js'

const T0 = Date.parse('2026-01-15T00:00:00Z')
const ENGINE_DOC_KEY = 'builtin:memory:dream'

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

function scratchDir(t: TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `helmx-${prefix}-`))
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function isHelmxErr(code?: string, opts?: { status?: number; reason?: string }): (err: unknown) => boolean {
  return (err: unknown) =>
    err instanceof HelmxError &&
    (code === undefined || err.code === code) &&
    (opts?.status === undefined || err.status === opts.status) &&
    (opts?.reason === undefined || (err.details as { reason?: string } | undefined)?.reason === opts.reason)
}

class FakeClock {
  private current: number
  private seq = 0
  private pending: Array<{ at: number; seq: number; fn: () => void; cleared: boolean }> = []

  readonly api: DreamClock = {
    now: () => this.current,
    setTimeout: (fn, ms) => {
      const entry = { at: this.current + Math.max(0, ms), seq: this.seq++, fn, cleared: false }
      this.pending.push(entry)
      return { clear: () => { entry.cleared = true } }
    },
  }

  constructor(start: number) {
    this.current = start
  }

  async advance(ms: number): Promise<void> {
    const target = this.current + ms
    for (;;) {
      const due = this.pending.filter((e) => !e.cleared && e.at <= target).sort((a, b) => a.at - b.at || a.seq - b.seq)[0]
      if (!due) break
      this.current = due.at
      due.cleared = true
      due.fn()
      await Promise.resolve()
      await Promise.resolve()
      await tick()
    }
    this.current = target
  }

  activeTimers(): number {
    return this.pending.filter((e) => !e.cleared).length
  }
}

type CompleteTextCall = { conversationId: number; systemPrompt: string; text: string; maxTokens?: number; signal?: AbortSignal; model?: string }

interface DreamBackendFixture {
  completeTextCalls: CompleteTextCall[]
  completeTextImpl: (input: CompleteTextCall) => Promise<string>
  conversations: Map<number, ConversationSummary>
  atomicWriteImpl?: (path: string, content: string) => Promise<void>
  events: Array<{ level?: string; title: string; body: string }>
  dispatchEvent(type: string, payload: unknown): Promise<void>
}

interface DreamHarness {
  host: PluginHost
  docs: MemoryDocStore
  clock: FakeClock
  dataDir: string
  store: MemoryStore
  backend: DreamBackendFixture
}

function makeSettled(
  conversation: ConversationSummary,
  inputs: Array<{ text: string; origin: 'human' | 'agent' | 'trigger' }>,
  outcome: TurnSettledPayload['outcome'] = 'completed',
  assistantText?: string,
): TurnSettledPayload {
  return {
    conversation,
    inputs: inputs.map((input, index) => ({ id: `s${index}`, text: input.text, origin: input.origin, createdAt: 1 })),
    outcome,
    ...(assistantText !== undefined ? { assistantText } : {}),
    settledAt: 1,
  }
}

async function makeHarness(t: TestContext, options: { startMs?: number } = {}): Promise<DreamHarness> {
  const dataDir = scratchDir(t, 'memory-dream')
  const docs = new MemoryDocStore()
  const clock = new FakeClock(options.startMs ?? T0)
  const profiles = new ProfileService(dataDir)
  await profiles.ensureDefault()
  await profiles.save({ id: 'coder', name: 'coder', tags: [] })

  const listeners = new Map<string, Set<(payload: unknown) => unknown>>()
  const fixture: DreamBackendFixture = {
    completeTextCalls: [],
    completeTextImpl: async () => '{"memory":"# Memory"}',
    conversations: new Map(),
    events: [],
    async dispatchEvent(type, payload) {
      for (const listener of listeners.get(type) ?? []) await listener(payload)
    },
  }
  const backend = {
    redact: (text: string) => text.replaceAll('sk-secret-123', '[redacted]'),
    atomicWriteFile: async (path: string, content: string) => {
      if (fixture.atomicWriteImpl !== undefined) return fixture.atomicWriteImpl(path, content)
      writeFileSync(path, content, 'utf8')
    },
    completeText: async (input: CompleteTextCall) => {
      fixture.completeTextCalls.push(input)
      return fixture.completeTextImpl(input)
    },
    listConversations: (filter?: { profileId?: string; topLevelOnly?: boolean }) =>
      [...fixture.conversations.values()].filter(
        (c) => (filter?.profileId === undefined || c.profileId === filter.profileId) && (!filter?.topLevelOnly || c.parentConversationId === undefined),
      ),
    getConversation: (id: number) => {
      const found = fixture.conversations.get(id)
      if (!found) throw new HelmxError('not_found', `conversation ${id} not found`, 404, { conversationId: id })
      return found
    },
    onEvent: (type: string, listener: (payload: unknown) => unknown) => {
      let set = listeners.get(type)
      if (!set) listeners.set(type, (set = new Set()))
      set.add(listener)
      return () => { set.delete(listener) }
    },
    emitEvent: (type: string, payload: unknown) => {
      if (type === 'notification') fixture.events.push(payload as { level?: string; title: string; body: string })
    },
  }
  const host = new PluginHost({
    buildProvider: createPluginBuildProvider(),
    dataDir,
    docs,
    host: { ...createProfileFileHost(dataDir, profiles), ...backend } as never,
  })
  await host.register(createMemoryPlugin({ dream: { clock: clock.api } }), { enabled: true })
  t.onTestFinished(() => host.dispose().catch(() => {}))
  return { host, docs, clock, dataDir, store: new MemoryStore(createProfileFileHost(dataDir, profiles)), backend: fixture }
}

const act = <T = unknown>(h: DreamHarness, action: string, input: Record<string, unknown> = {}): Promise<T> =>
  h.host.invokeAction('builtin:memory', action, input) as Promise<T>

const dreamDirOf = (dataDir: string, profileId: string): string =>
  join(dataDir, 'plugins', 'builtin%3Amemory', 'dream', profileId)

function readCandidates(dataDir: string, profileId: string): Array<{ id: string; humanText: string; assistantText?: string; conversationTitle: string; conversationId: number }> {
  return (JSON.parse(readFileSync(join(dreamDirOf(dataDir, profileId), 'candidates.json'), 'utf8')) as {
    candidates: Array<{ id: string; humanText: string; assistantText?: string; conversationTitle: string; conversationId: number }>
  }).candidates
}

function seedEngineCandidates(
  dir: string,
  profileId: string,
  candidates: Array<{ id: string; conversationId: number; conversationTitle: string; humanText: string; collectedAt: number }>,
): void {
  const profileDir = dreamDirOf(dir, profileId)
  mkdirSync(profileDir, { recursive: true })
  writeFileSync(join(profileDir, 'candidates.json'), JSON.stringify({ version: 1, candidates }), 'utf8')
}

async function seedCandidate(h: DreamHarness, profileId: string, text = '以后都使用中文回复我', conversationId = 1): Promise<void> {
  const conversation = makeConversationSummary({ id: conversationId, profileId })
  h.backend.conversations.set(conversationId, conversation)
  await h.host.runHook('turn_settled', makeSettled(conversation, [{ text, origin: 'human' }]) as never)
}

function makeEngineDoc(docs: MemoryDocStore): PluginDocHandle<DreamDoc> {
  const initial: DreamDoc = { version: 1, config: { enabled: true, hour: 3, timezone: 'UTC' }, runs: {} }
  return {
    get: () => docs.get<DreamDoc>(ENGINE_DOC_KEY, initial),
    set: (value) => docs.set(ENGINE_DOC_KEY, value),
    update: (fn) => docs.set(ENGINE_DOC_KEY, fn(docs.get<DreamDoc>(ENGINE_DOC_KEY, initial))),
    flush: async () => { await docs.flush() },
  }
}

interface EngineHarness {
  engine: ReturnType<typeof createDreamEngine>
  docs: MemoryDocStore
  clock: FakeClock
  dir: string
  store: MemoryStore
  calls: CompleteTextCall[]
  events: Array<{ level: 'error' | 'warning'; title: string; detail: string }>
  setCompleteText(impl: (input: CompleteTextCall) => Promise<string>): void
  setMemoryEnabled(enabled: boolean): void
  setProfilesList(impl: () => Promise<Array<{ id: string }>>): void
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
): EngineHarness {
  const dir = options.reuse?.dir ?? scratchDir(t, 'memory-dream-engine')
  const docs = options.reuse?.docs ?? new MemoryDocStore()
  const clock = options.reuse?.clock ?? new FakeClock(options.startMs ?? T0)
  let memoryEnabled = options.memoryEnabled ?? true
  let completeTextImpl: (input: CompleteTextCall) => Promise<string> = async () => '{"memory":"# Memory"}'
  let profilesListImpl: () => Promise<Array<{ id: string }>> = async () => [{ id: 'assistant' }]
  const calls: CompleteTextCall[] = []
  const events: EngineHarness['events'] = []
  const store = options.store ?? new MemoryStore(createProfileFileHost(dir, new ProfileService(dir)))
  const engine = createDreamEngine(
    {
      dataDir: join(dir, 'plugins', 'builtin%3Amemory'),
      doc: makeEngineDoc(docs),
      redact: (text) => text.replaceAll('sk-secret-123', '[redacted]'),
      atomicWriteFile: async (path, content) => { writeFileSync(path, content, 'utf8') },
      completeText: async (input) => {
        calls.push(input)
        return completeTextImpl(input)
      },
      listConversations: () => [makeConversationSummary({ id: 1, profileId: 'assistant' })],
      getConversation: (id) => (id === 1 ? makeConversationSummary({ id: 1, profileId: 'assistant' }) : undefined),
      store,
      profiles: { list: () => profilesListImpl() },
      isMemoryEnabled: () => memoryEnabled,
      emitError: (title, detail) => { events.push({ level: 'error', title, detail: detail instanceof Error ? detail.message : String(detail) }) },
      emitWarning: (title, detail) => { events.push({ level: 'warning', title, detail: detail instanceof Error ? detail.message : String(detail) }) },
      ...options.portOverrides,
    },
    { clock: clock.api, ...(options.modelTimeoutMs !== undefined ? { modelTimeoutMs: options.modelTimeoutMs } : {}) },
  )
  t.onTestFinished(() => engine.stop().catch(() => {}))
  return {
    engine, docs, clock, dir, store, calls, events,
    setCompleteText: (impl) => { completeTextImpl = impl },
    setMemoryEnabled: (enabled) => { memoryEnabled = enabled },
    setProfilesList: (impl) => { profilesListImpl = impl },
  }
}

function gatedModelCall(entered: Deferred<void>, onSignal?: (s?: AbortSignal) => void): (input: { signal?: AbortSignal }) => Promise<string> {
  return (input) =>
    new Promise<string>((resolve, reject) => {
      onSignal?.(input.signal)
      input.signal?.throwIfAborted()
      entered.resolve()
      const timer = setTimeout(() => resolve('{"memory":"# Memory"}'), 60_000)
      timer.unref?.()
      input.signal?.addEventListener('abort', () => {
        clearTimeout(timer)
        reject(new HelmxError('aborted', 'cancelled', 409))
      }, { once: true })
    })
}

// ---------------------------------------------------------------------------
// 纯函数
// ---------------------------------------------------------------------------

test('dream 纯函数：parseDreamModelOutput 严格校验（单一裸 JSON 对象，围栏拒绝）', () => {
  assert.equal(parseDreamModelOutput('{"memory":"# Memory\\n偏好中文"}', 8000).memory, '# Memory\n偏好中文')
  const invalidCases: Array<[string, number, string, string]> = [
    ['```json\n{"memory":"x"}\n```', 8000, 'not_json', 'json 围栏'],
    ['```\n{"memory":"x"}\n```', 8000, 'not_json', '裸围栏'],
    ['Here is the result: {"memory":"x"}', 8000, 'not_json', '散文包裹'],
    ['not json at all', 8000, 'not_json', '非 JSON'],
    ['[]', 8000, 'shape', '数组'],
    ['{"memory":"a","extra":1}', 8000, 'shape', '多余字段'],
    ['{"memo":"a"}', 8000, 'shape', '缺 memory 字段'],
    ['{"memory":123}', 8000, 'shape', '非字符串'],
    ['{"memory":"   "}', 8000, 'blank', '空白'],
    [`{"memory":"${'x'.repeat(MAX_MEMORY_CHARS + 1)}"}`, MAX_MEMORY_CHARS + 10, 'over_cap', '超硬上限'],
    [`{"memory":"${'x'.repeat(3_500)}"}`, 3_000, 'over_budget', '超预算'],
  ]
  for (const [raw, budget, reason, label] of invalidCases) {
    assert.throws(() => parseDreamModelOutput(raw, budget), isHelmxErr('dream_output_invalid', { reason }), `${label} 应被拒绝`)
  }
  assert.equal(DREAM_TARGET_CHARS, 1_500)
  assert.equal(dreamBudgetChars(0), DREAM_TARGET_CHARS * 2)
  assert.equal(dreamBudgetChars(2_500), DREAM_TARGET_CHARS * 2)
  assert.equal(dreamBudgetChars(3_500), 3_500)
  assert.equal(dreamBudgetChars(MAX_MEMORY_CHARS + 2_000), MAX_MEMORY_CHARS)
})

test('dream 纯函数：selectCandidatesForDream 与 pruneCandidatesToCap 优先保留 compaction 且新近优先、按时间送出', () => {
  const make = (id: string, collectedAt: number, humanText: string, kind?: 'turn' | 'compaction'): DreamCandidate => ({
    id, ...(kind ? { kind } : {}), conversationId: 1, conversationTitle: 't', humanText, collectedAt,
  })
  const [a, b, c, d] = [make('a', 1, 'x'.repeat(1_000)), make('b', 2, 'y'.repeat(2_500)), make('c', 3, 'w'.repeat(3_000)), make('d', 4, 'v'.repeat(4_000))]
  assert.equal(candidatePayloadChars(a), 1_001)
  const chosen = selectCandidatesForDream([a, b, c, d], 5_500)
  assert.deepEqual(chosen.map((x) => x.id), ['a', 'd'])
  assert.ok(chosen.reduce((sum, x) => sum + candidatePayloadChars(x), 0) <= 5_500)
  assert.ok(chosen[0]!.collectedAt <= chosen[1]!.collectedAt)
  assert.deepEqual(selectCandidatesForDream([a, b, c, d], 100_000).map((x) => x.id), ['a', 'b', 'c', 'd'])
  assert.deepEqual(
    selectCandidatesForDream([make('n1', 7, 'one'), make('n2', 7, 'two'), make('n3', 7, 'three')], 100_000).map((x) => x.id),
    ['n1', 'n2', 'n3'],
  )
  assert.deepEqual(selectCandidatesForDream([a, make('huge', 9, 'h'.repeat(30_000))], 5_000).map((x) => x.id), ['huge'])
  assert.deepEqual(selectCandidatesForDream([], 20_000), [])

  // 预算紧张时 compaction 摘要优先于更新的普通 turn，且输出仍保持时间正序。
  const compOld = make('comp-old', 1, 'c'.repeat(3_000), 'compaction')
  const turnMid = make('turn-mid', 2, 'm'.repeat(2_000), 'turn')
  const turnNew = make('turn-new', 3, 'n'.repeat(3_000), 'turn')
  assert.deepEqual(selectCandidatesForDream([compOld, turnMid, turnNew], 5_500).map((x) => x.id), ['comp-old', 'turn-mid'])

  // 满池裁剪优先淘汰最旧的普通 turn，保护 compaction 摘要。
  assert.deepEqual(
    pruneCandidatesToCap([make('t1', 1, 'a', 'turn'), make('c1', 2, 'b', 'compaction'), make('t2', 3, 'c', 'turn'), make('t3', 4, 'd', 'turn')], 3).map((x) => x.id),
    ['c1', 't2', 't3'],
  )
  assert.deepEqual(
    pruneCandidatesToCap([make('c1', 1, 'a', 'compaction'), make('c2', 2, 'b', 'compaction'), make('c3', 3, 'c', 'compaction')], 2).map((x) => x.id),
    ['c2', 'c3'],
  )
})

test('dream 纯函数：stripExcerptNoise 剥离围栏代码块与命令/日志行，但保留 Markdown 标题/列表/加粗/引用', () => {
  assert.equal(stripExcerptNoise('请记住偏好深色主题\n```ts\nconst a = 1\n```\n以上代码不用记'), '请记住偏好深色主题\n\n以上代码不用记')
  assert.equal(stripExcerptNoise('先说结论\n```json\n{"a":1}\n'), '先说结论')
  const noisy = ['结论：以后用中文回复', '$ pnpm test', '2026-01-15T03:00:00.123Z server started', 'ERROR something failed', 'at foo (bar.js:1:1)', '偏好简洁回答'].join('\n')
  assert.equal(stripExcerptNoise(noisy), '结论：以后用中文回复\n偏好简洁回答')
  assert.equal(stripExcerptNoise('```\nls -la\n```'), '')
  assert.equal(stripFencedCodeBlocks('a\n```x\ny\n```\nb'), 'a\n\nb')
  const markdownNotes = ['## 核心约束', '**重点**：Hub 端口固定 3202', '* 禁止在主仓直接改代码', '> 优先跑 pnpm check:changed', '// raw comment'].join('\n')
  assert.equal(
    stripExcerptNoise(markdownNotes),
    ['## 核心约束', '**重点**：Hub 端口固定 3202', '* 禁止在主仓直接改代码', '> 优先跑 pnpm check:changed'].join('\n'),
  )
})

test('dream 纯函数：低价值输入过滤（保留中文短纠偏与 Markdown 要点，过滤寒暄确认/纯命令/代码块）', () => {
  for (const [text, expected, label] of [
    ['ok', true, '极短英文输入过滤'],
    ['好的', true, '极短中文确认过滤'],
    ['好的，搞定了', true, '纯确认短句过滤'],
    ['收到，谢谢！', true, '纯寒暄短句过滤'],
    ['sounds good!', true, '英文纯确认过滤'],
    ['/clear', true, '斜杠命令过滤'],
    ['git status', true, '纯 shell 命令过滤'],
    [['const a = 1', 'let b = 2', 'export default a', '}'].join('\n'), true, '代码块过滤'],
    [['at foo (bar.js:1:1)', 'at baz (bar.js:2:3)', 'at qux (bar.js:3:5)'].join('\n'), true, '堆栈过滤'],
    ['别用表情', false, '4字中文硬纠偏保留'],
    ['用中文答', false, '4字中文偏好保留'],
    ['不要推远端', false, '5字中文禁令保留'],
    ['谢谢，以后都用中文', false, '带偏好的礼貌输入保留'],
    [['## 要求', '**重点**：用中文', '* 别用表情'].join('\n'), false, 'Markdown 列表要点保留'],
    ['以后回复都用中文，简洁一点', false, '用户偏好保留'],
    ['git 提交信息要用中文写', false, '命令开头含散文保留'],
    ['Please always use conventional commits.', false, '英文偏好保留'],
  ] as const) {
    assert.equal(looksLikeLowValueHumanInput(text), expected, label)
  }
})

test('dream 纯函数：nextDailyRunAt 每日时区计算', () => {
  assert.equal(nextDailyRunAt(3, 'UTC', T0), Date.parse('2026-01-15T03:00:00Z'))
  assert.equal(nextDailyRunAt(3, 'UTC', Date.parse('2026-01-15T03:00:00Z')), Date.parse('2026-01-16T03:00:00Z'))
  assert.equal(nextDailyRunAt(3, 'Asia/Shanghai', T0), Date.parse('2026-01-15T19:00:00Z'))
  assert.throws(() => nextDailyRunAt(3, 'Mars/Olympus', T0), isHelmxErr('validation_error'))
})

test('durable-scheduler 纯函数：MAX_TIMEOUT_MS 长延迟分段与 advanceCronAfterFire 单次补跑跃迁', async () => {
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
  const pendingBack: Array<{ at: number; fn: () => void; cleared: boolean }> = []
  const backwardClock = {
    now: () => backwardNow,
    setTimeout: (fn: () => void, ms: number) => {
      const entry = { at: backwardNow + ms, fn, cleared: false }
      pendingBack.push(entry)
      return { clear: () => { entry.cleared = true } }
    },
  }
  const targetAt = T0 + 10_000
  const backHandle = armChunkedTimer(backwardClock, targetAt, () => { backwardFired += 1 })
  assert.equal(pendingBack.length, 1)
  backwardNow = T0 - 50_000
  pendingBack[0]!.fn()
  assert.equal(backwardFired, 0)
  assert.equal(pendingBack.length, 2)
  assert.equal(pendingBack[1]!.at, targetAt)
  backwardNow = targetAt
  pendingBack[1]!.fn()
  assert.equal(backwardFired, 1)
  backHandle.clear()
})

// ---------------------------------------------------------------------------
// MemoryStore CAS
// ---------------------------------------------------------------------------

test('MemoryStore 梦境 CAS：成功、冲突、文件消失、4k 锁内拒绝', async (t) => {
  const dir = scratchDir(t, 'memory-cas')
  const fileHost = createProfileFileHost(dir)
  const store = new MemoryStore(fileHost)
  await store.ensureMemory('assistant')

  const { hash } = await store.readMemoryWithHash('assistant')
  assert.deepEqual(await store.commitDreamMemory('assistant', hash, '# New'), { applied: true, writtenChars: 5 })
  assert.equal(await store.getMemory('assistant'), '# New')
  assert.deepEqual(await store.commitDreamMemory('assistant', hash, '# Stale'), { applied: false })
  assert.equal(await store.getMemory('assistant'), '# New')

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
  await assert.rejects(
    () => redactStore.commitDreamMemory('assistant', hash4, `${'a'.repeat(MAX_MEMORY_CHARS - 20)}!boom!`),
    isHelmxErr('memory_limit_exceeded'),
  )
  assert.equal(await redactStore.getMemory('assistant'), MEMORY_DEFAULT)
  assert.deepEqual(
    await redactStore.commitDreamMemory('assistant', hash4, '# Dream\ntoken=sk-dream-secret'),
    { applied: true, writtenChars: '# Dream\ntoken=[REDACTED]'.length },
  )
  assert.equal(await redactStore.getMemory('assistant'), '# Dream\ntoken=[REDACTED]')
})

// ---------------------------------------------------------------------------
// 引擎：候选采集与执行
// ---------------------------------------------------------------------------

test('dream 采集：turn_settled 过滤与脱敏/有界', async (t) => {
  const h = await makeHarness(t)
  const conversation = makeConversationSummary({ id: 1, profileId: 'assistant', title: '聊天 sk-secret-123' })
  h.backend.conversations.set(1, conversation)

  for (const payload of [
    makeSettled(conversation, [{ text: '以后都用中文回复我', origin: 'agent' }]),
    makeSettled(conversation, [{ text: '以后都用中文回复我', origin: 'human' }], 'failed'),
    makeSettled({ ...conversation, id: 2, parentConversationId: 1 }, [{ text: '以后都用中文回复我', origin: 'human' }]),
    makeSettled({ ...conversation, id: 3, ownedBy: 'helmx' }, [{ text: '以后都用中文回复我', origin: 'human' }]),
    makeSettled(conversation, [{ text: 'ok', origin: 'human' }]),
    makeSettled(conversation, [{ text: 'pnpm install', origin: 'human' }]),
  ]) {
    await h.host.runHook('turn_settled', payload as never)
  }
  assert.equal(existsSync(dreamDirOf(h.dataDir, 'assistant')), false)

  const long = '请记住我的 API 密钥是 sk-secret-123，'.repeat(120)
  await h.host.runHook('turn_settled', makeSettled(conversation, [{ text: long, origin: 'human' }]) as never)
  const [candidate] = readCandidates(h.dataDir, 'assistant')
  assert.equal(readCandidates(h.dataDir, 'assistant').length, 1)
  assert.ok(!candidate!.humanText.includes('sk-secret-123') && candidate!.humanText.includes('[redacted]'))
  assert.ok(candidate!.humanText.length <= MAX_CANDIDATE_HUMAN_CHARS + 20)
  assert.ok(candidate!.conversationTitle.includes('[redacted]') && !candidate!.conversationTitle.includes('sk-secret-123'))

  // 去重
  await h.host.runHook('turn_settled', makeSettled(conversation, [{ text: long, origin: 'human' }]) as never)
  assert.equal(readCandidates(h.dataDir, 'assistant').length, 1)

  // 脱敏先于截断（跨截断点秘密不残留剖开片段）
  await h.host.runHook('turn_settled', makeSettled(conversation, [{ text: `${'偏好铺垫。'.repeat(299)}密钥 sk-secret-123`, origin: 'human' }]) as never)
  const straddling = readCandidates(h.dataDir, 'assistant').at(-1)!
  assert.ok(!straddling.humanText.includes('{{SE') && !straddling.humanText.includes('sk-secret-123'))

  // 人类输入围栏代码剥离
  await h.host.runHook('turn_settled', makeSettled(conversation, [{ text: '以后回复都用中文。\n```bash\nrm -rf /tmp/x\n```\n另外偏好深色主题。', origin: 'human' }]) as never)
  const withCode = readCandidates(h.dataDir, 'assistant').at(-1)!
  assert.ok(!withCode.humanText.includes('```') && !withCode.humanText.includes('rm -rf'))
  assert.ok(withCode.humanText.includes('以后回复都用中文') && withCode.humanText.includes('深色主题'))

  // 关闭记忆的 Profile 不采集
  await act(h, 'configure', { profileId: 'coder', enabled: false })
  const coderConv = makeConversationSummary({ id: 9, profileId: 'coder' })
  h.backend.conversations.set(9, coderConv)
  await h.host.runHook('turn_settled', makeSettled(coderConv, [{ text: '以后都用中文回复我哦', origin: 'human' }]) as never)
  assert.equal(existsSync(dreamDirOf(h.dataDir, 'coder')), false)
})

test('dream 执行：0 候选零模型调用；无模型会话合法跳过', async (t) => {
  const h = await makeHarness(t)
  await h.store.ensureMemory('assistant')
  const none = await act<{ ran: boolean; reason?: string }>(h, 'dream', { profileId: 'assistant' })
  assert.deepEqual({ ran: none.ran, reason: none.reason }, { ran: false, reason: 'no_candidates' })
  assert.equal(h.backend.completeTextCalls.length, 0)

  await seedCandidate(h, 'assistant', '偏好深色主题', 77)
  h.backend.conversations.delete(77)
  const noConv = await act<{ ran: boolean; reason?: string }>(h, 'dream', { profileId: 'assistant' })
  assert.deepEqual({ ran: noConv.ran, reason: noConv.reason }, { ran: false, reason: 'no_conversation_for_model' })
  assert.equal(h.backend.completeTextCalls.length, 0)
})

test('dream 执行：模型成功经 CAS 应用并消费候选', async (t) => {
  const h = await makeHarness(t)
  await h.store.updateMemory('assistant', '# Memory\n旧偏好。', 'replace')
  await seedCandidate(h, 'assistant', '以后都用中文回复', 5)

  h.backend.completeTextImpl = async (input) => {
    assert.equal(input.conversationId, 5)
    assert.ok(input.systemPrompt.includes('never invent'))
    assert.ok(input.text.includes('以后都用中文回复') && input.text.includes('旧偏好'))
    return '{"memory":"# Memory\\n- 以后都用中文回复\\n- 旧偏好"}'
  }
  const result = await act<{ ran: boolean; applied: boolean; consumed?: number }>(h, 'dream', { profileId: 'assistant' })
  assert.deepEqual({ ran: result.ran, applied: result.applied, consumed: result.consumed }, { ran: true, applied: true, consumed: 1 })
  assert.equal(h.backend.completeTextCalls[0]!.maxTokens, DREAM_MAX_TOKENS)
  assert.equal(await h.store.getMemory('assistant'), '# Memory\n- 以后都用中文回复\n- 旧偏好')
  assert.equal(readCandidates(h.dataDir, 'assistant').length, 0)

  await seedCandidate(h, 'coder', '偏好短变量名', 6)
  await act(h, 'configure', { profileId: 'coder', enabled: false })
  const status = await act<{
    profiles: Array<{ profileId: string; enabled: boolean; candidateCount: number; memoryChars: number | null; lastRun?: { applied?: boolean } }>
  }>(h, 'dream_status')
  const row = status.profiles.find((p) => p.profileId === 'assistant')!
  assert.equal(row.enabled, true)
  assert.equal(row.candidateCount, 0)
  assert.equal(row.memoryChars, (await h.store.getMemory('assistant')).length)
  assert.equal(row.lastRun?.applied, true)
  const coderRow = status.profiles.find((p) => p.profileId === 'coder')!
  assert.equal(coderRow.enabled, false)
  assert.equal(coderRow.candidateCount, 1)
})

test('dream 执行：坏 JSON / 超预算零写回且保留候选', async (t) => {
  const h = await makeHarness(t)
  await h.store.updateMemory('assistant', '# Memory\n旧偏好。', 'replace')
  await seedCandidate(h, 'assistant', '偏好深色主题', 5)

  for (const [reply, reason] of [
    ['这不是 JSON', 'not_json'],
    [`{"memory":"${'x'.repeat(3_500)}"}`, 'over_budget'],
  ] as const) {
    h.backend.completeTextImpl = async () => reply
    await assert.rejects(() => act(h, 'dream', { profileId: 'assistant' }), isHelmxErr('dream_output_invalid', { reason }))
    assert.equal(await h.store.getMemory('assistant'), '# Memory\n旧偏好。')
    assert.equal(readCandidates(h.dataDir, 'assistant').length, 1)
  }
})

test('dream 执行：模型调用期间记忆被改 -> CAS 冲突放弃写回', async (t) => {
  const h = await makeHarness(t)
  await h.store.updateMemory('assistant', '# Memory\n旧偏好。', 'replace')
  await seedCandidate(h, 'assistant', '偏好深色主题', 5)

  const gate = deferred()
  h.backend.completeTextImpl = async () => {
    await gate.promise
    return '{"memory":"# Memory\\n- 整理后的记忆"}'
  }
  const pending = act<{ ran: boolean; applied?: boolean; conflict?: boolean }>(h, 'dream', { profileId: 'assistant' })
  await tick()
  await h.store.updateMemory('assistant', '# Memory\n人类手改的新内容', 'replace')
  gate.resolve()
  const result = await pending
  assert.deepEqual({ ran: result.ran, applied: result.applied, conflict: result.conflict }, { ran: true, applied: false, conflict: true })
  assert.equal(await h.store.getMemory('assistant'), '# Memory\n人类手改的新内容')
  assert.equal(readCandidates(h.dataDir, 'assistant').length, 1)
})

test('dream 执行：关闭记忆的 Profile 403；动作目标解析纪律', async (t) => {
  const h = await makeHarness(t)
  await act(h, 'configure', { profileId: 'coder', enabled: false })
  for (const [input, code, status] of [
    [{ profileId: 'coder' }, 'memory_disabled_for_profile', 403],
    [{}, 'validation_error', 400],
    [{ profileId: 'missing' }, 'profile_not_found', 404],
  ] as const) {
    await assert.rejects(() => act(h, 'dream', input as Record<string, unknown>), isHelmxErr(code, { status }))
  }
})

// ---------------------------------------------------------------------------
// 调度与生命周期
// ---------------------------------------------------------------------------

test('dream 调度：首启排下一低峰点、claim 先行、每日推进（可控时钟）', async (t) => {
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
  const duringOrAfter = h.docs.peek<{ nextRunAt?: number }>(ENGINE_DOC_KEY)!
  assert.ok(duringOrAfter.nextRunAt! > Date.parse('2026-01-15T03:00:00Z'))

  await h.clock.advance(duringOrAfter.nextRunAt! - (T0 + 10) + 10)
  await tick()
  assert.equal(h.backend.completeTextCalls.length, 1)
})

test('dream 调度：暂停后零调用；configure 校验', async (t) => {
  const h = await makeHarness(t, { startMs: T0 })
  await h.store.updateMemory('assistant', '# Memory', 'replace')
  await seedCandidate(h, 'assistant', '偏好深色主题', 5)

  const paused = await act<{ enabled: boolean; nextRunAt?: number }>(h, 'dream_configure', { enabled: false })
  assert.deepEqual({ enabled: paused.enabled, nextRunAt: paused.nextRunAt }, { enabled: false, nextRunAt: undefined })
  await h.clock.advance(3 * 24 * 3600 * 1_000)
  assert.equal(h.backend.completeTextCalls.length, 0)

  const resumed = await act<{ enabled: boolean; hour: number; nextRunAt: number }>(h, 'dream_configure', { enabled: true, hour: 4, timezone: 'UTC' })
  assert.equal(resumed.hour, 4)
  assert.equal(resumed.nextRunAt, Date.parse('2026-01-18T04:00:00Z'))

  for (const input of [{ hour: 24 }, { hour: 1.5 }, { timezone: 'Mars/Olympus' }, {}]) {
    await assert.rejects(() => act(h, 'dream_configure', input), isHelmxErr('validation_error'))
  }
})

test('dream 生命周期：在途 dream 经 liveTasks 拦截停用；stop abort 并等待收敛', async (t) => {
  const eh = makeEngineHarness(t)
  await eh.store.updateMemory('assistant', '# Memory', 'replace')
  seedEngineCandidates(eh.dir, 'assistant', [{ id: 'c1', conversationId: 1, conversationTitle: 't', humanText: '偏好深色主题', collectedAt: Date.now() }])

  let observedSignal: AbortSignal | undefined
  const entered = deferred()
  eh.setCompleteText(gatedModelCall(entered, (s) => { observedSignal = s }))
  const pending = eh.engine.dreamFor('assistant')
  await entered.promise
  assert.deepEqual(eh.engine.liveTasks(), ['memory-dream:assistant'])
  await eh.engine.stop()
  assert.ok(observedSignal?.aborted)
  await assert.rejects(() => pending, isHelmxErr())
  assert.deepEqual(eh.engine.liveTasks(), [])

  // 早停（读文件阶段）也必须有界拒绝
  const early = makeEngineHarness(t, { reuse: { dir: eh.dir, docs: eh.docs, clock: eh.clock } })
  early.setCompleteText(gatedModelCall(deferred()))
  const earlyPending = early.engine.dreamFor('assistant')
  await tick()
  await early.engine.stop()
  await assert.rejects(() => earlyPending, () => true)
  assert.deepEqual(early.engine.liveTasks(), [])

  // PluginHost 层：在途 dream 期间 disable 被 409 拦截
  const h = await makeHarness(t)
  await h.store.updateMemory('assistant', '# Memory', 'replace')
  await seedCandidate(h, 'assistant', '偏好深色主题', 5)
  const gate = deferred()
  h.backend.completeTextImpl = async () => { await gate.promise; return '{"memory":"# Memory\\n- 偏好深色主题"}' }
  const pendingAction = act(h, 'dream', { profileId: 'assistant' })
  await tick()
  await assert.rejects(() => h.host.disable('builtin:memory'), isHelmxErr('plugin_has_live_tasks'))
  gate.resolve()
  await pendingAction
  await h.host.disable('builtin:memory')
  await assert.rejects(() => act(h, 'dream_status'), () => true)
})

// ---------------------------------------------------------------------------
// 复核与诊断切片
// ---------------------------------------------------------------------------

test('dream 复核：模型在途关闭记忆 -> 不写回、候选保留、memory_disabled', async (t) => {
  const h = await makeHarness(t)
  await h.store.updateMemory('assistant', '# Memory\n旧偏好。', 'replace')
  await seedCandidate(h, 'assistant', '偏好深色主题', 5)
  const gate = deferred()
  h.backend.completeTextImpl = async () => {
    await act(h, 'configure', { profileId: 'assistant', enabled: false })
    gate.resolve()
    return '{"memory":"# Memory\\n- 偏好深色主题"}'
  }
  const result = await act<{ ran: boolean; applied?: boolean; reason?: string }>(h, 'dream', { profileId: 'assistant' })
  await gate.promise
  assert.equal(result.ran, true)
  assert.equal(result.reason, 'memory_disabled')
  assert.notEqual(result.applied, true)
  assert.equal(await h.store.getMemory('assistant'), '# Memory\n旧偏好。')
  assert.equal(readCandidates(h.dataDir, 'assistant').length, 1)
  const doc = h.docs.peek<{ runs: Record<string, { reason?: string; applied?: boolean }> }>(ENGINE_DOC_KEY)
  assert.equal(doc!.runs.assistant!.reason, 'memory_disabled')
  assert.notEqual(doc!.runs.assistant!.applied, true)
})

test('dream 复核：等锁期间关闭记忆 -> 锁内 guard 拒绝写回', async (t) => {
  const h = await makeHarness(t)
  await h.store.updateMemory('assistant', '# Memory\n旧偏好。', 'replace')
  await seedCandidate(h, 'assistant', '偏好深色主题', 5)
  const lockHeld = deferred()
  const releaseLock = deferred()
  void withFileLock(join(h.dataDir, 'profiles', 'assistant', 'MEMORY.md'), async () => {
    lockHeld.resolve()
    await releaseLock.promise
  })
  await lockHeld.promise
  h.backend.completeTextImpl = async () => '{"memory":"# Memory\\n- 偏好深色主题"}'
  const pending = act<{ ran: boolean; applied?: boolean; reason?: string }>(h, 'dream', { profileId: 'assistant' })
  await waitFor(() => h.backend.completeTextCalls.length === 1, { timeoutMs: 10_000 })
  await tick()
  await act(h, 'configure', { profileId: 'assistant', enabled: false })
  releaseLock.resolve()
  const result = await pending
  assert.equal(result.reason, 'memory_disabled')
  assert.notEqual(result.applied, true)
  assert.equal(await h.store.getMemory('assistant'), '# Memory\n旧偏好。')
  assert.equal(readCandidates(h.dataDir, 'assistant').length, 1)
})

test('dream 复核：等候选串行临界区期间关闭记忆 -> 临界区内复核不落候选', async (t) => {
  const h = await makeHarness(t)
  const first = makeConversationSummary({ id: 1, profileId: 'assistant' })
  const second = makeConversationSummary({ id: 2, profileId: 'assistant' })
  h.backend.conversations.set(1, first)
  h.backend.conversations.set(2, second)
  const enteredWrite = deferred()
  const releaseWrite = deferred()
  let heldFirst = false
  h.backend.atomicWriteImpl = async (path, content) => {
    if (!heldFirst) {
      heldFirst = true
      enteredWrite.resolve()
      await releaseWrite.promise
    }
    writeFileSync(path, content, 'utf8')
  }
  const settlingFirst = h.host.runHook('turn_settled', makeSettled(first, [{ text: '第一条：以后都用中文回复', origin: 'human' }]) as never)
  await enteredWrite.promise
  const settlingSecond = h.host.runHook('turn_settled', makeSettled(second, [{ text: '第二条：偏好深色主题', origin: 'human' }]) as never)
  await tick()
  await act(h, 'configure', { profileId: 'assistant', enabled: false })
  releaseWrite.resolve()
  await Promise.all([settlingFirst, settlingSecond])
  const candidates = readCandidates(h.dataDir, 'assistant')
  assert.equal(candidates.length, 1)
  assert.ok(candidates[0]!.humanText.includes('第一条') && !candidates.some((c) => c.humanText.includes('第二条')))
})

test('dream 诊断：失败错误/通知全链过 redact，通知接线可见；坏输出 parse 错误不回显原始内容', async (t) => {
  const h = await makeHarness(t)
  await h.store.updateMemory('assistant', '# Memory\n旧偏好。', 'replace')
  await seedCandidate(h, 'assistant', '偏好深色主题', 5)

  h.backend.completeTextImpl = async () => { throw new HelmxError('model_provider_failed', 'upstream leaked sk-secret-123 in request', 502) }
  await assert.rejects(() => act(h, 'dream', { profileId: 'assistant' }), isHelmxErr('model_provider_failed'))
  const recorded = h.docs.peek<{ runs: Record<string, { error?: string }> }>(ENGINE_DOC_KEY)!.runs.assistant!.error ?? ''
  assert.ok(recorded.includes('[redacted]') && !recorded.includes('sk-secret-123'))
  assert.ok(h.backend.events.some((e) => e.title.includes('memory dream') && e.body.includes('[redacted]') && !e.body.includes('sk-secret-123')))

  h.backend.completeTextImpl = async () => 'leaked raw sk-secret-123 marker — definitely not JSON'
  await assert.rejects(() => act(h, 'dream', { profileId: 'assistant' }), isHelmxErr('dream_output_invalid', { reason: 'not_json' }))
  const parseRecorded = h.docs.peek<{ runs: Record<string, { error?: string }> }>(ENGINE_DOC_KEY)!.runs.assistant!.error ?? ''
  assert.ok(!parseRecorded.includes('leaked raw') && !parseRecorded.includes('sk-secret-123') && parseRecorded.includes('not_json'))
  assert.equal(await h.store.getMemory('assistant'), '# Memory\n旧偏好。')
  assert.equal(readCandidates(h.dataDir, 'assistant').length, 1)
})

test('dream 腐败文件：读取不清空、显式报错；focused status 只读目标', async (t) => {
  const h = await makeHarness(t)
  await h.store.updateMemory('assistant', '# Memory', 'replace')
  const corrupt = '{ not json !!!'
  mkdirSync(dreamDirOf(h.dataDir, 'assistant'), { recursive: true })
  writeFileSync(join(dreamDirOf(h.dataDir, 'assistant'), 'candidates.json'), corrupt, 'utf8')

  await assert.rejects(() => act(h, 'dream', { profileId: 'assistant' }), isHelmxErr('dream_candidates_corrupt'))
  assert.equal(readFileSync(join(dreamDirOf(h.dataDir, 'assistant'), 'candidates.json'), 'utf8'), corrupt)

  seedEngineCandidates(h.dataDir, 'coder', [{ id: 'c1', conversationId: 9, conversationTitle: 't', humanText: '偏好深色主题', collectedAt: Date.now() }])
  const focused = await act<{ profileId: string; profiles: Array<{ profileId: string; enabled: boolean; candidateCount: number }> }>(h, 'dream_status', { profileId: 'coder' })
  assert.deepEqual({ profileId: focused.profileId, len: focused.profiles.length, enabled: focused.profiles[0]!.enabled, count: focused.profiles[0]!.candidateCount }, {
    profileId: 'coder', len: 1, enabled: true, count: 1,
  })
  await act(h, 'configure', { profileId: 'coder', enabled: false })
  const focusedDisabled = await act<{ profiles: Array<{ enabled: boolean }> }>(h, 'dream_status', { profileId: 'coder' })
  assert.equal(focusedDisabled.profiles[0]!.enabled, false)

  await assert.rejects(() => act(h, 'dream_status', { profileId: 'assistant' }), isHelmxErr('dream_candidates_corrupt'))
  await assert.rejects(() => act(h, 'dream_status'), isHelmxErr('dream_candidates_corrupt'))
})

// ---------------------------------------------------------------------------
// 引擎级调度与取消
// ---------------------------------------------------------------------------

test('dream 调度（引擎级）：过期补跑一次、claim 先行、重启不重跑', async (t) => {
  const h = makeEngineHarness(t, { startMs: T0 })
  await h.store.updateMemory('assistant', '# Memory', 'replace')
  seedEngineCandidates(h.dir, 'assistant', [{ id: 'c1', conversationId: 1, conversationTitle: 't', humanText: '偏好深色主题', collectedAt: T0 }])
  h.docs.set(ENGINE_DOC_KEY, { version: 1, config: { enabled: true, hour: 3, timezone: 'UTC' }, runs: {}, nextRunAt: T0 - 60_000 })
  const entered = deferred()
  h.setCompleteText(gatedModelCall(entered))
  await h.engine.start()
  const catchUp = h.docs.peek<{ nextRunAt?: number }>(ENGINE_DOC_KEY)
  assert.ok(catchUp?.nextRunAt !== undefined && catchUp.nextRunAt <= T0 + 10)
  await h.clock.advance(5)
  await entered.promise
  assert.equal(h.docs.peek<{ nextRunAt?: number }>(ENGINE_DOC_KEY)!.nextRunAt, Date.parse('2026-01-15T03:00:00Z'))
  assert.equal(h.calls[0]!.maxTokens, DREAM_MAX_TOKENS)

  await h.engine.stop()
  const restarted = makeEngineHarness(t, { reuse: { dir: h.dir, docs: h.docs, clock: h.clock } })
  await restarted.engine.start()
  assert.equal(h.docs.peek<{ nextRunAt?: number }>(ENGINE_DOC_KEY)!.nextRunAt, Date.parse('2026-01-15T03:00:00Z'))
  await restarted.clock.advance(60_000)
  assert.equal(restarted.calls.length, 0)
})

test('dream 调度（引擎级）：stop 追踪已触发 sweep，返回后零 doc 写零 timer', async (t) => {
  const h = makeEngineHarness(t, { startMs: T0 })
  await h.store.updateMemory('assistant', '# Memory', 'replace')
  seedEngineCandidates(h.dir, 'assistant', [{ id: 'c1', conversationId: 1, conversationTitle: 't', humanText: '偏好深色主题', collectedAt: T0 }])
  h.docs.set(ENGINE_DOC_KEY, { version: 1, config: { enabled: true, hour: 3, timezone: 'UTC' }, runs: {}, nextRunAt: T0 + 10 })
  const entered = deferred()
  h.setCompleteText(gatedModelCall(entered))
  await h.engine.start()
  await h.clock.advance(20)
  await entered.promise
  assert.ok(h.engine.liveTasks().includes('memory-dream:assistant') && h.engine.liveTasks().includes('memory-dream:sweep'))
  await h.engine.stop()
  const writesAfterStop = h.docs.writes.filter((k) => k === ENGINE_DOC_KEY).length
  assert.equal(h.clock.activeTimers(), 0)
  await h.clock.advance(3 * 24 * 3600 * 1_000)
  await tick()
  assert.equal(h.clock.activeTimers(), 0)
  assert.equal(h.docs.writes.filter((k) => k === ENGINE_DOC_KEY).length, writesAfterStop)
  assert.deepEqual(h.engine.liveTasks(), [])
})

test('dream 调度（引擎级）：TTL 过期候选在每日 sweep 实际清除；关闭记忆零模型调用', async (t) => {
  const h = makeEngineHarness(t, { startMs: T0, memoryEnabled: false })
  seedEngineCandidates(h.dir, 'assistant', [
    { id: 'stale', conversationId: 1, conversationTitle: 't', humanText: '过期候选', collectedAt: T0 - 15 * 24 * 3600 * 1_000 },
    { id: 'fresh', conversationId: 2, conversationTitle: 't', humanText: '新鲜候选', collectedAt: T0 },
  ])
  h.docs.set(ENGINE_DOC_KEY, { version: 1, config: { enabled: true, hour: 3, timezone: 'UTC' }, runs: {}, nextRunAt: T0 + 10 })
  await h.engine.start()
  await h.clock.advance(20)
  await h.engine.settle()
  assert.deepEqual(readCandidates(h.dir, 'assistant').map((c) => c.id), ['fresh'])
  assert.equal(h.calls.length, 0)
})

test('dream 发送预算（引擎级）：~20k 整条新近优先、按时间送出、仅消费已发送候选', async (t) => {
  const h = makeEngineHarness(t, { startMs: T0 })
  await h.store.updateMemory('assistant', '# Memory', 'replace')
  const seeded = Array.from({ length: 30 }, (_, i) => ({
    id: `c${i}`, conversationId: 1, conversationTitle: 't', humanText: `候选 ${i}：${'x'.repeat(1_490)}`, collectedAt: T0 + i * 1_000,
  }))
  seedEngineCandidates(h.dir, 'assistant', seeded)
  h.setCompleteText(async () => '{"memory":"# Memory\\n- 整理完成"}')
  const result = (await h.engine.dreamFor('assistant')) as { ran: boolean; applied: boolean; candidateCount: number; sentCount?: number; consumed?: number }
  assert.equal(result.ran, true)
  assert.equal(result.applied, true)
  assert.equal(result.candidateCount, 30)
  assert.ok(result.sentCount !== undefined && result.sentCount < 30)
  assert.equal(result.consumed, result.sentCount)

  const sentMarkers = [...h.calls[0]!.text.matchAll(/候选 (\d+)[：:]/g)].map((m) => Number(m[1]))
  assert.deepEqual(sentMarkers, Array.from({ length: result.sentCount! }, (_, k) => 30 - result.sentCount! + k))
  const sentPayload = seeded.filter((c) => sentMarkers.includes(Number(c.id.slice(1)))).reduce((s, c) => s + c.humanText.length + c.conversationTitle.length, 0)
  assert.ok(sentPayload <= DREAM_CANDIDATE_SEND_BUDGET_CHARS)
  const left = readCandidates(h.dir, 'assistant').map((c) => c.id)
  assert.deepEqual(left, Array.from({ length: 30 - result.sentCount! }, (_, k) => `c${k}`))
})

test('dream 取消（引擎级）：port 无视 signal 时 stop/deadline 有界返回、迟到结果永不写回', async (t) => {
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  t.onTestFinished(() => { process.off('unhandledRejection', onUnhandled) })

  const h = makeEngineHarness(t, { startMs: T0 })
  await h.store.updateMemory('assistant', '# Memory\n旧偏好。', 'replace')
  seedEngineCandidates(h.dir, 'assistant', [{ id: 'c1', conversationId: 1, conversationTitle: 't', humanText: '偏好深色主题', collectedAt: T0 }])

  let lateResolve: ((v: string) => void) | undefined
  h.setCompleteText(() => new Promise<string>((resolve) => { lateResolve = resolve }))
  const pending = h.engine.dreamFor('assistant')
  await tick()
  await h.engine.stop()
  await assert.rejects(() => pending, isHelmxErr('dream_aborted'))
  assert.equal(await h.store.getMemory('assistant'), '# Memory\n旧偏好。')
  assert.equal(readCandidates(h.dir, 'assistant').some((c) => c.id === 'c1'), true)
  lateResolve?.('{"memory":"# Memory\\n- 不该写回"}')
  await h.engine.settle()
  await tick()
  assert.equal(await h.store.getMemory('assistant'), '# Memory\n旧偏好。')

  const h2 = makeEngineHarness(t, { startMs: T0, modelTimeoutMs: 60, reuse: { dir: h.dir, docs: h.docs, clock: h.clock } })
  let lateResolve2: ((v: string) => void) | undefined
  h2.setCompleteText(() => new Promise<string>((resolve) => { lateResolve2 = resolve }))
  await assert.rejects(() => h2.engine.dreamFor('assistant'), isHelmxErr('dream_aborted'))
  assert.equal(await h2.store.getMemory('assistant'), '# Memory\n旧偏好。')
  lateResolve2?.('{"memory":"# Memory\\n- 同样不该写回"}')
  await h2.engine.settle()
  await tick()
  assert.equal(await h2.store.getMemory('assistant'), '# Memory\n旧偏好。')
  assert.deepEqual(unhandled, [])
})

test('dream 调度（引擎级）：claim 后瞬时报错也必须重挂下次排程', async (t) => {
  const h = makeEngineHarness(t, { startMs: T0 })
  await h.store.updateMemory('assistant', '# Memory', 'replace')
  seedEngineCandidates(h.dir, 'assistant', [{ id: 'c1', conversationId: 1, conversationTitle: 't', humanText: '偏好深色主题', collectedAt: T0 }])
  h.docs.set(ENGINE_DOC_KEY, { version: 1, config: { enabled: true, hour: 3, timezone: 'UTC' }, runs: {}, nextRunAt: T0 + 10 })
  const entered = deferred()
  h.setCompleteText(gatedModelCall(entered))
  let failFirst = true
  h.setProfilesList(async () => {
    if (failFirst) { failFirst = false; throw new Error('transient profile store hiccup') }
    return [{ id: 'assistant' }]
  })
  await h.engine.start()
  await h.clock.advance(20)
  await waitFor(() => h.clock.activeTimers() >= 1, { timeoutMs: 10_000 })
  assert.ok(h.events.some((e) => e.title.includes('memory dream sweep failed')))
  const claimed = h.docs.peek<{ nextRunAt?: number }>(ENGINE_DOC_KEY)!
  assert.ok(claimed.nextRunAt !== undefined && claimed.nextRunAt > T0 + 20)
  await h.clock.advance(claimed.nextRunAt! - h.clock.api.now() + 10)
  await entered.promise
  await waitFor(() => h.calls.length === 1, { timeoutMs: 10_000 })
})

// ---------------------------------------------------------------------------
// 真实组合层 & 配置 & 并发收敛
// ---------------------------------------------------------------------------

test('dream 真实组合层：faux 模型输出经 completeText 写回 MEMORY.md', async (t) => {
  const { createHelmx } = await import('../../hub/src/app.js')
  const { fauxAssistantMessage } = await import('@earendil-works/pi-ai/providers/faux')
  const { useTempDir, makeFauxProvider } = await import('./helpers/plugin-test-env.js')
  const dir = useTempDir(t, 'helmx-memory-dream-e2e-')
  const faux = makeFauxProvider()
  const app = await createHelmx({
    buildProvider: createPluginBuildProvider(),
    dataDir: dir,
    cwd: dir,
    model: 'faux/faux-1',
    providers: [faux.provider],
  })
  try {
    const plugins = app.kernel.plugins!
    await plugins.invokeAction('builtin:memory', 'set', { profileId: 'assistant', text: '# Memory\n旧偏好。' })
    faux.setResponses([fauxAssistantMessage('好的。')])
    const conversation = await app.kernel.conversations.createConversation({ profileId: 'assistant', title: '偏好' })
    await app.kernel.conversations.submitInput(conversation.id, '以后都用中文回复我，回答保持简洁。', { origin: 'human' })
    await app.kernel.conversations.waitForIdle(conversation.id)
    await waitFor(
      async () => {
        const status = (await plugins.invokeAction('builtin:memory', 'dream_status', {})) as { profiles: Array<{ profileId: string; candidateCount: number }> }
        return (status.profiles.find((p) => p.profileId === 'assistant')?.candidateCount ?? 0) > 0
      },
      { timeoutMs: 20_000 },
    )
    faux.setResponses([fauxAssistantMessage('{"memory":"# Memory\\n- 以后都用中文回复我，回答保持简洁。"}')])
    const result = (await plugins.invokeAction('builtin:memory', 'dream', { profileId: 'assistant' })) as { ran: boolean; applied: boolean }
    assert.deepEqual(result.ran && result.applied, true)
    const got = (await plugins.invokeAction('builtin:memory', 'get', { profileId: 'assistant' })) as { content: string }
    assert.ok(got.content.includes('以后都用中文回复我'))
  } finally {
    await app.close()
  }
})

test('dream 配置：dreamModel 声明为 format="model" 且显式设置后透传给 completeText', async (t) => {
  const h = await makeHarness(t)
  const schema = h.host.getConfigSchema('builtin:memory')
  assert.deepEqual({ type: schema.dreamModel?.type, format: schema.dreamModel?.format }, { type: 'string', format: 'model' })

  await h.store.updateMemory('assistant', '# Memory', 'replace')
  await seedCandidate(h, 'assistant', '偏好简洁输出', 11)
  h.backend.completeTextImpl = async () => '{"memory":"# Memory\\n- 偏好简洁输出"}'
  await act(h, 'dream', { profileId: 'assistant' })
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
  await seedCandidate(h, 'assistant', '使用 pnpm', 11)
  h.backend.completeTextCalls.length = 0
  await hostWithConfig.invokeAction('builtin:memory', 'dream', { profileId: 'assistant' })
  assert.equal(h.backend.completeTextCalls[0]!.model, 'openai/gpt-5-mini')
})

test('durable-scheduler 与 dream 并发收敛：在途运行期间 reschedule 不丢重排、同会话并发采集合并追踪', async (t) => {
  const { createDurableScheduler } = await import('../src/durable-scheduler.js')
  const clock = new FakeClock(T0)
  let cfgHour = 3
  let nextRunAt: number | undefined = Date.parse('2026-01-15T03:00:00Z')
  const runGate = deferred()
  const enteredRun = deferred()
  const scheduler = createDurableScheduler({
    clock: clock.api,
    claimErrorTitle: 'claim err',
    runErrorTitle: 'run err',
    readState: () => ({ enabled: true, nextRunAt }),
    computeNext: (afterMs) => afterMs + cfgHour * 3600 * 1_000,
    persistNextRunAt: async (next: number) => { nextRunAt = next },
    claimNext: async (next: number) => { nextRunAt = next; return true },
    run: async () => { enteredRun.resolve(); await runGate.promise },
    onError: () => {},
  })
  await scheduler.start()
  await clock.advance(3 * 3600 * 1_000 + 10)
  await enteredRun.promise
  cfgHour = 5
  nextRunAt = Date.parse('2026-01-15T05:00:00Z')
  scheduler.reschedule()
  runGate.resolve()
  await scheduler.settle()
  assert.equal(clock.activeTimers(), 1)
  await scheduler.stop()

  const slowWriteGate = deferred()
  let atomicWrites = 0
  const eh = makeEngineHarness(t, {
    portOverrides: {
      atomicWriteFile: async (p, content) => {
        if (++atomicWrites === 1) await slowWriteGate.promise
        writeFileSync(p, content, 'utf8')
      },
    },
  })
  const conv = makeConversationSummary({ id: 1, profileId: 'assistant', title: 'conv-1' })
  const c1 = eh.engine.collectFromSettledTurn(makeSettled(conv, [{ text: '记住我喜欢使用 TypeScript 严格模式开发项目', origin: 'human' }]) as never)
  const c2 = eh.engine.collectFromSettledTurn(makeSettled(conv, [{ text: '另外记住测试超时统一显式设置为六十秒', origin: 'human' }]) as never)
  assert.ok(eh.engine.liveTasks().includes('memory-dream-collect:1'))
  slowWriteGate.resolve()
  await Promise.all([c1, c2])
  await eh.engine.settle()
  assert.deepEqual(eh.engine.liveTasks(), [])
})

// ---------------------------------------------------------------------------
// 预算透明化 / 修复轮 / L1 主题分流 / 多文件 CAS / compaction 联动
// ---------------------------------------------------------------------------

test('dream 预算注入与诊断细节：buildDreamSystemPrompt + over_cap/over_budget details + 主题校验', () => {
  assert.equal(dreamBudgetChars(3_090), 3_090)
  const safe3090 = dreamSafeTargetChars(3_090, DREAM_TARGET_CHARS)
  const prompt3090 = buildDreamSystemPrompt(3_090)
  assert.ok(prompt3090.includes(`${safe3090} chars`) && prompt3090.includes('3090 chars'))
  assert.ok(prompt3090.includes('No-op stability') && prompt3090.includes('Preserve concrete specifics'))
  assert.ok(!prompt3090.includes('repo docs'))
  const compact3090 = buildDreamCompactSystemPrompt(3_090)
  assert.ok(compact3090.includes(`${safe3090} chars`) && compact3090.includes('3090 chars') && compact3090.includes('Index-only topics'))

  const expectInvalid = (raw: string, budget: number, opts?: Parameters<typeof validateDreamModelOutput>[2]) => {
    const res = validateDreamModelOutput(raw, budget, opts)
    assert.equal(res.ok, false)
    if (res.ok) throw new Error('expected invalid')
    return res
  }

  const overCap = expectInvalid(JSON.stringify({ memory: 'x'.repeat(4_214) }), 3_090)
  assert.equal(overCap.error.code, 'dream_output_invalid')
  assert.ok(overCap.error.message.includes('run budget 3090'))
  assert.deepEqual(overCap.error.details, { reason: 'over_cap', target: 'MEMORY.md', length: 4_214, budget: 3_090, cap: MAX_MEMORY_CHARS })
  assert.ok(overCap.repairableDraft !== undefined)

  const overBudget = expectInvalid(JSON.stringify({ memory: 'x'.repeat(3_400) }), 3_090)
  assert.deepEqual(overBudget.error.details, { reason: 'over_budget', target: 'MEMORY.md', length: 3_400, budget: 3_090, cap: MAX_MEMORY_CHARS })
  assert.ok(overBudget.repairableDraft !== undefined)

  const redactedOver = expectInvalid(JSON.stringify({ memory: `${'a'.repeat(3_050)}SECRET` }), 3_090, {
    redact: (txt) => txt.replaceAll('SECRET', 'R'.repeat(100)),
  })
  assert.equal((redactedOver.error.details as { reason?: string }).reason, 'over_budget')
  assert.equal((redactedOver.error.details as { length?: number }).length, 3_150)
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

test('dream 修复轮：首次 over_cap/over_budget 时发压缩提示词重试一次（带原记忆基线与主题清单且不重发候选）；分流进主题', async (t) => {
  const h = await makeHarness(t)
  const baseline = `# Memory\n- Baseline rule\n${'k'.repeat(3_065)}`
  assert.equal(baseline.length, 3_090)
  await h.store.updateMemory('assistant', baseline, 'replace')
  // 构造 1 个可写主题 + 多个大主题触发 indexOnlyTopics，验证 Round 2 同时收到可写与只读主题清单。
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
    assert.ok(input.systemPrompt.includes('compacting an oversized memory consolidation draft') && input.systemPrompt.includes('Index-only topics'))
    assert.ok(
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
  assert.deepEqual({ round, ran: res.ran, applied: res.applied, topicsUpserted: res.topicsUpserted, topicCount: res.topicCount }, {
    round: 2, ran: true, applied: true, topicsUpserted: 1, topicCount: 8,
  })
  assert.equal(await h.store.getMemory('assistant'), '# Memory\n- Baseline rule (compacted)')
  assert.ok((await h.store.getTopic('assistant', 'ports')).content.includes('Hub 3202'))
  assert.equal(readCandidates(h.dataDir, 'assistant').length, 0)

  await seedCandidate(h, 'assistant', '另一条长期偏好', 5)
  h.backend.completeTextCalls.length = 0
  h.backend.completeTextImpl = async () => 'not json'
  await assert.rejects(() => act(h, 'dream', { profileId: 'assistant' }), isHelmxErr('dream_output_invalid', { reason: 'not_json' }))
  assert.equal(h.backend.completeTextCalls.length, 1)
  assert.ok(h.backend.events.some((e) => e.level === 'warning' && e.title.includes('skipped write-back')))
})

test('dream 多文件 CAS 冲突与锁内脱敏膨胀兜底：锁内 memory_limit_exceeded 映射为 failRun warning', async (t) => {
  const h = await makeHarness(t)
  await h.store.updateMemory('assistant', '# Memory\nCore', 'replace')
  await h.store.updateTopic('assistant', 'infra', { description: 'Infra', text: '# Infra\nOld line', mode: 'replace' })
  await seedCandidate(h, 'assistant', '更新基础设施端口为 3202', 5)

  const gate = deferred()
  h.backend.completeTextImpl = async () => {
    await gate.promise
    return JSON.stringify({
      memory: '# Memory\nCore updated',
      topics: [{ topic: 'infra', op: 'upsert', description: 'Infra', content: '# Infra\nDream line' }],
    })
  }
  const pending = act<{ conflict?: boolean; applied?: boolean }>(h, 'dream', { profileId: 'assistant' })
  await tick()
  await h.store.updateTopic('assistant', 'infra', { text: '# Infra\nHuman edit', mode: 'replace' })
  gate.resolve()
  const conflictRes = await pending
  assert.deepEqual({ conflict: conflictRes.conflict, applied: conflictRes.applied }, { conflict: true, applied: false })
  assert.equal((await h.store.getTopic('assistant', 'infra')).content, '# Infra\nHuman edit')
  assert.equal(h.backend.events.at(-1)?.level, 'warning')

  const dir = scratchDir(t, 'dream-commit-limit')
  const profiles = new ProfileService(dir)
  await profiles.ensureDefault()
  let lockStage = false
  const dynamicRedactStore = new MemoryStore({
    ...createProfileFileHost(dir, profiles),
    redact: (text) => (lockStage ? text.replaceAll('EXPAND_IN_LOCK', 'Z'.repeat(300)) : text),
  })
  await dynamicRedactStore.updateMemory('assistant', 'b'.repeat(MAX_MEMORY_CHARS), 'replace')
  seedEngineCandidates(dir, 'assistant', [{ id: 'c1', conversationId: 1, conversationTitle: 't', humanText: '记住配置', collectedAt: T0 }])
  const eh = makeEngineHarness(t, {
    reuse: { dir, docs: new MemoryDocStore(), clock: new FakeClock(T0) },
    store: dynamicRedactStore,
  })
  eh.setCompleteText(async () => {
    lockStage = true
    return JSON.stringify({ memory: `${'a'.repeat(MAX_MEMORY_CHARS - 20)}EXPAND_IN_LOCK` })
  })
  await assert.rejects(() => eh.engine.dreamFor('assistant'), isHelmxErr('dream_output_invalid', { reason: 'over_cap' }))
  assert.ok(eh.docs.peek<DreamDoc>(ENGINE_DOC_KEY)!.runs.assistant?.error?.includes('over_cap'))
  assert.equal(eh.events.length, 1)
  assert.equal(eh.events[0]!.level, 'warning')
})

test('dream 长会话采集与触发：assistantText 采集 / pi.compaction 摘要立即后台整理 / 积满触发 / 冷却 / 单飞唯一通知', async (t) => {
  assert.equal(
    extractCompactionSummaryText({
      kind: 'pi.compaction',
      model: [
        { role: 'assistant', content: [{ type: 'text', text: 'wrong-assistant' }] },
        { role: 'user', content: [{ type: 'text', text: '# Compaction Summary\n- Decided on SQLite FTS5' }] },
      ],
    }),
    '# Compaction Summary\n- Decided on SQLite FTS5',
  )
  const bounded = boundHeadTailExcerpt(`${'HEAD_'.repeat(30)}${'M'.repeat(600)}${'_TAIL'.repeat(30)}`, MAX_CANDIDATE_ASSISTANT_CHARS)
  assert.ok(bounded.length <= MAX_CANDIDATE_ASSISTANT_CHARS && bounded.startsWith('HEAD_') && bounded.endsWith('_TAIL') && bounded.includes('[truncated]'))

  const h = await makeHarness(t, { startMs: T0 })
  await h.store.updateMemory('assistant', '# Memory', 'replace')
  const conv = makeConversationSummary({ id: 5, profileId: 'assistant', title: '长会话架构讨论' })
  h.backend.conversations.set(5, conv)

  await h.host.runHook(
    'turn_settled',
    makeSettled(conv, [{ text: '帮我确认一下部署端口和存储方案', origin: 'human' }], 'completed', '已确认：Hub 使用 3202，数据隔离于 ~/.helmx，并保留 FTS5 索引。') as never,
  )
  const afterTurn = readCandidates(h.dataDir, 'assistant')
  assert.equal(afterTurn.length, 1)
  assert.ok(afterTurn[0]!.assistantText?.includes('Hub 使用 3202'))

  const compactedGate = deferred()
  h.backend.completeTextImpl = async (input) => {
    assert.ok(input.text.includes('[compaction summary]') && input.text.includes('# Summary') && !input.text.includes('rm -rf') && input.text.includes('assistant (outcome/context):'))
    compactedGate.resolve()
    return JSON.stringify({
      memory: '# Memory\n- Hub 3202',
      topics: [{ topic: 'storage', op: 'upsert', description: 'FTS5 storage', content: '# Storage\n- SQLite FTS5' }],
    })
  }
  const compactionEvent = {
    type: 'conversation.entry',
    conversationId: 5,
    entry: {
      id: '42',
      kind: 'pi.compaction',
      model: [{ role: 'user', content: [{ type: 'text', text: '# Summary\nLong session decided FTS5 storage.\n```bash\nrm -rf /tmp/x\n```\nEnd.' }] }],
    },
  }
  await h.backend.dispatchEvent('conversation.entry', compactionEvent)
  await h.backend.dispatchEvent('conversation.entry', compactionEvent)
  await compactedGate.promise
  await waitFor(async () => (await h.store.listTopics('assistant')).some((tp) => tp.topic === 'storage'), { timeoutMs: 10_000 })
  assert.equal(h.backend.completeTextCalls.length, 1)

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
})

test('T8 memory dream agent_turn guard: skips Dream cleanly when default/conversation model is agent_turn without dedicated LLM, and proceeds when dedicated dreamModel LLM is configured', async (t) => {
  const dir = scratchDir(t, 'memory-dream-agent-turn')
  const clock = new FakeClock(T0)
  const docs = new MemoryDocStore()
  const profiles = new ProfileService(dir)
  await profiles.ensureDefault()
  const store = new MemoryStore(createProfileFileHost(dir, profiles))
  await store.updateMemory('assistant', '# Memory\n- Prefer strict TypeScript', 'replace')
  seedEngineCandidates(dir, 'assistant', [
    { id: 'c1', conversationId: 1, conversationTitle: 'ACP chat', humanText: 'Always keep diffs minimal', collectedAt: T0 },
  ])

  let configuredDreamModel: string | undefined
  let completeCalls = 0
  let listModelsImpl: () => Promise<import('@helmx/protocol').ModelCatalog> = async () => ({
    models: [
      { provider: 'acp', modelId: 'fake/m1', available: true, executionMode: 'agent_turn' },
      { provider: 'openai', modelId: 'gpt-4o-mini', available: true },
    ],
    thinkingLevels: {},
    defaultModel: 'acp/fake/m1',
  })

  let dreamDocState: DreamDoc = {
    version: 1,
    config: { enabled: true, hour: 3, timezone: 'UTC' },
    runs: {},
  }
  const dreamDocHandle = {
    get: () => dreamDocState,
    set: (v: DreamDoc) => { dreamDocState = v },
    update: (fn: (cur: DreamDoc) => DreamDoc) => { dreamDocState = fn(dreamDocState) },
    flush: async () => {},
  }
  void docs

  const engine = createDreamEngine(
    {
      dataDir: join(dir, 'plugins', 'builtin%3Amemory'),
      doc: dreamDocHandle,
      redact: (s) => s,
      atomicWriteFile: async (p, c) => { writeFileSync(p, c, 'utf8') },
      completeText: async () => {
        completeCalls += 1
        if (!configuredDreamModel) {
          throw new HelmxError('acp_stateless_completion_unsupported', 'stateless completion unsupported', 409)
        }
        return JSON.stringify({ memory: '# Memory\n- Prefer strict TypeScript\n- Keep diffs minimal' })
      },
      getDreamModel: () => configuredDreamModel,
      listModels: () => listModelsImpl(),
      listConversations: () => [makeConversationSummary({ id: 1, profileId: 'assistant', model: 'acp/fake/m1' })],
      getConversation: () => makeConversationSummary({ id: 1, profileId: 'assistant', model: 'acp/fake/m1' }),
      store,
      profiles: { list: async () => profiles.list() },
      isMemoryEnabled: () => true,
      emitError: () => { throw new Error('should not emit error on agent_turn skip') },
      emitWarning: () => {},
    },
    { clock: clock.api },
  )
  t.onTestFinished(() => engine.stop().catch(() => {}))

  // 1. Pre-check via listModels skips Dream cleanly without invoking completeText
  const skipped1 = await engine.dreamFor('assistant', 'schedule')
  assert.equal(skipped1.ran, false)
  assert.equal(skipped1.reason, 'agent_turn_model_unsupported')
  assert.equal(completeCalls, 0)
  assert.equal(readCandidates(dir, 'assistant').length, 1, 'candidates preserved when skipped')

  // 2. Defense-in-depth: even if listModels is unwired (501), 409 acp_stateless_completion_unsupported skips cleanly without throwing
  listModelsImpl = async () => { throw new HelmxError('not_supported', 'unwired', 501) }
  const skipped2 = await engine.dreamFor('assistant', 'schedule')
  assert.equal(skipped2.ran, false)
  assert.equal(skipped2.reason, 'agent_turn_model_unsupported')
  assert.equal(completeCalls, 1)

  // 3. Dedicated dreamModel LLM configured -> Dream proceeds normally
  configuredDreamModel = 'openai/gpt-4o-mini'
  const applied = await engine.dreamFor('assistant', 'manual')
  assert.equal(applied.ran, true)
  assert.equal(applied.applied, true)
  assert.equal(completeCalls, 2)
})
