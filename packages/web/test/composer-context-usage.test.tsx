/**
 * DOM regression for the host Composer status row (`COMPOSER_STATUS_SLOT` &
 * `.composer-duration-status`), slot layout, CSS stacking, standby/toolbar/menu slots,
 * and horizontal overflow scrolling.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { readFileSync } from 'node:fs'
import * as React from 'react'
import { act } from 'react'
import type {
  ComposerMenuSlotProps,
  ComposerScopeProps,
  ComposerStatusSlotProps,
  ComposerToolbarSlotProps,
  ConversationSummary,
} from '@helmx/protocol'
import { COMPOSER_MENU_SLOT, COMPOSER_STATUS_SLOT, COMPOSER_TOOLBAR_SLOT } from '@helmx/protocol'
import {
  getStandbyDraft,
  resetStandbyDrafts,
  standbyDirtyDraftKeys,
  standbyDraftKey,
} from '../src/conversation/standby-model.js'
import { readComposerText, typeComposerText, waitForComposerEditor } from './helpers/composer-editor-harness.js'
import { applySnapshot, emptyLiveState, mergeConversationDetail } from '../src/lib/live-state.js'
import {
  actClick,
  actKey,
  ensureHappyDom,
  flushMacrotask,
  resetHappyDom,
  waitForCondition,
  withMountedRoot,
} from './helpers/dom-harness.js'
import { jsonOk, withFetchStub } from './helpers/fetch-stub.js'
import { makeConversation, makePlugin, makeSnapshot, makeTestStore } from './helpers/fixtures.js'
import { readHostStyles } from './helpers/host-styles.js'
import { resetPluginClientCache, seedPluginClientModule } from '../src/lib/plugin-client.js'

ensureHappyDom()
const { renderToStaticMarkup } = await import('react-dom/server')
const { DropdownMenuItem } = await import('@helmx/ui')
const { useComposerCommand, usePluginContext } = await import('@helmx/plugin-client')
const { Composer } = await import('../src/conversation/Composer.js')
const { AgentStandbyPane } = await import('../src/conversation/AgentStandbyPane.js')
const { HostStoreProviders } = await import('./helpers/host-store.js')

const e = React.createElement
const COMPOSER_CSS = readFileSync(new URL('../src/styles/composer.css', import.meta.url), 'utf8')

function mountComposerCss(withThemeVars = false): () => void {
  const style = document.createElement('style')
  style.textContent = withThemeVars
    ? `:root { --fg-muted: rgb(11, 12, 13); --warn: rgb(21, 22, 23); --err: rgb(31, 32, 33); }\n${COMPOSER_CSS}`
    : COMPOSER_CSS
  document.head.appendChild(style)
  return () => style.remove()
}

afterEach(() => {
  resetStandbyDrafts()
  resetPluginClientCache()
  localStorage.removeItem('helmx:locale')
  resetHappyDom()
})

const conv = (contextUsage: ConversationSummary['contextUsage'], extra: Partial<ConversationSummary> = {}) =>
  makeConversation(1, {
    title: '会话 1',
    cwd: '/tmp',
    model: 'faux/faux-1',
    thinkingLevel: '',
    createdAt: 0,
    updatedAt: 0,
    ...(contextUsage !== undefined ? { contextUsage } : {}),
    ...extra,
  })

const seededPlugin = (id: string, extra: Record<string, unknown> = {}) =>
  makePlugin({ id, name: id.replace(/^builtin:/, ''), clientHashes: { 'index.tsx': 'seeded' }, ...extra })

const slotContrib = (pluginId: string, target: string, exportName: string, id = exportName, order?: number) => ({
  pluginId,
  surface: 'plugin.slot' as const,
  spec: {
    id,
    target,
    ...(order !== undefined ? { order } : {}),
    client: { module: 'index.tsx', export: exportName },
  },
})

const composerEl = (store: ReturnType<typeof makeTestStore>, conversation: ConversationSummary) =>
  e(HostStoreProviders, { value: store }, e(Composer, { key: conversation.id, conversation, prefill: null }))

test('first open of an idle conversation after restart: merged list summary preserves contextUsage for status-slot plugins', async () => {
  let receivedUsage: ConversationSummary['contextUsage']
  function UsageProbe(props: ComposerScopeProps) {
    receivedUsage = props.conversation.contextUsage
    return e('span', { className: 'usage-probe' }, `${props.conversation.contextUsage?.tokens ?? 0}`)
  }
  seedPluginClientModule('builtin:usage-probe', 'index.tsx', { UsageProbe })
  const base = conv(undefined)
  let state = applySnapshot(emptyLiveState(), makeSnapshot({ bootId: 'test-boot', seq: 3, conversations: [base] }))
  state = mergeConversationDetail(
    state,
    { ...base, entries: [], contextUsage: { tokens: 25_000, contextWindow: 100_000 } },
  )
  const merged = state.conversations.find((c) => c.id === 1)!
  assert.ok(merged.contextUsage)

  const store = makeTestStore({
    conversations: [merged],
    plugins: [seededPlugin('builtin:usage-probe')],
    uiContributions: [slotContrib('builtin:usage-probe', COMPOSER_STATUS_SLOT, 'UsageProbe', 'usage-probe')],
  })
  await withMountedRoot(composerEl(store, merged), async ({ host }) => {
    assert.deepEqual(receivedUsage, { tokens: 25_000, contextWindow: 100_000 })
    assert.equal(host.querySelector('.usage-probe')?.textContent, '25000')
  })
})

test('CSS stacking regression: Popover 内容节点必须声明 z-index: 80，Select 保持 120，Dialog 内联层叠仍可覆盖', () => {
  const style = document.createElement('style')
  style.textContent = readHostStyles()
  document.head.appendChild(style)

  const created: HTMLElement[] = []
  const makeWrapped = (className: string, inlineZ?: string): HTMLElement => {
    const wrapper = document.createElement('div')
    wrapper.setAttribute('data-radix-popper-content-wrapper', '')
    const content = document.createElement('div')
    content.className = className
    if (inlineZ !== undefined) content.style.zIndex = inlineZ
    wrapper.appendChild(content)
    document.body.appendChild(wrapper)
    created.push(wrapper)
    return content
  }

  try {
    assert.equal(getComputedStyle(makeWrapped('helmx-popover-content magpie-quota-popover')).zIndex, '80')
    assert.equal(
      getComputedStyle(makeWrapped('helmx-popover-content composer-popover composer-model-popover')).zIndex,
      '80',
    )
    assert.equal(getComputedStyle(makeWrapped('helmx-popover-content pane-more-popover')).zIndex, '80')
    assert.equal(getComputedStyle(makeWrapped('helmx-popover-content helmx-select-popover')).zIndex, '120')
    assert.equal(getComputedStyle(makeWrapped('helmx-popover-content magpie-quota-popover', '1002')).zIndex, '1002')
  } finally {
    for (const w of created) w.remove()
    style.remove()
  }
})

test('composer/status host slot: PluginSlot mounts in the status area; contributed components receive ComposerScopeProps', () => {
  function ComposerStatusProbe(props: ComposerScopeProps) {
    const ctx = usePluginContext()
    return e(
      'span',
      { className: 'probe-composer-status', 'data-probe': 'composer-status' },
      `conv:${props.conversation.id} draft:${props.composer.draft.length} ctx-composer:${ctx.composer !== undefined}`,
    )
  }
  seedPluginClientModule('builtin:demo', 'index.tsx', { ComposerStatusProbe })
  const conversation = conv({ tokens: 75_000, contextWindow: 200_000 })
  const store = makeTestStore({
    conversations: [conversation],
    uiContributions: [slotContrib('builtin:demo', COMPOSER_STATUS_SLOT, 'ComposerStatusProbe', 'demo-status')],
  })
  const html = renderToStaticMarkup(composerEl(store, conversation))
  assert.ok(html.includes('data-probe="composer-status"'))
  assert.match(html, /conv:1 draft:0 ctx-composer:true/)
  const boxAt = html.indexOf('composer-box')
  const toolbarAt = html.indexOf('composer-toolbar')
  const rowAt = html.indexOf('composer-status-row')
  const slotAt = html.indexOf('composer-status-slot')
  const extrasAt = html.indexOf('composer-extras')
  assert.ok(boxAt >= 0 && toolbarAt > boxAt && rowAt > toolbarAt && slotAt > rowAt)
  assert.ok(extrasAt < 0 || extrasAt < rowAt)
  assert.ok(html.includes('probe-composer-status'))
})

test('composer/status DOM placement & empty collapse: telemetry row sits below .composer-box and collapses when empty', async () => {
  seedPluginClientModule('builtin:empty-status', 'index.tsx', { EmptyStatusProbe: () => null })
  const removeStyle = mountComposerCss()
  const conversation = conv(undefined)
  const store = makeTestStore({
    conversations: [conversation],
    plugins: [seededPlugin('builtin:empty-status')],
    uiContributions: [slotContrib('builtin:empty-status', COMPOSER_STATUS_SLOT, 'EmptyStatusProbe', 'empty-status')],
  })
  try {
    await withMountedRoot(composerEl(store, conversation), async ({ host, rerender }) => {
      const row = host.querySelector<HTMLElement>('.composer-status-row')!
      assert.equal(row.previousElementSibling?.classList.contains('composer-box'), true)
      assert.ok(host.querySelector('.composer-toolbar .composer-status-slot') === null)
      assert.equal(getComputedStyle(row).display, 'none')

      const blockedConv = conv(
        undefined,
        { status: 'blocked', pendingAskCount: 1, pendingAskSince: Date.now() - 5_000 },
      )
      await rerender(composerEl(makeTestStore({ conversations: [blockedConv] }), blockedConv))
      const rowWithDuration = host.querySelector<HTMLElement>('.composer-status-row')!
      const durationEl = host.querySelector<HTMLElement>('.composer-duration-status')!
      assert.equal(getComputedStyle(rowWithDuration).display, 'flex')
      assert.equal(getComputedStyle(durationEl).order, '-1')

      const flatSlot = document.createElement('div')
      flatSlot.className = 'composer-status-slot'
      flatSlot.appendChild(Object.assign(document.createElement('span'), { textContent: '127 tok/s' }))
      rowWithDuration.appendChild(flatSlot)
      try {
        assert.equal(getComputedStyle(flatSlot).display, 'contents')
      } finally {
        flatSlot.remove()
      }
    })
  } finally {
    removeStyle()
  }
})

test('composer/status renders no container without contributions (zero noise in the host status area)', async () => {
  const c = conv({ tokens: 75_000, contextWindow: 200_000 })
  await withMountedRoot(composerEl(makeTestStore({ conversations: [c] }), c), async ({ host }) => {
    assert.ok(host.querySelector('.composer-status-slot') === null)
    assert.ok(host.querySelector('[data-probe]') === null)
  })
})

test('Composer localizes input aria, upload button and placeholder in zh-CN', async () => {
  const conversation = conv({ tokens: null, contextWindow: 100_000, compacting: true })
  const storeZh = makeTestStore({ locale: 'zh-CN', conversations: [conversation] })
  await withMountedRoot(composerEl(storeZh, conversation), async ({ host, rerender }) => {
    await waitForCondition(() => host.querySelector('textarea.composer-textarea[aria-label="输入消息"]') !== null)
    assert.ok(host.querySelector('button[aria-label="更多操作与附件"]') !== null)

    await act(async () => { storeZh.setLocale('en') })
    await rerender(composerEl(storeZh, conversation))
    await waitForCondition(() => host.querySelector('textarea.composer-textarea[aria-label="Type a message"]') !== null)
    assert.ok(host.querySelector('button[aria-label="More actions and attachments"]') !== null)
  })
})

test('AgentStandbyPane mounts COMPOSER_STATUS_SLOT below .composer-box with effectiveModel and profileId', async () => {
  let received: ComposerStatusSlotProps | undefined
  function StandbyStatusProbe(props: ComposerStatusSlotProps) {
    received = props
    return e('span', { className: 'standby-status-probe' }, props.effectiveModel ?? '')
  }
  seedPluginClientModule('builtin:standby-status', 'index.tsx', { StandbyStatusProbe })

  const store = makeTestStore({
    profiles: [{
      id: 'assistant',
      name: 'Assistant',
      model: 'magpie/auto/gemini-4-carbon',
      thinkingLevel: 'high',
      cwd: '/tmp',
      nodeId: 'local',
    }],
    plugins: [seededPlugin('builtin:standby-status')],
    uiContributions: [slotContrib(
      'builtin:standby-status',
      COMPOSER_STATUS_SLOT,
      'StandbyStatusProbe',
      'standby-status',
    )],
  })
  await withMountedRoot(e(
    HostStoreProviders,
    { value: store },
    e(AgentStandbyPane, { profileId: 'assistant' }),
  ), async ({ host }) => {
    assert.ok(host.querySelector('.composer-status-row .standby-status-probe') !== null)
    assert.equal(received?.effectiveModel, 'magpie/auto/gemini-4-carbon')
    assert.equal(received?.profileId, 'assistant')
    assert.equal(received?.conversation, undefined)
  })
})

test('COMPOSER_TOOLBAR_SLOT mounts inside .composer-toolbar-left on both Composer and AgentStandbyPane with non-dirty setDraftMeta', async () => {
  let receivedPersisted: ComposerToolbarSlotProps | undefined
  let receivedStandby: ComposerToolbarSlotProps | undefined
  function PersistedToolbarProbe(props: ComposerToolbarSlotProps) {
    receivedPersisted = props
    return e('button', { type: 'button', className: 'persisted-toolbar-probe' }, 'Tool')
  }
  function StandbyToolbarProbe(props: ComposerToolbarSlotProps) {
    receivedStandby = props
    return e(
      'button',
      {
        type: 'button',
        className: 'standby-toolbar-probe',
        onClick: () => props.setDraftMeta?.('builtin:plan', { mode: 'planning' }),
      },
      props.draftMeta ? 'Armed' : 'Arm',
    )
  }
  seedPluginClientModule('builtin:toolbar-probe-persisted', 'index.tsx', { PersistedToolbarProbe })
  seedPluginClientModule('builtin:toolbar-probe-standby', 'index.tsx', { StandbyToolbarProbe })

  const conversation = conv(undefined)
  const persistedStore = makeTestStore({
    conversations: [conversation],
    uiContributions: [slotContrib(
      'builtin:toolbar-probe-persisted',
      COMPOSER_TOOLBAR_SLOT,
      'PersistedToolbarProbe',
      'persisted-toolbar-probe',
    )],
  })
  const html = renderToStaticMarkup(composerEl(persistedStore, conversation))
  const [
    leftAt,
    modelAt,
    probeAt,
    rightAt,
  ] = [
    'composer-toolbar-left',
    'composer-model-button',
    'persisted-toolbar-probe',
    'composer-toolbar-right',
  ].map((s) => html.indexOf(s))
  assert.ok(leftAt! >= 0 && modelAt! > leftAt! && probeAt! > modelAt! && rightAt! > probeAt!)
  assert.equal(receivedPersisted?.conversation?.id, 1)
  assert.equal(receivedPersisted?.conversation?.profileId, 'assistant')
  assert.ok(receivedPersisted?.composer !== undefined)
  assert.equal(receivedPersisted?.setDraftMeta, undefined)

  const standbyStore = makeTestStore({
    profiles: [{
      id: 'assistant',
      name: 'Assistant',
      model: 'magpie/auto/gemini-4-carbon',
      thinkingLevel: 'high',
      cwd: '/tmp',
      nodeId: 'local',
    }],
    plugins: [seededPlugin('builtin:toolbar-probe-standby')],
    uiContributions: [slotContrib(
      'builtin:toolbar-probe-standby',
      COMPOSER_TOOLBAR_SLOT,
      'StandbyToolbarProbe',
      'standby-toolbar-probe',
    )],
  })
  await withMountedRoot(e(
    HostStoreProviders,
    { value: standbyStore },
    e(AgentStandbyPane, { profileId: 'assistant' }),
  ), async ({ host }) => {
    const btn = host.querySelector<HTMLButtonElement>('.composer-toolbar-left .standby-toolbar-probe')!
    assert.ok(btn !== null && host.querySelector('.composer-status-row .standby-toolbar-probe') === null)
    assert.equal(receivedStandby?.conversation, undefined)
    assert.equal(receivedStandby?.profileId, 'assistant')
    assert.equal(typeof receivedStandby?.setDraftMeta, 'function')

    await actClick(btn)
    assert.deepEqual(
      getStandbyDraft(standbyDraftKey({ panel: 'primary', profileId: 'assistant' })).inputMeta,
      { 'builtin:plan': { mode: 'planning' } },
    )
    assert.deepEqual(standbyDirtyDraftKeys(), [])
    assert.equal(btn.textContent, 'Armed')
  })
})

test('conversationDurationLabel：仅 blocked 渲染「等待审批」秒表且不附累计，working / 空闲 / 完成一律 null；活跃态仍需共享时钟', async () => {
  const {
    conversationDurationLabel,
    conversationDurationNeedsLiveClock,
  } = await import('../src/conversation/conversation-duration-model.js')
  const { createWebTranslator } = await import('../src/i18n/catalog.js')
  const tZh = createWebTranslator('zh-CN')
  const tEn = createWebTranslator('en')
  const createdAt = new Date(2026, 10, 10, 14, 0, 0).getTime()
  const now = createdAt + 120_000

  assert.equal(conversationDurationNeedsLiveClock({ status: 'idle', runDurationMs: 0 }), false)
  assert.equal(conversationDurationLabel({ status: 'idle', runDurationMs: 0 }, now, tZh), null)
  assert.equal(
    conversationDurationLabel(
      { status: 'done', runDurationMs: 125_000, completionSeq: 3, createdAt, updatedAt: createdAt + 300_000 },
      now,
      tEn,
    ),
    null,
  )
  assert.equal(
    conversationDurationNeedsLiveClock({ status: 'working', runDurationMs: 0, runStartedAt: now - 12_300 }),
    true,
  )
  assert.equal(
    conversationDurationLabel(
      {
        status: 'working',
        runDurationMs: 60_000,
        runStartedAt: now - 12_300,
        completionSeq: 1,
        createdAt,
        updatedAt: now,
      },
      now,
      tZh,
    ),
    null,
  )

  const blockedBase = { status: 'blocked', pendingAskCount: 1, pendingAskSince: now - 15_400 } as const
  assert.equal(conversationDurationLabel({ ...blockedBase, runDurationMs: 0 }, now, tZh), '等待审批 15s')
  assert.equal(
    conversationDurationLabel(
      {
        ...blockedBase,
        runDurationMs: 65_000,
        runStartedAt: now - 15_400,
        completionSeq: 2,
        createdAt,
        updatedAt: now,
      },
      now,
      tZh,
    ),
    '等待审批 15s',
  )
  assert.equal(conversationDurationLabel({ ...blockedBase }, now, tEn), 'Waiting 15s')
  assert.equal(conversationDurationNeedsLiveClock({ ...blockedBase }), true)
  assert.equal(conversationDurationLabel({ status: 'blocked', pendingAskCount: 1 }, now, tZh), null)
})

test('Composer ConversationDurationStatus：blocked 渲染「等待审批」warn 只读文本并撑开状态行，无等待审批时不渲染', async () => {
  const { resetServerClock } = await import('../src/lib/server-clock.js')
  resetServerClock()
  const removeStyle = mountComposerCss(true)
  try {
    const doneSettled = conv(
      undefined,
      {
        status: 'done',
        runDurationMs: 65_000,
        completionSeq: 2,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_200_000,
      },
    )
    await withMountedRoot(composerEl(
      makeTestStore({ locale: 'zh-CN', conversations: [doneSettled] }),
      doneSettled,
    ), async ({ host, rerender }) => {
      assert.ok(host.querySelector('.composer-duration-status') === null)

      const blockedConv = conv(
        undefined,
        { status: 'blocked', pendingAskCount: 1, pendingAskSince: Date.now() - 10_400, runDurationMs: 30_000 },
      )
      await rerender(composerEl(makeTestStore({ locale: 'zh-CN', conversations: [blockedConv] }), blockedConv))
      const row = host.querySelector<HTMLElement>('.composer-status-row')!
      const durationEl = host.querySelector<HTMLElement>('.composer-duration-status')!
      assert.equal(getComputedStyle(row).display, 'flex')
      assert.equal(durationEl.textContent, '等待审批 10s')
      assert.ok(durationEl.querySelector('button') === null)
      assert.equal(getComputedStyle(durationEl).color, 'rgb(21, 22, 23)')
    })
  } finally {
    resetServerClock()
    removeStyle()
  }
})

test('Unified composer + menu opens Upload / COMPOSER_MENU_SLOT (with plugin dedupe) / non-slot plugin commands', async () => {
  const fetchCalls: Array<{ url: string; method: string; body?: string }> = []
  await withFetchStub(async (input, init) => {
    const body = typeof init?.body === 'string' ? init.body : undefined
    fetchCalls.push({ url: String(input), method: init?.method ?? 'GET', ...(body !== undefined ? { body } : {}) })
    return jsonOk({ ok: true })
  }, async () => {
    function MenuSlotProbe(props: ComposerMenuSlotProps) {
      return e(
        DropdownMenuItem,
        {
          className: 'menu-slot-probe-item',
          onSelect: () => {
            props.setDraftMeta?.('builtin:menu-probe', { armed: true })
            props.onCloseMenu?.()
          },
        },
        props.conversation !== undefined ? 'Slot Conv Action' : 'Slot Standby Action',
      )
    }
    seedPluginClientModule('builtin:menu-probe', 'index.tsx', { MenuSlotProbe })

    const openPlusMenu = async (container: HTMLElement): Promise<void> => {
      await actKey(container.querySelector<HTMLButtonElement>('button.composer-plus-trigger'), 'Enter')
      await flushMacrotask(10)
    }
    const menuItems = () => [...document.querySelectorAll<HTMLElement>('.composer-plus-menu [role="menuitem"]')]
    const refreshCalls = () => fetchCalls.filter((c) => c.url === '/api/actions/builtin%3Aother-plugin/refresh').length
    const dispatchPluginShortcut = (panel: 'primary' | 'split') =>
      act(async () => {
        window.dispatchEvent(
          new window.CustomEvent('helmx:shortcut', {
            detail: { action: 'run-plugin-command', panel, pluginId: 'builtin:other-plugin', commandId: 'other-cmd' },
          }),
        )
      })

    const sharedCommands = [
      {
        pluginId: 'builtin:menu-probe',
        surface: 'commandPalette' as const,
        spec: { id: 'dup-cmd', title: 'Duplicate Menu Cmd', slash: 'dup', actionId: 'dup' },
      },
      {
        pluginId: 'builtin:other-plugin',
        surface: 'commandPalette' as const,
        spec: {
          id: 'other-cmd',
          title: 'Refresh Summary',
          slash: 'summary',
          shortcut: 'Ctrl+.',
          actionId: 'refresh',
          icon: 'sparkles',
        },
      },
    ]
    const conversation = conv(undefined)
    const store = makeTestStore({
      locale: 'en',
      conversations: [conversation],
      plugins: [seededPlugin('builtin:menu-probe')],
      uiContributions: [
        slotContrib('builtin:menu-probe', COMPOSER_MENU_SLOT, 'MenuSlotProbe', 'menu-probe-slot'),
        ...sharedCommands,
      ],
    })

    await withMountedRoot(composerEl(store, conversation), async ({ host, rerender }) => {
      const textarea = await waitForComposerEditor(host)
      await typeComposerText(textarea, 'hello @helper')
      await openPlusMenu(host)

      const itemsText = menuItems().map((el) => el.textContent ?? '')
      assert.ok(itemsText.some((t) => t.includes('Upload attachment')))
      assert.ok(itemsText.some((t) => t.includes('Slot Conv Action')))
      assert.equal(itemsText.some((t) => t.includes('Duplicate Menu Cmd')), false)
      assert.ok(itemsText.some((t) => t.includes('Refresh Summary') && t.includes('/summary') && t.includes('Ctrl+.')))

      await actClick(menuItems().find((el) => (el.textContent ?? '').includes('Refresh Summary')))
      assert.equal(readComposerText(textarea), 'hello @helper')
      assert.ok(fetchCalls.some((c) => c.url === '/api/actions/builtin%3Aother-plugin/refresh' && c.method === 'POST'))

      const beforeConvShortcut = refreshCalls()
      await dispatchPluginShortcut('primary')
      assert.equal(readComposerText(textarea), 'hello @helper')
      assert.equal(refreshCalls(), beforeConvShortcut + 1)

      await openPlusMenu(host)
      const fileInput = host.querySelector<HTMLInputElement>('input[type="file"]')!
      let fileInputClicks = 0
      fileInput.click = () => { fileInputClicks += 1 }
      await actClick(menuItems().find((el) => (el.textContent ?? '').includes('Upload attachment')))
      assert.equal(fileInputClicks, 1)

      resetStandbyDrafts()
      const standbyStore = makeTestStore({
        locale: 'en',
        profiles: [{
          id: 'assistant',
          name: 'Assistant',
          model: 'faux/faux-1',
          thinkingLevel: '',
          cwd: '/tmp',
          nodeId: 'local',
        }],
        plugins: [seededPlugin('builtin:menu-probe')],
        uiContributions: [
          slotContrib('builtin:menu-probe', COMPOSER_MENU_SLOT, 'MenuSlotProbe', 'menu-probe-standby'),
          ...sharedCommands,
        ],
      })
      await rerender(e(HostStoreProviders, { value: standbyStore }, e(AgentStandbyPane, { profileId: 'assistant' })))
      await openPlusMenu(host)
      const standbyItems = menuItems().map((el) => el.textContent ?? '')
      assert.ok(standbyItems.some((t) => t.includes('Upload attachment')))
      assert.ok(standbyItems.some((t) => t.includes('Slot Standby Action')))
      assert.equal(standbyItems.some((t) => t.includes('Duplicate Menu Cmd')), false)
      assert.ok(standbyItems.some((t) => t.includes('Refresh Summary') && t.includes('Ctrl+.')))

      await actClick(document.querySelector<HTMLElement>('.menu-slot-probe-item'))
      assert.deepEqual(
        getStandbyDraft(standbyDraftKey({ panel: 'primary', profileId: 'assistant' })).inputMeta,
        { 'builtin:menu-probe': { armed: true } },
      )
      assert.deepEqual(standbyDirtyDraftKeys(), [])

      const standbyTextarea = await waitForComposerEditor(host)
      await typeComposerText(standbyTextarea, 'standby @helper')
      await openPlusMenu(host)
      const beforeStandbyCmd = refreshCalls()
      await actClick(menuItems().find((el) => (el.textContent ?? '').includes('Refresh Summary')))
      assert.equal(readComposerText(standbyTextarea), 'standby @helper')
      assert.equal(refreshCalls(), beforeStandbyCmd + 1)

      await dispatchPluginShortcut('split')
      assert.equal(refreshCalls(), beforeStandbyCmd + 1)
      await dispatchPluginShortcut('primary')
      assert.equal(readComposerText(standbyTextarea), 'standby @helper')
      assert.equal(refreshCalls(), beforeStandbyCmd + 2)
    })
  })
})

test('Composer /plan executes registered useComposerCommand handler without banner or RPC and respects topLevelOnly/ownedBy scopes', async () => {
  const fetchCalls: Array<{ url: string; method: string }> = []
  await withFetchStub(async (input, init) => {
    fetchCalls.push({ url: String(input), method: init?.method ?? 'GET' })
    return jsonOk({ ok: true })
  }, async () => {
    let toggleCount = 0
    function ConvPlanToolbarProbe(props: ComposerToolbarSlotProps) {
      const eligible =
        props.conversation !== undefined &&
        props.conversation.parentConversationId === undefined &&
        (props.conversation.ownedBy ?? 'human') === 'human'
      useComposerCommand('toggle-plan', eligible ? () => { toggleCount += 1 } : undefined)
      return null
    }
    seedPluginClientModule('builtin:plan', 'index.tsx', { PlanToolbarProbe: ConvPlanToolbarProbe })

    const planPlugin = seededPlugin('builtin:plan', { name: 'Plan Mode', actions: ['toggle'] })
    const planUi = [
      slotContrib('builtin:plan', COMPOSER_TOOLBAR_SLOT, 'PlanToolbarProbe', 'plan-toolbar', 20),
      {
        pluginId: 'builtin:plan',
        surface: 'commandPalette' as const,
        spec: {
          id: 'toggle-plan',
          title: 'Toggle Plan mode',
          slash: 'plan',
          actionId: 'toggle',
          input: {},
          scope: { topLevelOnly: true, ownedBy: 'human' as const },
        },
      },
    ]

    const rootConv = conv(undefined)
    const subagentConv = conv(undefined, { id: 2, parentConversationId: 1 })
    const helmxConv = conv(undefined, { id: 3, ownedBy: 'helmx' })
    const makePlanUi = (c: ConversationSummary) =>
      composerEl(makeTestStore({ locale: 'en', conversations: [c], plugins: [planPlugin], uiContributions: planUi }), c)

    await withMountedRoot(makePlanUi(rootConv), async ({ host, rerender }) => {
      const input = await waitForComposerEditor(host)
      await typeComposerText(input, 'prefix /pl')
      assert.ok((document.querySelector('.composer-popover')?.textContent ?? '').includes('/plan'))

      await actKey(input, 'Enter')
      assert.equal(toggleCount, 1)
      assert.equal(readComposerText(input), 'prefix ')
      assert.equal(fetchCalls.some((c) => c.url.includes('/api/actions/builtin%3Aplan')), false)
      assert.ok(host.querySelector('.composer-command-banner') === null)

      await typeComposerText(input, '/plan')
      await actKey(input, 'Escape')
      await actKey(input, 'Enter')
      assert.equal(toggleCount, 2)
      assert.equal(readComposerText(input), '')
      assert.equal(fetchCalls.some((c) => c.url.includes('/api/actions/builtin%3Aplan')), false)

      for (const excluded of [subagentConv, helmxConv]) {
        await rerender(makePlanUi(excluded))
        await typeComposerText(await waitForComposerEditor(host), '/')
        assert.equal((document.querySelector('.composer-popover')?.textContent ?? '').includes('/plan'), false)
      }
    })
  })
})

test('ComposerInputShell + menu: Escape returns focus to .composer-plus-trigger; action selection (onCloseMenu / menuCommands) does not steal focus from opened overlay', async () => {
  let onCmdFocusAction: (() => void) | undefined
  let focusTargetAfterMenuClose: (() => void) | undefined
  let deferredOverlay: HTMLDivElement | undefined

  await withFetchStub(async (input) => {
    const url = String(input)
    if (url.startsWith('/api/skills/scoped/catalog')) return jsonOk({
      nodeId: 'local',
      skills: [],
      shadowedNodeSkillIds: [],
    })
    if (url.includes('/api/actions/builtin%3Acmd-focus-probe/run')) onCmdFocusAction?.()
    return jsonOk({ ok: true })
  }, async () => {
    function MenuSlotFocusProbe(props: ComposerMenuSlotProps) {
      return e(
        DropdownMenuItem,
        {
          className: 'menu-slot-focus-probe-item',
          onSelect: () => {
            props.onCloseMenu?.()
            queueMicrotask(() => { setTimeout(() => { focusTargetAfterMenuClose?.() }, 0) })
          },
        },
        'Open Deferred Overlay',
      )
    }
    seedPluginClientModule('builtin:menu-focus-probe', 'index.tsx', { MenuSlotFocusProbe })

    const conversation = conv(undefined)
    const store = makeTestStore({
      locale: 'en',
      conversations: [conversation],
      plugins: [seededPlugin('builtin:menu-focus-probe')],
      uiContributions: [
        slotContrib('builtin:menu-focus-probe', COMPOSER_MENU_SLOT, 'MenuSlotFocusProbe', 'menu-focus-probe-slot'),
        {
          pluginId: 'builtin:cmd-focus-probe',
          surface: 'commandPalette',
          spec: { id: 'cmd-focus-probe', title: 'Focus Textarea Cmd', slash: 'focus-cmd', actionId: 'run' },
        },
      ],
    })

    try {
      await withMountedRoot(composerEl(store, conversation), async ({ host }) => {
        const trigger = host.querySelector<HTMLButtonElement>('button.composer-plus-trigger')!
        const textarea = await waitForComposerEditor(host)
        const openMenu = async (): Promise<HTMLElement> => {
          await act(async () => {
            trigger.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
          })
          await flushMacrotask(10)
          const menu = document.body.querySelector<HTMLElement>('.composer-plus-menu')!
          assert.ok(menu !== null)
          return menu
        }

        const menuForEsc = await openMenu()
        await actKey(menuForEsc, 'Escape')
        await flushMacrotask(20)
        assert.ok(document.body.querySelector('.composer-plus-menu') === null)
        assert.ok(document.activeElement === trigger)

        focusTargetAfterMenuClose = () => {
          deferredOverlay = Object.assign(
            document.createElement('div'),
            { className: 'probe-opened-overlay', tabIndex: -1 },
          )
          document.body.appendChild(deferredOverlay)
          deferredOverlay.focus()
        }
        await openMenu()
        await actClick(document.body.querySelector<HTMLElement>('.menu-slot-focus-probe-item'))
        await flushMacrotask(30)
        assert.ok(document.body.querySelector('.composer-plus-menu') === null)
        assert.ok(deferredOverlay !== undefined && document.activeElement === deferredOverlay)
        assert.ok(document.activeElement !== trigger)

        onCmdFocusAction = () => { textarea.focus() }
        await openMenu()
        await actClick([...document.body.querySelectorAll<HTMLElement>('.composer-plus-menu [role="menuitem"]')].find((el) => (el.textContent ?? '').includes('Focus Textarea Cmd')))
        await flushMacrotask(30)
        assert.ok(document.activeElement === textarea)
      })
    } finally {
      deferredOverlay?.remove()
    }
  })
})

test('composer/status single-line layout CSS: nowrap, overflow-x auto, non-shrinking telemetry, display:contents slot & empty collapse', async () => {
  const removeStyle = mountComposerCss()
  const populated = conv({ tokens: 75_000, contextWindow: 200_000 })
  const empty = conv(undefined)
  seedPluginClientModule(
    'builtin:demo-scroll',
    'index.tsx',
    { DemoStatusProbe: () => e('span', { className: 'demo-status-probe' }, '120 t/s') },
  )
  const store = makeTestStore({
    conversations: [populated, empty],
    plugins: [seededPlugin('builtin:demo-scroll')],
    uiContributions: [slotContrib('builtin:demo-scroll', COMPOSER_STATUS_SLOT, 'DemoStatusProbe', 'demo-scroll')],
  })
  try {
    await withMountedRoot(composerEl(store, populated), async ({ host, rerender }) => {
      const row = host.querySelector<HTMLElement>('.composer-status-row')!
      const probeEl = host.querySelector<HTMLElement>('.demo-status-probe')!
      const slotEl = host.querySelector<HTMLElement>('.composer-status-slot')!
      const rowStyle = getComputedStyle(row)
      assert.equal(rowStyle.flexWrap, 'nowrap')
      assert.equal(rowStyle.overflowX, 'auto')
      assert.equal(getComputedStyle(probeEl).flexShrink, '0')
      assert.equal(getComputedStyle(slotEl).display, 'contents')

      await rerender(composerEl(makeTestStore({ conversations: [empty] }), empty))
      assert.equal(getComputedStyle(host.querySelector<HTMLElement>('.composer-status-row')!).display, 'none')
    })
  } finally {
    removeStyle()
  }
})

test('composer/status horizontal overflow fade masks & vertical-wheel horizontal scrolling', async () => {
  const c = conv({ tokens: 75_000, contextWindow: 200_000 })
  await withMountedRoot(composerEl(makeTestStore({ conversations: [c] }), c), async ({ host }) => {
    const row = host.querySelector<HTMLElement>('.composer-status-row')!
    let mockClientWidth = 200
    let mockScrollWidth = 420
    let mockScrollLeft = 0
    Object.defineProperties(row, {
      clientWidth: { configurable: true, get: () => mockClientWidth },
      scrollWidth: { configurable: true, get: () => mockScrollWidth },
      scrollLeft: {
        configurable: true,
        get: () => mockScrollLeft,
        set: (val: number) => {
          mockScrollLeft = Math.max(0, Math.min(Math.max(0, mockScrollWidth - mockClientWidth), Number(val) || 0))
        },
      },
    })

    await act(async () => { window.dispatchEvent(new Event('resize')) })
    assert.equal(row.getAttribute('data-overflow-left'), null)
    assert.equal(row.getAttribute('data-overflow-right'), 'true')

    const verticalEv = new window.WheelEvent('wheel', { deltaY: 60, bubbles: true, cancelable: true })
    await act(async () => { row.dispatchEvent(verticalEv) })
    assert.equal(mockScrollLeft, 60)
    assert.equal(verticalEv.defaultPrevented, true)

    await act(async () => { row.dispatchEvent(new Event('scroll')) })
    assert.equal(row.getAttribute('data-overflow-left'), 'true')
    assert.equal(row.getAttribute('data-overflow-right'), 'true')

    row.scrollLeft = 220
    await act(async () => { row.dispatchEvent(new Event('scroll')) })
    assert.equal(row.getAttribute('data-overflow-left'), 'true')
    assert.equal(row.getAttribute('data-overflow-right'), null)

    const horizontalEv = new window.WheelEvent('wheel', { deltaX: 40, deltaY: 10, bubbles: true, cancelable: true })
    await act(async () => { row.dispatchEvent(horizontalEv) })
    assert.equal(horizontalEv.defaultPrevented, false)
    assert.equal(mockScrollLeft, 220)

    mockScrollWidth = 200
    mockScrollLeft = 0
    await act(async () => { window.dispatchEvent(new Event('resize')) })
    assert.equal(row.getAttribute('data-overflow-left'), null)
    assert.equal(row.getAttribute('data-overflow-right'), null)

    const noOverflowEv = new window.WheelEvent('wheel', { deltaY: 60, bubbles: true, cancelable: true })
    await act(async () => { row.dispatchEvent(noOverflowEv) })
    assert.equal(noOverflowEv.defaultPrevented, false)
    assert.equal(mockScrollLeft, 0)
  })
})
