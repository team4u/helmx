/**
 * Real-pipeline tests for conversation timelines and live views:
 * 1. Pure functions: `toConversationEntry` / `deriveConversationLive`;
 * 2. EventHub: core event shapes, transient live, invalid payload rejection, redaction, snapshot fields;
 * 3. Real SDK `ConversationTracker`: initial observe skipping history, monotonic entry emission, live
 *    throttling, `stopObserving` zero ghost events, `meta` propagation, `submissionIndex` cleanup,
 *    `lastEntryId` across visible/hidden entries & restart, and `onAssistantText` dedup / rewind reset.
 */
import { isHelmxError } from './helpers/errors.js'
import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { GenerationTask, defineExtension, hook } from '@earendil-works/pi-durable'
import type { ConversationEntry, ConversationLive, HelmxEventFrame, HelmxResumedFrame, HelmxSnapshot, HelmxTransientLiveFrame, TurnSettledPayload } from '@helmx/protocol'
import { HelmxError } from '@helmx/protocol'
import type { TrackerEvents } from '../src/runtime/conversations.js'
import { deriveConversationLive, observeLiveTools, toConversationEntry } from '../src/runtime/entries.js'
import { EventHub } from '../src/runtime/events.js'
import { emptySnapshot, RecordingEventSink, startStream } from './helpers/event-stream-sink.js'
import { summaryOf } from '../src/runtime/store.js'
import { withResource, fauxToolMsg, deferred, sleep, useTempDir as allocTempDir, waitFor, type CleanupRegistrar } from './helpers.js'
import { openTrackerHarness, harnessOf, trackerOf } from './helpers/conv-fixture.js'
import { submitAndWait, openTestRuntime } from './helpers/runtime-fixture.js'
import { MAX_PUBLIC_ENTRY_BYTES } from '../src/runtime/entry-projection.js'

