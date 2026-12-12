/**
 * Composer + ModelPicker one-turn model/thinking override & runtimeModelOverride DOM tests.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationSummary, ModelTierCatalogEntry } from '@helmx/protocol'
import { actClick, actKey, ensureHappyDom, mountDomRoot, resetHappyDom } from './helpers/dom-harness.js'
import { makeConversation } from './helpers/fixtures.js'
import {
  findVisibleComposerEditor,
  readComposerText,
  setComposerText,
  waitForComposerEditor,
} from './helpers/composer-editor-harness.js'

ensureHappyDom()
Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })

const { HostStoreProviders } = await import('./helpers/host-store.js')
const { makeTestStore } = await import('./helpers/store.js')
const { conversationsApi } = await import('../src/lib/api.js')
const { Composer } = await import('../src/conversation/Composer.js')
const e = React.createElement

type TestModelList = NonNullable<NonNullable<Parameters<typeof makeTestStore>[0]>['models']>
const BASE_MODELS: TestModelList = [
  { id: 'faux/glm-4.6', provider: 'faux', modelId: 'glm-4.6', available: true, thinkingLevels: ['off', 'low', 'high'] },
  {
    id: 'anthropic/claude-opus-4-6',
    provider: 'anthropic',
    modelId: 'claude-opus-4-6',
    available: true,
    thinkingLevels: ['off', 'medium', 'max'],
  },
  {
    id: 'anthropic/claude-3-7-sonnet',
    provider: 'anthropic',
    modelId: 'claude-3-7-sonnet',
    available: true,
    thinkingLevels: ['off', 'high'],
  },
]
const TEST_TIERS: ModelTierCatalogEntry[] = [
  {
    id: 'claude-auto',
    model: 'anthropic/claude-3-7-sonnet',
    available: true,
    thinkingLevel: 'high',
    thinkingLevels: ['off', 'high'],
    description: 'Auto',
  },
]
const makeConv = (id: number, patch: Partial<ConversationSummary> = {}): ConversationSummary =>
  makeConversation(id, { title: `会话 ${id}`, cwd: '/tmp', model: 'faux/glm-4.6', thinkingLevel: 'low', createdAt: 0, updatedAt: 0, ...patch })

async function mountComposerApp(initialConv: ConversationSummary, extraTiers: ModelTierCatalogEntry[] = []) {
  const store = makeTestStore({
    conversations: [initialConv],
    models: BASE_MODELS,
    ...(extraTiers.length > 0 ? { modelDefaults: { modelTiers: extraTiers } } : {}),
    primaryTarget: { kind: 'conversation', conversationId: initialConv.id },
  })
  const tree = (conv: ConversationSummary, prefill: React.ComponentProps<typeof Composer>['prefill'] = null) =>
    e(HostStoreProviders, { value: store }, e(Composer, { conversation: conv, prefill }))
  const m = await mountDomRoot(tree(initialConv))
  await waitForComposerEditor(m.host)
  return {
    host: m.host,
    store,
    rerender: (nextConv: ConversationSummary, prefill: React.ComponentProps<typeof Composer>['prefill'] = null) =>
      m.rerender(tree(nextConv, prefill)),
    ta: () => findVisibleComposerEditor(m.host)!,
    unmount: m.unmount,
  }
}

const openModelPopover = (host: HTMLElement): HTMLElement => {
  const btn = host.querySelector<HTMLButtonElement>('button.composer-model-button')!
  assert.ok(btn !== null)
  act(() => btn.click())
  const popover = document.body.querySelector<HTMLElement>('.composer-model-popover')!
  assert.ok(popover !== null)
  return popover
}
const findTempTab = (popover: HTMLElement): HTMLButtonElement =>
  [...popover.querySelectorAll<HTMLButtonElement>('[role="radio"], button')]
    .find((b) => b.textContent?.trim() === 'Temp')!
const findRow = (popover: HTMLElement, canonicalModel: string): HTMLElement =>
  [...popover.querySelectorAll<HTMLElement>('.composer-model-row')].find((el) =>
    el.querySelector<HTMLButtonElement>('.composer-model-row-main')?.title.includes(canonicalModel),
  )!
const findLevelChip = (row: HTMLElement, level: string): HTMLButtonElement =>
  [...row.querySelectorAll<HTMLButtonElement>('.composer-model-level-chip')]
    .find((b) => b.textContent?.trim() === level)!

const assertTempBadge = (host: HTMLElement): void => {
  const badge = host.querySelector<HTMLElement>('button.composer-model-button .composer-model-temp-badge')!
  assert.ok(badge !== null && badge.textContent?.trim() === 'Temp')
  assert.equal(badge.classList.contains('badge-neutral'), true)
  assert.equal(badge.classList.contains('badge-accent'), false)
}

function stubComposerApis(opts?: { submitError?: Error }) {
  const origSubmit = conversationsApi.submitInput
  const origPatch = conversationsApi.patch
  const submits: Array<{ id: number; body: Record<string, unknown> }> = []
  const patches: Array<{ id: number; body: Record<string, unknown> }> = []
  conversationsApi.submitInput = (async (id: number, body: Record<string, unknown>) => {
    submits.push({ id, body })
    if (opts?.submitError !== undefined) throw opts.submitError
    return { submissionId: 'sub-1', status: 'dispatched' }
  }) as unknown as typeof conversationsApi.submitInput
  conversationsApi.patch = (async (id: number, body: Record<string, unknown>) => {
    patches.push({ id, body })
    return makeConv(id)
  }) as unknown as typeof conversationsApi.patch
  return {
    submits,
    patches,
    restore: () => {
      conversationsApi.submitInput = origSubmit
      conversationsApi.patch = origPatch
    },
  }
}

describe('Composer one-turn override & runtimeModelOverride', () => {
  afterEach(() => {
    resetHappyDom()
  })

  test('stages nextTurnMode in popover, allows X clear, forwards { model, thinkingLevel } on send, and clears on success', async () => {
    const api = stubComposerApis()
    const h = await mountComposerApp(makeConv(1, { modelOverride: 'faux/glm-4.6' }))
    try {
      const popover = openModelPopover(h.host)
      act(() => findTempTab(popover).click())
      await actClick(findLevelChip(findRow(popover, 'anthropic/claude-opus-4-6'), 'max'))

      assert.equal(api.patches.length, 0)
      assert.ok(h.host.querySelector('.composer-picker-root.composer-model-has-next-turn') !== null)
      assertTempBadge(h.host)
      assert.equal(h.host.querySelector('.composer-model-label')?.textContent?.trim(), 'claude-opus-4-6')
      assert.equal(h.host.querySelector('.composer-model-level')?.textContent?.trim(), '· max')
      const title = h.host.querySelector<HTMLButtonElement>('button.composer-model-button')?.title ?? ''
      assert.ok(title.includes('anthropic/claude-opus-4-6') && title.includes('faux/glm-4.6'))

      await actClick(h.host.querySelector<HTMLButtonElement>('button.composer-model-next-turn-clear')!)
      assert.ok(h.host.querySelector('.composer-model-temp-badge') === null)
      assert.equal(h.host.querySelector('.composer-model-label')?.textContent?.trim(), 'glm-4.6')
      assert.equal(h.host.querySelector('.composer-model-level')?.textContent?.trim(), '· low')

      const popover2 = openModelPopover(h.host)
      act(() => findTempTab(popover2).click())
      await actClick(findRow(
        popover2,
        'anthropic/claude-3-7-sonnet',
      ).querySelector<HTMLButtonElement>('.composer-model-row-main')!)
      act(() => setComposerText(h.ta(), '一轮临时模型测试'))
      await actKey(h.ta(), 'Enter')
      assert.equal(api.submits.length, 1)
      assert.deepEqual(
        api.submits[0]?.body,
        { text: '一轮临时模型测试', origin: 'human', model: 'anthropic/claude-3-7-sonnet' },
      )
      assert.ok(h.host.querySelector('.composer-model-temp-badge') === null)
      assert.equal(h.host.querySelector('.composer-model-label')?.textContent?.trim(), 'glm-4.6')
    } finally {
      api.restore()
      h.unmount()
    }
  })

  test('preserves staged override on submit failure and clears immediately when conversation.id changes', async () => {
    const api = stubComposerApis({ submitError: new Error('network glitch') })
    const h = await mountComposerApp(makeConv(1))
    try {
      const popover = openModelPopover(h.host)
      act(() => findTempTab(popover).click())
      await actClick(findLevelChip(findRow(popover, 'anthropic/claude-opus-4-6'), 'medium'))

      act(() => setComposerText(h.ta(), '失败保留测试'))
      await actKey(h.ta(), 'Enter')
      assert.equal(api.submits.length, 1)
      assert.equal(readComposerText(h.ta()), '失败保留测试')
      assert.ok(h.host.querySelector('.composer-model-temp-badge') !== null)

      await h.rerender(makeConv(2))
      assert.ok(h.host.querySelector('.composer-model-temp-badge') === null)
      assert.equal(h.host.querySelector('.composer-model-label')?.textContent?.trim(), 'glm-4.6')
    } finally {
      api.restore()
      h.unmount()
    }
  })

  test('disables and clears staged nextTurnMode when busy, blocked, compacting, or pendingAsk; allows idle history editing and ownedBy=helmx', async () => {
    const api = stubComposerApis()
    const h = await mountComposerApp(makeConv(1))
    const checkTempDisabled = async () => {
      const pop = openModelPopover(h.host)
      assert.ok(findTempTab(pop).disabled)
      await actKey(pop.querySelector('input[aria-label="Search models"]')!, 'Escape')
    }
    try {
      const pop1 = openModelPopover(h.host)
      act(() => findTempTab(pop1).click())
      await actClick(findLevelChip(findRow(pop1, 'anthropic/claude-opus-4-6'), 'max'))
      assert.ok(h.host.querySelector('.composer-model-temp-badge') !== null)

      await h.rerender(makeConv(1, { status: 'working' }))
      assert.ok(h.host.querySelector('.composer-model-temp-badge') === null &&
        h.host.querySelector('.composer-model-next-turn-clear') === null)
      await checkTempDisabled()

      act(() => setComposerText(h.ta(), '忙时引导'))
      await actKey(h.ta(), 'Enter')
      assert.equal(api.submits[0]?.body.model, undefined)
      assert.equal(api.submits[0]?.body.thinkingLevel, undefined)

      await h.rerender(makeConv(1, { status: 'idle' }))
      const pop2 = openModelPopover(h.host)
      act(() => findTempTab(pop2).click())
      await actClick(findLevelChip(findRow(pop2, 'anthropic/claude-opus-4-6'), 'max'))
      await h.rerender(makeConv(1, { status: 'idle' }), { text: '重编历史', entryId: 99, tick: 1 })
      assert.ok(h.host.querySelector('.composer-model-temp-badge') !== null)
      await actKey(h.ta(), 'Enter')
      assert.equal(api.submits[1]?.body.replaceFromEntryId, 99)
      assert.equal(api.submits[1]?.body.model, 'anthropic/claude-opus-4-6')
      assert.equal(api.submits[1]?.body.thinkingLevel, 'max')
      assert.ok(h.host.querySelector('.composer-model-temp-badge') === null)

      await h.rerender(makeConv(1, { pendingAskCount: 1 }), { text: '', tick: 2 })
      await checkTempDisabled()

      await h.rerender(makeConv(1, { contextUsage: { tokens: 1000, contextWindow: 8000, compacting: true } }))
      await checkTempDisabled()

      await h.rerender(makeConv(1, { ownedBy: 'helmx' }))
      const managedPop = openModelPopover(h.host)
      const managedTab = findTempTab(managedPop)
      assert.equal(managedTab.disabled, false)
      act(() => managedTab.click())
      await actClick(findLevelChip(findRow(managedPop, 'anthropic/claude-opus-4-6'), 'max'))
      assert.ok(h.host.querySelector('.composer-model-temp-badge') !== null)
      act(() => setComposerText(h.ta(), '介入子代理'))
      await actKey(h.ta(), 'Enter')
      assert.deepEqual(api.submits[2]?.body, {
        text: '介入子代理',
        origin: 'human',
        model: 'anthropic/claude-opus-4-6',
        thinkingLevel: 'max',
      })
    } finally {
      api.restore()
      h.unmount()
    }
  })

  test('displays runtimeModelOverride indicator with baseline, handles profile/global baseline, promotes running model via full PATCH, and renders tier modelOverride as the resolved concrete model', async () => {
    const api = stubComposerApis()
    const h = await mountComposerApp(
      makeConv(
        1,
        {
          model: 'anthropic/claude-opus-4-6',
          modelOverride: 'faux/glm-4.6',
          runtimeModelOverride: true,
          thinkingLevel: 'max',
        },
      ),
      TEST_TIERS,
    )
    try {
      const root = h.host.querySelector<HTMLElement>('.composer-picker-root[data-runtime-override="true"]')!
      assert.ok(root !== null && !root.classList.contains('composer-model-has-next-turn'))
      assert.ok(h.host.querySelector('button.composer-model-next-turn-clear') === null)
      assertTempBadge(h.host)
      assert.equal(h.host.querySelector('.composer-model-label')?.textContent?.trim(), 'claude-opus-4-6')
      assert.equal(h.host.querySelector('.composer-model-level')?.textContent?.trim(), '· max')
      const btn = h.host.querySelector<HTMLButtonElement>('button.composer-model-button')!
      assert.ok(btn.title.includes('anthropic/claude-opus-4-6') && btn.title.includes('faux/glm-4.6'))
      assert.ok((btn.getAttribute('aria-label') ?? '').includes('claude-opus-4-6') &&
        (btn.getAttribute('aria-label') ?? '').includes('glm-4.6'))

      const pop = openModelPopover(h.host)
      await actClick(findRow(
        pop,
        'anthropic/claude-opus-4-6',
      ).querySelector<HTMLButtonElement>('.composer-model-row-main')!)
      assert.deepEqual(api.patches, [{ id: 1, body: { model: 'anthropic/claude-opus-4-6' } }])

      await h.rerender(makeConv(
        1,
        { model: 'anthropic/claude-opus-4-6', runtimeModelOverride: true, thinkingLevel: 'max' },
      ))
      assert.ok(h.host.querySelector('.composer-picker-root[data-runtime-override="true"]') !== null)
      assertTempBadge(h.host)
      assert.ok(
        h.host.querySelector<HTMLButtonElement>('button.composer-model-button')!.title
          .includes('profile/global default')
      )

      await h.rerender(makeConv(
        1,
        { model: 'anthropic/claude-3-7-sonnet', modelOverride: 'tier/claude-auto', thinkingLevel: 'high' },
      ))
      assert.ok(h.host.querySelector('.composer-picker-root[data-runtime-override="true"]') === null &&
        h.host.querySelector('.composer-model-temp-badge') === null)
      assert.equal(h.host.querySelector('.composer-model-label')?.textContent?.trim(), 'claude-3-7-sonnet')
      assert.ok(
        h.host.querySelector<HTMLButtonElement>('button.composer-model-button')!.title.includes(
          'tier/claude-auto (anthropic/claude-3-7-sonnet)'
        )
      )
    } finally {
      api.restore()
      h.unmount()
    }
  })

  test('renders inherited effectiveModelRef tier in the hover title (button shows the concrete model) and shows Temp badge during runtimeModelOverride', async () => {
    const h = await mountComposerApp(
      makeConv(
        1,
        { model: 'anthropic/claude-3-7-sonnet', effectiveModelRef: 'tier/claude-auto', thinkingLevel: 'high' },
      ),
      TEST_TIERS,
    )
    try {
      assert.equal(h.host.querySelector('.composer-model-label')?.textContent?.trim(), 'claude-3-7-sonnet')
      assert.equal(h.host.querySelector('.composer-model-level')?.textContent?.trim(), '· high')
      assert.ok(
        h.host.querySelector<HTMLButtonElement>('button.composer-model-button')!.title.includes(
          'tier/claude-auto (anthropic/claude-3-7-sonnet)'
        )
      )
      assert.ok(h.host.querySelector('.composer-picker-root[data-runtime-override="true"]') === null &&
        h.host.querySelector('.composer-model-temp-badge') === null)

      await h.rerender(makeConv(
        1,
        {
          model: 'anthropic/claude-opus-4-6',
          effectiveModelRef: 'tier/claude-auto',
          runtimeModelOverride: true,
          thinkingLevel: 'max',
        },
      ))
      assert.equal(h.host.querySelector('.composer-model-label')?.textContent?.trim(), 'claude-opus-4-6')
      assert.equal(h.host.querySelector('.composer-model-level')?.textContent?.trim(), '· max')
      const runtimeBtn = h.host.querySelector<HTMLButtonElement>('button.composer-model-button')!
      assert.ok(runtimeBtn.title.includes('tier/claude-auto (anthropic/claude-opus-4-6)') &&
        runtimeBtn.title.includes('profile/global default'))
      const root = h.host.querySelector<HTMLElement>('.composer-picker-root[data-runtime-override="true"]')!
      assert.ok(root !== null && !root.classList.contains('composer-model-has-next-turn') &&
        h.host.querySelector('button.composer-model-next-turn-clear') === null)
      assertTempBadge(h.host)

      await h.rerender(
        makeConv(1, {
          model: 'anthropic/claude-opus-4-6',
          modelOverride: 'tier/base',
          effectiveModelRef: 'tier/claude-auto',
          runtimeModelOverride: true,
          thinkingLevel: 'max',
        }),
      )
      const persistedBtn = h.host.querySelector<HTMLButtonElement>('button.composer-model-button')!
      assert.ok(persistedBtn.title.includes('tier/claude-auto (anthropic/claude-opus-4-6)') &&
        persistedBtn.title.includes('baseline: tier/base'))
      assert.ok(h.host.querySelector('button.composer-model-button .composer-model-temp-badge') !== null)
    } finally {
      h.unmount()
    }
  })

  test('staged one-turn hover names the baseline concrete model when no override or tier is configured', async () => {
    const api = stubComposerApis()
    const h = await mountComposerApp(makeConv(1, { model: 'anthropic/claude-3-7-sonnet' }))
    try {
      const popover = openModelPopover(h.host)
      act(() => findTempTab(popover).click())
      await actClick(findLevelChip(findRow(popover, 'anthropic/claude-opus-4-6'), 'max'))
      assert.equal(api.patches.length, 0)
      const title = h.host.querySelector<HTMLButtonElement>('button.composer-model-button')?.title ?? ''
      assert.ok(title.includes('anthropic/claude-opus-4-6') && title.includes('baseline: anthropic/claude-3-7-sonnet'))
      assert.equal(title.includes('baseline: default'), false)
    } finally {
      api.restore()
      h.unmount()
    }
  })
})
