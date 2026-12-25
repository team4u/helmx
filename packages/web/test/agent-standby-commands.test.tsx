/**
 * Agent standby pane commands, coordinate drafts, locking, logout epoch release,
 * file-input boundary, slash popovers and composer completer tests.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test, vi } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { COMPOSER_TOOLBAR_SLOT, type ComposerToolbarSlotProps } from '@helmx/protocol'
import { conversationNewTopicTarget } from '../src/conversation/agent-standby/conversation-draft-scope.js'
import { patchCompletionQueryDebounceMs } from '../src/conversation/composer-completion-model.js'
import { UiStateStore } from '@helmx/ui'
import { makeTestStore } from './helpers/store.js'
import { COMPOSER_DRAFT_KEY, getStandbyDraft, standbyDraftKey, standbyDraftScopeKey, updateStandbyDraft } from '../src/conversation/conversation-stores.js'
import { nodesApi } from '../src/lib/api.js'
import { seedPluginClientModule } from '../src/lib/plugin-client.js'
import { actClick, actKey, buttonByText, ensureHappyDom, flushMacrotask, flushMicrotasks, waitForCondition } from './helpers/dom-harness.js'
import { openListboxAndClick } from './helpers/dom-interactions.js'
import { makePlugin as baseMakePlugin } from './helpers/fixtures.js'
import { waitForComposerEditor } from './helpers/composer-editor-harness.js'
import {
  MAIN_LABEL, dropFiles, hasNotice, makeGate, mountStandbyApp, mountStandbyPane, pressEnter,
  readInputText, resetStandbyHarness, sendStandbySseEvent, settle, standbyState as state, summary, textarea, typeInto,
} from './helpers/standby-app-harness.js'

ensureHappyDom()
const { useComposerCommand } = await import('@helmx/plugin-client')

const e = React.createElement
const MAIN_SEL = `textarea.composer-textarea[aria-label="${MAIN_LABEL}"]`
const PRIMARY_KEY = standbyDraftKey({ panel: 'primary', profileId: 'assistant' })
const makePlugin = (overrides: Parameters<typeof baseMakePlugin>[0]) => baseMakePlugin(overrides) as unknown as Record<string, unknown>
const q = <T extends Element = HTMLElement>(s: string) => document.querySelector<T>(s)
const typeText = (el: HTMLTextAreaElement, text: string) => act(() => { typeInto(el, text) })
const sendEnter = async (el: HTMLTextAreaElement, n = 1) => { for (let i = 0; i < n; i++) await act(async () => { pressEnter(el) }) }

async function openTarget(store: Awaited<ReturnType<typeof mountStandbyPane>>, target: Parameters<typeof store.actions.openTarget>[0], sel = MAIN_SEL) {
  await act(async () => { store.actions.openTarget(target) }); await settle()
  return waitForComposerEditor(document, sel)
}

async function dispatchFileInput(files: unknown[]) {
  const fi = q<HTMLInputElement>('.agent-standby-pane input[type=file]')!
  await act(async () => { Object.defineProperty(fi, 'files', { configurable: true, get: () => files }); fi.dispatchEvent(new Event('change', { bubbles: true })) })
  await settle()
}

function seedTeams() {
  state.plugins = [makePlugin({ id: 'team', name: 'Team', enabled: true })]
  state.ui = [{ pluginId: 'team', surface: 'sidebar.item', spec: {
    id: 'team-nav', label: 'Teams', target: 'screen:team/list', conversationGroups: { doc: 'groups', label: 'Team', groupParam: 'team' },
  } }]
  state.docs['team/groups'] = {
    revision: 2, byConversation: { '1': 'alpha' },
    groups: [
      { id: 'alpha', label: 'Alpha', nodeId: 'remote-1', cwd: '/base', profileId: 'coder' },
      { id: 'beta', label: 'Beta', nodeId: 'remote-1', cwd: '/base' },
    ],
  }
}

const seedPing = (input?: Record<string, unknown>) => {
  state.plugins = [makePlugin({ id: 'p1', name: 'p1', enabled: true, actions: ['ping'] })]
  state.ui = [{ pluginId: 'p1', surface: 'commandPalette', spec: { id: 'ping', title: '诊断探针', slash: 'ping', actionId: 'ping', ...(input ? { input } : {}) } }]
}

describe('agent-standby-commands', () => {
  afterEach(() => resetStandbyHarness(true))

  test('/new in real conversation & /new, /clear in standby', async () => {
    await mountStandbyApp('#/c/1')
    const convIn = await waitForComposerEditor(document, 'textarea.composer-textarea[aria-label="Type a message"]')
    typeText(convIn, '/new'); await sendEnter(convIn); await flushMacrotask(0); await sendEnter(convIn)
    await waitForCondition(() => window.location.hash.startsWith('#/a/assistant'))
    // `/new` lends the conversation's agent only: the topic opens on the agent's default environment, not on /tmp.
    assert.equal(window.location.hash, '#/a/assistant')
    assert.equal(state.resetCalls.length + state.createCalls.length, 0)
    resetStandbyHarness(true)

    const store = await mountStandbyPane({ kind: 'agent', profileId: 'assistant' })
    const input = textarea(MAIN_LABEL)
    typeText(input, '/new'); await sendEnter(input, 2); await settle()
    assert.ok(readInputText(input) === '' && state.createCalls.length + state.submitCalls.length === 0)
    typeText(input, '/clear'); await sendEnter(input, 2); await settle()
    assert.ok(readInputText(input) === '/clear' && hasNotice(store, 'requires an existing conversation') && state.createCalls.length + state.submitCalls.length === 0)
  })

  test('/new uses the active group environment and links back to a saved draft under its previous directory', async () => {
    seedTeams()
    const previous = { kind: 'agent' as const, profileId: 'assistant', draftScope: { pluginId: 'team', id: 'alpha' }, nodeId: 'remote-1', cwd: '/before' }
    const key = standbyDraftKey({ panel: 'primary', ...previous })
    const before = makeTestStore({ uiState: new UiStateStore(), profiles: [{ id: 'assistant' }], conversations: state.conversations })
    before.actions.openTarget(previous)
    before.uiState.set({ owner: 'host', key: COMPOSER_DRAFT_KEY, scopeKey: standbyDraftScopeKey(key) },
      { text: 'saved before reload', references: [], updatedAt: 1 }, { tier: 'session' })
    before.actions.openTarget({ kind: 'conversation', conversationId: 1 })
    before.dispose()
    await mountStandbyApp('#/c/1')
    assert.equal(getStandbyDraft(key).text, '')
    const input = await waitForComposerEditor(document, 'textarea.composer-textarea[aria-label="Type a message"]')
    typeText(input, '/new'); await sendEnter(input, 2)
    await waitForCondition(() => window.location.hash.startsWith('#/a/'))
    assert.equal(window.location.hash, '#/a/assistant/scope/team/alpha?node=remote-1&cwd=%2Fbase')
    assert.equal(state.createCalls.length, 0)
    assert.equal(readInputText(await waitForComposerEditor(document, MAIN_SEL)), '')
    await actClick(buttonByText(document, 'Open that draft'))
    assert.equal(readInputText(await waitForComposerEditor(document, MAIN_SEL)), 'saved before reload')
    assert.equal(window.location.hash, '#/a/assistant/scope/team/alpha?node=remote-1&cwd=%2Fbefore')
  })

  test('/new from a grandchild retains its role and uses the root project even after clearing the standby draft', async () => {
    seedTeams()
    state.conversations = [summary(1, { profileId: 'coder' }), summary(2, { parentConversationId: 1 }), summary(3, { parentConversationId: 2 })]
    await mountStandbyApp('#/c/3')
    const input = await waitForComposerEditor(document, 'textarea.composer-textarea[aria-label="Type a message"]')
    typeText(input, '/new'); await sendEnter(input, 2)
    const first = await waitForComposerEditor(document, MAIN_SEL)
    assert.equal(window.location.hash, '#/a/assistant/scope/team/alpha?node=remote-1&cwd=%2Fbase')
    await actClick(q('.agent-standby-env-bar')!)
    const cwd = q<HTMLInputElement>('input.composer-env-cwd-input')!
    assert.match(q('.agent-standby-heading')!.textContent!, /Alpha/)
    act(() => typeInto(cwd, '/once'))
    await actClick(buttonByText(document, /^Done$/))
    typeText(first, '/new'); await sendEnter(first, 2); await settle()
    assert.equal(readInputText(first), '')
    assert.equal(q('.agent-standby-directory')?.textContent, '/base')
    typeText(first, 'new project topic'); await sendEnter(first)
    await waitForCondition(() => state.submitCalls.length === 1)
    assert.deepEqual(state.createCalls, [{ profileId: 'assistant', nodeId: 'remote-1', cwd: '/base' }])
    assert.deepEqual(state.submitCalls[0]?.body.meta, { team: { scopeId: 'alpha' } })
  })

  test('an active Plan plugin cannot be selected as a group provider by Hash', async () => {
    const pluginId = 'builtin:plan'
    state.plugins = [makePlugin({ id: pluginId, name: 'Plan', enabled: true })]
    await mountStandbyApp('#/a/assistant/scope/builtin:plan/alpha')
    const key = standbyDraftKey({ panel: 'primary', profileId: 'assistant', draftScope: { pluginId, id: 'alpha' } })
    const input = textarea(MAIN_LABEL)
    typeText(input, 'do not submit'); await sendEnter(input)
    assert.match(getStandbyDraft(key).error ?? '', /builtin:plan/)
    const inputMeta = { [pluginId]: { mode: 'planning' } }
    act(() => { updateStandbyDraft(key, { inputMeta }) })
    await sendEnter(input)
    assert.deepEqual(getStandbyDraft(key).inputMeta, inputMeta)
    assert.equal(state.createCalls.length + state.submitCalls.length, 0)
  })

  test('a disabled reference provider preserves the scoped draft before creation and during creation', async () => {
    seedTeams()
    const provider = 'ext:discussion'
    state.plugins.push(makePlugin({ id: provider, enabled: true }))
    const target = { kind: 'agent' as const, profileId: 'assistant', draftScope: { pluginId: 'team', id: 'alpha' } }
    const key = standbyDraftKey({ panel: 'primary', ...target })
    const store = await mountStandbyPane(target)
    const input = textarea(MAIN_LABEL)
    const references = [{ provider: 'core:conversation', id: '1', label: 'Context' }, { provider, id: '1/team/alpha', label: 'Source', target: 'conversation:1' }]
    typeText(input, 'Discuss')
    act(() => { updateStandbyDraft(key, { references }) })
    const enable = (enabled: boolean) => act(() => store.updateLive(s => ({ ...s, plugins: s.plugins.map(p => p.id === provider ? { ...p, enabled } : p) })))
    enable(false)
    await sendEnter(input)
    assert.deepEqual([state.createCalls, state.submitCalls], [[], []])
    assert.ok(hasNotice(store, 'draft preserved'))
    assert.match(getStandbyDraft(key).error ?? '', /ext:discussion/)
    assert.deepEqual(getStandbyDraft(key).references, references)
    assert.equal(getStandbyDraft(key).text, 'Discuss')
    enable(true)
    state.createGate = makeGate()
    await sendEnter(input)
    await waitForCondition(() => state.createCalls.length === 1)
    await act(async () => { store.actions.openTarget({ kind: 'conversation', conversationId: 1 }) })
    enable(false)
    await act(async () => { state.createGate!.resolve() })
    await waitForCondition(() => !getStandbyDraft(key).sending)
    assert.equal(state.submitCalls.length, 0)
    assert.match(getStandbyDraft(key).error ?? '', /ext:discussion/)
    const retry = await openTarget(store, target)
    act(() => { updateStandbyDraft(key, { references: references.slice(0, 1) }) })
    await sendEnter(retry)
    await waitForCondition(() => state.submitCalls.length === 1)
    assert.deepEqual(state.submitCalls[0]?.body.references, references.slice(0, 1))
    assert.equal(state.createCalls.length, 1)
  })

  test('missing, malformed, unknown and archived groups fail closed, including a group removed during create', async () => {
    seedTeams()
    const target = { kind: 'agent' as const, profileId: 'assistant', draftScope: { pluginId: 'team', id: 'alpha' } }
    const key = standbyDraftKey({ panel: 'primary', ...target })
    const store = await mountStandbyPane(target)
    const input = textarea(MAIN_LABEL)
    const putDoc = (doc: unknown) => act(() => store.updateLive((s) => ({ ...s, pluginDocs: { 'team/groups': doc } })))
    typeText(input, 'keep this')
    const group = { id: 'alpha', label: 'Alpha' }
    const doc = { revision: 3, byConversation: {} }
    for (const bad of [null, { ...doc, groups: [group, group] }, { ...doc, groups: [] }, { ...doc, groups: [{ ...group, archived: true }] }]) {
      putDoc(bad)
      await sendEnter(input)
      assert.match(getStandbyDraft(key).error ?? '', /team/)
      assert.equal(state.createCalls.length, 0)
    }
    putDoc(state.docs['team/groups'])
    state.createGate = makeGate()
    await sendEnter(input)
    await waitForCondition(() => state.createCalls.length === 1)
    putDoc({ ...doc, groups: [] })
    await act(async () => { state.createGate!.resolve() })
    await waitForCondition(() => !getStandbyDraft(key).sending)
    assert.equal(state.submitCalls.length, 0)
    assert.equal(getStandbyDraft(key).text, 'keep this')
  })

  test('/new ignores archived, unrelated and malformed groups and never borrows a conversation cwd', () => {
    const providers = [{ pluginId: 'team', doc: 'groups' }]
    const conversation = state.conversations[0]!
    const target = { kind: 'agent', profileId: conversation.profileId }
    const group = { id: 'a', label: 'Group A' }
    const doc = { revision: 1, groups: [group], byConversation: { '1': 'a' } }
    for (const bad of [null, { ...doc, byConversation: {} }, { ...doc, groups: [null, 12] },
      { ...doc, groups: [{ ...group, archived: true }] }, { ...doc, groups: [{ ...group, nodeId: 14 }] }]) {
      assert.deepEqual(conversationNewTopicTarget(conversation, providers, () => bad), target)
    }
    assert.deepEqual(conversationNewTopicTarget(conversation, providers, () => doc), {
      ...target, draftScope: { pluginId: 'team', id: 'a' },
    })
  })

  test('desktop swap moves scoped text, files and the send lock with the editor and replaces only its destination', async () => {
    seedTeams()
    const a = { kind: 'agent' as const, profileId: 'assistant', nodeId: 'remote-1', cwd: '/base', draftScope: { pluginId: 'team', id: 'alpha' } }
    const b = { ...a, draftScope: { pluginId: 'team', id: 'beta' } }
    const store = await mountStandbyPane(a, { rightTarget: b })
    const editor = (panel: string) => q<HTMLTextAreaElement>(`[data-helmx-panel="${panel}"] ${MAIN_SEL}`)!
    const swap = async () => act(async () => { store.actions.swapPrimaryAndRightTarget() })
    typeText(editor('primary'), 'alpha draft')
    typeText(editor('split'), 'beta draft')
    await dispatchFileInput([new File(['hi'], 'alpha.txt', { type: 'text/plain' })])
    await swap()
    assert.deepEqual(store.getRightTarget(), a)
    assert.equal(editor('split').value, 'alpha draft')
    assert.equal(editor('primary').value, 'beta draft')
    assert.ok(q('[data-helmx-panel="split"] .attachment-chip')?.textContent?.includes('alpha.txt'))
    assert.ok(!q('[data-helmx-panel="primary"] .attachment-chip'))
    await swap()
    state.uploadGate = makeGate()
    await sendEnter(editor('primary'))
    await waitForCondition(() => state.uploadStarted)
    await swap()
    assert.ok(editor('split').readOnly && !editor('primary').readOnly)
    await sendEnter(editor('split'))
    await act(async () => { state.uploadGate!.resolve() })
    await waitForCondition(() => state.submitCalls.length === 1)
    assert.equal(state.createCalls.length, 1)
    assert.deepEqual(state.submitCalls[0]?.body, { text: 'alpha draft', attachments: ['art-1'], meta: { team: { scopeId: 'alpha' } } })
    assert.deepEqual(store.getRightTarget(), { kind: 'conversation', conversationId: 9 })
    assert.deepEqual(store.getPrimaryTarget(), b)
    assert.equal(editor('primary').value, 'beta draft')
  })

  test('opening the same scoped target in a locked split never mounts a second composer', async () => {
    seedTeams()
    const target = { kind: 'agent' as const, profileId: 'assistant', draftScope: { pluginId: 'team', id: 'alpha' } }
    const store = await mountStandbyPane({ kind: 'conversation', conversationId: 1 }, { rightTarget: target, rightLocked: true })
    typeText(textarea(MAIN_LABEL), 'one editor')
    await openTarget(store, target)
    assert.ok(!store.getRightOpen())
    await act(async () => { store.actions.expandRightStage() })
    assert.deepEqual(store.getRightTarget(), target)
    assert.equal(document.querySelectorAll(MAIN_SEL).length, 1)
    assert.equal(textarea(MAIN_LABEL).value, 'one editor')
    await actClick(buttonByText(document, /^Open in main view$/))
    assert.ok(!store.getRightOpen())
    await act(async () => { store.actions.openTarget(target, { split: true }) })
    assert.equal(document.querySelectorAll(MAIN_SEL).length, 1)
  })

  test('background split send keeps its initial scope when another scope opens at the same path', async () => {
    seedTeams()
    state.createGate = makeGate()
    const a = { kind: 'agent' as const, profileId: 'assistant', cwd: '/same', draftScope: { pluginId: 'team', id: 'alpha' } }
    const b = { ...a, draftScope: { pluginId: 'team', id: 'beta' } }
    const store = await mountStandbyPane({ kind: 'conversation', conversationId: 1 }, { rightTarget: a, focusedPanel: 'split' })
    const input = textarea(MAIN_LABEL)
    typeText(input, 'alpha'); await sendEnter(input)
    await waitForCondition(() => state.createCalls.length === 1)
    await act(async () => { store.actions.openTarget(b, { split: true }) })
    const next = await waitForComposerEditor(document, MAIN_SEL)
    typeText(next, 'beta')
    await act(async () => { state.createGate!.resolve() })
    await waitForCondition(() => state.submitCalls.length === 1 && hasNotice(store, 'Sent and conversation created'))
    assert.deepEqual(state.submitCalls[0]?.body, { text: 'alpha', meta: { team: { scopeId: 'alpha' } } })
    assert.deepEqual(store.getRightTarget(), b)
    assert.equal(readInputText(next), 'beta')
  })

  test('toolbar scope changes and clear select independent drafts, then send replaces only the scoped tab', async () => {
    const env = { nodeId: 'remote-1', cwd: '/base' }
    const a = { pluginId: 'team', id: 'alpha' }
    const b = { pluginId: 'team', id: 'beta' }
    const key = (draftScope: typeof a) => standbyDraftKey({ panel: 'primary', profileId: 'assistant', ...env, draftScope })
    function ScopeProbe(props: ComposerToolbarSlotProps) {
      return e('div', { 'data-active-scope': props.draftScope?.id ?? 'none' },
        ...[a, b, undefined].map((scope) => e('button', {
          type: 'button', key: scope?.id ?? 'none', onClick: () => props.setDraftScope?.(scope, scope && env),
        }, scope?.id ?? 'none')))
    }
    seedTeams()
    seedPluginClientModule('team', 'index.tsx', { ScopeProbe })
    state.plugins = [makePlugin({ id: 'team', name: 'Team', enabled: true, clientHashes: { 'index.tsx': 'seeded' } })]
    state.ui.push({ pluginId: 'team', surface: 'plugin.slot', spec: {
      id: 'scope', target: COMPOSER_TOOLBAR_SLOT, client: { module: 'index.tsx', export: 'ScopeProbe' },
    } })
    const store = await mountStandbyPane()
    const select = async (id: string) => {
      await waitForCondition(() => !!q('[data-active-scope]'))
      await actClick(buttonByText(document, new RegExp(`^${id}$`)))
      await waitForCondition(() => !!q(`[data-active-scope="${id}"]`))
      return waitForComposerEditor(document, MAIN_SEL)
    }
    typeText(textarea(MAIN_LABEL), 'plain')
    updateStandbyDraft(key(b), { text: 'beta draft' })
    const alpha = await select('alpha')
    assert.equal(readInputText(alpha), '')
    typeText(alpha, 'alpha draft')
    act(() => { updateStandbyDraft(key(a), { inputMeta: { other: { keep: true }, team: { scopeId: 'wrong' } } }) })
    assert.equal(readInputText(await select('beta')), 'beta draft')
    assert.equal(readInputText(await select('none')), 'plain')
    const restored = await select('alpha')
    assert.equal(readInputText(restored), 'alpha draft')
    await sendEnter(restored)
    assert.equal(state.createCalls.length, 0)
    assert.match(getStandbyDraft(key(a)).error ?? '', /inputMeta conflict.*team/)
    assert.deepEqual(getStandbyDraft(key(a)).inputMeta?.team, { scopeId: 'wrong' })
    act(() => { updateStandbyDraft(key(a), { inputMeta: { other: { keep: true } } }) })
    await actClick(q('.agent-standby-env-bar')!)
    const cwd = q<HTMLInputElement>('input.composer-env-cwd-input')!
    act(() => typeInto(cwd, '/edited'))
    assert.equal(getStandbyDraft(key(a)).envCwd, '/edited')
    await select('alpha')
    assert.equal(cwd.value, env.cwd)
    const gate = makeGate()
    const lookup = vi.spyOn(nodesApi, 'listDirs').mockImplementation(async (nodeId) => {
      await gate.promise
      return { nodeId, path: '/home', home: '/home', entries: [], parent: null, truncated: false }
    })
    try {
      await openListboxAndClick(q('[aria-label="New conversation execution node"]'), /local/i)
      assert.equal(cwd.value, '')
      await select('alpha')
      await act(async () => { gate.resolve() })
      assert.equal(cwd.value, env.cwd)
    } finally { lookup.mockRestore() }
    await sendEnter(restored)
    await waitForCondition(() => store.getPrimaryTarget().kind === 'conversation')
    assert.deepEqual(state.createCalls, [{ profileId: 'assistant', ...env }])
    assert.deepEqual(state.submitCalls[0]?.body, { text: 'alpha draft', meta: { team: { scopeId: 'alpha' }, other: { keep: true } } })
    assert.equal(getStandbyDraft(key(a)).text, '')
    assert.equal(getStandbyDraft(key(b)).text, 'beta draft')
    assert.equal(getStandbyDraft(PRIMARY_KEY).text, 'plain')
    // This pane harness has no SSE stream. Deliver the late directory update after the HTTP response.
    act(() => store.updateLive((live) => ({ ...live, conversations: state.conversations })))
    const tabs = store.getWorkspaceTabs().strip.tabs.map((tab) => tab.key)
    assert.ok(tabs.includes('c/9'))
    assert.ok(tabs.includes('agent:assistant') && tabs.includes('agent:assistant/scope/team/beta'))
    assert.ok(!tabs.includes('agent:assistant/scope/team/alpha'))
  })

  test('scoped profile switch, occupied target and environment reset keep the scope and preserve other drafts', async () => {
    seedTeams()
    const draftScope = { pluginId: 'team', id: 'alpha' }
    const target = { kind: 'agent' as const, profileId: 'assistant', nodeId: 'remote-1', cwd: '/base', draftScope }
    const store = await mountStandbyPane(target)
    const switchProfile = async (id: string) => {
      await actClick(q('button.agent-standby-profile-trigger')!)
      await waitForCondition(() => !!q(`[data-profile-id="${id}"]`))
      await actClick(q(`.agent-standby-profile-item[data-profile-id="${id}"]`)!)
      await settle()
      return waitForComposerEditor(document)
    }
    typeText(textarea(MAIN_LABEL), 'follow role')
    const coder = { ...target, profileId: 'coder' }
    const key = standbyDraftKey({ panel: 'primary', ...coder })
    assert.equal(readInputText(await switchProfile('coder')), 'follow role')
    assert.deepEqual(store.getPrimaryTarget(), coder)
    act(() => { updateStandbyDraft(standbyDraftKey({ panel: 'primary', ...target }), { text: 'occupied' }) })
    assert.equal(readInputText(await switchProfile('assistant')), 'occupied')
    assert.equal(getStandbyDraft(key).text, 'follow role')
    await actClick(q('.agent-standby-env-bar')!)
    await actClick(buttonByText(document, /^Restore defaults$/)); await settle()
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'agent', profileId: 'assistant', draftScope })
    assert.equal(readInputText(await waitForComposerEditor(document, MAIN_SEL)), 'occupied')
    assert.equal(getStandbyDraft(PRIMARY_KEY).text, '')
  })

  test('missing scope plugin blocks creation and deactivation during create blocks submit until retry', async () => {
    seedTeams()
    const draftScope = { pluginId: 'team', id: 'alpha' }
    const target = { kind: 'agent' as const, profileId: 'assistant', draftScope }
    const store = await mountStandbyPane(target, { plugins: [] })
    const input = textarea(MAIN_LABEL)
    typeText(input, 'keep this draft'); await sendEnter(input); await settle()
    assert.equal(state.createCalls.length, 0)
    const key = standbyDraftKey({ panel: 'primary', ...target })
    assert.match(getStandbyDraft(key).error ?? '', /team/)
    const enable = (enabled: boolean) => act(() => store.updateLive((s) => ({ ...s, plugins: [baseMakePlugin({ id: 'team', name: 'Team', enabled })] })))
    enable(true)
    state.createGate = makeGate()
    await sendEnter(input)
    await waitForCondition(() => state.createCalls.length === 1)
    enable(false)
    await act(async () => { state.createGate!.resolve() })
    await waitForCondition(() => !getStandbyDraft(key).sending)
    assert.equal(state.submitCalls.length, 0)
    assert.equal(getStandbyDraft(key).text, 'keep this draft')
    enable(true)
    await sendEnter(input)
    await waitForCondition(() => state.submitCalls.length === 1)
    assert.equal(state.createCalls.length, 1)
    assert.deepEqual(state.submitCalls[0]?.body.meta, { team: { scopeId: 'alpha' } })
  })

  test('coordinate draft isolation, mid-send env switch, and restore defaults (clean & conflict)', async () => {
    const r1T = { kind: 'agent' as const, profileId: 'assistant', nodeId: 'remote-1', cwd: '/remote/work' }
    const r2T = { kind: 'agent' as const, profileId: 'assistant', nodeId: 'remote-2', cwd: '/remote/work2' }

    const s1 = await mountStandbyPane(r1T)
    typeText(textarea(MAIN_LABEL), 'r1 草稿')
    const r2 = await openTarget(s1, r2T)
    assert.equal(readInputText(r2), '')
    typeText(r2, 'r2 草稿'); await sendEnter(r2)
    await waitForCondition(() => state.createCalls.length === 1)
    assert.deepEqual(state.createCalls[0], { profileId: 'assistant', nodeId: 'remote-2', cwd: '/remote/work2' })
    await openTarget(s1, r1T); assert.equal(readInputText(textarea(MAIN_LABEL)), 'r1 草稿')
    resetStandbyHarness(true)

    state.createGate = makeGate()
    const s2 = await mountStandbyPane(r1T)
    typeText(textarea(MAIN_LABEL), 'r1 在途'); await sendEnter(textarea(MAIN_LABEL))
    assert.equal(readInputText(await openTarget(s2, r2T)), '')
    await act(async () => { state.createGate!.resolve() })
    await waitForCondition(() => state.submitCalls.length === 1 && hasNotice(s2, 'Sent and conversation created'))
    assert.equal((state.createCalls[0] as { nodeId?: string }).nodeId, 'remote-1')
    assert.deepEqual(s2.getPrimaryTarget(), r2T)
    resetStandbyHarness(true)

    const s3 = await mountStandbyPane(r1T)
    typeText(textarea(MAIN_LABEL), '跟随正文')
    await actClick(q('.agent-standby-env-bar')!)
    await actClick(buttonByText(document, /^Restore defaults$/)); await settle(); await waitForComposerEditor(document, MAIN_SEL)
    assert.deepEqual(s3.getPrimaryTarget(), { kind: 'agent', profileId: 'assistant' })
    assert.ok(readInputText(textarea(MAIN_LABEL)) === '跟随正文' && q('.agent-standby-directory')?.textContent === 'Default directory')
    resetStandbyHarness(true)

    const s4 = await mountStandbyPane({ kind: 'agent', profileId: 'assistant' })
    typeText(textarea(MAIN_LABEL), '默认坐标已有草稿')
    await openTarget(s4, r1T); assert.equal(readInputText(textarea(MAIN_LABEL)), '')
    typeText(textarea(MAIN_LABEL), 'r1 正文')
    await actClick(q('.agent-standby-env-bar')!)
    await actClick(buttonByText(document, /^Restore defaults$/)); await settle(); await waitForComposerEditor(document, MAIN_SEL)
    assert.deepEqual(s4.getPrimaryTarget(), { kind: 'agent', profileId: 'assistant' })
    assert.ok(hasNotice(s4, 'The default environment already has another draft') && readInputText(textarea(MAIN_LABEL)) === '默认坐标已有草稿')
    await openTarget(s4, r1T); assert.equal(readInputText(textarea(MAIN_LABEL)), 'r1 正文')
  })

  test('anchored config: env locked, model patchable, empty retry disabled, and escape hatches detach anchor', async () => {
    state.modelsOverride = {
      models: [{ provider: 'faux', modelId: 'glm-4.6', available: true }, { provider: 'anthropic', modelId: 'claude-opus-4-6', available: true }],
      thinkingLevels: { 'faux/glm-4.6': ['off', 'low', 'high'], 'anthropic/claude-opus-4-6': ['off', 'high'] },
      defaultModel: 'faux/glm-4.6',
    }
    state.submitFailures = 1
    const store = await mountStandbyPane({ kind: 'agent', profileId: 'assistant' })
    const input = textarea(MAIN_LABEL)
    typeText(input, '首发锚定'); await sendEnter(input)
    await waitForCondition(() => document.body.textContent?.includes('Conversation #9 created') === true)
    assert.ok(q<HTMLButtonElement>('.agent-standby-env-bar')!.disabled && !q<HTMLButtonElement>('button.composer-model-button')!.disabled)

    typeText(input, ''); await settle()
    assert.equal(q<HTMLButtonElement>('.agent-standby-error button:not([aria-label="Close"])')!.disabled, true)

    await actClick(q<HTMLButtonElement>('button.composer-model-button')!); await settle()
    await actClick([...document.body.querySelectorAll<HTMLButtonElement>('.composer-model-row-main')].find((b) => b.textContent?.includes('claude-opus-4-6'))!)
    await waitForCondition(() => state.patchCalls.length === 1)
    assert.deepEqual(state.patchCalls[0], { id: 9, body: { model: 'anthropic/claude-opus-4-6' } })
    assert.ok(q('.agent-standby-error') === null)

    typeText(input, '（已修正）'); await sendEnter(input)
    await waitForCondition(() => store.getPrimaryTarget().kind === 'conversation')
    assert.deepEqual([state.createCalls.length, state.submitCalls.length, store.getPrimaryTarget()], [1, 2, { kind: 'conversation', conversationId: 9 }])
    resetStandbyHarness(true)

    // Escape hatches: Start over, /new, and SSE progress
    state.submitFailures = 2
    await mountStandbyApp('#/a/assistant')
    const in2 = textarea(MAIN_LABEL)
    typeText(in2, '锚定后重新开始'); await sendEnter(in2)
    await waitForCondition(() => q('.agent-standby-anchored') !== null)
    assert.equal(getStandbyDraft(PRIMARY_KEY).conversationId, 9)

    await actClick(buttonByText(document, /^Start over$/)); await settle()
    assert.ok(getStandbyDraft(PRIMARY_KEY).conversationId === undefined && q('.agent-standby-anchored') === null && readInputText(in2) === '锚定后重新开始')

    await sendEnter(in2); await waitForCondition(() => getStandbyDraft(PRIMARY_KEY).conversationId === 10)
    typeText(in2, '/new'); await sendEnter(in2, 2); await settle()
    assert.ok(getStandbyDraft(PRIMARY_KEY).conversationId === undefined && getStandbyDraft(PRIMARY_KEY).text === '' && q('.agent-standby-anchored') === null)

    state.submitFailures = 1
    typeText(in2, '别处已回复'); await sendEnter(in2)
    await waitForCondition(() => getStandbyDraft(PRIMARY_KEY).conversationId === 11)
    typeText(in2, ''); await settle()
    await act(async () => { sendStandbySseEvent({ type: 'conversation.upsert', conversation: { ...state.conversations.find((c) => c.id === 11)!, completionSeq: 1, title: '认识Helmx个人助理' } }) })
    await waitForCondition(() => q('.agent-standby-anchored') === null)
    assert.ok(getStandbyDraft(PRIMARY_KEY).conversationId === undefined && q('.agent-standby-error') === null)
  })

  test('logout voids in-flight create/upload; fake-File rejected vs real File uploaded', async () => {
    state.createGate = makeGate()
    await mountStandbyApp('#/a/assistant')
    typeText(textarea(MAIN_LABEL), '将被释放'); await sendEnter(textarea(MAIN_LABEL))
    await act(async () => { window.dispatchEvent(new Event('helmx:unauthorized')) }); await settle()
    assert.equal(getStandbyDraft(PRIMARY_KEY).text, '')
    await act(async () => { state.createGate!.resolve() }); await flushMicrotasks(); await flushMacrotask(0)
    assert.ok(state.createCalls.length === 1 && state.submitCalls.length === 0 && getStandbyDraft(PRIMARY_KEY).conversationId === undefined && !document.body.textContent?.includes('Sent and conversation created'))
    resetStandbyHarness(true)

    state.uploadGate = makeGate()
    await mountStandbyApp('#/a/assistant')
    await act(async () => { dropFiles(q('.agent-standby-pane .composer-box')!, [new File(['hi'], 'wait.txt', { type: 'text/plain' })]) }); await settle()
    typeText(textarea(MAIN_LABEL), '上传中释放'); await sendEnter(textarea(MAIN_LABEL))
    await waitForCondition(() => state.uploadStarted)
    await act(async () => { window.dispatchEvent(new Event('helmx:unauthorized')) }); await settle()
    await act(async () => { state.uploadGate!.resolve() }); await flushMicrotasks(); await flushMacrotask(0)
    assert.ok(state.submitCalls.length === 0 && getStandbyDraft(PRIMARY_KEY).uploaded.length === 0 && getStandbyDraft(PRIMARY_KEY).text === '')
    resetStandbyHarness(true)

    const s1 = await mountStandbyPane({ kind: 'agent', profileId: 'assistant' })
    await dispatchFileInput([{ name: 'fake-attach.txt', size: 20, type: 'text/plain' }])
    assert.ok(hasNotice(s1, 'Unsupported attachment source') && document.querySelectorAll('.attachment-chip').length === 0)
    typeText(textarea(MAIN_LABEL), '伪附件被拒后的正常首发'); await sendEnter(textarea(MAIN_LABEL))
    await waitForCondition(() => s1.getPrimaryTarget().kind === 'conversation')
    assert.deepEqual([state.createCalls.length, state.uploadCalls.length, state.submitCalls.length], [1, 0, 1])
    resetStandbyHarness(true)

    const s2 = await mountStandbyPane({ kind: 'agent', profileId: 'assistant' })
    await dispatchFileInput([new File(['real input content'], 'real-input.txt', { type: 'text/plain' })])
    assert.ok(document.body.textContent?.includes('real-input.txt') && state.uploadCalls.length === 0)
    typeText(textarea(MAIN_LABEL), '真实文件首发'); await sendEnter(textarea(MAIN_LABEL))
    await waitForCondition(() => s2.getPrimaryTarget().kind === 'conversation')
    assert.deepEqual(state.uploadCalls, [{ id: 9, name: 'real-input.txt' }])
    assert.deepEqual((state.submitCalls[0]!.body as { attachments?: string[] }).attachments, ['art-1'])
  })

  test('draft-state /: profile/scope filtering, IME safety, token write-back, and plugin slash optimistic UX & rollback', async () => {
    state.profiles = [{ id: 'assistant', name: '个人助理', skills: ['review', 'herdr-tool'] }, { id: 'coder', name: '编码专员', skills: [] }]
    state.skills = [{ id: 'review', name: '代码审查', references: [] }, { id: 'tally', name: '记账汇总', references: [] }, { id: 'herdr-tool', name: '终端工具', managedByPlugin: 'builtin:herdr', references: [] }]
    state.plugins = [makePlugin({ id: 'builtin:mentions', name: 'mentions', enabled: true }), makePlugin({ id: 'builtin:herdr', name: 'herdr', enabled: false }), makePlugin({ id: 'p1', name: 'p1', enabled: true, actions: ['ping'] })]
    state.ui = [
      { pluginId: 'p1', surface: 'commandPalette', spec: { id: 'ping', title: '全局诊断', slash: 'ping', description: '全局斜杠命令', actionId: 'ping' } },
      { pluginId: 'p1', surface: 'commandPalette', spec: { id: 'scoped', title: '仅工作流会话', slash: 'wf-only', actionId: 'ping', scope: { tags: ['worker'] } } },
    ]
    const store = await mountStandbyPane({ kind: 'agent', profileId: 'assistant' })
    const input = textarea(MAIN_LABEL)
    typeText(input, '/'); await settle()
    const pt = q('.agent-standby-pane .composer-popover')!.textContent ?? ''
    for (const re of [/\/new/, /\/clear/, /\/compact/, /\/skill:review/, /\/ping/]) assert.match(pt, re)
    for (const re of [/\/skill:tally/, /\/skill:herdr-tool/, /\/wf-only/]) assert.doesNotMatch(pt, re)
    await actKey(input, 'Escape'); assert.ok(q('.agent-standby-pane .composer-popover') === null)

    const coderIn = await openTarget(store, { kind: 'agent', profileId: 'coder' }, 'textarea.composer-textarea[aria-label="Type the first message to 编码专员"]')
    typeText(coderIn, '/'); await settle()
    assert.doesNotMatch(q('.agent-standby-pane .composer-popover')!.textContent ?? '', /skill:/)
    resetStandbyHarness(true)

    // Filter + IME safety + token write-back
    state.skills = [{ id: 'review', name: '代码审查', references: [] }, { id: 'tally', name: '记账汇总', references: [] }]
    await mountStandbyPane({ kind: 'agent', profileId: 'assistant' })
    const in2 = textarea(MAIN_LABEL)
    typeText(in2, 'src/index'); await settle(); assert.ok(q('.agent-standby-pane .composer-popover') === null)
    typeText(in2, '请执行 /rev'); await settle()
    const p2t = q('.agent-standby-pane .composer-popover')!.textContent ?? ''
    assert.ok(/\/skill:review/.test(p2t) && !/\/skill:tally/.test(p2t))
    await act(async () => {
      in2.dispatchEvent(new Event('compositionstart', { bubbles: true }))
      in2.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }))
      in2.dispatchEvent(new Event('compositionend', { bubbles: true }))
    })
    assert.ok(readInputText(in2) === '请执行 /rev' && q('.agent-standby-pane .composer-popover') !== null)
    await sendEnter(in2); await settle()
    assert.ok(readInputText(in2) === '请执行 /skill:review ' && q('.agent-standby-pane .composer-popover') === null && state.createCalls.length === 0)
    typeText(in2, '请执行 /skill:review 检查变更'); await sendEnter(in2)
    await waitForCondition(() => state.submitCalls.length === 1)
    assert.equal(state.submitCalls[0]!.body.text, '请执行 /skill:review 检查变更')
    resetStandbyHarness(true)

    // Plugin slash execution, optimistic banner/spinner, and rollback
    seedPing({ source: 'standby' })
    const gate = makeGate(); state.actionGate = gate
    const s3 = await mountStandbyPane({ kind: 'agent', profileId: 'assistant' })
    const in3 = textarea(MAIN_LABEL)
    typeText(in3, '草稿前缀 /pi'); await settle(); await sendEnter(in3)
    await waitForCondition(() => state.actionCalls.length === 1)
    assert.deepEqual(state.actionCalls[0], { pluginId: 'p1', actionId: 'ping', body: { input: { source: 'standby' } } })
    assert.ok(readInputText(in3) === '草稿前缀 ' && /\/ping/.test(q('.agent-standby-pane .composer-command-banner')?.textContent ?? ''))
    const sb = q<HTMLButtonElement>('.agent-standby-pane button.btn-send')!
    assert.ok(sb.disabled && sb.querySelector('.spin-slow') !== null)
    gate.resolve(); await waitForCondition(() => q('.agent-standby-pane .composer-command-banner') === null)

    const failGate = makeGate(); state.actionGate = failGate; state.actionError = 'plugin offline'
    typeText(in3, '保留前文 /pi'); await settle(); await sendEnter(in3)
    await waitForCondition(() => state.actionCalls.length === 2)
    assert.equal(readInputText(in3), '保留前文 ')
    failGate.resolve(); await waitForCondition(() => q('.agent-standby-pane .composer-command-banner') === null)
    assert.ok(readInputText(in3) === '保留前文 /pi' && hasNotice(s3, 'Command failed: /ping') && state.createCalls.length === 0)
  })

  test('draft-state @/#/:/plan completers & useComposerCommand draftMeta toggle', async () => {
    patchCompletionQueryDebounceMs(5)
    const coderRef = { provider: 'builtin:mentions', id: 'profile:coder', label: '@coder · 编码专员', hint: '编码协作', icon: 'bot', target: 'agent:coder' }
    function PlanProbe(props: ComposerToolbarSlotProps) {
      const armed = (props.draftMeta?.['builtin:plan'] as { mode?: unknown } | undefined)?.mode === 'planning'
      useComposerCommand('toggle-plan', () => { if (!props.disabled) props.setDraftMeta?.('builtin:plan', armed ? undefined : { mode: 'planning' }) })
      return armed ? e('span', { className: 'plan-standby-armed-probe', 'data-armed': 'true' }, 'Plan') : null
    }
    seedPluginClientModule('builtin:plan', 'index.tsx', { PlanToolbarProbe: PlanProbe })
    state.plugins = [
      makePlugin({ id: 'builtin:mentions', name: '提及与引用', enabled: true, actions: ['list_mentionable'] }),
      makePlugin({ id: 'builtin:plan', name: 'Plan Mode', enabled: true, actions: ['toggle'], clientHashes: { 'index.tsx': 'seeded' } }),
      makePlugin({ id: 'builtin:title', name: 'Title', enabled: true, actions: ['generate'] }),
    ]
    state.ui = [
      { pluginId: 'builtin:mentions', surface: 'composer.completer', spec: { id: 'role-mentions', label: '角色', trigger: '@', priority: 100, source: { kind: 'action', actionId: 'list_mentionable' } } },
      { pluginId: 'builtin:mentions', surface: 'composer.completer', spec: { id: 'tags', label: '标签', trigger: '#', source: { kind: 'doc', name: 'tags', itemsField: 'items' } } },
      { pluginId: 'builtin:mentions', surface: 'composer.completer', spec: { id: 'sess', label: '会话项', trigger: ':', source: { kind: 'sessionDoc', name: 'items', itemsField: 'items' } } },
      { pluginId: 'builtin:plan', surface: 'plugin.slot', spec: { id: 'plan-toolbar', target: COMPOSER_TOOLBAR_SLOT, order: 20, client: { module: 'index.tsx', export: 'PlanToolbarProbe' } } },
      { pluginId: 'builtin:plan', surface: 'commandPalette', spec: { id: 'toggle-plan', title: { en: 'Toggle Plan mode', 'zh-CN': '切换计划模式' }, icon: 'list-tree', slash: 'plan', actionId: 'toggle', input: {}, scope: { topLevelOnly: true, ownedBy: 'human' } } },
      { pluginId: 'builtin:title', surface: 'commandPalette', spec: { id: 'generate-title', title: 'Generate conversation title', slash: 'title', actionId: 'generate', input: {}, scope: {} } },
    ]
    state.docs = { 'builtin:mentions/tags': { items: [{ id: 'bug', label: '#缺陷', insertText: '#缺陷 ' }] } }
    state.actions = [{
      pluginId: 'builtin:mentions', id: 'list_mentionable', description: '列出可点名角色', idempotent: true,
      inputSchema: { type: 'object', properties: { query: { type: 'string' }, conversationId: { type: 'number' }, profileId: { type: 'string' } }, additionalProperties: false }, outputSchema: { type: 'object' },
    }]
    state.actionResponse = (_p, _a, body) => {
      const inp = (body.input ?? {}) as { query?: string; profileId?: string }
      const qStr = (inp.query ?? '').toLowerCase()
      return {
        items: [
          { id: 'coder', label: '@coder · 编码专员', insertText: '', hint: '编码协作', icon: 'bot', reference: coderRef },
          { id: 'reviewer', label: '@reviewer · 代码评审', insertText: '', hint: '评审协作', icon: 'bot', reference: { ...coderRef, id: 'profile:reviewer', label: '@reviewer · 代码评审', target: 'agent:reviewer' } },
        ].filter((c) => c.id !== inp.profileId && (qStr === '' || c.label.toLowerCase().includes(qStr))),
      }
    }

    const store = await mountStandbyPane({ kind: 'agent', profileId: 'assistant' })
    const input = textarea(MAIN_LABEL)

    // # doc & : sessionDoc guard
    typeText(input, '#'); await waitForCondition(() => (q('.composer-completion-popover')?.textContent ?? '').includes('#缺陷'))
    await sendEnter(input); await settle(); assert.equal(readInputText(input), '#缺陷 ')
    typeText(input, ':'); await settle()
    assert.match(q('.composer-completion-popover')?.textContent ?? '', /requires an existing conversation/)
    await actKey(input, 'Escape'); assert.ok(q('.composer-completion-popover') === null)

    // /plan local handler + hides /title
    typeText(input, '/'); await settle()
    const labels = [...document.querySelectorAll('.agent-standby-pane .composer-popover [role="option"]')].map((el) => el.textContent ?? '')
    assert.ok(labels.some((l) => l.includes('/plan')) && !labels.some((l) => l.includes('/title')))
    await actKey(input, 'Escape')

    typeText(input, '草稿前缀 /pl'); await settle(); await sendEnter(input); await settle()
    assert.deepEqual([readInputText(input), getStandbyDraft(PRIMARY_KEY).inputMeta], ['草稿前缀 ', { 'builtin:plan': { mode: 'planning' } }])
    assert.ok(q('.plan-standby-armed-probe') !== null && state.actionCalls.length === 0 && !hasNotice(store, 'Command executed'))

    typeText(input, '/plan'); await settle(); await actKey(input, 'Escape'); await sendEnter(input); await settle()
    assert.ok(readInputText(input) === '' && getStandbyDraft(PRIMARY_KEY).inputMeta === undefined && q('.plan-standby-armed-probe') === null)

    // @ action completer ignores email & stages reference capsule
    typeText(input, 'user@example.com'); await flushMacrotask(0)
    assert.ok(q('.composer-completion-popover') === null && state.actionCalls.length === 0)
    typeText(input, '/plan 帮我设计方案 @co')
    await waitForCondition(() => state.actionCalls.length === 1 && q('.composer-completion-popover') !== null)
    assert.deepEqual(state.actionCalls[0]!.body, { input: { query: 'co', profileId: 'assistant' } })
    assert.ok(/@coder · 编码专员/.test(q('.composer-completion-popover')!.textContent ?? '') && !/@reviewer/.test(q('.composer-completion-popover')!.textContent ?? ''))
    await sendEnter(input); await settle()
    assert.ok(readInputText(input) === '/plan 帮我设计方案 ' && /@coder · 编码专员/.test(q('.composer-file-ref-chip')?.textContent ?? '') && state.createCalls.length === 0)
    await sendEnter(input); await waitForCondition(() => state.submitCalls.length === 1)
    assert.deepEqual(state.submitCalls[0]!.body, { text: '/plan 帮我设计方案', references: [coderRef] })
  })
})