describe('toConversationEntry & deriveConversationLive', () => {
  it('toConversationEntry preserves valid fields and rejects non-JSON or invalid id/kind explicitly', () => {
    const a = toConversationEntry({ id: 42, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'text', text: '你好' }] }] })
    assert.ok(a.id === 42 && a.kind === 'pi.assistant' && a.data === undefined)
    assert.deepEqual(a.model, [{ role: 'assistant', content: [{ type: 'text', text: '你好' }] }])

    const b = toConversationEntry({ id: 7, kind: 'helmx.input', data: { origin: 'human' } })
    assert.ok(b.id === 7 && b.model === undefined)
    assert.deepEqual(b.data, { origin: 'human' })

    const cyclic: Record<string, unknown> = {}
    cyclic['self'] = cyclic
    for (const bad of [
      { id: 1, kind: 'x', data: { at: new Date(0) } },
      { id: 1, kind: 'x', data: new Map() },
      { id: 1, kind: 'x', data: cyclic },
      { id: 1, kind: 'x', model: [{ role: 'assistant', extra: undefined }] },
    ]) {
      assert.throws(() => toConversationEntry(bad), isHelmxError('invalid_json_value'))
    }
    assert.throws(() => toConversationEntry({ id: null, kind: 'x' } as never), HelmxError)
    assert.throws(() => toConversationEntry({ id: 1, kind: 3 } as never), HelmxError)
  })

  it('deriveConversationLive projects text/thinking, tools+nestedTools, and undefined views', () => {
    const textLive = deriveConversationLive(
      5,
      { generation: { message: { content: [{ type: 'thinking', thinking: 'reasoning' }, { type: 'text', text: 'alpha' }, { type: 'text', text: 'beta' }] } } },
      123,
    )
    assert.deepEqual({ id: textLive.conversationId, text: textLive.text, thinking: textLive.thinking, tools: textLive.tools, at: textLive.updatedAt }, {
      id: 5, text: 'alphabeta', thinking: 'reasoning', tools: [], at: 123,
    })

    const toolLive = deriveConversationLive(
      1,
      {
        tools: [{ callId: 'c1', name: 'bash', status: 'running', arguments: { command: 'ls' } }, { callId: 'c2', name: 'read', status: 'done' }],
        nestedTools: [{ callId: 'c1/1', name: 'grep', status: 'done', arguments: { pattern: 'x' } }],
      },
      9,
    )
    assert.equal(toolLive.text, '')
    assert.deepEqual(toolLive.tools, [
      { callId: 'c1', toolName: 'bash', input: { command: 'ls' }, status: 'running' },
      { callId: 'c2', toolName: 'read', status: 'done' },
      { callId: 'c1/1', toolName: 'grep', input: { pattern: 'x' }, status: 'done' },
    ])

    const empty = deriveConversationLive(1, undefined, 1)
    assert.ok(empty.text === '' && empty.tools.length === 0)
  })

  it('keeps repeated call arguments with their executing tasks as live slots finish or reorder', () => {
    const run = { taskId: 1, inputs: [], turns: 1 }
    const a = { taskId: 2, callId: 'same', name: 'read', status: 'running' }
    const b = { ...a, taskId: 3 }
    const c = { ...a, taskId: 4, name: 'write' }
    const content = ['a', 'b', 'c'].map((path, index) => ({ type: 'toolCall', name: index === 2 ? 'write' : 'read', id: 'same', arguments: { path } }))
    const entry = { id: 1, kind: 'pi.assistant', model: [{ role: 'assistant', content }] }
    const inputs = (state: ReturnType<typeof observeLiveTools>) => deriveConversationLive(1, state, 100).tools.map(slot => slot.input)
    const first = observeLiveTools({ run, tools: [a, b, c] }, entry)
    assert.deepEqual(inputs(first), [{ path: 'a' }, { path: 'b' }, { path: 'c' }])
    assert.deepEqual(inputs(observeLiveTools({ run, tools: [b, a] }, undefined, first)), [{ path: 'b' }, { path: 'a' }])
    assert.deepEqual(inputs(observeLiveTools({ run, tools: [a] }, undefined, first)), [{ path: 'a' }])
    assert.deepEqual(inputs(observeLiveTools({ run, tools: [{ ...a, taskId: 5 }] }, undefined, first)), [undefined])
    assert.deepEqual(inputs(observeLiveTools({ run, tools: [{ ...a, arguments: { path: 'known' } }, b] }, entry)), [{ path: 'known' }, { path: 'b' }])
  })

  it('times only continuous running slots, independently of parallel tools, preview redaction and frame time', () => {
    const run = { taskId: 1, inputs: [], turns: 1 }
    const a = { callId: 'shared', name: 'stream', taskId: 2, status: 'running' }
    const b = { ...a, taskId: 3, output: 'secret-A' }
    const project = (state: ReturnType<typeof observeLiveTools>) =>
      deriveConversationLive(1, state, 999, undefined, undefined, undefined, (s) => s.replace(/secret-./g, '[REDACTED]')).tools
    const times = (state: ReturnType<typeof observeLiveTools>) => project(state).map(t => t.startedAt)
    const waiting = observeLiveTools({ run, tools: [{ ...a, status: 'pending' }] }, undefined, undefined, 10)
    assert.deepEqual(times(waiting), [undefined])
    const initial = observeLiveTools({ run, tools: [a], nestedTools: [b] }, undefined, waiting, 20)
    assert.deepEqual(times(initial), [20, 20])
    const first = { ...a, output: 'first' }
    const changed = observeLiveTools({ run, tools: [first], nestedTools: [b] }, undefined, initial, 30)
    assert.deepEqual(times(changed), [20, 20])
    const redacted = { ...b, output: 'secret-B' }
    const samePreview = observeLiveTools({ run, tools: [first], nestedTools: [redacted] }, undefined, changed, 40)
    assert.equal(project(samePreview)[1]?.result, '[REDACTED]')
    assert.deepEqual(times(samePreview), [20, 20])
    const sliding = { run, tools: [{ ...first, droppedBytes: 5 }], nestedTools: [redacted] }
    const repeated = observeLiveTools(sliding, undefined, samePreview, 50)
    assert.deepEqual(times(repeated), [20, 20])
    assert.deepEqual(times(observeLiveTools(structuredClone(sliding), undefined, repeated, 60)), times(repeated))
    assert.deepEqual(times(observeLiveTools({ run, tools: [a] }, undefined, repeated, 65)), [65])
    assert.deepEqual(times(observeLiveTools({ run, tools: [{ ...first, taskId: 4 }] }, undefined, repeated, 70)), [70])
    for (const status of ['waiting', 'sleeping', 'done']) {
      const ended = observeLiveTools({ run, tools: [{ ...first, status }] }, undefined, repeated, 80)
      assert.deepEqual(times(ended), [undefined])
      assert.deepEqual(times(observeLiveTools({ run, tools: [a] }, undefined, ended, 90)), [90])
    }
  })

  it('bounds running output across top-level and nested slots after redaction, without carrying it to other states', () => {
    const slot = { callId: 'c', name: 'stream', status: 'running' }
    const secret = 'sensitive-at-the-cut'
    const output = `${'a'.repeat(4096)}${secret}${'z'.repeat(4085)}\n`
    const live = deriveConversationLive(1, {
      tools: [{ ...slot, output }, { ...slot, callId: 'done', status: 'done', output: 'stale' }],
      nestedTools: [{ ...slot, callId: 'c/1', output: '\n'.repeat(10000) + 'end\n' }],
    }, 1, undefined, undefined, undefined, (text) => text.replaceAll(secret, '[REDACTED]'))
    assert.equal(live.tools[0]?.result, `[REDACTED]${'z'.repeat(4085)}\n`)
    assert.equal(live.tools[1]?.result, undefined)
    assert.equal(live.tools[2]?.result, '\n'.repeat(63) + 'end\n')
    const parallel = deriveConversationLive(2, { tools: Array.from({ length: 16 }, (_, i) => ({
      ...slot, callId: `c${i}`, output: '多'.repeat(2000) + 'end\n',
    })) }, 2)
    assert.ok(parallel.tools.every(({ result }) => typeof result === 'string' && !result.includes('�') && result.endsWith('end\n')))
    assert.ok(parallel.tools.reduce((sum, { result }) => sum + Buffer.byteLength(String(result)), 0) <= 32 * 1024)
  })
})

