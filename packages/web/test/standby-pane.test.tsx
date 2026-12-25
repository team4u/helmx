/**
 * DOM interaction tests for standby UX: StandbyProfilePicker, 4-guard auto-focus,
 * helmx:shortcut focus/picker, StandbyEnvBar, references, openAgentStandby, and @ completion.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { Profile } from '@helmx/protocol'
import {
  actClick, actKey, actType, ensureHappyDom, flushMacrotask, mockMatchMedia, mountDomRoot,
  resetHappyDom, stubScrollIntoView, waitForCondition, type MockMatchMediaHandle, type MountedDomRoot,
} from './helpers/dom-harness.js'
import { makeConversation, makePlugin } from './helpers/fixtures.js'
import { jsonOk, stubFetch } from './helpers/fetch-stub.js'
import { makeTestStore, stubStoreActions, type TestStoreOverrides } from './helpers/store.js'
import {
  getStandbyDraft, getStandbyFocusRequest, requestStandbyFocus, resetStandbyDrafts,
  setStandbyDraftInputMeta, standbyDraftKey, updateStandbyDraft,
} from '../src/conversation/conversation-stores.js'
import { appendComposerText, waitForComposerEditor } from './helpers/composer-editor-harness.js'

ensureHappyDom()

const { HostStoreProviders } = await import('./helpers/host-store.js')
const { ProfilePickerRoot } = await import('../src/profiles/ProfilePicker.js')
const { AgentStandbyPane } = await import('../src/conversation/AgentStandbyPane.js')
const { conversationsApi } = await import('../src/lib/api.js')
const { createPluginClientHostPort } = await import('../src/lib/plugin-client-host.js')
const { useLocationTargets } = await import('../src/lib/store-context.js')

const e = React.createElement
const COARSE_QUERY = '(hover: none) and (pointer: coarse)'
const twoProfiles: Profile[] = [{ id: 'assistant', name: 'Assistant' }, { id: 'coder', name: 'Coder', nodeId: 'remote-1', cwd: '/remote/repo' }]
const defaultModels = [{ id: 'openai/gpt-5', provider: 'openai', modelId: 'gpt-5', available: true, thinkingLevels: ['off', 'high'] }]

let mounted: MountedDomRoot | undefined
let mediaMock: MockMatchMediaHandle | undefined

const q = <T extends Element = HTMLElement>(sel: string, r: ParentNode = document) => r.querySelector<T>(sel)
const qa = <T extends Element = HTMLElement>(sel: string, r: ParentNode = document) => [...r.querySelectorAll<T>(sel)]
const keyOf = (panel: 'primary' | 'split', profileId: string, extra?: { nodeId?: string; cwd?: string }) => standbyDraftKey({ panel, profileId, ...extra })
const setTouch = (coarse = false) => { mediaMock?.restore(); mediaMock = mockMatchMedia(coarse ? (s) => s === COARSE_QUERY : () => false) }
const expectFocus = async (el: Element | null) => { await waitForCondition(() => document.activeElement === el); assert.ok(document.activeElement === el) }
const flushRaf = async () => { await act(async () => { await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))) }); await flushMacrotask(0) }

const makeStandbyStore = (overrides: TestStoreOverrides = {}) => makeTestStore({
  profiles: twoProfiles, models: defaultModels, modelDefaults: { defaultModel: 'openai/gpt-5' },
  nodes: [{ id: 'local', kind: 'local', online: true }, { id: 'remote-1', kind: 'byom', online: true }],
  primaryTarget: { kind: 'agent', profileId: 'assistant' }, rightTarget: null, focusedPanel: 'primary', ...overrides,
})

function cleanup(): void {
  mounted?.unmount(); mounted = undefined
  mediaMock?.restore(); mediaMock = undefined
  resetStandbyDrafts(); resetHappyDom()
}

async function mountStandby(store: ReturnType<typeof makeTestStore>, profileId = 'assistant', opts: { isSplit?: boolean; panelWrap?: boolean } = {}) {
  const pane = e(HostStoreProviders, { value: store }, e(AgentStandbyPane, { profileId, isSplit: opts.isSplit }))
  mounted = await mountDomRoot(opts.panelWrap ? e('div', { 'data-helmx-panel': opts.isSplit ? 'split' : 'primary' }, pane) : pane)
  return mounted
}

const dispatchShortcut = (action: string, panel: 'primary' | 'split') =>
  act(async () => { window.dispatchEvent(new CustomEvent('helmx:shortcut', { detail: { action, panel } })) })

async function openPickerAndPick(host: HTMLElement, profileId: string) {
  await actClick(q<HTMLButtonElement>('button.agent-standby-profile-trigger', host)!)
  await flushMacrotask(0)
  await actClick(q(`.agent-standby-profile-item[data-profile-id="${profileId}"]`)!)
  await flushMacrotask(0)
}

function DualPanelStage({ showPrimarySearch = false }: { showPrimarySearch?: boolean }) {
  const { primaryTarget, rightTarget, rightOpen } = useLocationTargets()
  const pane = (t: typeof primaryTarget, isSplit: boolean) =>
    t.kind === 'agent' ? e(AgentStandbyPane, { profileId: t.profileId, nodeId: t.nodeId, cwd: t.cwd, ...(isSplit ? { isSplit: true } : {}) }) : null
  return e('div', null,
    e('div', { 'data-helmx-panel': 'primary' }, showPrimarySearch ? e('input', { type: 'text', 'data-testid': 'primary-search' }) : null, pane(primaryTarget, false)),
    rightOpen && rightTarget?.kind === 'agent' ? e('div', { 'data-helmx-panel': 'split' }, pane(rightTarget, true)) : null,
  )
}

describe('standby-pane UX', () => {
  afterEach(cleanup)

  test('4-guard auto-focus: desktop fine-pointer focuses, overlays/touch/split guards block, explicit ticket & foreign/hidden inputs pass', async () => {
    setTouch(false)
    await expectFocus(await waitForComposerEditor((await mountStandby(makeStandbyStore())).host))
    cleanup()

    const blocked: Array<[string, () => Promise<MountedDomRoot>]> = [
      ['unfocused split', () => { setTouch(false); return mountStandby(makeStandbyStore({ primaryTarget: { kind: 'conversation', conversationId: 1 }, rightTarget: { kind: 'agent', profileId: 'coder' }, focusedPanel: 'primary' }), 'coder', { isSplit: true, panelWrap: true }) }],
      ['activeModal', () => { setTouch(false); return mountStandby(makeStandbyStore({ activeModal: { kind: 'command-palette' } })) }],
      ['drawer stack', () => { setTouch(false); return mountStandby(makeStandbyStore({ rightStage: { tabs: [{ kind: 'workbench', tab: 'artifacts' }], activeKey: 'wb:primary:artifacts', mru: ['wb:primary:artifacts'] } })) }],
      ['DOM dialog', () => { setTouch(false); const d = document.createElement('div'); d.setAttribute('role', 'dialog'); document.body.appendChild(d); return mountStandby(makeStandbyStore()) }],
      ['coarse touch passive', () => { setTouch(true); return mountStandby(makeStandbyStore()) }],
    ]
    for (const [label, setup] of blocked) {
      const pm = await waitForComposerEditor((await setup()).host)
      await flushRaf()
      assert.ok(document.activeElement !== pm, label)
      cleanup()
    }

    setTouch(true)
    requestStandbyFocus({ panel: 'primary', profileId: 'assistant', explicit: true })
    await expectFocus(await waitForComposerEditor((await mountStandby(makeStandbyStore())).host))
    assert.equal(getStandbyFocusRequest(), null)
    cleanup()

    for (const makeForeign of [
      () => Object.assign(document.createElement('input'), { type: 'text' }),
      () => { const w = document.createElement('div'); w.style.display = 'none'; const ta = document.createElement('textarea'); w.appendChild(ta); document.body.appendChild(w); return ta },
    ]) {
      setTouch(false)
      const el = makeForeign()
      if (!el.isConnected) document.body.appendChild(el)
      el.focus()
      await expectFocus(await waitForComposerEditor((await mountStandby(makeStandbyStore())).host))
      cleanup()
    }

    // Opposite split panel input blocks auto-focus
    setTouch(false)
    const opp = document.createElement('div'); opp.setAttribute('data-helmx-panel', 'primary')
    const oppIn = Object.assign(document.createElement('input'), { type: 'text' })
    opp.appendChild(oppIn); document.body.appendChild(opp); oppIn.focus()
    await mountStandby(makeStandbyStore({ primaryTarget: { kind: 'conversation', conversationId: 1 }, rightTarget: { kind: 'agent', profileId: 'coder' }, focusedPanel: 'split' }), 'coder', { isSplit: true, panelWrap: true })
    await flushRaf()
    assert.ok(document.activeElement === oppIn)
  })

  test('shortcuts: focus-composer & toggle-profile-picker respect panel scoping, draft preservation, and locked fallback', async () => {
    setTouch(false)
    updateStandbyDraft(keyOf('split', 'coder'), { text: 'keep my draft' })
    const r1 = await mountStandby(makeStandbyStore({ primaryTarget: { kind: 'conversation', conversationId: 1 }, rightTarget: { kind: 'agent', profileId: 'coder' }, focusedPanel: 'primary' }), 'coder', { isSplit: true, panelWrap: true })
    const pm1 = await waitForComposerEditor(r1.host)
    await flushRaf()
    assert.ok(document.activeElement !== pm1)
    await dispatchShortcut('focus-composer', 'primary')
    assert.ok(document.activeElement !== pm1)
    await dispatchShortcut('focus-composer', 'split')
    assert.ok(document.activeElement === pm1 && pm1.textContent?.trim() === 'keep my draft')
    cleanup()

    setTouch(false)
    const r2 = await mountStandby(makeStandbyStore({ primaryTarget: { kind: 'conversation', conversationId: 1 }, rightTarget: { kind: 'agent', profileId: 'assistant' }, focusedPanel: 'split' }), 'assistant', { isSplit: true, panelWrap: true })
    const pm2 = await waitForComposerEditor(r2.host)
    await flushRaf()
    await dispatchShortcut('toggle-profile-picker', 'primary')
    assert.ok(q('.agent-standby-profile-popover') === null)
    await dispatchShortcut('toggle-profile-picker', 'split'); await flushMacrotask(0)
    assert.ok(q('.agent-standby-profile-popover') !== null)
    await dispatchShortcut('toggle-profile-picker', 'split')
    await waitForCondition(() => q('.agent-standby-profile-popover') === null)
    await expectFocus(pm2)
    cleanup()

    setTouch(false)
    updateStandbyDraft(keyOf('primary', 'assistant'), { text: 'locked draft', conversationId: 99 })
    const lockedPm = await waitForComposerEditor((await mountStandby(makeStandbyStore())).host)
    act(() => lockedPm.blur())
    await dispatchShortcut('toggle-profile-picker', 'primary')
    assert.ok(q('.agent-standby-profile-popover') === null && document.activeElement === lockedPm)
  })

  test('central StandbyProfilePicker: static single/locked, popover metadata, replace + draft migration, and occupied-target guard', async () => {
    for (const setup of [
      () => mountStandby(makeStandbyStore({ profiles: [{ id: 'assistant', name: 'Assistant' }] })),
      () => { updateStandbyDraft(keyOf('primary', 'assistant'), { text: 'retry text', conversationId: 99 }); return mountStandby(makeStandbyStore()) },
    ]) {
      setTouch(false)
      const root = await setup()
      assert.ok(q('button.agent-standby-profile-trigger', root.host) === null && q('.agent-standby-intro .agent-standby-profile-static', root.host) !== null)
      assert.equal(q('.agent-standby-intro-name', root.host)?.textContent, 'Assistant')
      cleanup()
    }

    setTouch(false)
    const [aKey, cKey] = [keyOf('primary', 'assistant'), keyOf('primary', 'coder')]
    updateStandbyDraft(aKey, { text: 'migrate me', model: 'openai/gpt-5' })
    setStandbyDraftInputMeta(aKey, 'builtin:plan', { mode: 'planning' })
    const store = makeStandbyStore({ profiles: [{ id: 'assistant', name: 'Assistant' }, { id: 'coder', name: 'Coder', nodeId: 'remote-1', cwd: '/remote/repo', model: 'openai/gpt-5' }] })
    const root = await mountStandby(store)
    assert.ok(q('.pane-topbar button.agent-standby-profile-trigger', root.host) === null)
    const trigger = q<HTMLButtonElement>('.agent-standby-intro button.agent-standby-profile-trigger', root.host)!
    assert.deepEqual([trigger.getAttribute('aria-haspopup'), trigger.getAttribute('aria-expanded')], ['dialog', 'false'])

    await actClick(trigger); await flushMacrotask(0)
    const pop = q('.agent-standby-profile-popover')!
    assert.ok(q('input', pop) !== null)
    const items = qa('.agent-standby-profile-item', pop)
    assert.equal(items.length, 2)
    const byId = (id: string) => items.find((i) => i.getAttribute('data-profile-id') === id)!
    assert.ok(q('.agent-standby-profile-item-check', byId('assistant')) !== null && q('.agent-standby-profile-item-check', byId('coder')) === null)
    assert.ok(/remote-1/.test(byId('coder').textContent ?? '') && /\/remote\/repo · gpt-5/.test(q('.popover-item-meta', byId('coder'))?.textContent ?? ''))

    await actClick(byId('coder')); await flushMacrotask(0)
    assert.ok(q('.agent-standby-profile-popover') === null)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'agent', profileId: 'coder' })
    assert.equal(store.pendingHistoryMode, 'replace')
    assert.deepEqual([getStandbyDraft(aKey).text, getStandbyDraft(cKey).text, getStandbyDraft(cKey).inputMeta, getStandbyDraft(cKey).model, store.getNotices().length], ['', 'migrate me', { 'builtin:plan': { mode: 'planning' } }, undefined, 0])
    await expectFocus(await waitForComposerEditor(root.host))
    cleanup()

    setTouch(false)
    updateStandbyDraft(aKey, { text: 'assistant draft' }); updateStandbyDraft(cKey, { text: 'coder existing draft' })
    const occStore = makeStandbyStore()
    await openPickerAndPick((await mountStandby(occStore)).host, 'coder')
    assert.deepEqual(occStore.getPrimaryTarget(), { kind: 'agent', profileId: 'coder' })
    assert.deepEqual([getStandbyDraft(aKey).text, getStandbyDraft(cKey).text], ['assistant draft', 'coder existing draft'])
    assert.ok(occStore.getNotices().length === 1 && occStore.getNotices()[0]?.level === 'warning' && /Target profile already has an unsent draft/.test(occStore.getNotices()[0]?.title ?? ''))
  })

  test('StandbyProfilePicker search, keyboard nav, Escape return-focus, coarse touch guard, and split switching', async () => {
    const sixProfiles: Profile[] = [
      { id: 'assistant', name: 'Assistant' }, { id: 'coder', name: 'Coder', tags: ['engineering'], cwd: '/repo/code' },
      { id: 'reviewer', name: 'Reviewer', model: 'anthropic/claude-opus-4' }, { id: 'planner', name: 'Planner', tags: ['design'] },
      { id: 'ops', name: 'Ops', nodeId: 'prod-1' }, { id: 'writer', name: 'Writer', tags: ['docs'] },
    ]
    setTouch(false)
    const store = makeStandbyStore({ profiles: sixProfiles })
    const root = await mountStandby(store)
    const pm = await waitForComposerEditor(root.host)
    const trigger = q<HTMLButtonElement>('button.agent-standby-profile-trigger', root.host)!

    await actClick(trigger); await flushMacrotask(0)
    const pop = q('.agent-standby-profile-popover')!
    const s1 = q<HTMLInputElement>('.search-box.search-box-sm.composer-model-search-input input', pop)!
    await expectFocus(s1)
    await actType(s1, 'non-existent-role')
    assert.match(pop.textContent ?? '', /No matching profiles/)
    await actKey(s1, 'Enter')
    assert.ok(q('.agent-standby-profile-popover') !== null)
    await actKey(s1, 'Escape')
    await waitForCondition(() => q('.agent-standby-profile-popover') === null)
    await expectFocus(pm)

    await actClick(trigger); await flushMacrotask(0)
    const s2 = q<HTMLInputElement>('.agent-standby-profile-popover input')!
    await actType(s2, 'engineering')
    assert.deepEqual(qa('.agent-standby-profile-item').map((el) => el.getAttribute('data-profile-id')), ['coder'])
    await actType(s2, '')
    const opts = qa('.agent-standby-profile-item')
    assert.equal(opts.length, 6)
    await actKey(s2, 'ArrowDown'); await actKey(s2, 'Enter'); await flushMacrotask(0)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'agent', profileId: opts[1]!.getAttribute('data-profile-id')! })
    assert.equal(store.pendingHistoryMode, 'replace')
    cleanup()

    // Coarse touch viewport
    setTouch(true)
    const touchStore = makeStandbyStore({ profiles: sixProfiles })
    const touchRoot = await mountStandby(touchStore)
    const touchPm = await waitForComposerEditor(touchRoot.host)
    await actClick(q<HTMLButtonElement>('button.agent-standby-profile-trigger', touchRoot.host)!); await flushRaf()
    const tSearch = q<HTMLInputElement>('.agent-standby-profile-popover input')!
    assert.ok(tSearch !== null && document.activeElement !== tSearch)
    await actKey(tSearch, 'Escape'); await flushRaf()
    assert.ok(document.activeElement !== touchPm)
    await openPickerAndPick(touchRoot.host, 'coder'); await flushRaf()
    assert.deepEqual(touchStore.getPrimaryTarget(), { kind: 'agent', profileId: 'coder' })
    await expectFocus(await waitForComposerEditor(touchRoot.host))
    cleanup()

    // Split switching: within split, collapse to primary, occupied primary guard
    const [saKey, scKey, pcKey] = [keyOf('split', 'assistant'), keyOf('split', 'coder'), keyOf('primary', 'coder')]
    setTouch(false); updateStandbyDraft(saKey, { text: 'split draft' })
    const sp1 = makeStandbyStore({ primaryTarget: { kind: 'conversation', conversationId: 1 }, rightTarget: { kind: 'agent', profileId: 'assistant' }, focusedPanel: 'split' })
    await openPickerAndPick((await mountStandby(sp1, 'assistant', { isSplit: true, panelWrap: true })).host, 'coder')
    assert.deepEqual(sp1.getRightTarget(), { kind: 'agent', profileId: 'coder' })
    assert.deepEqual(sp1.getRightStage().tabs.map((f) => (f.kind === 'agent' ? `a:${f.profileId}` : f.kind)), ['a:coder'])
    assert.deepEqual([sp1.pendingHistoryMode, getStandbyDraft(scKey).text, getStandbyDraft(saKey).text], ['replace', 'split draft', ''])
    cleanup()

    setTouch(false); updateStandbyDraft(saKey, { text: 'carry to primary' })
    const sp2 = makeStandbyStore({ primaryTarget: { kind: 'agent', profileId: 'coder' }, rightTarget: { kind: 'agent', profileId: 'assistant' }, focusedPanel: 'split' })
    await openPickerAndPick((await mountStandby(sp2, 'assistant', { isSplit: true, panelWrap: true })).host, 'coder')
    assert.deepEqual([getStandbyDraft(pcKey).text, getStandbyDraft(saKey).text, sp2.getRightStage().tabs.length, sp2.getFocusedPanel()], ['carry to primary', '', 0, 'primary'])
    cleanup()

    setTouch(false); updateStandbyDraft(pcKey, { text: 'existing primary draft' }); updateStandbyDraft(saKey, { text: 'split draft kept safe' })
    const sp3 = makeStandbyStore({ primaryTarget: { kind: 'agent', profileId: 'coder' }, rightTarget: { kind: 'agent', profileId: 'assistant' }, focusedPanel: 'split' })
    await openPickerAndPick((await mountStandby(sp3, 'assistant', { isSplit: true, panelWrap: true })).host, 'coder')
    assert.deepEqual([getStandbyDraft(pcKey).text, getStandbyDraft(saKey).text, sp3.getRightStage().tabs.length, sp3.getNotices().some((n) => n.level === 'warning')], ['existing primary draft', 'split draft kept safe', 1, true])
  })

  test('StandbyEnvBar focus, caret="end" focus preservation, and .helmx-md-host--hidden focus recovery', async () => {
    const restoreFetch = stubFetch((input) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'http://localhost')
      if (url.pathname === '/api/nodes/local/dirs') return Promise.resolve(jsonOk({ nodeId: 'local', path: '/root', home: '/root', parent: null, entries: [], truncated: false }))
      return Promise.resolve(jsonOk({}, 404))
    })
    try {
      const clickCustom = (host: HTMLElement) => actClick(q('.agent-standby-env-bar', host)!)
      setTouch(false)
      const r1 = await mountStandby(makeStandbyStore())
      await clickCustom(r1.host)
      await waitForCondition(() => q<HTMLInputElement>('input.composer-env-cwd-input')?.value === '/root')
      const cwdIn = q<HTMLInputElement>('input.composer-env-cwd-input')!
      await expectFocus(cwdIn)
      await actType(cwdIn, '/tmp/custom'); assert.equal(cwdIn.value, '/tmp/custom')
      cleanup()

      setTouch(true)
      const r2 = await mountStandby(makeStandbyStore())
      await clickCustom(r2.host); await flushRaf()
      assert.ok(q('input.composer-env-cwd-input') !== null && document.activeElement !== q('input.composer-env-cwd-input'))
      cleanup()
    } finally { restoreFetch() }

    // caret="end"
    setTouch(false)
    const draftKey = keyOf('primary', 'assistant')
    const initialDraft = '[Vault Overview](topics/overview.md)\n'
    updateStandbyDraft(draftKey, { text: initialDraft })
    requestStandbyFocus({ panel: 'primary', profileId: 'assistant', explicit: true, caret: 'end' })
    const pm = await waitForComposerEditor((await mountStandby(makeStandbyStore())).host)
    await expectFocus(pm)
    await act(async () => { updateStandbyDraft(draftKey, { text: `${initialDraft}[Linked Guide](topics/linked.md)\n` }); requestStandbyFocus({ panel: 'primary', profileId: 'assistant', explicit: true, caret: 'end' }) })
    await flushRaf()
    assert.ok(document.activeElement === pm && (pm.textContent ?? '').includes('Linked Guide'))
    await act(async () => { appendComposerText(pm, 'TAIL') })
    assert.ok((pm.textContent ?? '').endsWith('TAIL'))
    cleanup()

    // .helmx-md-host--hidden focus recovery
    setTouch(false)
    const origFocus = HTMLElement.prototype.focus
    HTMLElement.prototype.focus = function (o?: FocusOptions) { if (this instanceof Element && this.closest('.helmx-md-host--hidden') !== null) return; origFocus.call(this, o) }
    try {
      await expectFocus(await waitForComposerEditor((await mountStandby(makeStandbyStore())).host))
      cleanup()
      setTouch(true); requestStandbyFocus({ panel: 'primary', profileId: 'assistant', explicit: true })
      await expectFocus(await waitForComposerEditor((await mountStandby(makeStandbyStore())).host))
      assert.equal(getStandbyFocusRequest(), null)
    } finally { HTMLElement.prototype.focus = origFocus }
  })

  test('opening a portalled profile list reveals the selected role on its first mount', async () => {
    setTouch(false)
    const options = Array.from({ length: 40 }, (_, i) => ({ profileId: `p${i}`, label: `Role ${i}`, tags: [], remoteNodeId: null }))
    const revealed = stubScrollIntoView()
    function Picker() {
      const [open, setOpen] = React.useState(false)
      return <ProfilePickerRoot open={open} onOpenChange={setOpen} label="Role" profileId="p39" options={options}
        trigger={<button data-role-trigger>Choose</button>} onSelectProfile={() => {}} onReturnFocus={() => false} />
    }
    mounted = await mountDomRoot(<HostStoreProviders value={makeStandbyStore()}><Picker /></HostStoreProviders>)
    await actClick(q('[data-role-trigger]')!)
    await flushRaf()
    const current = q('[data-profile-id="p39"][aria-selected="true"]')
    assert.ok(current && revealed.includes(current))
  })

  test('the shared picker footer can start a standalone topic outside the filtered options', async () => {
    mediaMock = mockMatchMedia(query => query.startsWith('(max-width:'))
    const selections: string[] = []
    function Picker() {
      const [open, setOpen] = React.useState(false)
      return <ProfilePickerRoot open={open} onOpenChange={setOpen} label="Choose a role"
        trigger={<button type="button" data-role-trigger>Choose</button>}
        options={[{ profileId: 'coder', label: 'Coder', tags: [], remoteNodeId: null }]}
        onSelectProfile={id => selections.push(id)} onReturnFocus={picked => picked}
        footer={<button type="button" onClick={() => { selections.push('standalone'); setOpen(false) }}>Standalone</button>}
      />
    }
    mounted = await mountDomRoot(<HostStoreProviders value={makeStandbyStore()}><Picker /></HostStoreProviders>)
    await actClick(q('[data-role-trigger]')!)
    await actType(q<HTMLInputElement>('.helmx-mobile-sheet input')!, 'no match')
    assert.ok(!q('.helmx-mobile-sheet [role="option"]'))
    await actClick(q('.helmx-mobile-sheet .profile-picker-footer button')!)
    assert.deepEqual(selections, ['standalone'])
    assert.ok(!q('.helmx-mobile-sheet'))
  })

  test('desktop environment popover allows browsing in the nested directory dialog and restores defaults', async () => {
    setTouch(false)
    const restore = stubFetch(() => Promise.resolve(jsonOk({ nodeId: 'remote-1', path: '/srv/app', parent: '/srv', entries: [], truncated: false })))
    try {
      const { host } = await mountStandby(makeStandbyStore(), 'coder')
      await waitForComposerEditor(host)
      await actClick(q('.agent-standby-env-bar', host)!)
      const field = q<HTMLInputElement>('input.composer-env-cwd-input')!
      await expectFocus(field)
      await actClick(q('.composer-env-cwd-browse')!)
      await waitForCondition(() => q('.dir-picker-footer-path')?.textContent === '/srv/app')
      await actClick(q('.dir-picker-footer-actions .btn-primary')!)
      await waitForCondition(() => !q('.dir-picker-modal'))
      assert.ok(field.isConnected && field.value === '/srv/app')
      assert.equal(q('.agent-standby-directory')?.textContent, '/srv/app')
      await actClick(q('.agent-standby-env-actions button')!)
      assert.equal(q('.agent-standby-directory')?.textContent, '/remote/repo')
      assert.ok(!q('input.composer-env-cwd-input'))
    } finally { restore() }
  })

  test('phone pickers use sheets, keep profile search usable and preserve validation and directory browsing', async () => {
    mediaMock = mockMatchMedia(query => query.startsWith('(max-width:') || query === COARSE_QUERY)
    const restore = stubFetch(() => Promise.resolve(jsonOk({ nodeId: 'remote-1', path: '/remote/work', home: '/remote', parent: '/', entries: [], truncated: false })))
    try {
      const store = makeStandbyStore({ primaryTarget: { kind: 'agent', profileId: 'coder' } })
      const { host } = await mountStandby(store, 'coder')
      await actClick(q('.agent-standby-profile-trigger', host)!)
      const search = q<HTMLInputElement>('.helmx-mobile-sheet input')!
      assert.ok(search && document.activeElement !== search)
      await actType(search, 'Assistant')
      assert.equal(qa('.helmx-mobile-sheet [role="option"]').length, 1)
      await actKey(search, 'Escape')
      await waitForCondition(() => !q('.helmx-mobile-sheet'))
      await actType(q<HTMLTextAreaElement>('textarea.composer-textarea', host)!, 'project task')
      await actClick(q('.agent-standby-env-bar', host)!)
      const field = q<HTMLInputElement>('.helmx-mobile-sheet input.composer-env-cwd-input')!
      assert.ok(field && document.activeElement !== field)
      await actType(field, 'relative')
      assert.ok(q<HTMLButtonElement>('.btn-send', host)?.disabled)
      assert.equal(field.getAttribute('aria-invalid'), 'true')
      await actClick(q('.composer-env-cwd-browse')!)
      await waitForCondition(() => q('.dir-picker-footer-path')?.textContent === '/remote/work')
      await actClick(q('.dir-picker-footer-actions .btn-primary')!)
      await waitForCondition(() => !q('.dir-picker-modal'))
      assert.equal(field.value, '/remote/work')
      await actClick(q('.agent-standby-env-actions button:last-child')!)
      assert.equal(q('.agent-standby-env-bar', host)?.title, 'remote-1 · /remote/work')
      assert.ok(!q<HTMLButtonElement>('.btn-send', host)?.disabled)
    } finally { restore() }
  })

  test('references chips, empty-body split send with replaceTarget, and @ completion reference capsule', async () => {
    setTouch(false)
    const splitKey = keyOf('split', 'assistant')
    const overviewRef = { provider: 'core:workspace', id: 'topics/overview.md', label: 'Vault Overview', hint: 'topics/overview.md', icon: 'file-text' }
    const linkedRef = { provider: 'plugin:docs', id: 'topics/linked.md', label: 'Linked Guide', hint: 'Docs · topics/linked.md', icon: 'book-open', target: 'screen:plugin:docs/view?path=topics%2Flinked.md' }
    updateStandbyDraft(splitKey, { references: [overviewRef, linkedRef] })

    const openCalls: Array<{ target: unknown; opts: unknown }> = []
    const splitStore = makeStandbyStore({
      plugins: [makePlugin({ id: 'plugin:docs' })],
      uiContributions: [{ pluginId: 'plugin:docs', surface: 'screen', spec: { id: 'view', label: 'Docs', client: { module: 'index.tsx', export: 'View' } } }],
      primaryTarget: { kind: 'conversation', conversationId: 1 }, rightTarget: { kind: 'agent', profileId: 'assistant' }, focusedPanel: 'split',
    })
    stubStoreActions(splitStore, { openTarget: ((target: unknown, opts: unknown) => { openCalls.push({ target, opts }) }) as typeof splitStore.actions.openTarget })

    const root = await mountStandby(splitStore, 'assistant', { isSplit: true })
    await waitForComposerEditor(root.host)
    const chips = qa('.composer-attachments .composer-file-ref-chip', root.host)
    assert.deepEqual(chips.map((c) => q('.composer-file-ref-label', c)?.textContent), ['Vault Overview', 'Linked Guide'])
    assert.equal(chips[1]?.getAttribute('title'), 'Linked Guide — Docs · topics/linked.md')

    await actClick(q<HTMLButtonElement>('button.composer-file-ref-preview', chips[1]!)!)
    assert.deepEqual(openCalls[0], { target: linkedRef.target, opts: { split: true } })
    openCalls.length = 0

    const sendBtn = q<HTMLButtonElement>('button.btn-send', root.host)!
    assert.equal(sendBtn.disabled, false)
    await actClick(q<HTMLButtonElement>('button:not(.composer-file-ref-preview)', chips[0]!)!)
    assert.deepEqual(getStandbyDraft(splitKey).references, [linkedRef])
    await actClick(q<HTMLButtonElement>('.composer-file-ref-chip button:not(.composer-file-ref-preview)', root.host)!)
    assert.ok(qa('.composer-file-ref-chip', root.host).length === 0 && sendBtn.disabled)

    const [origCreate, origSubmit] = [conversationsApi.create, conversationsApi.submitInput]
    const submitted: Array<{ text: string; references?: unknown[] }> = []
    conversationsApi.create = (async () => makeConversation(99, { title: 'Notes', cwd: '/repo', model: '', thinkingLevel: '', completionSeq: 0, createdAt: 0, updatedAt: 0 })) as unknown as typeof conversationsApi.create
    conversationsApi.submitInput = (async (_id: number, body: { text: string; references?: unknown[] }) => { submitted.push(body); return {} }) as unknown as typeof conversationsApi.submitInput
    try {
      await act(async () => { updateStandbyDraft(splitKey, { references: [overviewRef] }) })
      await actClick(sendBtn)
      await waitForCondition(() => openCalls.length === 1)
      assert.deepEqual(submitted[0], { text: '', references: [overviewRef] })
      assert.deepEqual(openCalls[0], { target: { kind: 'conversation', conversationId: 99 }, opts: { history: 'replace', tabMode: 'pinned', split: true, replaceTarget: { kind: 'agent', profileId: 'assistant' } } })
    } finally { conversationsApi.create = origCreate; conversationsApi.submitInput = origSubmit }
    cleanup()

    // @ completion reference capsule
    setTouch(false)
    const noteRef = { provider: 'plugin:docs', id: 'topics/overview.md', label: 'Vault Overview', hint: 'Docs · topics/overview.md', icon: 'file-text', target: 'screen:plugin:docs/library?path=topics%2Foverview.md' }
    const cRoot = await mountStandby(makeStandbyStore({
      uiContributions: [{ pluginId: 'plugin:docs', surface: 'composer.completer', spec: { id: 'doc-refs', label: { en: 'Docs', 'zh-CN': '文档库' }, trigger: '@', priority: 80, source: { kind: 'doc', name: 'refs', itemsField: 'items' } } }],
      pluginDocs: { 'plugin:docs/refs': { items: [{ id: 'topics/overview.md', label: 'Vault Overview', insertText: '', hint: 'Docs · topics/overview.md', icon: 'file-text', reference: noteRef }] } },
    }))
    await waitForComposerEditor(cRoot.host)
    await actType(q<HTMLTextAreaElement>('textarea.composer-textarea', cRoot.host)!, '参考 @over'); await act(async () => {})
    assert.equal(qa('.composer-completion-popover [role="option"]', cRoot.host).length, 1)
    await actKey(window, 'Enter'); await act(async () => {})
    assert.deepEqual([getStandbyDraft(keyOf('primary', 'assistant')).text, getStandbyDraft(keyOf('primary', 'assistant')).references], ['参考 ', [noteRef]])
    assert.equal(qa('.composer-attachments .composer-file-ref-chip', cRoot.host).length, 1)
  })

  test('openAgentStandby(split:true) syncs focusedPanel, focuses split composer, and binds nodeId/cwd idempotently', async () => {
    setTouch(false)
    const store = makeStandbyStore({ primaryTarget: { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library' }, rightTarget: null, focusedPanel: 'primary' })
    const port = createPluginClientHostPort(store)
    mounted = await mountDomRoot(e(HostStoreProviders, { value: store }, e(DualPanelStage, { showPrimarySearch: true })))
    const search = q<HTMLInputElement>('[data-testid="primary-search"]', mounted.host)!
    search.focus()

    await act(async () => { port.openAgentStandby('coder', { split: true, references: [{ provider: 'core:workspace', id: 'topics/overview.md', label: 'Vault Overview' }] }) })
    assert.equal(store.getFocusedPanel(), 'split')
    const splitPm = await waitForComposerEditor(q('[data-helmx-panel="split"]', mounted.host)!)
    await expectFocus(splitPm)

    await act(async () => { store.actions.setFocusedPanel('primary'); search.focus() })
    await act(async () => { port.openAgentStandby('coder', { split: true, references: [{ provider: 'core:workspace', id: 'topics/linked.md', label: 'Linked Note' }] }) })
    assert.equal(store.getFocusedPanel(), 'split')
    await expectFocus(splitPm)

    await act(async () => { store.actions.openTarget({ kind: 'agent', profileId: 'assistant' }) })
    assert.equal(store.getFocusedPanel(), 'primary')
    await act(async () => { store.actions.openTarget({ kind: 'agent', profileId: 'coder' }, { split: true, focus: false }) })
    assert.equal(store.getFocusedPanel(), 'primary')
    cleanup()

    setTouch(false)
    const envStore = makeStandbyStore({ primaryTarget: { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library' }, rightTarget: null, focusedPanel: 'primary' })
    const envPort = createPluginClientHostPort(envStore)
    mounted = await mountDomRoot(e(HostStoreProviders, { value: envStore }, e(DualPanelStage)))
    const openEnv = () => act(async () => {
      envPort.openAgentStandby('coder', { split: true, nodeId: 'remote-1', cwd: 'C:\\work\\repo', appendText: 'Install psmux for me\n', dedupeToken: 'Install psmux for me' })
    })
    await openEnv()
    const frame = envStore.getRightStage().tabs[0]
    assert.ok(envStore.getFocusedPanel() === 'split' && frame?.kind === 'agent' && frame.nodeId === 'remote-1' && frame.cwd === 'C:\\work\\repo')
    const boundKey = keyOf('split', 'coder', { nodeId: 'remote-1', cwd: 'C:\\work\\repo' })
    assert.equal(getStandbyDraft(boundKey).envCustomized, false, 'opening a target is not a manual environment edit')

    const splitPane = q('[data-helmx-panel="split"]', mounted.host)!
    const editor = await waitForComposerEditor(splitPane)
    await waitForCondition(() => (editor.textContent ?? '').includes('Install psmux for me'))
    assert.equal(getStandbyDraft(keyOf('split', 'coder')).text, '')
    await expectFocus(editor)

    await openEnv()
    assert.equal(envStore.getRightStage().tabs.length, 1)
    assert.equal(getStandbyDraft(boundKey).text, 'Install psmux for me\n')
    assert.equal(q('.agent-standby-directory', splitPane)?.textContent, 'C:\\work\\repo')
  })

  test('standby profile node tag and picker options ignore last conversation node', async () => {
    setTouch(false)
    resetStandbyDrafts()
    const store = makeStandbyStore({
      conversations: [makeConversation({ id: 7, profileId: 'assistant', nodeId: 'remote-1' })],
    })
    const root = await mountStandby(store)
    assert.equal(q('.agent-standby-profile-trigger .remote-node-tag', root.host), null)
    await actClick(q<HTMLButtonElement>('.agent-standby-profile-trigger', root.host)!); await flushMacrotask(0)
    const items = qa('.agent-standby-profile-item', q('.agent-standby-profile-popover')!)
    assert.equal(items.length, 2)
    const assistantItem = items.find((i) => i.getAttribute('data-profile-id') === 'assistant')!
    const coderItem = items.find((i) => i.getAttribute('data-profile-id') === 'coder')!
    assert.equal(q('.remote-node-tag', assistantItem), null)
    assert.equal(q('.remote-node-tag', coderItem)?.textContent, '@remote-1')
    cleanup()

    const pinned = await mountStandby(makeStandbyStore(), 'coder')
    assert.equal(q('.agent-standby-node', pinned.host)?.textContent, 'remote-1')
    cleanup()
  })
})
