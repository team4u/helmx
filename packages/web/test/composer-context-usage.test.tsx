/**
 * DOM regression for Composer status row (`COMPOSER_STATUS_SLOT`),
 * slot layout, CSS stacking, standby/toolbar/menu slots, `/plan` command, and horizontal overflow scrolling.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { readFileSync } from 'node:fs'
import { act, createElement as e } from 'react'
import type { ComposerMenuSlotProps, ComposerScopeProps, ComposerStatusSlotProps, ComposerToolbarSlotProps, ConversationSummary } from '@helmx/protocol'
import { COMPOSER_MENU_SLOT, COMPOSER_STATUS_SLOT, COMPOSER_TOOLBAR_SLOT } from '@helmx/protocol'
import {
  getStandbyDraft, resetStandbyDrafts, standbyDirtyDraftKeys, standbyDraftKey,
} from '../src/conversation/agent-standby/standby-drafts.js'
import { readComposerText, typeComposerText, waitForComposerEditor } from './helpers/composer-editor-harness.js'
import { applySnapshot, emptyLiveState, mergeConversationDetail } from '../src/lib/live-state.js'
import { actClick, actKey, flushMacrotask, resetHappyDom, waitForCondition, withMountedRoot } from './helpers/dom-harness.js'
import { jsonOk, withFetchStub } from './helpers/fetch-stub.js'
import { makeAsk, makeConversation, makePlugin, makeSnapshot, makeTestStore } from './helpers/fixtures.js'
import { readHostStyles } from './helpers/host-styles.js'
import { resetPluginClientCache, seedPluginClientModule } from '../src/lib/plugin-client.js'

const { renderToStaticMarkup } = await import('react-dom/server')
const { DropdownMenuItem } = await import('@helmx/ui')
const { useComposerCommand, usePluginContext } = await import('@helmx/plugin-client')
const { Composer } = await import('../src/conversation/Composer.js')
const { AgentStandbyPane } = await import('../src/conversation/AgentStandbyPane.js')
const { HostStoreProviders } = await import('./helpers/host-store.js')

const q = <T extends Element = HTMLElement>(s: string, r: ParentNode = document) => r.querySelector<T>(s)
const qa = <T extends Element = HTMLElement>(s: string, r: ParentNode = document) => [...r.querySelectorAll<T>(s)]
const COMPOSER_CSS = readFileSync(new URL('../src/styles/composer.css', import.meta.url), 'utf8')
const STANDBY_PROFILE = { id: 'assistant', name: 'Assistant', model: 'magpie/auto/gemini-4-carbon', thinkingLevel: 'high', cwd: '/tmp', nodeId: 'local' }

const withStyle = (css: string, fn: () => void | Promise<void>) => {
  const s = Object.assign(document.createElement('style'), { textContent: css })
  document.head.appendChild(s)
  return Promise.resolve(fn()).finally(() => s.remove())
}
const composerCss = (theme = false) => (theme ? `:root { --fg-muted: rgb(11, 12, 13); --warn: rgb(21, 22, 23); --err: rgb(31, 32, 33); }\n${COMPOSER_CSS}` : COMPOSER_CSS)

afterEach(() => { resetStandbyDrafts(); resetPluginClientCache(); localStorage.removeItem('helmx:locale'); resetHappyDom() })

const conv = (contextUsage: ConversationSummary['contextUsage'], extra: Partial<ConversationSummary> = {}) =>
  makeConversation(1, { title: '会话 1', cwd: '/tmp', model: 'faux/faux-1', thinkingLevel: '', createdAt: 0, updatedAt: 0, ...(contextUsage !== undefined ? { contextUsage } : {}), ...extra })
const seededPlugin = (id: string, extra: Record<string, unknown> = {}) => makePlugin({ id, name: id.replace(/^builtin:/, ''), clientHashes: { 'index.tsx': 'seeded' }, ...extra })
const slotContrib = (pluginId: string, target: string, exportName: string, id = exportName, order?: number) => ({
  pluginId, surface: 'plugin.slot' as const, spec: { id, target, ...(order !== undefined ? { order } : {}), client: { module: 'index.tsx', export: exportName } },
})
const composerEl = (store: ReturnType<typeof makeTestStore>, conversation: ConversationSummary) =>
  e(HostStoreProviders, { value: store }, e(Composer, { key: conversation.id, conversation, prefill: null }))

test('status slot: restart contextUsage merge, ComposerScopeProps order, zero-noise default, zh-CN/en localization & overflow scrolling', async () => {
  let receivedUsage: ConversationSummary['contextUsage']
  seedPluginClientModule('builtin:usage-probe', 'index.tsx', {
    UsageProbe: (p: ComposerScopeProps) => {
      receivedUsage = p.conversation.contextUsage
      return e('span', { className: 'usage-probe', 'data-probe': 'composer-status' }, `conv:${p.conversation.id} draft:${p.composer.draft.length} ctx-composer:${usePluginContext().composer !== undefined} tok:${p.conversation.contextUsage?.tokens ?? 0}`)
    },
  })
  const base = conv(undefined)
  const merged = mergeConversationDetail(applySnapshot(emptyLiveState(), makeSnapshot({ bootId: 'test-boot', seq: 3, conversations: [base] })), { ...base, entries: [], contextUsage: { tokens: 25_000, contextWindow: 100_000 } }).conversations[0]!
  const store = makeTestStore({ conversations: [merged], plugins: [seededPlugin('builtin:usage-probe')], uiContributions: [slotContrib('builtin:usage-probe', COMPOSER_STATUS_SLOT, 'UsageProbe', 'usage-probe')] })

  const html = renderToStaticMarkup(composerEl(store, merged))
  const [boxAt, tbAt, rowAt, slotAt, exAt] = ['composer-box', 'composer-toolbar', 'composer-status-row', 'composer-status-slot', 'composer-extras'].map((s) => html.indexOf(s))
  assert.ok(html.includes('data-probe="composer-status"') && /conv:1 draft:0 ctx-composer:true tok:25000/.test(html) && boxAt! >= 0 && tbAt! > boxAt! && rowAt! > tbAt! && slotAt! > rowAt! && (exAt! < 0 || exAt! < rowAt!))

  await withMountedRoot(composerEl(store, merged), async ({ host }) => {
    assert.deepEqual(receivedUsage, { tokens: 25_000, contextWindow: 100_000 })
    assert.match(q('.usage-probe', host)?.textContent ?? '', /tok:25000/)
  })

  // Zero-noise default, zh-CN/en localization, and horizontal overflow fade + wheel scrolling
  const c = conv({ tokens: null, contextWindow: 100_000, compacting: true })
  const storeZh = makeTestStore({ locale: 'zh-CN', conversations: [c] })
  await withMountedRoot(composerEl(storeZh, c), async ({ host, rerender }) => {
    assert.ok(q('.composer-status-slot', host) === null && q('[data-probe]', host) === null)
    await waitForCondition(() => q('textarea.composer-textarea[aria-label="输入消息"]', host) !== null)
    assert.ok(q('button[aria-label="更多操作与附件"]', host) !== null)
    await act(async () => { storeZh.setLocale('en') })
    await rerender(composerEl(storeZh, c))
    await waitForCondition(() => q('textarea.composer-textarea[aria-label="Type a message"]', host) !== null)
    assert.ok(q('button[aria-label="More actions and attachments"]', host) !== null)

    const row = q('.composer-status-row', host)!
    let [cw, sw, sl] = [200, 420, 0]
    Object.defineProperties(row, {
      clientWidth: { configurable: true, get: () => cw }, scrollWidth: { configurable: true, get: () => sw },
      scrollLeft: { configurable: true, get: () => sl, set: (v: number) => { sl = Math.max(0, Math.min(Math.max(0, sw - cw), Number(v) || 0)) } },
    })
    const attrs = () => [row.getAttribute('data-overflow-left'), row.getAttribute('data-overflow-right')]
    await act(async () => { window.dispatchEvent(new Event('resize')) }); assert.deepEqual(attrs(), [null, 'true'])
    const vEv = new window.WheelEvent('wheel', { deltaY: 60, bubbles: true, cancelable: true })
    await act(async () => { row.dispatchEvent(vEv) }); assert.equal(sl, 60); assert.equal(vEv.defaultPrevented, true)
    await act(async () => { row.dispatchEvent(new Event('scroll')) }); assert.deepEqual(attrs(), ['true', 'true'])
    row.scrollLeft = 220; await act(async () => { row.dispatchEvent(new Event('scroll')) }); assert.deepEqual(attrs(), ['true', null])
    const hEv = new window.WheelEvent('wheel', { deltaX: 40, deltaY: 10, bubbles: true, cancelable: true })
    await act(async () => { row.dispatchEvent(hEv) }); assert.equal(hEv.defaultPrevented, false); assert.equal(sl, 220)
    sw = 200; sl = 0; await act(async () => { window.dispatchEvent(new Event('resize')) }); assert.deepEqual(attrs(), [null, null])
    const noEv = new window.WheelEvent('wheel', { deltaY: 60, bubbles: true, cancelable: true })
    await act(async () => { row.dispatchEvent(noEv) }); assert.ok(!noEv.defaultPrevented && sl === 0)
  })
})

test('CSS stacking (z-index 80/120/1002), status single-line layout/empty-collapse, and no duplicate waiting timer', async () => {
  await withStyle(readHostStyles(), () => {
    const nodes: HTMLElement[] = []
    try {
      for (const [cls, exp, iz] of [
        ['helmx-popover-content magpie-quota-popover', '80'], ['helmx-popover-content composer-popover composer-model-popover', '80'],
        ['helmx-popover-content pane-more-popover', '80'], ['helmx-popover-content helmx-select-popover', '120'],
        ['helmx-popover-content magpie-quota-popover', '1002', '1002'],
      ] as const) {
        const w = document.createElement('div'); w.setAttribute('data-radix-popper-content-wrapper', '')
        const el = Object.assign(document.createElement('div'), { className: cls }); if (iz) el.style.zIndex = iz
        w.appendChild(el); document.body.appendChild(w); nodes.push(w)
        assert.equal(getComputedStyle(el).zIndex, exp)
      }
    } finally { nodes.forEach((n) => n.remove()) }
  })

  // Live-clock gate (the waiting stopwatch itself is rendered by AssistantTurn, never duplicated in the composer)
  const { conversationDurationNeedsLiveClock } = await import('../src/conversation/conversation-duration-model.js')
  const { resetServerClock } = await import('../src/lib/server-clock.js')
  const createdAt = new Date(2026, 10, 10, 14, 0, 0).getTime()
  const now = createdAt + 120_000
  const blk = { status: 'blocked', pendingAskCount: 1, pendingAskSince: now - 15_400 } as const
  assert.deepEqual([
    conversationDurationNeedsLiveClock({ status: 'idle', runDurationMs: 0 }),
    conversationDurationNeedsLiveClock({ status: 'working', runDurationMs: 0, runStartedAt: now - 12_300 }),
    conversationDurationNeedsLiveClock({ ...blk }),
    conversationDurationNeedsLiveClock({ status: 'blocked', pendingAskCount: 1 }),
    conversationDurationNeedsLiveClock({ status: 'done', runDurationMs: 125_000, completionSeq: 3, createdAt, updatedAt: createdAt + 300_000 }),
  ], [false, true, true, false, false])

  // Single-line layout, empty collapse, and no waiting timer in the composer while an approval is pending
  seedPluginClientModule('builtin:empty-status', 'index.tsx', { EmptyStatusProbe: () => null })
  seedPluginClientModule('builtin:demo-scroll', 'index.tsx', { DemoStatusProbe: () => e('span', { className: 'demo-status-probe' }, '120 t/s') })
  resetServerClock()
  const [empty, populated] = [conv(undefined), conv({ tokens: 75_000, contextWindow: 200_000 })]
  await withStyle(composerCss(true), async () => {
    const emptyStore = makeTestStore({ conversations: [empty], plugins: [seededPlugin('builtin:empty-status')], uiContributions: [slotContrib('builtin:empty-status', COMPOSER_STATUS_SLOT, 'EmptyStatusProbe', 'empty-status')] })
    await withMountedRoot(composerEl(emptyStore, empty), async ({ host, rerender }) => {
      const row = q('.composer-status-row', host)!
      assert.ok(row.previousElementSibling?.classList.contains('composer-box') && q('.composer-toolbar .composer-status-slot', host) === null && getComputedStyle(row).display === 'none')

      const done = conv(undefined, { status: 'done', runDurationMs: 65_000, completionSeq: 2, createdAt: 1_700_000_000_000, updatedAt: 1_700_000_200_000 })
      await rerender(composerEl(makeTestStore({ locale: 'zh-CN', conversations: [done] }), done))
      assert.ok(q('.composer-duration-status', host) === null)

      // Pending approval: the status row carries no second "waiting" timer (AssistantTurn owns that stopwatch) and stays collapsed.
      const blocked = conv(undefined, { status: 'blocked', pendingAskCount: 1, pendingAskSince: Date.now() - 10_400, runDurationMs: 30_000 })
      await rerender(composerEl(makeTestStore({ locale: 'zh-CN', conversations: [blocked], pendingAsks: [makeAsk({ id: 'ask-1', conversationId: 1 })] }), blocked))
      assert.deepEqual([q('.composer-duration-status', host), getComputedStyle(q('.composer-status-row', host)!).display, q('.ask-dock', host) !== null, host.textContent?.includes('等待审批')], [null, 'none', true, false])

      await rerender(composerEl(makeTestStore({ conversations: [populated], plugins: [seededPlugin('builtin:demo-scroll')], uiContributions: [slotContrib('builtin:demo-scroll', COMPOSER_STATUS_SLOT, 'DemoStatusProbe', 'demo-scroll')] }), populated))
      const rs = getComputedStyle(q('.composer-status-row', host)!)
      assert.deepEqual([rs.flexWrap, rs.overflowX, getComputedStyle(q('.demo-status-probe', host)!).flexShrink, getComputedStyle(q('.composer-status-slot', host)!).display], ['nowrap', 'auto', '0', 'contents'])

      await rerender(composerEl(makeTestStore({ conversations: [empty] }), empty))
      assert.equal(getComputedStyle(q('.composer-status-row', host)!).display, 'none')
    })
  })
  resetServerClock()
})

test('COMPOSER_STATUS_SLOT & COMPOSER_TOOLBAR_SLOT on Composer & AgentStandbyPane (preserve setDraftMeta)', async () => {
  let receivedStatus: ComposerStatusSlotProps | undefined
  let receivedPersisted: ComposerToolbarSlotProps | undefined
  let receivedStandby: ComposerToolbarSlotProps | undefined
  seedPluginClientModule('builtin:standby-slots', 'index.tsx', {
    StandbyStatusProbe: (p: ComposerStatusSlotProps) => { receivedStatus = p; return e('span', { className: 'standby-status-probe' }, p.effectiveModel ?? '') },
    PersistedToolbarProbe: (p: ComposerToolbarSlotProps) => { receivedPersisted = p; return e('button', { type: 'button', className: 'persisted-toolbar-probe' }, 'Tool') },
    StandbyToolbarProbe: (p: ComposerToolbarSlotProps) => { receivedStandby = p; return e('button', { type: 'button', className: 'standby-toolbar-probe', onClick: () => p.setDraftMeta?.('builtin:plan', { mode: 'planning' }) }, p.draftMeta ? 'Armed' : 'Arm') },
  })
  const c = conv(undefined)
  const html = renderToStaticMarkup(composerEl(makeTestStore({ conversations: [c], uiContributions: [slotContrib('builtin:standby-slots', COMPOSER_TOOLBAR_SLOT, 'PersistedToolbarProbe', 'tb-p')] }), c))
  const [lAt, mAt, pAt, rAt] = ['composer-toolbar-left', 'composer-model-button', 'persisted-toolbar-probe', 'composer-toolbar-right'].map((s) => html.indexOf(s))
  assert.ok(lAt! >= 0 && mAt! > lAt! && pAt! > mAt! && rAt! > pAt!)
  assert.ok(receivedPersisted?.conversation?.id === 1 && receivedPersisted?.conversation?.profileId === 'assistant' && receivedPersisted?.composer !== undefined && receivedPersisted?.setDraftMeta === undefined)

  const sStore = makeTestStore({
    profiles: [STANDBY_PROFILE], plugins: [seededPlugin('builtin:standby-slots')],
    uiContributions: [slotContrib('builtin:standby-slots', COMPOSER_STATUS_SLOT, 'StandbyStatusProbe', 'st-s'), slotContrib('builtin:standby-slots', COMPOSER_TOOLBAR_SLOT, 'StandbyToolbarProbe', 'tb-s')],
  })
  await withMountedRoot(e(HostStoreProviders, { value: sStore }, e(AgentStandbyPane, { profileId: 'assistant' })), async ({ host }) => {
    assert.ok(q('.composer-status-row .standby-status-probe', host) !== null)
    assert.deepEqual([receivedStatus?.effectiveModel, receivedStatus?.profileId, receivedStatus?.conversation], ['magpie/auto/gemini-4-carbon', 'assistant', undefined])
    const btn = q<HTMLButtonElement>('.composer-toolbar-left .standby-toolbar-probe', host)!
    assert.ok(btn !== null && q('.composer-status-row .standby-toolbar-probe', host) === null && receivedStandby?.conversation === undefined && receivedStandby?.profileId === 'assistant' && typeof receivedStandby?.setDraftMeta === 'function')
    await actClick(btn)
    assert.deepEqual([getStandbyDraft(standbyDraftKey({ panel: 'primary', profileId: 'assistant' })).inputMeta, standbyDirtyDraftKeys(), btn.textContent], [{ 'builtin:plan': { mode: 'planning' } }, [standbyDraftKey({ panel: 'primary', profileId: 'assistant' })], 'Armed'])
  })
})

test('Unified + menu (dedupe, shortcuts, upload, Composer & Standby), /plan useComposerCommand, and + menu focus guards', async () => {
  const fetchCalls: string[] = []
  let onCmdFocus: (() => void) | undefined
  let focusAfterClose: (() => void) | undefined
  let deferredOverlay: HTMLDivElement | undefined

  await withFetchStub(async (input) => {
    const url = String(input); fetchCalls.push(url)
    if (url.startsWith('/api/skills/scoped/catalog')) return jsonOk({ nodeId: 'local', skills: [], shadowedNodeSkillIds: [] })
    if (url.includes('/api/actions/builtin%3Aother-plugin/refresh')) onCmdFocus?.()
    return jsonOk({ ok: true })
  }, async () => {
    let toggleCount = 0
    seedPluginClientModule('builtin:menu-probe', 'index.tsx', {
      MenuSlotProbe: (p: ComposerMenuSlotProps) =>
        e(DropdownMenuItem, {
          className: 'menu-slot-probe-item',
          onSelect: () => { p.setDraftMeta?.('builtin:menu-probe', { armed: true }); p.onCloseMenu?.(); if (focusAfterClose) queueMicrotask(() => setTimeout(() => focusAfterClose?.(), 0)) },
        }, p.conversation !== undefined ? 'Slot Conv Action' : 'Slot Standby Action'),
    })
    seedPluginClientModule('builtin:plan', 'index.tsx', {
      PlanToolbarProbe: (p: ComposerToolbarSlotProps) => {
        const ok = p.conversation !== undefined && p.conversation.parentConversationId === undefined && (p.conversation.ownedBy ?? 'human') === 'human'
        useComposerCommand('toggle-plan', ok ? () => { toggleCount++ } : undefined)
        return null
      },
    })

    const sharedCmds = [
      { pluginId: 'builtin:plan', surface: 'commandPalette' as const, spec: { id: 'toggle-plan', title: 'Toggle Plan mode', slash: 'plan', actionId: 'toggle', input: {}, scope: { topLevelOnly: true, ownedBy: 'human' as const } } },
      { pluginId: 'builtin:menu-probe', surface: 'commandPalette' as const, spec: { id: 'dup-cmd', title: 'Duplicate Menu Cmd', slash: 'dup', actionId: 'dup' } },
      { pluginId: 'builtin:other-plugin', surface: 'commandPalette' as const, spec: { id: 'other-cmd', title: 'Refresh Summary', slash: 'summary', shortcut: 'Ctrl+.', actionId: 'refresh', icon: 'sparkles' } },
    ]
    const plugins = [seededPlugin('builtin:menu-probe'), seededPlugin('builtin:plan', { name: 'Plan Mode', actions: ['toggle'] })]
    const ui = [slotContrib('builtin:menu-probe', COMPOSER_MENU_SLOT, 'MenuSlotProbe', 'menu-probe-slot'), slotContrib('builtin:plan', COMPOSER_TOOLBAR_SLOT, 'PlanToolbarProbe', 'plan-toolbar', 20), ...sharedCmds]
    const openPlus = async (host: HTMLElement) => {
      await act(async () => { q<HTMLButtonElement>('button.composer-plus-trigger', host)!.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true })) })
      await flushMacrotask(10)
      return q('.composer-plus-menu', document.body)!
    }
    const items = () => qa('.composer-plus-menu [role="menuitem"]', document.body)
    const refreshes = () => fetchCalls.filter((u) => u === '/api/actions/builtin%3Aother-plugin/refresh').length
    const dispatchCmd = (panel: 'primary' | 'split') => act(async () => { window.dispatchEvent(new window.CustomEvent('helmx:shortcut', { detail: { action: 'run-plugin-command', panel, pluginId: 'builtin:other-plugin', commandId: 'other-cmd' } })) })
    const mk = (c: ConversationSummary) => composerEl(makeTestStore({ locale: 'en', conversations: [c], plugins, uiContributions: ui }), c)

    try {
      await withMountedRoot(mk(conv(undefined)), async ({ host, rerender }) => {
        const ta = await waitForComposerEditor(host)
        const trigger = q<HTMLButtonElement>('button.composer-plus-trigger', host)!

        // /plan local handler without RPC/banner
        await typeComposerText(ta, 'prefix /pl')
        assert.ok((q('.composer-popover')?.textContent ?? '').includes('/plan'))
        await actKey(ta, 'Enter')
        assert.equal(toggleCount, 1)
        assert.ok(readComposerText(ta) === 'prefix ' && !fetchCalls.some((u) => u.includes('/api/actions/builtin%3Aplan')) && q('.composer-command-banner', host) === null)
        await typeComposerText(ta, '/plan'); await actKey(ta, 'Escape'); await actKey(ta, 'Enter')
        assert.equal(toggleCount, 2); assert.equal(readComposerText(ta), '')

        // + menu items, dedupe, Escape return-focus, command execution, shortcut, upload click, overlay focus
        await typeComposerText(ta, 'hello @helper')
        const menu = await openPlus(host)
        const txt = items().map((el) => el.textContent ?? '')
        assert.ok(txt.some((t) => t.includes('Upload attachment')) && txt.some((t) => t.includes('Slot Conv Action')) && !txt.some((t) => t.includes('Duplicate Menu Cmd')) && !txt.some(t => t.includes('Refresh Summary')))
        await actKey(menu, 'Escape'); await flushMacrotask(20)
        assert.ok(q('.composer-plus-menu', document.body) === null && document.activeElement === trigger)

        onCmdFocus = () => { ta.focus() }
        await openPlus(host)
        await actClick(q('.composer-plus-menu-slash-item'))
        await waitForCondition(() => !!q('.composer-popover input'))
        await actClick(qa('.composer-popover [role="option"]').find(el => el.textContent?.includes('/summary')))
        await flushMacrotask(30)
        assert.ok(readComposerText(ta) === 'hello @helper' && refreshes() === 1 && document.activeElement === ta)
        await dispatchCmd('primary'); assert.ok(readComposerText(ta) === 'hello @helper' && refreshes() === 2)

        await openPlus(host)
        let clicks = 0; q<HTMLInputElement>('input[type="file"]', host)!.click = () => { clicks++ }
        await actClick(items().find((el) => (el.textContent ?? '').includes('Upload attachment'))); assert.equal(clicks, 1)

        focusAfterClose = () => { deferredOverlay = Object.assign(document.createElement('div'), { className: 'probe-opened-overlay', tabIndex: -1 }); document.body.appendChild(deferredOverlay); deferredOverlay.focus() }
        await openPlus(host); await actClick(q('.menu-slot-probe-item', document.body)); await flushMacrotask(30)
        assert.ok(q('.composer-plus-menu', document.body) === null && deferredOverlay !== undefined && document.activeElement === deferredOverlay)
        focusAfterClose = undefined; onCmdFocus = undefined

        // Excluded scopes for /plan
        for (const ex of [conv(undefined, { id: 2, parentConversationId: 1 }), conv(undefined, { id: 3, ownedBy: 'helmx' })]) {
          await rerender(mk(ex))
          await typeComposerText(await waitForComposerEditor(host), '/')
          assert.equal((q('.composer-popover')?.textContent ?? '').includes('/plan'), false)
        }

        // Standby + menu & shortcut panel scoping
        resetStandbyDrafts()
        const sStore = makeTestStore({ locale: 'en', profiles: [{ ...STANDBY_PROFILE, model: 'faux/faux-1', thinkingLevel: '' }], plugins, uiContributions: ui })
        await rerender(e(HostStoreProviders, { value: sStore }, e(AgentStandbyPane, { profileId: 'assistant' })))
        await openPlus(host)
        const sTxt = items().map((el) => el.textContent ?? '')
        assert.ok(sTxt.some((t) => t.includes('Upload attachment')) && sTxt.some((t) => t.includes('Slot Standby Action')) && !sTxt.some((t) => t.includes('Duplicate Menu Cmd')) && !sTxt.some(t => t.includes('Refresh Summary')))
        await actClick(q('.menu-slot-probe-item', document.body))
        assert.deepEqual([getStandbyDraft(standbyDraftKey({ panel: 'primary', profileId: 'assistant' })).inputMeta, standbyDirtyDraftKeys()], [{ 'builtin:menu-probe': { armed: true } }, [standbyDraftKey({ panel: 'primary', profileId: 'assistant' })]])

        const sTa = await waitForComposerEditor(host)
        await typeComposerText(sTa, 'standby @helper')
        await openPlus(host)
        const before = refreshes()
        await actClick(q('.composer-plus-menu-slash-item'))
        await waitForCondition(() => !!q('.composer-popover input'))
        await actClick(qa('.composer-popover [role="option"]').find(el => el.textContent?.includes('/summary')))
        assert.ok(readComposerText(sTa) === 'standby @helper' && refreshes() === before + 1)
        await dispatchCmd('split'); assert.equal(refreshes(), before + 1)
        await dispatchCmd('primary'); assert.ok(readComposerText(sTa) === 'standby @helper' && refreshes() === before + 2)
      })
    } finally { deferredOverlay?.remove() }
  })
})