describe('EventHub core event types', () => {
  function makeHub(snapshot?: Partial<HelmxSnapshot>) {
    const frames: HelmxEventFrame[] = []
    const hub = new EventHub({
      initialSeq: 0,
      snapshot: () => ({ ...emptySnapshot(), ...snapshot }) as HelmxSnapshot,
    })
    hub.subscribe((f) => frames.push(f))
    return { hub, frames }
  }

  const entry: ConversationEntry = { id: 11, kind: 'pi.assistant', model: [{ role: 'assistant' }] }
  const live: ConversationLive = { conversationId: 3, text: 'streaming', tools: [{ callId: 'c1', toolName: 'bash', status: 'running' }], updatedAt: 111 }
  const doc = { pluginId: 'builtin:superagent', name: 'index', value: { next: 4 } }
  const run = { id: 'wf_abc', name: 'inspection', conversationId: 2, status: 'running' as const, createdAt: 1, updatedAt: 2 }

  it('accepts shorthand and full envelope forms for conversation.entry, plugin.doc.updated, and workflow.updated', () => {
    const { hub, frames } = makeHub()
    hub.publish('conversation.entry', { conversationId: 3, entry })
    hub.publish('conversation.entry', { type: 'conversation.entry', conversationId: 4, entry })
    hub.publish('plugin.doc.updated', { doc })
    hub.publish('plugin.doc.updated', { type: 'plugin.doc.updated', doc })
    hub.publish('workflow.updated', { run })
    hub.publish('workflow.updated', { type: 'workflow.updated', run })

    const evs = frames.map((f) => f.event) as unknown as Array<Record<string, unknown>>
    assert.ok(evs[0]!['type'] === 'conversation.entry' && evs[0]!['conversationId'] === 3 && evs[1]!['conversationId'] === 4)
    assert.deepEqual(evs[0]!['entry'], entry)
    assert.deepEqual(evs[1]!['entry'], entry)
    assert.deepEqual(evs[2]!['doc'], doc)
    assert.deepEqual(evs[3]!['doc'], doc)
    assert.deepEqual((evs[4]!['payload'] as { run: unknown }).run, run)
    assert.deepEqual((evs[5]!['payload'] as { run: unknown }).run, run)
    hub.close()
  })

  it('conversation.live rejects durable publish; publishTransientLive delivers via subscribeTransientLive keeping seq=0', () => {
    const { hub, frames } = makeHub()
    try {
      for (const payload of [{ live }, { type: 'conversation.live', live }]) {
        assert.throws(() => hub.publish('conversation.live', payload), isHelmxError('invalid_event'))
      }
      const received: HelmxTransientLiveFrame[] = []
      const unsub = hub.subscribeTransientLive((f) => received.push(f))
      hub.publishTransientLive(live)
      unsub()
      hub.publishTransientLive({ ...live, text: 'after unsub' })
      assert.ok(hub.seq === 0 && frames.length === 0 && received.length === 1)
      assert.deepEqual(received[0], { live })
    } finally {
      hub.close()
    }
  })

  it('keeps tool observations when the live preview exceeds the frame budget', () => {
    const { hub } = makeHub()
    const tool = { ...live.tools[0]!, startedAt: 10 }
    hub.publishTransientLive({ ...live, tools: [{ ...tool, input: 'x'.repeat(300_000) }] })
    assert.deepEqual(hub.currentSnapshot().conversationLives?.[0]?.tools, [tool])
    hub.close()
  })

  it('invalid payloads throw HelmxError without advancing seq; pre-publish redaction & snapshot ui/pluginDocs work', () => {
    const { hub, frames } = makeHub()
    for (const [name, payload] of [
      ['conversation.entry', { entry }],
      ['conversation.entry', { conversationId: 1, entry: { id: 1 } }],
      ['conversation.entry', { conversationId: 'x', entry }],
      ['conversation.live', { live: { conversationId: 1 } }],
      ['conversation.live', {}],
      ['plugin.doc.updated', { doc: { pluginId: 'p', name: 'n' } }],
    ] as const) {
      assert.throws(() => hub.publish(name, payload), HelmxError)
    }
    assert.throws(() => hub.publishTransientLive({ conversationId: 1 } as never), HelmxError)
    assert.throws(() => hub.publishTransientLive(null as never), HelmxError)
    assert.ok(hub.seq === 0 && frames.length === 0)

    // Pre-publish redaction across entry, doc, and transient live.
    hub.redactFn = (t) => t.replaceAll('sk-plain', '[REDACTED]')
    const liveRec: HelmxTransientLiveFrame[] = []
    hub.subscribeTransientLive((f) => liveRec.push(f))
    hub.publish('conversation.entry', { conversationId: 1, entry: { id: 1, kind: 'helmx.input', data: { text: 'upload sk-plain key' } } })
    hub.publish('plugin.doc.updated', { doc: { pluginId: 'p', name: 'n', value: 'token=sk-plain' } })
    hub.publishTransientLive({ conversationId: 1, text: 'secret sk-plain', tools: [], updatedAt: 10 })
    const dumped = JSON.stringify([...frames.map((f) => f.event), ...liveRec])
    assert.ok(!dumped.includes('sk-plain') && dumped.includes('[REDACTED]'))
    hub.close()

    // Snapshot includes required ui and pluginDocs fields directly.
    const ui = [{ pluginId: 'p', surface: 'sidebar.item', spec: { id: 's1', label: 'X' } }]
    const docs = [{ pluginId: 'builtin:workflow', name: 'runs', value: { runs: [] } }]
    const snap = makeHub({ ui, pluginDocs: docs }).hub.currentSnapshot()
    assert.deepEqual(snap.ui, ui)
    assert.deepEqual(snap.pluginDocs, docs)
  })
})

