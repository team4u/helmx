/**
 * DOM interaction tests for standby UX enhancements:
 * - central StandbyProfilePicker (Radix Popover, static intro for 1 profile or configLocked,
 *   search threshold >= 6, coarse touch auto-focus guard, keyboard nav, panel-scoped
 *   `toggle-profile-picker`, history:'replace', migrating/preserving draft);
 * - 4-guard auto-focus (focused panel, modals/drawers/DOM dialogs, mobile/coarse pointer, other inputs);
 * - helmx:shortcut `focus-composer` panel-scoped listener;
 * - standby quick actions, focus return, draft protection and model setup.
 * - StandbyEnvBar custom-env click auto-focusing the cwd input on desktop non-touch.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { Profile } from '@helmx/protocol'
import {
  actClick,
  actKey,
  actType,
  ensureHappyDom,
  flushMacrotask,
  mountDomRoot,
  resetHappyDom,
  waitForCondition,
  type MountedDomRoot,
} from './helpers/dom-harness.js'
import { makeConversation, makePlugin } from './helpers/fixtures.js'
import { makeTestStore, type TestStoreOverrides } from './helpers/store.js'
import {
  getStandbyDraft,
  getStandbyFocusRequest,
  requestStandbyFocus,
  resetStandbyDrafts,
  setStandbyDraftInputMeta,
  standbyDraftKey,
  updateStandbyDraft,
} from '../src/conversation/standby-model.js'
import { appendComposerText, waitForComposerEditor } from './helpers/composer-editor-harness.js'

ensureHappyDom()

const { HostStoreProviders } = await import('./helpers/host-store.js')
const { AgentStandbyPane } = await import('../src/conversation/AgentStandbyPane.js')
const { conversationsApi } = await import('../src/lib/api.js')
const { createPluginClientHostPort } = await import('../src/lib/plugin-client-host.js')
const { useLocationTargets } = await import('../src/lib/store-context.js')

const e = React.createElement
const HELMX_SHORTCUT_EVENT = 'helmx:shortcut'

const twoProfiles: Profile[] = [
  { id: 'assistant', name: 'Assistant' },
  { id: 'coder', name: 'Coder', nodeId: 'remote-1', cwd: '/remote/repo' },
]

const defaultModels = [
  { id: 'openai/gpt-5', provider: 'openai', modelId: 'gpt-5', available: true, thinkingLevels: ['off', 'high'] },
]

const createdStores: Array<ReturnType<typeof makeTestStore>> = []
let mounted: MountedDomRoot | undefined

function makeStandbyStore(overrides: TestStoreOverrides = {}) {
  const store = makeTestStore({
    profiles: twoProfiles,
    models: defaultModels,
    modelDefaults: { defaultModel: 'openai/gpt-5' },
    nodes: [
      { id: 'local', kind: 'local', online: true },
      { id: 'remote-1', kind: 'byom', online: true },
    ],
    primaryTarget: { kind: 'agent', profileId: 'assistant' },
    rightTarget: null,
    focusedPanel: 'primary',
    ...overrides,
  })
  createdStores.push(store)
  return store
}

async function flushAnimationFrames(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  })
  await flushMacrotask(0)
}

function stubMatchMedia(predicate: (query: string) => boolean): void {
  window.matchMedia = ((query: string) => ({
    matches: predicate(query),
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia
}

function cleanup(): void {
  mounted?.unmount()
  mounted = undefined
  while (createdStores.length > 0) createdStores.pop()!.dispose()
  resetStandbyDrafts()
  resetHappyDom()
}

const waitForManagedEditable = (
  host: HTMLElement,
  selector = 'textarea.composer-textarea[data-composer-draft-managed="true"]',
) => waitForComposerEditor(host, selector)

async function mountStandby(
  store: ReturnType<typeof makeTestStore>,
  profileId = 'assistant',
  opts: { isSplit?: boolean; panelWrap?: boolean } = {},
): Promise<MountedDomRoot> {
  const pane = e(HostStoreProviders, { value: store }, e(AgentStandbyPane, { profileId, isSplit: opts.isSplit }))
  const el = opts.panelWrap ? e('div', { 'data-helmx-panel': opts.isSplit ? 'split' : 'primary' }, pane) : pane
  mounted = await mountDomRoot(el)
  return mounted
}

async function dispatchShortcut(action: string, panel: 'primary' | 'split'): Promise<void> {
  await act(async () => {
    window.dispatchEvent(new CustomEvent(HELMX_SHORTCUT_EVENT, { detail: { action, panel } }))
  })
}

async function openPickerAndPick(host: HTMLElement, profileId: string): Promise<void> {
  const trigger = host.querySelector<HTMLButtonElement>('button.agent-standby-profile-trigger')!
  assert.ok(trigger !== null)
  await actClick(trigger)
  await flushMacrotask(0)
  const item = document.querySelector<HTMLElement>(`.agent-standby-profile-item[data-profile-id="${profileId}"]`)!
  assert.ok(item !== null)
  await actClick(item)
  await flushMacrotask(0)
}

async function captureShortcutEvents(fn: () => Promise<void>): Promise<Array<{ action?: string; panel?: string }>> {
  const events: Array<{ action?: string; panel?: string }> = []
  const onShortcut = (ev: Event): void => {
    events.push((ev as CustomEvent<{ action?: string; panel?: string }>).detail)
  }
  window.addEventListener(HELMX_SHORTCUT_EVENT, onShortcut)
  try {
    await fn()
    return events
  } finally {
    window.removeEventListener(HELMX_SHORTCUT_EVENT, onShortcut)
  }
}

describe('standby-pane UX', () => {
  afterEach(cleanup)

  test('4-guard auto-focus: focuses textarea on mount when focused desktop fine-pointer panel has no overlays or other focused input', async () => {
    stubMatchMedia(() => false)
    const root = await mountStandby(makeStandbyStore())
    const pm = await waitForManagedEditable(root.host)
    await waitForCondition(() => document.activeElement === pm)
    assert.ok(document.activeElement === pm, 'focused primary standby pane auto-focuses its WYSIWYG editor')
  })

  test('4-guard auto-focus: blocks unfocused split pane, open modal/drawer/dialog, mobile/coarse pointer, and other focused input', async () => {
    const assertBlocksFocus = async (
      label: string,
      setup: () => Promise<MountedDomRoot>,
    ): Promise<void> => {
      const root = await setup()
      const pm = await waitForManagedEditable(root.host)
      await flushAnimationFrames()
      assert.ok(document.activeElement !== pm, label)
      cleanup()
    }

    // 1. Unfocused split pane
    await assertBlocksFocus('unfocused split pane must never steal focus', async () => {
      stubMatchMedia(() => false)
      const splitStore = makeStandbyStore({
        primaryTarget: { kind: 'conversation', conversationId: 1 },
        rightTarget: { kind: 'agent', profileId: 'coder' },
        focusedPanel: 'primary',
      })
      return mountStandby(splitStore, 'coder', { isSplit: true, panelWrap: true })
    })

    // 2. Active modal open
    await assertBlocksFocus('open activeModal blocks auto-focus', async () => {
      stubMatchMedia(() => false)
      return mountStandby(makeStandbyStore({ activeModal: { kind: 'command-palette' } }))
    })

    // 3. Narrow overlay right stage open
    await assertBlocksFocus('open drawer stack blocks auto-focus', async () => {
      stubMatchMedia(() => false)
      return mountStandby(
        makeStandbyStore({
          rightStage: {
            tabs: [{ kind: 'workbench', tab: 'artifacts' }],
            activeKey: 'wb:primary:artifacts',
            mru: ['wb:primary:artifacts'],
          },
        }),
      )
    })

    // 4. DOM [role="dialog"] open
    await assertBlocksFocus('open DOM dialog blocks auto-focus', async () => {
      stubMatchMedia(() => false)
      const dialog = document.createElement('div')
      dialog.setAttribute('role', 'dialog')
      document.body.appendChild(dialog)
      return mountStandby(makeStandbyStore())
    })

    // 5. Mobile / coarse-pointer viewport: passive mount blocks focus, explicit ticket focuses
    await assertBlocksFocus('passive coarse touch mount blocks auto-focus', async () => {
      stubMatchMedia((q) => q === '(hover: none) and (pointer: coarse)')
      return mountStandby(makeStandbyStore())
    })

    stubMatchMedia((q) => q === '(hover: none) and (pointer: coarse)')
    requestStandbyFocus({ panel: 'primary', profileId: 'assistant', explicit: true })
    const explicitRoot = await mountStandby(makeStandbyStore())
    const explicitMobilePm = await waitForManagedEditable(explicitRoot.host)
    await waitForCondition(() => document.activeElement === explicitMobilePm)
    assert.ok(document.activeElement === explicitMobilePm)
    assert.equal(getStandbyFocusRequest(), null, 'consumed explicit focus ticket is cleared')
    cleanup()

    // 6. External input & hidden <Activity> textarea do NOT block; opposite split panel input DOES block
    stubMatchMedia(() => false)
    const externalInput = document.createElement('input')
    externalInput.type = 'text'
    document.body.appendChild(externalInput)
    externalInput.focus()
    const extRoot = await mountStandby(makeStandbyStore())
    const primaryPm = await waitForManagedEditable(extRoot.host)
    await waitForCondition(() => document.activeElement === primaryPm)
    assert.ok(document.activeElement === primaryPm)
    cleanup()

    stubMatchMedia(() => false)
    const hiddenWrap = document.createElement('div')
    hiddenWrap.style.display = 'none'
    const hiddenTa = document.createElement('textarea')
    hiddenWrap.appendChild(hiddenTa)
    document.body.appendChild(hiddenWrap)
    hiddenTa.focus()
    const hiddenRoot = await mountStandby(makeStandbyStore())
    const pmAfterHidden = await waitForManagedEditable(hiddenRoot.host)
    await waitForCondition(() => document.activeElement === pmAfterHidden)
    assert.ok(document.activeElement === pmAfterHidden)
    cleanup()

    stubMatchMedia(() => false)
    const oppositePanel = document.createElement('div')
    oppositePanel.setAttribute('data-helmx-panel', 'primary')
    const oppositeInput = document.createElement('input')
    oppositeInput.type = 'text'
    oppositePanel.appendChild(oppositeInput)
    document.body.appendChild(oppositePanel)
    oppositeInput.focus()
    const oppositeFocusStore = makeStandbyStore({
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      rightTarget: { kind: 'agent', profileId: 'coder' },
      focusedPanel: 'split',
    })
    await mountStandby(oppositeFocusStore, 'coder', { isSplit: true, panelWrap: true })
    await flushAnimationFrames()
    assert.ok(document.activeElement === oppositeInput, 'editable input in opposite split panel keeps focus')
  })

  test('focus-composer panel shortcut focuses matching standby textarea without modifying draft and ignores other panel', async () => {
    stubMatchMedia(() => false)
    const key = standbyDraftKey({ panel: 'split', profileId: 'coder' })
    updateStandbyDraft(key, { text: 'keep my draft' })
    const store = makeStandbyStore({
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      rightTarget: { kind: 'agent', profileId: 'coder' },
      focusedPanel: 'primary',
    })
    const root = await mountStandby(store, 'coder', { isSplit: true, panelWrap: true })
    const pm = await waitForManagedEditable(root.host)
    await flushAnimationFrames()
    assert.ok(document.activeElement !== pm)

    await dispatchShortcut('focus-composer', 'primary')
    assert.ok(document.activeElement !== pm, 'primary focus-composer event ignores split pane')

    await dispatchShortcut('focus-composer', 'split')
    assert.ok(document.activeElement === pm, 'matching panel focus-composer focuses editor')
    assert.equal(pm.textContent?.trim(), 'keep my draft', 'focus-composer preserves existing draft text')
  })

  test('central StandbyProfilePicker: static label for single profile or configLocked; switches with history replace and migrates/preserves draft', async () => {
    stubMatchMedia(() => false)

    // Single profile -> static central label, plain topbar title, no picker trigger
    const singleRoot = await mountStandby(makeStandbyStore({ profiles: [{ id: 'assistant', name: 'Assistant' }] }))
    assert.ok(singleRoot.host.querySelector('.pane-topbar button.agent-standby-profile-trigger') === null)
    assert.ok(singleRoot.host.querySelector('button.agent-standby-profile-trigger') === null)
    assert.ok(singleRoot.host.querySelector('.agent-standby-intro .agent-standby-profile-static') !== null)
    assert.equal(singleRoot.host.querySelector('.agent-standby-intro-name')?.textContent, 'Assistant')
    cleanup()

    // configLocked (conversation anchored) -> static label even with 2 profiles
    stubMatchMedia(() => false)
    updateStandbyDraft(standbyDraftKey({ panel: 'primary', profileId: 'assistant' }), {
      text: 'retry text',
      conversationId: 99,
    })
    const lockedRoot = await mountStandby(makeStandbyStore())
    assert.ok(lockedRoot.host.querySelector('button.agent-standby-profile-trigger') === null)
    assert.ok(lockedRoot.host.querySelector('.agent-standby-intro .agent-standby-profile-static') !== null)
    assert.equal(lockedRoot.host.querySelector('.agent-standby-intro-name')?.textContent, 'Assistant')
    cleanup()

    // 2 profiles -> central trigger, popover with metadata + check icon, history:'replace', draft migration
    stubMatchMedia(() => false)
    const richProfiles: Profile[] = [
      { id: 'assistant', name: 'Assistant' },
      { id: 'coder', name: 'Coder', nodeId: 'remote-1', cwd: '/remote/repo', model: 'openai/gpt-5' },
    ]
    const assistantKey = standbyDraftKey({ panel: 'primary', profileId: 'assistant' })
    const coderKey = standbyDraftKey({ panel: 'primary', profileId: 'coder' })
    updateStandbyDraft(assistantKey, { text: 'migrate me', model: 'openai/gpt-5' })
    setStandbyDraftInputMeta(assistantKey, 'builtin:plan', { mode: 'planning' })
    const multiStore = makeStandbyStore({ profiles: richProfiles })
    const multiRoot = await mountStandby(multiStore)
    assert.ok(multiRoot.host.querySelector('.pane-topbar button.agent-standby-profile-trigger') === null)
    const trigger = multiRoot.host.querySelector<HTMLButtonElement>(
      '.agent-standby-intro button.agent-standby-profile-trigger',
    )!
    assert.ok(trigger !== null)
    assert.equal(trigger.getAttribute('aria-haspopup'), 'dialog')
    assert.equal(trigger.getAttribute('aria-expanded'), 'false')

    await actClick(trigger)
    await flushMacrotask(0)
    const popover = document.querySelector<HTMLElement>('.agent-standby-profile-popover')!
    assert.ok(popover !== null && popover.querySelector('input') === null)
    const items = [...popover.querySelectorAll<HTMLElement>('.agent-standby-profile-item')]
    assert.equal(items.length, 2)
    const assistantItem = items.find((item) => item.getAttribute('data-profile-id') === 'assistant')!
    const coderItem = items.find((item) => item.getAttribute('data-profile-id') === 'coder')!
    assert.ok(assistantItem.querySelector('.agent-standby-profile-item-check') !== null)
    assert.ok(coderItem.querySelector('.agent-standby-profile-item-check') === null)
    assert.match(coderItem.textContent ?? '', /remote-1/)
    assert.match(coderItem.querySelector('.popover-item-meta')?.textContent ?? '', /\/remote\/repo · gpt-5/)

    await actClick(coderItem)
    await flushMacrotask(0)
    assert.ok(document.querySelector('.agent-standby-profile-popover') === null)
    assert.deepEqual(multiStore.getPrimaryTarget(), { kind: 'agent', profileId: 'coder' })
    assert.equal(multiStore.pendingHistoryMode, 'replace')
    assert.equal(getStandbyDraft(assistantKey).text, '')
    assert.equal(getStandbyDraft(coderKey).text, 'migrate me')
    assert.deepEqual(getStandbyDraft(coderKey).inputMeta, { 'builtin:plan': { mode: 'planning' } })
    assert.equal(getStandbyDraft(coderKey).model, undefined)
    assert.equal(multiStore.getNotices().length, 0)
    const pm = await waitForManagedEditable(multiRoot.host)
    await waitForCondition(() => document.activeElement === pm)
    assert.ok(document.activeElement === pm)
    cleanup()

    // Target occupied -> preserves both drafts and pushes warning toast
    stubMatchMedia(() => false)
    updateStandbyDraft(assistantKey, { text: 'assistant draft' })
    updateStandbyDraft(coderKey, { text: 'coder existing draft' })
    const occupiedStore = makeStandbyStore()
    const occRoot = await mountStandby(occupiedStore)
    await openPickerAndPick(occRoot.host, 'coder')
    assert.deepEqual(occupiedStore.getPrimaryTarget(), { kind: 'agent', profileId: 'coder' })
    assert.equal(getStandbyDraft(assistantKey).text, 'assistant draft')
    assert.equal(getStandbyDraft(coderKey).text, 'coder existing draft')
    const notices = occupiedStore.getNotices()
    assert.equal(notices.length, 1)
    assert.equal(notices[0]?.level, 'warning')
    assert.match(notices[0]?.title ?? '', /Target profile already has an unsent draft/)
  })

  test('StandbyProfilePicker search threshold (>= 6), keyboard nav, Escape return-focus, and coarse touch guard', async () => {
    const sixProfiles: Profile[] = [
      { id: 'assistant', name: 'Assistant' },
      { id: 'coder', name: 'Coder', tags: ['engineering'], cwd: '/repo/code' },
      { id: 'reviewer', name: 'Reviewer', model: 'anthropic/claude-opus-4' },
      { id: 'planner', name: 'Planner', tags: ['design'] },
      { id: 'ops', name: 'Ops', nodeId: 'prod-1' },
      { id: 'writer', name: 'Writer', tags: ['docs'] },
    ]
    stubMatchMedia(() => false)
    const store = makeStandbyStore({ profiles: sixProfiles })
    const root = await mountStandby(store)
    const pm = await waitForManagedEditable(root.host)
    const trigger = root.host.querySelector<HTMLButtonElement>('button.agent-standby-profile-trigger')!

    await actClick(trigger)
    await flushMacrotask(0)
    const popover = document.querySelector<HTMLElement>('.agent-standby-profile-popover')!
    const searchBox = popover.querySelector<HTMLElement>('.search-box.search-box-sm.composer-model-search-input')
    assert.ok(searchBox !== null)
    const searchInput = searchBox.querySelector<HTMLInputElement>('input')!
    await waitForCondition(() => document.activeElement === searchInput)
    assert.ok(document.activeElement === searchInput)

    await actType(searchInput, 'non-existent-role')
    assert.match(popover.textContent ?? '', /No matching profiles/)
    await actKey(searchInput, 'Enter')
    assert.ok(document.querySelector('.agent-standby-profile-popover') !== null)

    await actKey(searchInput, 'Escape')
    await waitForCondition(() => document.querySelector('.agent-standby-profile-popover') === null)
    await waitForCondition(() => document.activeElement === pm)
    assert.ok(document.activeElement === pm)

    await actClick(trigger)
    await flushMacrotask(0)
    const searchInput2 = document.querySelector<HTMLInputElement>('.agent-standby-profile-popover input')!
    await actType(searchInput2, 'engineering')
    assert.deepEqual(
      [...document.querySelectorAll<HTMLElement>('.agent-standby-profile-item')].map((el) =>
        el.getAttribute('data-profile-id'),
      ),
      ['coder'],
    )

    await actType(searchInput2, '')
    const visibleOptions = [...document.querySelectorAll<HTMLElement>('.agent-standby-profile-item')]
    assert.equal(visibleOptions.length, 6)
    const secondProfileId = visibleOptions[1]!.getAttribute('data-profile-id')!
    await actKey(searchInput2, 'ArrowDown')
    await actKey(searchInput2, 'Enter')
    await flushMacrotask(0)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'agent', profileId: secondProfileId })
    assert.equal(store.pendingHistoryMode, 'replace')
    cleanup()

    // Coarse touch viewport
    stubMatchMedia((q) => q === '(hover: none) and (pointer: coarse)')
    const touchStore = makeStandbyStore({ profiles: sixProfiles })
    const touchRoot = await mountStandby(touchStore)
    const touchPm = await waitForManagedEditable(touchRoot.host)
    const touchTrigger = touchRoot.host.querySelector<HTMLButtonElement>('button.agent-standby-profile-trigger')!
    await actClick(touchTrigger)
    await flushAnimationFrames()
    const touchSearch = document.querySelector<HTMLInputElement>('.agent-standby-profile-popover input')!
    assert.ok(touchSearch !== null && document.activeElement !== touchSearch)

    await actKey(touchSearch, 'Escape')
    await flushAnimationFrames()
    assert.ok(document.activeElement !== touchPm)

    await openPickerAndPick(touchRoot.host, 'coder')
    await flushAnimationFrames()
    assert.deepEqual(touchStore.getPrimaryTarget(), { kind: 'agent', profileId: 'coder' })
    const nextTouchPm = await waitForManagedEditable(touchRoot.host)
    await waitForCondition(() => document.activeElement === nextTouchPm)
    assert.ok(document.activeElement === nextTouchPm)
  })

  test('toggle-profile-picker shortcut opens/toggles popover in matching panel, ignores other panel, and falls back to composer when locked', async () => {
    stubMatchMedia(() => false)
    const splitStore = makeStandbyStore({
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      rightTarget: { kind: 'agent', profileId: 'assistant' },
      focusedPanel: 'split',
    })
    const splitRoot = await mountStandby(splitStore, 'assistant', { isSplit: true, panelWrap: true })
    const splitPm = await waitForManagedEditable(splitRoot.host)
    await flushAnimationFrames()

    await dispatchShortcut('toggle-profile-picker', 'primary')
    assert.ok(document.querySelector('.agent-standby-profile-popover') === null)

    await dispatchShortcut('toggle-profile-picker', 'split')
    await flushMacrotask(0)
    assert.ok(document.querySelector('.agent-standby-profile-popover') !== null)

    await dispatchShortcut('toggle-profile-picker', 'split')
    await waitForCondition(() => document.querySelector('.agent-standby-profile-popover') === null)
    await waitForCondition(() => document.activeElement === splitPm)
    assert.ok(document.activeElement === splitPm)
    cleanup()

    stubMatchMedia(() => false)
    updateStandbyDraft(standbyDraftKey({ panel: 'primary', profileId: 'assistant' }), {
      text: 'locked draft',
      conversationId: 99,
    })
    const lockedRoot = await mountStandby(makeStandbyStore())
    const lockedPm = await waitForManagedEditable(lockedRoot.host)
    lockedPm.blur()
    await dispatchShortcut('toggle-profile-picker', 'primary')
    assert.ok(document.querySelector('.agent-standby-profile-popover') === null)
    assert.ok(document.activeElement === lockedPm)
  })

  test('quick actions reuse the file picker, open slash completions only for an empty draft and preserve text on search', async () => {
    stubMatchMedia(() => false)
    const store = makeStandbyStore()
    const { host } = await mountStandby(store)
    const input = await waitForManagedEditable(host)
    const buttons = [...host.querySelectorAll<HTMLButtonElement>('.agent-standby-shortcuts button')]
    const action = (label: string) => buttons.find((button) => button.textContent?.includes(label))!
    const fileInput = host.querySelector<HTMLInputElement>('input[type="file"]')!
    let picked = false
    fileInput.addEventListener('click', () => { picked = true })
    await actClick(action('Upload attachment'))
    assert.ok(picked)
    const commands = action('Commands & skills')
    await actClick(commands)
    assert.ok(document.activeElement === input)
    assert.equal(input.value, '/')
    assert.ok(host.querySelector('.composer-completion-popover') !== null)
    await actType(input, 'unsent text')
    assert.ok(commands.disabled)
    await actClick(action('Global search'))
    assert.deepEqual(store.getActiveModal(), { kind: 'command-palette' })
    assert.equal(input.value, 'unsent text')
  })

  test('quick actions are localized, respect model readiness and dispatch shortcuts for the current panel', async () => {
    stubMatchMedia(() => false)
    const root = await mountStandby(makeStandbyStore())
    const allBtn = root.host.querySelector<HTMLButtonElement>('button.agent-standby-shortcuts-all')!
    assert.ok(allBtn !== null && /All shortcuts/.test(allBtn.textContent ?? ''))
    const searchBtn = [...root.host.querySelectorAll<HTMLButtonElement>('.agent-standby-shortcuts button')].find(
      (b) => b.textContent?.includes('Global search'),
    )!
    assert.equal(searchBtn.textContent?.trim(), 'Global search')
    assert.match(searchBtn.title, /Global search \((?:Ctrl|⌘)\+?K\)/)
    assert.match(searchBtn.getAttribute('aria-label') ?? '', /Global search \((?:Ctrl|⌘)\+?K\)/)
    const dispatched = await captureShortcutEvents(() => actClick(allBtn))
    assert.deepEqual(dispatched, [{ action: 'open-shortcuts', panel: 'primary' }])
    cleanup()

    // Mobile <= 860px retains only Global search below the composer (omits paperclip, commands, all-shortcuts, and Mod+K)
    stubMatchMedia((q) => q.includes('860px'))
    const mobileRoot = await mountStandby(makeStandbyStore())
    const mobileShortcutBtns = [
      ...mobileRoot.host.querySelectorAll<HTMLButtonElement>('.agent-standby-shortcuts button'),
    ]
    assert.equal(mobileShortcutBtns.length, 1)
    assert.equal(mobileShortcutBtns[0]!.textContent?.trim(), 'Global search')
    assert.equal(mobileShortcutBtns[0]!.title, '')
    assert.equal(mobileShortcutBtns[0]!.getAttribute('aria-label'), null)
    cleanup()

    // zh-CN copy
    stubMatchMedia(() => false)
    const zhRoot = await mountStandby(makeStandbyStore({ locale: 'zh-CN' }))
    const zhText = zhRoot.host.querySelector('.agent-standby-shortcuts')?.textContent ?? ''
    for (const pat of [/上传附件/, /全局搜索/, /命令与技能/, /全部快捷键/]) {
      assert.match(zhText, pat)
    }
    cleanup()

    // Zero usable models -> hides hints strip while showing onboarding CTA
    stubMatchMedia(() => false)
    const zeroRoot = await mountStandby(makeStandbyStore({ models: [], modelDefaults: {} }))
    assert.ok(zeroRoot.host.querySelector('.callout-warn') !== null)
    assert.match(zeroRoot.host.querySelector('.callout-warn')?.textContent ?? '', /No available models configured yet/)
    assert.ok(zeroRoot.host.querySelector('.agent-standby-shortcuts') === null)
    cleanup()

    // Usable models exist but no default model selected -> shows default-model CTA and hides hints strip
    stubMatchMedia(() => false)
    const noDefaultRoot = await mountStandby(makeStandbyStore({ models: defaultModels, modelDefaults: {} }))
    assert.ok(noDefaultRoot.host.querySelector('.callout-warn') !== null)
    assert.match(noDefaultRoot.host.querySelector('.callout-warn')?.textContent ?? '', /No default model selected yet/)
    assert.ok(noDefaultRoot.host.querySelector('.agent-standby-shortcuts') === null)
    cleanup()

    // Split panel dispatches open-shortcuts with panel='split' and switches profile within split pane
    stubMatchMedia(() => false)
    const splitAssistantKey = standbyDraftKey({ panel: 'split', profileId: 'assistant' })
    const splitCoderKey = standbyDraftKey({ panel: 'split', profileId: 'coder' })
    updateStandbyDraft(splitAssistantKey, { text: 'split draft' })
    const splitStore = makeStandbyStore({
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      rightTarget: { kind: 'agent', profileId: 'assistant' },
      focusedPanel: 'split',
    })
    const splitRoot = await mountStandby(splitStore, 'assistant', { isSplit: true, panelWrap: true })
    const splitEvents = await captureShortcutEvents(() =>
      actClick(splitRoot.host.querySelector<HTMLButtonElement>('button.agent-standby-shortcuts-all')!),
    )
    assert.deepEqual(splitEvents, [{ action: 'open-shortcuts', panel: 'split' }])
    await openPickerAndPick(splitRoot.host, 'coder')
    assert.deepEqual(splitStore.getRightTarget(), { kind: 'agent', profileId: 'coder' })
    assert.deepEqual(
      splitStore.getRightStage().tabs.map((f) => (f.kind === 'agent' ? `a:${f.profileId}` : f.kind)),
      ['a:coder'],
    )
    assert.equal(splitStore.pendingHistoryMode, 'replace')
    assert.equal(getStandbyDraft(splitCoderKey).text, 'split draft')
    assert.equal(getStandbyDraft(splitAssistantKey).text, '')
    cleanup()

    // Split switch targeting same agent open on primary moves draft to primary and closes split slot
    stubMatchMedia(() => false)
    const splitDupPrimaryKey = standbyDraftKey({ panel: 'primary', profileId: 'coder' })
    const splitDupSourceKey = standbyDraftKey({ panel: 'split', profileId: 'assistant' })
    updateStandbyDraft(splitDupSourceKey, { text: 'carry to primary' })
    const dupStore = makeStandbyStore({
      primaryTarget: { kind: 'agent', profileId: 'coder' },
      rightTarget: { kind: 'agent', profileId: 'assistant' },
      focusedPanel: 'split',
    })
    const dupRoot = await mountStandby(dupStore, 'assistant', { isSplit: true, panelWrap: true })
    await openPickerAndPick(dupRoot.host, 'coder')
    assert.equal(getStandbyDraft(splitDupPrimaryKey).text, 'carry to primary')
    assert.equal(getStandbyDraft(splitDupSourceKey).text, '')
    assert.equal(dupStore.getRightStage().tabs.length, 0)
    assert.equal(dupStore.getFocusedPanel(), 'primary')
    cleanup()

    // Occupied primary target keeps split draft and split standby slot intact
    stubMatchMedia(() => false)
    updateStandbyDraft(splitDupPrimaryKey, { text: 'existing primary draft' })
    updateStandbyDraft(splitDupSourceKey, { text: 'split draft kept safe' })
    const occupiedDupStore = makeStandbyStore({
      primaryTarget: { kind: 'agent', profileId: 'coder' },
      rightTarget: { kind: 'agent', profileId: 'assistant' },
      focusedPanel: 'split',
    })
    const occDupRoot = await mountStandby(occupiedDupStore, 'assistant', { isSplit: true, panelWrap: true })
    await openPickerAndPick(occDupRoot.host, 'coder')
    assert.equal(getStandbyDraft(splitDupPrimaryKey).text, 'existing primary draft')
    assert.equal(getStandbyDraft(splitDupSourceKey).text, 'split draft kept safe')
    assert.equal(occupiedDupStore.getRightStage().tabs.length, 1)
    assert.equal(occupiedDupStore.getNotices().some((n) => n.level === 'warning'), true)
  })

  test('StandbyEnvBar Custom button auto-focuses cwd input on desktop non-touch and skips focus on coarse touch', async () => {
    const clickCustom = async (host: HTMLElement) => {
      const btn = [...host.querySelectorAll<HTMLButtonElement>('.agent-standby-env-bar button')].find(
        (b) => b.textContent?.trim() === 'Custom',
      )!
      assert.ok(btn !== undefined)
      await actClick(btn)
    }

    stubMatchMedia(() => false)
    const root = await mountStandby(makeStandbyStore())
    await clickCustom(root.host)
    await waitForCondition(() => root.host.querySelector('input.composer-env-cwd-input') !== null)
    const cwdInput = root.host.querySelector<HTMLInputElement>('input.composer-env-cwd-input')!
    await waitForCondition(() => document.activeElement === cwdInput)
    assert.ok(document.activeElement === cwdInput)
    await actType(cwdInput, '/tmp/custom')
    assert.equal(cwdInput.value, '/tmp/custom')
    cleanup()

    stubMatchMedia((q) => q === '(hover: none) and (pointer: coarse)')
    const touchRoot = await mountStandby(makeStandbyStore())
    await clickCustom(touchRoot.host)
    await flushAnimationFrames()
    const touchCwdInput = touchRoot.host.querySelector<HTMLInputElement>('input.composer-env-cwd-input')!
    assert.ok(touchCwdInput !== null && document.activeElement !== touchCwdInput)
  })

  test('explicit requestStandbyFocus with caret="end" preserves WYSIWYG focus and places caret at end of staged draft', async () => {
    stubMatchMedia(() => false)
    const draftKey = standbyDraftKey({ panel: 'primary', profileId: 'assistant' })
    const initialDraft = '[Vault Overview](topics/overview.md)\n'
    updateStandbyDraft(draftKey, { text: initialDraft })
    requestStandbyFocus({ panel: 'primary', profileId: 'assistant', explicit: true, caret: 'end' })
    const root = await mountStandby(makeStandbyStore())
    const pm = await waitForManagedEditable(root.host)
    await waitForCondition(() => document.activeElement === pm)
    assert.ok(document.activeElement === pm)

    await act(async () => {
      updateStandbyDraft(draftKey, { text: `${initialDraft}[Linked Guide](topics/linked.md)\n` })
      requestStandbyFocus({ panel: 'primary', profileId: 'assistant', explicit: true, caret: 'end' })
    })
    await flushAnimationFrames()
    assert.ok(document.activeElement === pm)
    assert.ok((pm.textContent ?? '').includes('Linked Guide'))
    await act(async () => {
      appendComposerText(pm, 'TAIL')
    })
    assert.ok((pm.textContent ?? '').endsWith('TAIL'))
  })

  test('auto-focus and explicit focus recover when browser ignores focus() inside .helmx-md-host--hidden during async Milkdown load', async () => {
    stubMatchMedia(() => false)
    const origFocus = HTMLElement.prototype.focus
    HTMLElement.prototype.focus = function (options?: FocusOptions): void {
      if (this instanceof Element && this.closest('.helmx-md-host--hidden') !== null) return
      origFocus.call(this, options)
    }
    try {
      const root = await mountStandby(makeStandbyStore())
      const pm = await waitForManagedEditable(root.host)
      await waitForCondition(() => document.activeElement === pm)
      assert.ok(document.activeElement === pm)
      cleanup()

      stubMatchMedia((q) => q === '(hover: none) and (pointer: coarse)')
      requestStandbyFocus({ panel: 'primary', profileId: 'assistant', explicit: true })
      const mobileRoot = await mountStandby(makeStandbyStore())
      const mobilePm = await waitForManagedEditable(mobileRoot.host)
      await waitForCondition(() => document.activeElement === mobilePm)
      assert.ok(document.activeElement === mobilePm)
      assert.equal(getStandbyFocusRequest(), null)
    } finally {
      HTMLElement.prototype.focus = origFocus
    }
  })

  test('references render as removable .composer-file-ref-chip capsules, support click navigation, enable empty-body send, and split send navigates with replaceTarget', async () => {
    stubMatchMedia(() => false)
    const splitKey = standbyDraftKey({ panel: 'split', profileId: 'assistant' })
    const overviewRef = {
      provider: 'core:workspace',
      id: 'topics/overview.md',
      label: 'Vault Overview',
      hint: 'topics/overview.md',
      icon: 'file-text',
    }
    const linkedRef = {
      provider: 'plugin:docs',
      id: 'topics/linked.md',
      label: 'Linked Guide',
      hint: 'Docs · topics/linked.md',
      icon: 'book-open',
      target: 'screen:plugin:docs/view?path=topics%2Flinked.md',
    }
    updateStandbyDraft(splitKey, { references: [overviewRef, linkedRef] })

    const splitStore = makeStandbyStore({
      plugins: [makePlugin({ id: 'plugin:docs' })],
      uiContributions: [
        {
          pluginId: 'plugin:docs',
          surface: 'screen',
          spec: { id: 'view', label: 'Docs', client: { module: 'index.tsx', export: 'View' } },
        },
      ],
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      rightTarget: { kind: 'agent', profileId: 'assistant' },
      focusedPanel: 'split',
    })
    const openCalls: Array<{ target: unknown; opts: unknown }> = []
    splitStore.actions.openTarget = ((target: unknown, opts: unknown) => {
      openCalls.push({ target, opts })
    }) as typeof splitStore.actions.openTarget

    const root = await mountStandby(splitStore, 'assistant', { isSplit: true })
    await waitForManagedEditable(root.host)

    const chips = [...root.host.querySelectorAll('.composer-attachments .composer-file-ref-chip')]
    assert.equal(chips.length, 2)
    assert.equal(chips[0]?.querySelector('.composer-file-ref-label')?.textContent, 'Vault Overview')
    assert.equal(chips[1]?.querySelector('.composer-file-ref-label')?.textContent, 'Linked Guide')
    assert.equal(chips[1]?.getAttribute('title'), 'Linked Guide — Docs · topics/linked.md')

    await actClick(chips[1]!.querySelector<HTMLButtonElement>('button.composer-file-ref-preview')!)
    assert.deepEqual(openCalls[0], {
      target: 'screen:plugin:docs/view?path=topics%2Flinked.md',
      opts: { split: true },
    })
    openCalls.length = 0

    const sendBtn = root.host.querySelector<HTMLButtonElement>('button.btn-send')!
    assert.equal(sendBtn.disabled, false)

    await actClick(chips[0]!.querySelector<HTMLButtonElement>('button:not(.composer-file-ref-preview)')!)
    assert.equal(root.host.querySelectorAll('.composer-file-ref-chip').length, 1)
    assert.deepEqual(getStandbyDraft(splitKey).references, [linkedRef])

    await actClick(
      root.host.querySelector<HTMLButtonElement>('.composer-file-ref-chip button:not(.composer-file-ref-preview)')!,
    )
    assert.equal(root.host.querySelectorAll('.composer-file-ref-chip').length, 0)
    assert.equal(sendBtn.disabled, true)

    const origCreate = conversationsApi.create
    const origSubmitInput = conversationsApi.submitInput
    const submittedPayloads: Array<{ text: string; references?: unknown[] }> = []
    conversationsApi.create = (async () =>
      makeConversation(99, {
        title: 'Notes',
        cwd: '/repo',
        model: '',
        thinkingLevel: '',
        completionSeq: 0,
        createdAt: 0,
        updatedAt: 0,
      })) as unknown as typeof conversationsApi.create
    conversationsApi.submitInput = (async (_id: number, body: { text: string; references?: unknown[] }) => {
      submittedPayloads.push(body)
      return {}
    }) as unknown as typeof conversationsApi.submitInput

    try {
      await act(async () => {
        updateStandbyDraft(splitKey, { references: [overviewRef] })
      })
      assert.equal(sendBtn.disabled, false)
      await actClick(sendBtn)
      await waitForCondition(() => openCalls.length === 1)
      assert.equal(submittedPayloads[0]?.text, '')
      assert.deepEqual(submittedPayloads[0]?.references, [overviewRef])
      assert.deepEqual(openCalls[0], {
        target: { kind: 'conversation', conversationId: 99 },
        opts: {
          history: 'replace',
          tabMode: 'pinned',
          split: true,
          replaceTarget: { kind: 'agent', profileId: 'assistant' },
        },
      })
    } finally {
      conversationsApi.create = origCreate
      conversationsApi.submitInput = origSubmitInput
    }
  })

  test('openAgentStandby(split:true) & openTarget sync focusedPanel and focus split standby composer on initial & repeat calls', async () => {
    stubMatchMedia(() => false)
    const store = makeStandbyStore({
      primaryTarget: { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library' },
      rightTarget: null,
      focusedPanel: 'primary',
    })
    const port = createPluginClientHostPort(store)

    function DualPanelStage() {
      const { primaryTarget, rightTarget, rightOpen } = useLocationTargets()
      return e(
        'div',
        null,
        e(
          'div',
          { 'data-helmx-panel': 'primary' },
          e('input', { type: 'text', 'data-testid': 'primary-search' }),
          primaryTarget.kind === 'agent' ? e(AgentStandbyPane, { profileId: primaryTarget.profileId }) : null,
        ),
        rightOpen && rightTarget?.kind === 'agent'
          ? e(
              'div',
              { 'data-helmx-panel': 'split' },
              e(AgentStandbyPane, { profileId: rightTarget.profileId, isSplit: true }),
            )
          : null,
      )
    }

    mounted = await mountDomRoot(e(HostStoreProviders, { value: store }, e(DualPanelStage)))
    const primarySearch = mounted.host.querySelector<HTMLInputElement>('[data-testid="primary-search"]')!
    primarySearch.focus()
    assert.ok(document.activeElement === primarySearch && store.getFocusedPanel() === 'primary')

    await act(async () => {
      port.openAgentStandby('coder', {
        split: true,
        references: [{ provider: 'core:workspace', id: 'topics/overview.md', label: 'Vault Overview' }],
      })
    })
    assert.equal(store.getFocusedPanel(), 'split')
    const splitPm = await waitForManagedEditable(mounted.host.querySelector<HTMLElement>('[data-helmx-panel="split"]')!)
    await waitForCondition(() => document.activeElement === splitPm)
    assert.ok(document.activeElement === splitPm)

    await act(async () => {
      store.actions.setFocusedPanel('primary')
      primarySearch.focus()
    })
    assert.ok(store.getFocusedPanel() === 'primary' && document.activeElement === primarySearch)

    await act(async () => {
      port.openAgentStandby('coder', {
        split: true,
        references: [{ provider: 'core:workspace', id: 'topics/linked.md', label: 'Linked Note' }],
      })
    })
    assert.equal(store.getFocusedPanel(), 'split')
    await waitForCondition(() => document.activeElement === splitPm)
    assert.ok(document.activeElement === splitPm)

    await act(async () => {
      store.actions.openTarget({ kind: 'agent', profileId: 'assistant' })
    })
    assert.equal(store.getFocusedPanel(), 'primary')

    await act(async () => {
      store.actions.openTarget({ kind: 'agent', profileId: 'coder' }, { split: true, focus: false })
    })
    assert.equal(store.getFocusedPanel(), 'primary')
  })

  test('openAgentStandby with nodeId/cwd binds the split standby to that node env and stages the draft there', async () => {
    stubMatchMedia(() => false)
    const store = makeStandbyStore({
      primaryTarget: { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library' },
      rightTarget: null,
      focusedPanel: 'primary',
    })
    const port = createPluginClientHostPort(store)

    // Mirrors App.tsx: the pane key and props carry the target's env so the bound draft is the one rendered.
    function EnvAwareStage() {
      const { primaryTarget, rightTarget, rightOpen } = useLocationTargets()
      return e(
        'div',
        null,
        e(
          'div',
          { 'data-helmx-panel': 'split' },
          rightOpen && rightTarget?.kind === 'agent'
            ? e(AgentStandbyPane, {
                profileId: rightTarget.profileId,
                nodeId: rightTarget.nodeId,
                cwd: rightTarget.cwd,
                isSplit: true,
              })
            : null,
        ),
        primaryTarget.kind === 'agent'
          ? e(AgentStandbyPane, { profileId: primaryTarget.profileId, nodeId: primaryTarget.nodeId, cwd: primaryTarget.cwd })
          : null,
      )
    }

    mounted = await mountDomRoot(e(HostStoreProviders, { value: store }, e(EnvAwareStage)))

    await act(async () => {
      port.openAgentStandby('coder', {
        split: true,
        nodeId: 'remote-1',
        cwd: 'C:\\work\\repo',
        appendText: 'Install psmux for me\n',
        dedupeToken: 'Install psmux for me',
      })
    })

    // Navigation target carries the env and the pane renders the inherited environment as its own draft env.
    assert.equal(store.getFocusedPanel(), 'split')
    const splitFrame = store.getRightStage().tabs[0]
    assert.ok(splitFrame !== undefined && splitFrame.kind === 'agent')
    assert.ok(splitFrame.kind === 'agent' && splitFrame.nodeId === 'remote-1' && splitFrame.cwd === 'C:\\work\\repo')
    const boundKey = standbyDraftKey({ panel: 'split', profileId: 'coder', nodeId: 'remote-1', cwd: 'C:\\work\\repo' })
    const draft = getStandbyDraft(boundKey)
    assert.equal(draft.envCustomized, true)
    assert.equal(draft.envNodeId, 'remote-1')
    assert.equal(draft.envCwd, 'C:\\work\\repo')
    assert.equal(draft.text, 'Install psmux for me\n')

    // The env-scoped draft text is what the rendered composer shows (not the env-less draft).
    const splitPane = mounted.host.querySelector<HTMLElement>('[data-helmx-panel="split"]')!
    assert.ok(splitPane !== null)
    const editor = await waitForManagedEditable(splitPane)
    await waitForCondition(() => (editor.textContent ?? '').includes('Install psmux for me'))
    assert.equal(getStandbyDraft(standbyDraftKey({ panel: 'split', profileId: 'coder' })).text, '')
    await waitForCondition(() => document.activeElement === editor)
    assert.ok(document.activeElement === editor)

    // Re-opening the same env-bound standby with the same dedupe token is idempotent (no duplicate text or frame).
    await act(async () => {
      port.openAgentStandby('coder', {
        split: true,
        nodeId: 'remote-1',
        cwd: 'C:\\work\\repo',
        appendText: 'Install psmux for me\n',
        dedupeToken: 'Install psmux for me',
      })
    })
    assert.equal(store.getRightStage().tabs.length, 1)
    assert.equal(getStandbyDraft(boundKey).text, 'Install psmux for me\n')

    // The bound pane exposes its inherited environment in the env bar (cwd input reflects the draft env).
    const cwdInput = splitPane.querySelector<HTMLInputElement>('input.composer-env-cwd-input')
    assert.ok(cwdInput !== null && cwdInput.value === 'C:\\work\\repo')
  })

  test('StandbyComposer @ completion item carrying reference strips token and stages deduped capsule', async () => {
    stubMatchMedia(() => false)
    const noteRef = {
      provider: 'plugin:docs',
      id: 'topics/overview.md',
      label: 'Vault Overview',
      hint: 'Docs · topics/overview.md',
      icon: 'file-text',
      target: 'screen:plugin:docs/library?path=topics%2Foverview.md',
    }
    const store = makeStandbyStore({
      uiContributions: [
        {
          pluginId: 'plugin:docs',
          surface: 'composer.completer',
          spec: {
            id: 'doc-refs',
            label: { en: 'Docs', 'zh-CN': '文档库' },
            trigger: '@',
            priority: 80,
            source: { kind: 'doc', name: 'refs', itemsField: 'items' },
          },
        },
      ],
      pluginDocs: {
        'plugin:docs/refs': {
          items: [
            {
              id: 'topics/overview.md',
              label: 'Vault Overview',
              insertText: '',
              hint: 'Docs · topics/overview.md',
              icon: 'file-text',
              reference: noteRef,
            },
          ],
        },
      },
    })

    const root = await mountStandby(store)
    const editor = await waitForManagedEditable(root.host)
    const ta = root.host.querySelector<HTMLTextAreaElement>('textarea.composer-textarea')!
    await actType(ta, '参考 @over')
    await act(async () => {})
    assert.ok(editor !== null)
    assert.equal(root.host.querySelectorAll('.composer-completion-popover [role="option"]').length, 1)

    await actKey(window, 'Enter')
    await act(async () => {})

    const primaryKey = standbyDraftKey({ panel: 'primary', profileId: 'assistant' })
    assert.equal(getStandbyDraft(primaryKey).text, '参考 ')
    assert.deepEqual(getStandbyDraft(primaryKey).references, [noteRef])
    assert.equal(root.host.querySelectorAll('.composer-attachments .composer-file-ref-chip').length, 1)
  })
})
