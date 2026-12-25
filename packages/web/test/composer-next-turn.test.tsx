/**
 * Composer + ModelPicker one-turn model/thinking override & runtimeModelOverride DOM tests.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test, vi } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationSummary, ModelTierCatalogEntry } from '@helmx/protocol'
import { actClick, actEvent, actKey, ensureHappyDom, flushMacrotask, resetHappyDom, waitForCondition, type MountedDomRoot } from './helpers/dom-harness.js'
import { withApiStubs } from './helpers/fetch-stub.js'
import { makeConversation } from './helpers/fixtures.js'
import { findVisibleComposerEditor, readComposerText, setComposerText, waitForComposerEditor } from './helpers/composer-editor-harness.js'

ensureHappyDom()

const { withStoreRoot } = await import('./helpers/host-store.js')
const { makeTestStore } = await import('./helpers/store.js')
const { conversationsApi } = await import('../src/lib/api.js')
const { Composer } = await import('../src/conversation/Composer.js')
const e = React.createElement

const BASE_MODELS = [
  { id: 'external/ValetVipImageModel1', provider: 'external', modelId: 'ValetVipImageModel1', label: 'DeepSeek-V4.1-Flash', available: true, thinkingLevels: ['off'] },
  { id: 'faux/glm-4.6', provider: 'faux', modelId: 'glm-4.6', available: true, thinkingLevels: ['off', 'low', 'high'] },
  { id: 'anthropic/claude-opus-4-6', provider: 'anthropic', modelId: 'claude-opus-4-6', available: true, thinkingLevels: ['off', 'medium', 'max'] },
  { id: 'anthropic/claude-3-7-sonnet', provider: 'anthropic', modelId: 'claude-3-7-sonnet', available: true, thinkingLevels: ['off', 'high'] },
]
const TEST_TIERS: ModelTierCatalogEntry[] = [
  { id: 'claude-auto', model: 'anthropic/claude-3-7-sonnet', available: true, thinkingLevel: 'high', thinkingLevels: ['off', 'high'], description: 'Auto' },
]
const makeConv = (id: number, patch: Partial<ConversationSummary> = {}): ConversationSummary =>
  makeConversation(id, { title: `会话 ${id}`, cwd: '/tmp', model: 'faux/glm-4.6', thinkingLevel: 'low', createdAt: 0, updatedAt: 0, ...patch })

const draftAddress = (id: number) => ({ owner: 'host', key: 'composer-draft', scopeKey: `conv:${id}` })
const render = (conversation: ConversationSummary, prefill: React.ComponentProps<typeof Composer>['prefill'] = null) => e(Composer, { conversation, prefill })
function controls({ host, rerender }: MountedDomRoot, store: ReturnType<typeof makeTestStore>, id: number) {
  const ta = () => findVisibleComposerEditor(host)!
  return {
    host, ta,
    readSavedText: () => store.uiState.get(draftAddress(id), { text: '' }, { tier: 'session' }).text,
    queueInput: () => act(() => store.updateLive(live => ({ ...live, conversationLives: {
      [id]: { conversationId: id, updatedAt: 1, text: '', tools: [], queuedInputs: [
        { id: 'queued', submissionId: 1, mode: 'followUp', origin: 'human', text: 'already queued', createdAt: 1 },
      ] },
    } }))),
    rerender: (...args: Parameters<typeof render>) => rerender(render(...args)),
    send: async (text: string, init?: KeyboardEventInit) => {
      act(() => setComposerText(ta(), text))
      await actKey(ta(), 'Enter', init)
    },
  }
}

async function withComposerApp(
  initialConv: ConversationSummary,
  run: (h: ReturnType<typeof controls>, api: ReturnType<typeof modelApi>) => Promise<void>,
  extraTiers: ModelTierCatalogEntry[] = [], savedText?: string,
) {
  const api = modelApi()
  const store = makeTestStore({
    conversations: [initialConv], models: BASE_MODELS,
    ...(extraTiers.length > 0 ? { modelDefaults: { modelTiers: extraTiers } } : {}),
    primaryTarget: { kind: 'conversation', conversationId: initialConv.id },
  })
  if (savedText !== undefined) store.uiState.set(draftAddress(initialConv.id), { text: savedText, references: [], updatedAt: 1 }, { tier: 'session' })
  await withApiStubs(conversationsApi, api.stubs, () => withStoreRoot(store, render(initialConv), async mounted => {
    await waitForComposerEditor(mounted.host)
    await run(controls(mounted, store, initialConv.id), api)
  }))
}

const openPopover = (host: HTMLElement): HTMLElement => {
  act(() => host.querySelector<HTMLButtonElement>('button.composer-model-button')!.click())
  return document.body.querySelector<HTMLElement>('.composer-model-popover')!
}
const findTempTab = (pop: HTMLElement) => [...pop.querySelectorAll<HTMLButtonElement>('[role="radio"], button')].find((b) => b.textContent?.trim() === 'Temp')!
const findRow = (pop: HTMLElement, model: string) => [...pop.querySelectorAll<HTMLElement>('.composer-model-row')].find((el) => el.querySelector<HTMLButtonElement>('.composer-model-row-main')?.title.includes(model))!
const pickTemp = async (host: HTMLElement, model: string, level?: string) => {
  const pop = openPopover(host)
  act(() => findTempTab(pop).click())
  const row = findRow(pop, model)
  const target = level ? [...row.querySelectorAll<HTMLButtonElement>('.composer-model-level-chip')].find((b) => b.textContent?.trim() === level)! : row.querySelector<HTMLButtonElement>('.composer-model-row-main')!
  await actClick(target)
}
const assertTempBadge = (host: HTMLElement) => {
  const b = host.querySelector<HTMLElement>('button.composer-model-button .composer-model-temp-badge')!
  assert.ok(b !== null && b.textContent?.trim() === 'Temp' && b.classList.contains('badge-neutral') && !b.classList.contains('badge-accent'))
}
const labelAndLevel = (host: HTMLElement) => [host.querySelector('.composer-model-label')?.textContent?.trim(), host.querySelector('.composer-model-level')?.textContent?.trim()]

function modelApi() {
  const submitInput = vi.fn<typeof conversationsApi.submitInput>().mockResolvedValue({ submissionId: 1, status: 'accepted' })
  const patch = vi.fn<typeof conversationsApi.patch>(async id => makeConv(id))
  return { stubs: { submitInput, rewrite: submitInput, patch }, submits: submitInput.mock.calls, patches: patch.mock.calls }
}

describe('Composer one-turn override & runtimeModelOverride', () => {
  afterEach(() => resetHappyDom())

  test('stages Temp override, clears via X, forwards on send, preserves on error, clears on conv switch, and shows concrete baseline', async () => {
    await withComposerApp(makeConv(1, { modelOverride: 'faux/glm-4.6' }), async (h, api) => {
      await pickTemp(h.host, 'anthropic/claude-opus-4-6', 'max')
      assert.equal(api.patches.length, 0)
      assert.ok(h.host.querySelector('.composer-picker-root.composer-model-has-next-turn') !== null)
      assertTempBadge(h.host)
      assert.deepEqual(labelAndLevel(h.host), ['claude-opus-4-6', '· max'])
      const t1 = h.host.querySelector<HTMLButtonElement>('button.composer-model-button')!.title
      assert.ok(t1.includes('anthropic/claude-opus-4-6') && t1.includes('faux/glm-4.6'))

      await actClick(h.host.querySelector<HTMLButtonElement>('button.composer-model-next-turn-clear')!)
      assert.ok(h.host.querySelector('.composer-model-temp-badge') === null)
      assert.deepEqual(labelAndLevel(h.host), ['glm-4.6', '· low'])

      await pickTemp(h.host, 'anthropic/claude-3-7-sonnet')
      await h.send('一轮临时模型测试')
      assert.deepEqual(api.submits[0]?.[1], { text: '一轮临时模型测试', model: 'anthropic/claude-3-7-sonnet' })
      assert.ok(h.host.querySelector('.composer-model-temp-badge') === null && labelAndLevel(h.host)[0] === 'glm-4.6')

      // Failure preserves staged override; conv switch clears it
      api.stubs.submitInput.mockRejectedValueOnce(new Error('network glitch'))
      await pickTemp(h.host, 'anthropic/claude-opus-4-6', 'medium')
      await h.send('失败保留测试')
      assert.ok(readComposerText(h.ta()) === '失败保留测试' && h.host.querySelector('.composer-model-temp-badge') !== null)

      await h.rerender(makeConv(2, { model: 'anthropic/claude-3-7-sonnet' }))
      assert.ok(h.host.querySelector('.composer-model-temp-badge') === null && labelAndLevel(h.host)[0] === 'claude-3-7-sonnet')

      // Concrete baseline without modelOverride or tier
      await pickTemp(h.host, 'anthropic/claude-opus-4-6', 'max')
      const t2 = h.host.querySelector<HTMLButtonElement>('button.composer-model-button')!.title
      assert.ok(t2.includes('anthropic/claude-opus-4-6') && t2.includes('baseline: anthropic/claude-3-7-sonnet') && !t2.includes('baseline: default'))
    })
  })

  test('right-click and shortcut open the same model picker with Temp selected', async () => {
    await withComposerApp(makeConv(1), async (h, api) => {
      const trigger = h.host.querySelector<HTMLButtonElement>('.composer-model-button')!
      const picker = () => document.querySelector<HTMLElement>('.composer-model-popover')
      const rightClick = () => actEvent(trigger, new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }))
      const shortcut = async () => {
        const event = new CustomEvent('helmx:shortcut', { cancelable: true, detail: { action: 'toggle-next-turn-picker', panel: 'primary' } })
        await actEvent(window, event)
        assert.equal(event.defaultPrevented, true)
      }
      const rowNames = (root: HTMLElement) => [...root.querySelectorAll('.composer-model-row-name')].map((el) => el.textContent)
      const standard = openPopover(h.host)
      const names = rowNames(standard)
      assert.equal(standard.dataset.mode, 'default')
      assert.deepEqual(names, ['tier/claude-auto', ...BASE_MODELS.map((model) => model.label ?? model.modelId)])
      await actKey(standard.querySelector('input'), 'Escape')
      await rightClick()
      const temporaryPicker = () => {
        const pop = picker()!
        assert.equal(pop.dataset.mode, 'next-turn')
        assert.deepEqual(rowNames(pop), names)
        assert.ok(document.activeElement === pop.querySelector('input[aria-label="Search models"]'))
        return pop
      }
      const temporary = temporaryPicker()
      const tier = findRow(temporary, 'tier/claude-auto')
      assert.match(tier.textContent ?? '', /claude-3-7-sonnet.*high/)
      await actClick(tier.querySelector('.composer-model-row-main'))
      assert.ok(picker() === null)
      assertTempBadge(h.host)
      await waitForCondition(() => document.activeElement === h.ta())
      await h.send('用档位发送')
      assert.deepEqual(api.submits[0]?.[1], { text: '用档位发送', model: 'tier/claude-auto' })

      await shortcut()
      temporaryPicker()
      await shortcut()
      assert.ok(picker() === null)
      const regular = openPopover(h.host)
      assert.equal(regular.dataset.mode, 'default')
      await shortcut()
      await flushMacrotask()
      assert.ok(picker() === regular)
      assert.equal(regular.getAttribute('data-mode'), 'next-turn')
      await h.rerender(makeConv(1, { status: 'working' }))
      assert.equal(picker()?.dataset.mode, 'next-turn')
      await actKey(picker()!.querySelector('input'), 'Escape')
      assert.deepEqual(api.patches, [])

      await h.rerender(makeConv(1))
      await rightClick()
      const outside = document.createElement('input')
      document.body.append(outside)
      try {
        await act(async () => outside.focus())
        await flushMacrotask()
        assert.ok(picker() === null)
        assert.ok(document.activeElement === outside)
      } finally { outside.remove() }
    }, [
      ...TEST_TIERS,
      { ...TEST_TIERS[0]!, id: 'disabled-tier', disabled: true },
      { ...TEST_TIERS[0]!, id: 'unavailable-tier', available: false },
    ])
  })

  test('Shift selection stages the model and thinking without changing the session', async () => {
    await withComposerApp(makeConv(1), async (h, api) => {
      const pop = openPopover(h.host)
      const row = findRow(pop, 'anthropic/claude-opus-4-6')
      const level = [...row.querySelectorAll('button')].find((button) => button.textContent === 'max')
      await actClick(level, { shiftKey: true })
      assertTempBadge(h.host)
      assert.deepEqual(labelAndLevel(h.host), ['claude-opus-4-6', '· max'])
      await actClick(h.host.querySelector('.composer-model-next-turn-clear'))

      const search = openPopover(h.host).querySelector('input[aria-label="Search models"]')
      await actKey(search, 'ArrowDown')
      await actKey(search, 'ArrowUp')
      await actKey(search, 'ArrowLeft')
      await actKey(search, 'Enter', { shiftKey: true })
      assertTempBadge(h.host)
      assert.deepEqual(api.patches, [])

      await h.rerender(makeConv(1, { status: 'working' }))
      const busyRow = findRow(openPopover(h.host), 'anthropic/claude-opus-4-6')
      await actClick(busyRow.querySelector('.composer-model-row-main'), { shiftKey: true })
      assert.deepEqual(api.patches, [])
      assertTempBadge(h.host)
    })
  })

  test('touch hold opens the Temp tab and cancels on movement', async () => {
    await withComposerApp(makeConv(1), async (h) => {
      const trigger = h.host.querySelector<HTMLButtonElement>('.composer-model-button')!
      const touch = (type: string, clientX: number) => actEvent(trigger, new PointerEvent(type, {
        pointerType: 'touch', isPrimary: true, bubbles: true, cancelable: true, clientX,
      }))
      const picker = () => document.querySelector<HTMLElement>('.composer-model-popover')
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        await touch('pointerdown', 20)
        await touch('pointermove', 40)
        act(() => vi.advanceTimersByTime(500))
        assert.ok(picker() === null)
        await touch('pointerup', 40)
        await touch('pointerdown', 20)
        act(() => vi.advanceTimersByTime(500))
        assert.equal(picker()?.dataset.mode, 'next-turn')
        await touch('pointerup', 20)
        const releaseMouseDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
        await actEvent(trigger, releaseMouseDown)
        assert.equal(releaseMouseDown.defaultPrevented, true)
        const row = findRow(picker()!, 'anthropic/claude-opus-4-6')
        const level = [...row.querySelectorAll('button')].find((button) => button.textContent === 'max')!
        await actClick(level, { detail: 1 })
        assert.equal(picker()?.dataset.mode, 'next-turn')
        await actEvent(level, new PointerEvent('pointerdown', { pointerType: 'touch', bubbles: true }))
        await actClick(level, { detail: 1 })
        assert.ok(picker() === null)
        assertTempBadge(h.host)
        assert.deepEqual(labelAndLevel(h.host), ['claude-opus-4-6', '· max'])
      } finally { vi.useRealTimers() }
    }, TEST_TIERS)
  })

  test('keeps the staged model through running, approval and compaction, then sends it manually', async () => {
    await withComposerApp(makeConv(1, { status: 'working' }), async (h, api) => {
      const model = 'anthropic/claude-opus-4-6'
      await pickTemp(h.host, model, 'max')
      await h.send('审查草稿')
      await actKey(h.ta(), 'Enter', { ctrlKey: true })
      assert.ok(h.host.querySelector<HTMLButtonElement>('button[aria-label="Wait for the current turn to finish before sending with this model"]')?.disabled)
      assert.equal(api.submits.length, 0)
      assertTempBadge(h.host)

      await h.rerender(makeConv(1, { pendingAskCount: 1 }))
      await actKey(h.ta(), 'Enter')
      await h.rerender(makeConv(1, { contextUsage: { tokens: 1000, contextWindow: 8000, compacting: true } }))
      await actKey(h.ta(), 'Enter')
      assert.equal(api.submits.length, 0)
      assert.equal(readComposerText(h.ta()), '审查草稿')
      assertTempBadge(h.host)

      await h.rerender(makeConv(1, { status: 'idle' }))
      await actKey(h.ta(), 'Enter')
      assert.deepEqual(api.submits[0]?.[1], { text: '审查草稿', model, thinkingLevel: 'max' })
      assert.ok(h.host.querySelector('.composer-model-temp-badge') === null)

      await h.rerender(makeConv(1, { ownedBy: 'helmx' }), { text: '重编历史', entryId: 99, tick: 1 })
      await pickTemp(h.host, model, 'max')
      await actKey(h.ta(), 'Enter')
      assert.partialDeepStrictEqual(api.submits[1]?.[1], { entryId: 99, model, thinkingLevel: 'max' })
    })
  })

  test('blocks a temporary send with an idle retained queue and restores ordinary sends when cleared', async () => {
    await withComposerApp(makeConv(1, { status: 'working' }), async (h, api) => {
      await pickTemp(h.host, 'anthropic/claude-opus-4-6', 'max')
      act(() => setComposerText(h.ta(), '保留草稿'))
      h.queueInput()
      await h.rerender(makeConv(1, { status: 'idle' }))
      await actKey(h.ta(), 'Enter')
      assert.equal(api.submits.length, 0)
      assertTempBadge(h.host)
      assert.equal(readComposerText(h.ta()), '保留草稿')
      await h.rerender(makeConv(1, { status: 'working' }))
      await actClick(h.host.querySelector('button.composer-model-next-turn-clear'))
      await actKey(h.ta(), 'Enter')
      assert.deepEqual(api.submits[0]?.[1], { text: '保留草稿', whenBusy: 'steer' })
      await h.send('普通排队', { ctrlKey: true })
      assert.deepEqual(api.submits[1]?.[1], { text: '普通排队', whenBusy: 'followUp' })
    })
  })

  test('重新显示保活的空输入框时保留另一个面板刚保存的草稿', async () => {
    const conversation = makeConv(1)
    const store = makeTestStore({ conversations: [conversation], models: BASE_MODELS })
    const address = { owner: 'host', key: 'composer-draft', scopeKey: 'conv:1' }
    const pane = (mode: 'visible' | 'hidden') => <React.Activity mode={mode}><Composer conversation={conversation} prefill={null} /></React.Activity>
    await withStoreRoot(store, pane('visible'), async m => {
      await waitForComposerEditor(m.host)
      await m.rerender(pane('hidden'))
      store.uiState.set(address, { text: '来自右栏', references: [], updatedAt: 1 }, { tier: 'session' })
      await m.rerender(pane('visible'))
      assert.equal(store.uiState.get(address, { text: '' }, { tier: 'session' }).text, '来自右栏')
      await actClick(m.host.querySelector('.composer-session-draft-banner button'))
      assert.equal(readComposerText(findVisibleComposerEditor(m.host)!), '来自右栏')
    })
  })

  test('selecting a model before restoring a saved draft preserves its text', async () => {
    await withComposerApp(makeConv(1), async (h) => {
      const banner = h.host.querySelector('.composer-session-draft-banner')!
      await pickTemp(h.host, 'anthropic/claude-opus-4-6', 'max')
      assert.equal(h.readSavedText(), '上次保留的正文')
      await actClick(banner.querySelector('button'))
      assert.equal(readComposerText(h.ta()), '上次保留的正文')
      assertTempBadge(h.host)
    }, [], '上次保留的正文')
  })

  test('composer uses catalog labels for current, staged and runtime models while preserving the full reference in titles', async () => {
    const ref = 'external/ValetVipImageModel1'
    const label = 'DeepSeek-V4.1-Flash'
    await withComposerApp(makeConv(1, { model: ref }), async (h) => {
      const btn = h.host.querySelector<HTMLButtonElement>('button.composer-model-button')!
      assert.equal(labelAndLevel(h.host)[0], label)
      assert.ok(btn.title.includes(`${label} (${ref})`))
      await h.rerender(makeConv(1, { model: ref, runtimeModelOverride: true, modelOverride: 'faux/glm-4.6' }))
      assert.ok(btn.title.includes(`${label} (${ref})`) && btn.getAttribute('aria-label')?.includes(label))
      await h.rerender(makeConv(1))
      await pickTemp(h.host, ref)
      assert.equal(labelAndLevel(h.host)[0], label)
      assert.ok(btn.title.includes(`${label} (${ref})`) && btn.title.includes('faux/glm-4.6'))
    })
  })

  test('runtimeModelOverride indicator, PATCH promotion, tier modelOverride & effectiveModelRef hover titles', async () => {
    await withComposerApp(makeConv(1, { model: 'anthropic/claude-opus-4-6', modelOverride: 'faux/glm-4.6', runtimeModelOverride: true, thinkingLevel: 'max' }), async (h, api) => {
      const btn = () => h.host.querySelector<HTMLButtonElement>('button.composer-model-button')!
      const root = h.host.querySelector<HTMLElement>('.composer-picker-root[data-runtime-override="true"]')!
      assert.ok(root !== null && !root.classList.contains('composer-model-has-next-turn') && h.host.querySelector('button.composer-model-next-turn-clear') === null)
      assertTempBadge(h.host)
      assert.deepEqual(labelAndLevel(h.host), ['claude-opus-4-6', '· max'])
      assert.ok(btn().title.includes('anthropic/claude-opus-4-6') && btn().title.includes('faux/glm-4.6'))
      assert.ok((btn().getAttribute('aria-label') ?? '').includes('claude-opus-4-6') && (btn().getAttribute('aria-label') ?? '').includes('glm-4.6'))

      await actClick(findRow(openPopover(h.host), 'anthropic/claude-opus-4-6').querySelector<HTMLButtonElement>('.composer-model-row-main')!)
      assert.deepEqual(api.patches, [[1, { model: 'anthropic/claude-opus-4-6' }]])

      await h.rerender(makeConv(1, { model: 'anthropic/claude-opus-4-6', runtimeModelOverride: true, thinkingLevel: 'max' }))
      assertTempBadge(h.host)
      assert.ok(btn().title.includes('profile/global default'))

      for (const ref of [{ modelOverride: 'tier/claude-auto' }, { effectiveModelRef: 'tier/claude-auto' }]) {
        await h.rerender(makeConv(1, { model: 'anthropic/claude-3-7-sonnet', thinkingLevel: 'high', ...ref }))
        assert.ok(h.host.querySelector('.composer-picker-root[data-runtime-override="true"]') === null && h.host.querySelector('.composer-model-temp-badge') === null)
        assert.deepEqual(labelAndLevel(h.host), ['claude-3-7-sonnet', '· high'])
        assert.ok(btn().title.includes('tier/claude-auto (anthropic/claude-3-7-sonnet)'))
      }

      for (const [modelOverride, baseline] of [[undefined, 'profile/global default'], ['tier/base', 'baseline: tier/base']] as const) {
        await h.rerender(makeConv(1, { model: 'anthropic/claude-opus-4-6', modelOverride, effectiveModelRef: 'tier/claude-auto', runtimeModelOverride: true, thinkingLevel: 'max' }))
        assert.deepEqual(labelAndLevel(h.host), ['claude-opus-4-6', '· max'])
        assert.ok(btn().title.includes('tier/claude-auto (anthropic/claude-opus-4-6)') && btn().title.includes(baseline))
        assert.ok(h.host.querySelector('.composer-picker-root[data-runtime-override="true"]') !== null && h.host.querySelector('button.composer-model-next-turn-clear') === null)
        assertTempBadge(h.host)
      }
    }, TEST_TIERS)
  })
})