describe('ConversationTracker real SDK timeline and live events', () => {
  const openSdkHarness = (dir: string, events?: Partial<TrackerEvents>) =>
    openTrackerHarness(dir, { settings: { followUpMode: 'all' } }, events)

  async function openCollected(t: CleanupRegistrar, prefix = 'helmx-timeline-') {
    const entries: Array<{ conversationId: number; entry: ConversationEntry }> = []
    const lives: ConversationLive[] = []
    const summaries: number[] = []
    const sdk = await openSdkHarness(allocTempDir(t, prefix), {
      onSummaryChanged: (s) => summaries.push(s.id),
      onEntryCommitted: (conversationId, entry) => entries.push({ conversationId, entry }),
      onLiveChanged: (live) => lives.push(live),
    })
    t.onTestFinished(() => sdk.close())
    return { ...sdk, entries, lives, summaries }
  }

  it('observes the full commit in order with a one-entry observer window', async (t) => {
    const { tracker, createConv, entries } = await openCollected(t)
    const { conv, id } = await createConv({})
    await Promise.all([tracker.observe(id), tracker.observe(id)])
    const ids = await conv.commit(async (tx) => {
      const appended = []
      for (let i = 0; i < 25; i++) appended.push((await tx.appendEntry(conv.id, { kind: 'helmx.note', data: { i } })).id)
      return appended
    }, BACKGROUND_CONTEXT)
    assert.deepEqual(entries.map(({ entry }) => entry.id), ids)
    assert.equal(tracker.summaryOf(id).lastEntryId, Number(ids.at(-1)))
  })

  it('reads a long SDK transcript across scan boundaries and expands the selected tool batch', async t => {
    const kernel = await openTestRuntime(t)
    const conv = (await harnessOf(kernel).conversation(1 as never, BACKGROUND_CONTEXT))!
    const ids = await conv.commit(async tx => {
      const result = []
      for (let i = 0; i < 90; i++) {
        const input = await tx.appendEntry(conv.id, { kind: 'helmx.input', data: { id: `q${i}`, origin: 'human', text: `question ${i}` } })
        const call = await tx.appendEntry(conv.id, { kind: 'pi.assistant', model: [fauxToolMsg('read', { path: 'private' }, { id: `tool${i}` })] })
        const receipt = await tx.appendEntry(conv.id, { kind: 'pi.tool-result', model: [{ role: 'toolResult', toolName: 'read',
          toolCallId: `tool${i}`, content: [{ type: 'text', text: 'x'.repeat(8192) }], isError: false, timestamp: 100 }] })
        const reply = await tx.appendEntry(conv.id, { kind: 'pi.assistant', model: [fauxAssistantMessage(`response ${i}. More.`)] })
        result.push([input.id, call.id, receipt.id, reply.id] as const)
      }
      return result
    }, BACKGROUND_CONTEXT)
    const seen: number[] = []
    let cursor: string | undefined
    do {
      const page = await kernel.conversations.getConversationDetail(1, { view: 'dialogue', turns: 7, cursor })
      seen.unshift(...page.entries.map(entry => entry.id))
      assert.doesNotMatch(JSON.stringify(page.entries), /private|xxxx/)
      cursor = page.nextCursor
    } while (cursor)
    assert.deepEqual(seen, ids.flatMap(([input, call, , reply]) => [input, call, reply]))
    const [, fromEntryId, throughEntryId] = ids[26]!
    const range = await kernel.conversations.getConversationDetail(1, { view: 'process', fromEntryId, throughEntryId })
    assert.deepEqual(range.entries.map(entry => entry.id), [fromEntryId, throughEntryId])
    const outline = await kernel.conversations.getConversationDetail(1, { view: 'outline', q: 'response 26.' })
    assert.deepEqual(outline.outline?.map(row => [row.turnIndex, row.answer]), [[27, 'response 26.']])
  })

  it('publishes and loads attachment-only inputs by reference while preserving the model image', async (t) => {
    const kernel = await openTestRuntime(t)
    const bytes = Buffer.alloc(415_890, 0xa1)
    bytes.set([0xff, 0xd8, 0xff])
    const { id, name, mimeType, size } = await kernel.artifacts.writeUploaded(1, { name: 'shot.jpg', bytes })
    const committed = deferred<ConversationEntry>()
    t.onTestFinished(kernel.events.subscribe(({ event }) => {
      if (event.type === 'conversation.entry' && 'entry' in event && event.entry.kind === 'helmx.input') committed.resolve(event.entry)
    }))
    kernel.__faux.setResponses([fauxAssistantMessage('received')])
    await submitAndWait(kernel.conversations, 1, '', { attachments: [id] })

    const live = await committed.promise
    const history = (await kernel.conversations.getConversationDetail(1)).entries.find(entry => entry.id === live.id)
    assert.deepEqual(live, { ...history, readingTurnId: live.id })
    const liveModel = (live.model?.[0] as { content: Array<Record<string, unknown>> }).content
    assert.deepEqual(liveModel.map(block => block['type']), ['text'])
    assert.deepEqual((live.data as { attachments: unknown }).attachments, [{ id, name, mimeType, size }])
    const original = await kernel.conversations.getConversationEntry(1, Number(live.id))
    const content = (original.model?.[0] as { content: Array<Record<string, unknown>> }).content
    assert.deepEqual(content.find(block => block['type'] === 'image'), { type: 'image', mimeType, data: bytes.toString('base64') })
  })

  it('loads an evicted assistant entry without advancing the settlement watermark to the next turn', async (t) => {
    const kernel = await openTestRuntime(t, { prefix: 'helmx-timeline-large-' })
    const reachedAfterRun = deferred<void>()
    const releaseAfterRun = deferred<void>()
    const loadingAnswer = deferred<void>()
    const releaseAnswer = deferred<void>()
    t.onTestFinished(() => { releaseAfterRun.resolve(); releaseAnswer.resolve() })
    const tracker = (kernel as unknown as {
      tracker: { readSettledAssistant(...args: unknown[]): Promise<string | undefined> }
    }).tracker
    const readAnswer = tracker.readSettledAssistant.bind(tracker)
    tracker.readSettledAssistant = async (...args) => {
      loadingAnswer.resolve()
      await releaseAnswer.promise
      return readAnswer(...args)
    }
    kernel.registry.install(defineExtension({
      name: 'test-held-after-run',
      hooks: [hook(GenerationTask, { afterRun: async () => { reachedAfterRun.resolve(); await releaseAfterRun.promise; return { tasks: [] } } })],
    }))
    const text = '多字节'.repeat(12_000) + '\nunique_search_tail'
    kernel.__faux.setResponses([fauxAssistantMessage(text), fauxAssistantMessage('next answer')])
    const projected = deferred<ConversationEntry>()
    const settled: TurnSettledPayload[] = []
    t.onTestFinished(kernel.events.subscribe(({ event }) => {
      if (event.type === 'conversation.entry' && 'entry' in event && event.entry.kind === 'pi.assistant') projected.resolve(event.entry)
      if (event.type === 'turn.settled') settled.push(event.payload as TurnSettledPayload)
    }))
    await kernel.conversations.submitInput(1, 'large answer')
    await reachedAfterRun.promise
    const wireEntry = await projected.promise
    assert.ok(Buffer.byteLength(JSON.stringify(wireEntry)) <= MAX_PUBLIC_ENTRY_BYTES)
    assert.equal((wireEntry.data as { truncated?: boolean })?.truncated, true)
    const harness = harnessOf(kernel)
    const sdkConv = (await harness.conversation(1 as never, BACKGROUND_CONTEXT))!
    await sdkConv.submit({ type: 'write', entry: { kind: 'helmx.note', data: { text: 'displaces the assistant entry' } } }, BACKGROUND_CONTEXT)
    releaseAfterRun.resolve()
    await loadingAnswer.promise
    assert.equal(await kernel.conversations.getLastAssistantText(1), text)
    await sdkConv.submit({ type: 'input', content: 'next prompt' }, BACKGROUND_CONTEXT)
    await sdkConv.waitForIdle(BACKGROUND_CONTEXT)
    await waitFor(() => kernel.conversations.getConversation(1).completionSeq === 2, 5_000)
    assert.equal(settled.length, 0)
    releaseAnswer.resolve()
    await kernel.conversations.waitForIdle(1)
    assert.deepEqual(settled.map((event) => [event.conversation.completionSeq, event.assistantText]), [[1, text], [2, 'next answer']])
    const raw = await kernel.conversations.getConversationEntry(1, Number(wireEntry.id))
    assert.equal((raw.model?.[0] as { content: Array<{ text: string }> }).content[0]?.text, text)
    assert.ok((await kernel.conversations.search('unique_search_tail')).hits.some((hit) => hit.entryId === wireEntry.id))
  })

  it('full faux path: initial observe skips history; new entries emit once in id order; live flushes on settle', async (t) => {
    const { tracker, createConv, entries, lives, faux } = await openCollected(t)
    const { conv, id } = await createConv()
    await conv.submit({ type: 'write', entry: { kind: 'helmx.note', data: { n: 1 } } }, BACKGROUND_CONTEXT)
    await tracker.observe(id)
    assert.equal(entries.length, 0)

    faux.setResponses([fauxAssistantMessage('real response')])
    tracker.registerInput(id, { id: 'in-1', text: 'real prompt', origin: 'human', createdAt: 1 })
    const sub = await conv.submit(
      { type: 'input', content: 'real prompt', entry: { kind: 'helmx.input', data: { id: 'in-1', text: 'real prompt', origin: 'human', createdAt: 1 } }, requestId: 'in-1' },
      BACKGROUND_CONTEXT,
    )
    tracker.bindSubmission(id, 'in-1', sub.id as number)
    await conv.waitForIdle(BACKGROUND_CONTEXT)
    await waitFor(() => entries.length >= 2, 5_000)

    const ids = entries.map((e) => e.entry.id)
    assert.ok(ids.length >= 2 && new Set(ids).size === ids.length)
    const nums = ids.map(Number)
    for (let i = 1; i < nums.length; i += 1) assert.ok(nums[i]! > nums[i - 1]!)
    const kinds = entries.map((e) => e.entry.kind)
    assert.ok(kinds.includes('helmx.input') && kinds.some((k) => k.startsWith('pi.')) && lives.length >= 1)
  })

  it('streams distinct progress lines from a real bash command before its result commits', async (t) => {
    const kernel = await openTestRuntime(t)
    const command = `node -e "console.log('Checked 1 of 3 views'); setTimeout(() => console.log('x'.repeat(2048) + 'Checked 2 of 3 views'), 300); setTimeout(() => console.log('x'.repeat(2048) + 'Checked 3 of 3 views'), 600); setTimeout(() => {}, 900)"`
    kernel.__faux.setResponses([fauxToolMsg('bash', { command }), fauxAssistantMessage('Done')])
    const progress: string[] = []
    let committed = false
    t.onTestFinished(kernel.events.subscribe(({ event }) => {
      if (event.type === 'conversation.entry' && 'entry' in event && event.entry.kind === 'pi.tool-result') committed = true
    }))
    t.onTestFinished(kernel.events.subscribeTransientLive(({ live }) => {
      const tool = live.tools.find((slot) => slot.toolName === 'bash' && slot.status === 'running')
      if (!committed && typeof tool?.result === 'string') progress.push(tool.result)
    }))
    const sink = new RecordingEventSink()
    const stream = kernel.events.openStream(sink)
    t.onTestFinished(() => stream.close())
    assert.ok(startStream(stream, sink))
    await submitAndWait(kernel.conversations, 1, 'Report progress')
    assert.ok(committed)
    assert.ok(progress.some((text) => text.length < 100), 'short lines should be visible before larger chunks')
    assert.ok(progress.some((text) => text.length > 2048))
    assert.ok(progress.every((text) => Buffer.byteLength(text) <= 4096 && /Checked \d of 3 views\n$/.test(text)))
    assert.ok(sink.frames.some(({ name, data }) => name === 'conversation.live.delta' &&
      (data as { delta: { tools?: ConversationLive['tools'] } }).delta.tools?.some((tool) => tool.result === progress.at(-1))))
    assert.ok(!kernel.events.currentSnapshot().conversationLives?.some((live) => live.tools.length))
  })

  it('recovers arguments and redacted streaming tails across resume and a one-entry observer window', async (t) => {
    const kernel = await openTestRuntime(t, { prefix: 'helmx-live-tool-arguments-' })
    const release = deferred<void>()
    const next = deferred<void>()
    const startOutput = deferred<void>()
    const secret = 'partial-credential'
    t.onTestFinished(kernel.stash.addRedaction(secret))
    await kernel.plugins.register({
      id: 'test:live-arguments', name: 'Live arguments',
      definePlugin(ctx) {
        ctx.tool({
          name: 'hold_for_preview', description: 'Wait for the test to inspect the live frame',
          inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
          execute: async (_, call) => {
            await startOutput.promise
            call.onUpdate?.({ output: 'starting\npartial-' })
            await next.promise
            call.onUpdate?.({ output: [{ type: 'text', text: 'credential' }, { type: 'text', text: '\n' }] })
            await release.promise
            return { output: 'ready' }
          },
        })
      },
    })
    const path = 'src/config.ts'
    kernel.__faux.setResponses([
      fauxToolMsg('hold_for_preview', { path }),
      fauxAssistantMessage('Done'),
    ])
    const snapshots: ConversationLive[] = []
    t.onTestFinished(kernel.events.subscribeTransientLive(({ live }) => snapshots.push(live)))
    const findTool = (live: ConversationLive | undefined) => live?.tools.find((tool) => tool.toolName === 'hold_for_preview' && tool.status === 'running')
    try {
      await kernel.conversations.submitInput(1, 'Inspect configuration')
      await waitFor(() => findTool(snapshots.at(-1))?.startedAt !== undefined)
      const silent = findTool(snapshots.at(-1))!
      startOutput.resolve()
      await waitFor(() => snapshots.some((live) => findTool(live)?.result === 'starting\n'))
      const first = findTool(snapshots.at(-1))
      assert.equal(first?.startedAt, silent.startedAt)
      next.resolve()
      const result = 'starting\n[REDACTED]\n'
      await waitFor(() => findTool(snapshots.at(-1))?.result === result)
      assert.ok(!JSON.stringify(snapshots).includes('partial-'))
      const latest = findTool(snapshots.at(-1))
      assert.deepEqual(latest?.input, { path })
      assert.equal(latest?.startedAt, silent.startedAt)
      const sink = new RecordingEventSink()
      const stream = kernel.events.openStream(sink, { bootId: kernel.events.bootId, afterSeq: kernel.events.seq })
      assert.ok(startStream(stream, sink))
      stream.close()
      const resumed = sink.find('resumed')?.data as HelmxResumedFrame
      assert.deepEqual(findTool(resumed.conversationLives?.find((live) => live.conversationId === 1)), latest)

      const harness = harnessOf(kernel)
      const tracker = trackerOf(kernel)
      const conversation = (await harness.conversation(1 as never, BACKGROUND_CONTEXT))!
      await conversation.submit({ type: 'write', entry: { kind: 'helmx.note', data: { text: 'Move the tool-calling entry outside the observer window' } } }, BACKGROUND_CONTEXT)
      assert.deepEqual(findTool(tracker.listLiveViews().find((live) => live.conversationId === 1)), latest)
      tracker.stopObserving(1)
      const reattachedAt = Date.now()
      await tracker.observe(1)
      const recovered = findTool(tracker.listLiveViews().find((live) => live.conversationId === 1))
      assert.deepEqual(recovered?.input, { path })
      assert.equal(recovered?.result, result)
      assert.ok(recovered?.startedAt && recovered.startedAt >= reattachedAt)
      assert.deepEqual(findTool(kernel.events.currentSnapshot().conversationLives?.find((live) => live.conversationId === 1)), recovered)
    } finally {
      startOutput.resolve()
      next.resolve()
      release.resolve()
    }
    await kernel.conversations.waitForIdle(1)
  })

  it('keeps a fresh tail after a giant update and isolates reused call IDs across aborts and conversations', async (t) => {
    const kernel = await openTestRuntime(t)
    const other = await kernel.conversations.createConversation({ title: 'Other tool' })
    const frames: ConversationLive[] = []
    let attempt = 0
    t.onTestFinished(kernel.events.subscribeTransientLive(({ live }) => frames.push(live)))
    await kernel.plugins.register({
      id: 'test:live-output', name: 'Live output',
      definePlugin(ctx) {
        ctx.tool({
          name: 'emit_progress', description: 'Write a burst and wait for cancellation',
          inputSchema: { type: 'object' },
          execute: async (_, call) => {
            const run = ++attempt
            call.onUpdate?.({ output: 'x'.repeat(1024 * 1024) + '\n' })
            for (let i = 0; i < 256; i++) call.onUpdate?.({ output: `run ${run} step ${i} in ${call.conversationId}\n` })
            await new Promise<void>((resolve) => call.signal?.addEventListener('abort', () => resolve(), { once: true }))
            call.onUpdate?.({ output: 'late' })
            return { output: 'cancelled' }
          },
        })
      },
    })
    const latest = (id: number) => frames.findLast((live) => live.conversationId === id)?.tools[0]?.result
    const start = async (id: number) => {
      const run = attempt + 1
      kernel.__faux.setResponses([fauxToolMsg('emit_progress', {}, { id: 'shared-id' })])
      await kernel.conversations.submitInput(id, 'Generate output')
      await waitFor(() => String(latest(id)).endsWith(`run ${run} step 255 in ${id}\n`), 5000)
    }
    const abort = async (id: number) => {
      await kernel.conversations.abortConversation(id)
      await kernel.conversations.waitForIdle(id)
      assert.equal(latest(id), undefined)
      assert.ok(!kernel.events.currentSnapshot().conversationLives?.some((live) => live.conversationId === id && live.tools.length))
    }
    await start(1)
    await start(other.id)
    await abort(1)
    assert.ok(String(latest(other.id)).endsWith(`step 255 in ${other.id}\n`))
    await abort(other.id)
    await start(1)
    await abort(1)
    assert.ok(frames.length < 50, 'burst updates must coalesce')
    assert.ok(frames.every((live) => live.tools.every(({ result }) => result === undefined ||
      (typeof result === 'string' && !result.includes('late') && Buffer.byteLength(result) <= 4096))))
  })

  it('live throttling merges snapshots within window and stops emitting after terminal state', async (t) => {
    const { tracker, createConv, lives, faux } = await openCollected(t)
    const { conv, id } = await createConv()
    await tracker.observe(id)
    faux.setResponses([fauxAssistantMessage('streaming response body')])
    await conv.submit({ type: 'input', content: 'run one turn' }, BACKGROUND_CONTEXT)
    await conv.waitForIdle(BACKGROUND_CONTEXT)

    await sleep(150)
    const frozen = lives.length
    await sleep(120)
    assert.equal(lives.length, frozen)
    for (let i = 1; i < lives.length; i += 1) assert.ok(lives[i]!.updatedAt - lives[i - 1]!.updatedAt >= 60)
    assert.ok(lives.every((f) => f.conversationId === id))
  })

  it('stopObserving clears timers and emits zero ghost entry/live events', async (t) => {
    const { tracker, createConv, entries, lives } = await openCollected(t)
    const { conv, id } = await createConv()
    await tracker.observe(id)
    await conv.submit({ type: 'write', entry: { kind: 'helmx.note', data: { n: 2 } } }, BACKGROUND_CONTEXT)
    await waitFor(() => entries.length === 1, 5_000)
    tracker.stopObserving(id)
    const eAfter = entries.length
    const lAfter = lives.length
    await conv.submit({ type: 'write', entry: { kind: 'helmx.note', data: { n: 3 } } }, BACKGROUND_CONTEXT)
    await sleep(150)
    assert.ok(entries.length === eAfter && lives.length === lAfter)
  })

  it('preserves meta into turn_settled and hits submissionIndex on markConsumed with zero post-settle leaks', async (t) => {
    const committed: string[] = []
    const settled: Array<{ inputs: Array<{ id: string; meta?: Record<string, unknown> }> }> = []
    const sdk = await openSdkHarness(allocTempDir(t, 'helmx-timeline-meta-'), {
      onInputCommitted: (_cid, input) => committed.push(input.id),
      onTurnSettled: (p) => { settled.push(p as { inputs: Array<{ id: string; meta?: Record<string, unknown> }> }) },
    })
    t.onTestFinished(() => sdk.close())

    const { conv, id } = await sdk.createConv({})
    await sdk.tracker.observe(id)
    sdk.faux.setResponses([fauxAssistantMessage('ok')])
    const meta = { from: 'superagent', turn: 3 }
    sdk.tracker.registerInput(id, { id: 'm-1', text: 'prompt carrying meta', origin: 'agent', createdAt: 2, meta })
    const sub = await conv.submit(
      { type: 'input', content: 'prompt carrying meta', entry: { kind: 'helmx.input', data: { id: 'm-1', text: 'prompt carrying meta', origin: 'agent', createdAt: 2, meta } }, requestId: 'm-1' },
      BACKGROUND_CONTEXT,
    )
    sdk.tracker.bindSubmission(id, 'm-1', sub.id as number)
    await conv.waitForIdle(BACKGROUND_CONTEXT)
    await waitFor(() => settled.length >= 1, 5_000)

    assert.deepEqual(committed, ['m-1'])
    assert.deepEqual(settled[0]!.inputs.map((i) => i.id), ['m-1'])
    assert.deepEqual(settled[0]!.inputs[0]!.meta, meta)
    const mirror = sdk.tracker.mirrors.get(id)
    assert.ok((mirror?.trackedInputs.size ?? 0) === 0 && (mirror?.submissionIndex.size ?? 0) === 0)
  })

  it('ConversationSummary.lastEntryId tracks latest visible entry across observe, turn, system-only write, reset, and restart', async (t) => {
    const dir = allocTempDir(t, 'helmx-timeline-last-entry-')
    let expectedVisibleId = 0
    let convId = 0
    {
      const emitted: Array<{ lastEntryId?: number }> = []
      await withResource(openSdkHarness(dir, { onSummaryChanged: (s) => emitted.push({ lastEntryId: s.lastEntryId }) }), async (sdk) => {
        sdk.faux.setResponses([fauxAssistantMessage('hello back')])
        const { conv, id } = await sdk.createConv({})
        convId = id
        const latestVisible = async () => {
          const view = await conv.entries({ order: 'ascending' }, 50, undefined, BACKGROUND_CONTEXT)
          return Number([...view.items].reverse().find((e) => e.kind !== 'pi.system')!.id)
        }

        // Hidden pi.system before observe keeps lastEntryId at 0.
        await conv.submit({ type: 'write', entry: { kind: 'pi.system', data: { content: 'boot prompt' } } }, BACKGROUND_CONTEXT)
        await sdk.tracker.observe(id)
        assert.equal(sdk.tracker.summaryOf(id)?.lastEntryId, 0)
        assert.equal(summaryOf({ meta: sdk.store.getConv(id)!, status: 'idle', pendingAskCount: 0 }).lastEntryId, 0)

        // Visible turn advances lastEntryId.
        await conv.submit({ type: 'input', content: 'hi', entry: { kind: 'helmx.input', data: { id: 'le-1', text: 'hi', origin: 'human', createdAt: 10 } }, requestId: 'le-1' }, BACKGROUND_CONTEXT)
        await conv.waitForIdle(BACKGROUND_CONTEXT)
        expectedVisibleId = await latestVisible()
        await waitFor(() => sdk.tracker.summaryOf(id)?.lastEntryId === expectedVisibleId, 5_000)
        assert.equal(summaryOf({ meta: sdk.store.getConv(id)!, status: 'idle', pendingAskCount: 0 }).lastEntryId, expectedVisibleId)
        assert.ok(emitted.some((s) => s.lastEntryId === expectedVisibleId))

        // Hidden pi.system while idle must NOT advance lastEntryId.
        await conv.submit({ type: 'write', entry: { kind: 'pi.system', data: { content: 'hidden update' } } }, BACKGROUND_CONTEXT)
        await sleep(80)
        assert.equal(sdk.tracker.summaryOf(id)?.lastEntryId, expectedVisibleId)

        // Visible pi.reset while idle advances lastEntryId.
        await conv.submit({ type: 'write', entry: { kind: 'pi.reset', data: { handoff: 'fresh' } } }, BACKGROUND_CONTEXT)
        expectedVisibleId = await latestVisible()
        await waitFor(() => sdk.tracker.summaryOf(id)?.lastEntryId === expectedVisibleId, 5_000)
        assert.equal(summaryOf({ meta: sdk.store.getConv(id)!, status: 'idle', pendingAskCount: 0 }).lastEntryId, expectedVisibleId)
        await sdk.store.flushPublic()
      })
    }

    // Reopen and verify persisted lastEntryId.
    const sdk2 = await openSdkHarness(dir)
    t.onTestFinished(() => sdk2.close())
    await sdk2.tracker.observe(convId)
    assert.equal(summaryOf({ meta: sdk2.store.getConv(convId)!, status: 'idle', pendingAskCount: 0 }).lastEntryId, expectedVisibleId)
    assert.equal(sdk2.tracker.summaryOf(convId)?.lastEntryId, expectedVisibleId)
  })

  it('deduplicates onAssistantText by entryId across snapshots, skips history on adoptInitial, and resets on rewind invalidation', async (t) => {
    const indexed: Array<{ id: number; entryId: number; text: string }> = []
    const sdk = await openSdkHarness(allocTempDir(t, 'helmx-timeline-fts-'), {
      onAssistantText: (cid, entryId, text) => {
        indexed.push({ id: cid, entryId, text })
      },
    })
    t.onTestFinished(() => sdk.close())

    const { conv, id } = await sdk.createConv({})
    // Turn 1 before observe: creates historical pi.assistant.
    sdk.faux.setResponses([fauxAssistantMessage('historical answer from turn 1')])
    await conv.submit({ type: 'input', content: 'turn 1' }, BACKGROUND_CONTEXT)
    await conv.waitForIdle(BACKGROUND_CONTEXT)

    await sdk.tracker.observe(id)
    assert.equal(indexed.length, 0)
    assert.equal(await sdk.tracker.getLastAssistantText(id), 'historical answer from turn 1')

    // Turn 2 multi-chunk streaming + extra writes: onAssistantText fires once per committed entryId.
    sdk.faux.setResponses([fauxAssistantMessage('turn 2 streaming answer ' + 'word '.repeat(200))])
    await conv.submit({ type: 'input', content: 'turn 2' }, BACKGROUND_CONTEXT)
    await conv.waitForIdle(BACKGROUND_CONTEXT)
    await waitFor(() => indexed.length >= 1, 5_000)

    await conv.submit({ type: 'write', entry: { kind: 'helmx.note', data: { ping: 1 } } }, BACKGROUND_CONTEXT)
    await conv.submit({ type: 'write', entry: { kind: 'helmx.note', data: { ping: 2 } } }, BACKGROUND_CONTEXT)
    await sleep(80)

    assert.equal(indexed.length, 1)
    assert.equal(new Set(indexed.map((i) => i.entryId)).size, 1)
    const entryId = indexed[0]!.entryId
    await conv.submit({ type: 'write', entry: { kind: 'helmx.rewind', data: { fromEntryId: entryId, throughEntryId: entryId } } }, BACKGROUND_CONTEXT)
    assert.equal(await sdk.tracker.getLastAssistantText(id), undefined)
  })
})
