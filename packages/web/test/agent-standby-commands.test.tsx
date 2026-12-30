/**
 * Agent standby pane commands, coordinate drafts, locking, logout epoch release,
 * file-input boundary, slash popovers and composer completer tests.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test, vi } from 'vitest'
import { act, createElement as e } from 'react'
import { importBuiltinClientModule } from './helpers/builtin-clients.js'
import { dispatchWindowKey, modInit } from './helpers/shortcuts-harness.js'
import { COMPOSER_SCOPE_SLOT, COMPOSER_TOOLBAR_SLOT, type ComposerToolbarSlotProps } from '@helmx/protocol'
import { conversationNewTopicTarget } from '../src/conversation/agent-standby/conversation-draft-scope.js'
import { patchCompletionQueryDebounceMs } from '../src/conversation/composer-completion-model.js'
import { UiStateStore } from '@helmx/ui'
import { makeTestStore } from './helpers/store.js'
import { getStandbyDraft, resetStandbyDrafts, standbyDraftKey, updateStandbyDraft } from '../src/conversation/agent-standby/standby-drafts.js'
import type { ResolvedTarget } from '../src/lib/types.js'
import { nodesApi } from '../src/lib/api.js'
import { seedPluginClientModule } from '../src/lib/plugin-client.js'
import { actClick, actKey, buttonByText, flushMacrotask, flushMicrotasks, waitForCondition } from './helpers/dom-harness.js'
import { actPointerDown, openListboxAndClick } from './helpers/dom-interactions.js'
import { makePlugin } from './helpers/fixtures.js'
import { readComposerText, waitForComposerEditor } from './helpers/composer-editor-harness.js'
import {
  MAIN_SEL, dropFiles, hasNotice, makeGate, mountStandbyApp, mountStandbyPane, typeAndSend,
  resetStandbyHarness, sendStandbySseEvent, settle, standbyState as state, summary, textarea, typeText,
} from './helpers/standby-app-harness.js'

const { useComposerCommand } = await import('@helmx/plugin-client')

function draftIdOf(target: ResolvedTarget | null) {
  assert.ok(target?.kind === 'agent' && target.draftId)
  assert.match(target.draftId, /^[a-f0-9]{32}$/)
  return target.draftId
}
const q = <T extends Element = HTMLElement>(s: string) => document.querySelector<T>(s)

async function openTarget(store: Awaited<ReturnType<typeof mountStandbyPane>>, target: Parameters<typeof store.actions.openTarget>[0], sel = MAIN_SEL) {
  await act(async () => { store.actions.openTarget(target) }); await settle()
  return waitForComposerEditor(document, sel)
}

async function dispatchFileInput(files: unknown[]) {
  const fi = q<HTMLInputElement>('.agent-standby-pane input[type=file]')!
  await act(async () => { Object.defineProperty(fi, 'files', { configurable: true, get: () => files }); fi.dispatchEvent(new Event('change', { bubbles: true })) })
  await settle()
}

const alphaTarget = { kind: 'agent' as const, profileId: 'assistant', draftScope: { pluginId: 'team', id: 'alpha' } }

async function interruptCreation(input: HTMLTextAreaElement, draftId: string, interrupt: () => void | Promise<void>) {
  const gate = state.createGate = makeGate()
  await actKey(input, 'Enter')
  await waitForCondition(() => state.createCalls.length === 1)
  const pending = interrupt()
  if (pending) await pending
  await act(async () => gate.resolve())
  await waitForCondition(() => !getStandbyDraft(draftId).sending)
  assert.equal(state.submitCalls.length, 0)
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
    await typeAndSend(convIn, '/new'); await flushMacrotask(0); await actKey(convIn, 'Enter')
    await waitForCondition(() => window.location.hash.startsWith('#/a/assistant'))
    // `/new` lends the conversation's agent only: the topic opens on the agent's default environment, not on /tmp.
    assert.match(window.location.hash, /^#\/a\/assistant\?draft=[a-f0-9]{32}$/)
    assert.equal(state.resetCalls.length + state.createCalls.length, 0)
    resetStandbyHarness(true)

    const store = await mountStandbyPane()
    const input = textarea()
    await typeAndSend(input, '/new', 2); await settle()
    assert.ok(readComposerText(input) === '' && state.createCalls.length + state.submitCalls.length === 0)
    await typeAndSend(input, '/clear', 2); await settle()
    assert.ok(readComposerText(input) === '/clear' && hasNotice(store, 'requires an existing conversation') && state.createCalls.length + state.submitCalls.length === 0)
  })

  test('/new uses the active group environment and leaves the restored draft in its original tab', async () => {
    seedTeams()
    const previous = { ...alphaTarget, nodeId: 'remote-1', cwd: '/before' }
    const before = makeTestStore({ uiState: new UiStateStore(), profiles: [{ id: 'assistant' }], conversations: state.conversations })
    before.actions.openTarget(previous)
    const key = draftIdOf(before.getPrimaryTarget())
    updateStandbyDraft(key, { text: 'saved before reload' })
    before.actions.openTarget({ kind: 'conversation', conversationId: 1 })
    before.dispose()
    resetStandbyDrafts()
    assert.equal(getStandbyDraft(key).text, '')
    await mountStandbyApp('#/c/1')
    assert.equal(getStandbyDraft(key).text, 'saved before reload')
    const input = await waitForComposerEditor(document, 'textarea.composer-textarea[aria-label="Type a message"]')
    await typeAndSend(input, '/new', 2)
    await waitForCondition(() => window.location.hash.startsWith('#/a/'))
    assert.match(window.location.hash, /^#\/a\/assistant\/scope\/team\/alpha\?draft=[a-f0-9]{32}$/)
    assert.equal(state.createCalls.length, 0)
    assert.equal((await waitForComposerEditor(document, MAIN_SEL)).value, '')
    assert.ok(!document.body.textContent?.includes('Open that draft'))
    assert.ok(q(`[role="tab"][data-tab-key="agent:draft:${key}"][aria-selected="false"]`))
    await actClick(q(`[role="tab"][data-tab-key="agent:draft:${key}"]`)!)
    assert.equal((await waitForComposerEditor(document, MAIN_SEL)).value, 'saved before reload')
    assert.equal(window.location.hash, `#/a/assistant/scope/team/alpha?draft=${key}&node=remote-1&cwd=%2Fbefore`)
  })

  test('/new from a grandchild retains its role and uses the root project even after clearing the standby draft', async () => {
    seedTeams()
    state.conversations = [summary(1, { profileId: 'coder' }), summary(2, { parentConversationId: 1 }), summary(3, { parentConversationId: 2 })]
    await mountStandbyApp('#/c/3')
    const input = await waitForComposerEditor(document, 'textarea.composer-textarea[aria-label="Type a message"]')
    await typeAndSend(input, '/new', 2)
    const first = await waitForComposerEditor(document, MAIN_SEL)
    assert.match(window.location.hash, /^#\/a\/assistant\/scope\/team\/alpha\?draft=[a-f0-9]{32}$/)
    await actClick(q('.agent-standby-env-bar')!)
    const cwd = q<HTMLInputElement>('input.composer-env-cwd-input')!
    assert.match(q('.agent-standby-heading')!.textContent!, /Alpha/)
    typeText(cwd, '/once')
    await actClick(buttonByText(document, /^Done$/))
    await typeAndSend(first, '/new', 2); await settle()
    assert.equal(first.value, '')
    assert.equal(q('.agent-standby-directory')?.textContent, '/base')
    await typeAndSend(first, 'new project topic')
    await waitForCondition(() => state.submitCalls.length === 1)
    assert.deepEqual(state.createCalls, [{ profileId: 'assistant', scope: alphaTarget.draftScope }])
    assert.deepEqual(state.submitCalls[0]?.body.meta, { team: { scopeId: 'alpha' } })
  })

  test('an active Plan plugin cannot be selected as a group provider by Hash', async () => {
    const pluginId = 'builtin:plan'
    state.plugins = [makePlugin({ id: pluginId, name: 'Plan', enabled: true })]
    await mountStandbyApp('#/a/assistant/scope/builtin:plan/alpha')
    const key = standbyDraftKey({ panel: 'primary', profileId: 'assistant', draftScope: { pluginId, id: 'alpha' } })
    const input = textarea()
    await typeAndSend(input, 'do not submit')
    assert.match(getStandbyDraft(key).error ?? '', /builtin:plan/)
    const inputMeta = { [pluginId]: { mode: 'planning' } }
    act(() => { updateStandbyDraft(key, { inputMeta }) })
    await actKey(input, 'Enter')
    assert.deepEqual(getStandbyDraft(key).inputMeta, inputMeta)
    assert.equal(state.createCalls.length + state.submitCalls.length, 0)
  })

  test('a disabled reference provider preserves the scoped draft before creation and during creation', async () => {
    seedTeams()
    const provider = 'ext:discussion'
    state.plugins.push(makePlugin({ id: provider, enabled: true }))
    const store = await mountStandbyPane(alphaTarget)
    const alphaKey = draftIdOf(store.getPrimaryTarget())
    const input = textarea()
    const references = [{ provider: 'core:conversation', kind: 'conversation', id: '1', label: 'Context' }, { provider, kind: 'document', id: '1/team/alpha', label: 'Source', target: 'conversation:1' }]
    typeText(input, 'Discuss')
    act(() => { updateStandbyDraft(alphaKey, { references }) })
    const enable = (enabled: boolean) => act(() => store.updateLive(s => ({ ...s, plugins: s.plugins.map(p => p.id === provider ? { ...p, enabled } : p) })))
    enable(false)
    await actKey(input, 'Enter')
    assert.deepEqual([state.createCalls, state.submitCalls], [[], []])
    assert.ok(hasNotice(store, 'draft preserved'))
    assert.match(getStandbyDraft(alphaKey).error ?? '', /ext:discussion/)
    assert.deepEqual(getStandbyDraft(alphaKey).references, references)
    assert.equal(getStandbyDraft(alphaKey).text, 'Discuss')
    enable(true)
    await interruptCreation(input, alphaKey, async () => {
      await act(async () => { store.actions.openTarget({ kind: 'conversation', conversationId: 1 }) })
      enable(false)
    })
    assert.match(getStandbyDraft(alphaKey).error ?? '', /ext:discussion/)
    const retry = await openTarget(store, alphaTarget)
    act(() => { updateStandbyDraft(alphaKey, { references: references.slice(0, 1) }) })
    await actKey(retry, 'Enter')
    await waitForCondition(() => state.submitCalls.length === 1)
    assert.deepEqual(state.submitCalls[0]?.body.references, references.slice(0, 1))
    assert.equal(state.createCalls.length, 1)
  })

  test('missing, malformed, unknown and archived groups fail closed, including a group removed during create', async () => {
    seedTeams()
    const store = await mountStandbyPane(alphaTarget)
    const alphaKey = draftIdOf(store.getPrimaryTarget())
    const input = textarea()
    const putDoc = (doc: unknown) => act(() => store.updateLive((s) => ({ ...s, pluginDocs: { 'team/groups': doc } })))
    typeText(input, 'keep this')
    const group = { id: 'alpha', label: 'Alpha' }
    const doc = { revision: 3, byConversation: {} }
    for (const bad of [null, { ...doc, groups: [group, group] }, { ...doc, groups: [] }, { ...doc, groups: [{ ...group, archived: true }] }]) {
      putDoc(bad)
      await actKey(input, 'Enter')
      assert.match(getStandbyDraft(alphaKey).error ?? '', /team/)
      assert.equal(state.createCalls.length, 0)
    }
    putDoc(state.docs['team/groups'])
    await interruptCreation(input, alphaKey, () => putDoc({ ...doc, groups: [] }))
    assert.equal(getStandbyDraft(alphaKey).text, 'keep this')
  })

  test('/new ignores archived, unrelated and malformed groups and never borrows a conversation cwd', () => {
    const providers = [{ pluginId: 'team', doc: 'groups' }]
    const conversation = state.conversations[0]!
    const target = { kind: 'agent', profileId: conversation.profileId }
    const group = { id: 'a', label: 'Group A' }
    const doc = { revision: 1, groups: [group], byConversation: { '1': 'a' } }
    for (const bad of [null, { ...doc, byConversation: {} }, { ...doc, groups: [null, 12] },
      { ...doc, groups: [{ ...group, archived: true }] }, { ...doc, groups: [{ ...group, nodeId: 14 }] }]) {
      assert.deepEqual(conversationNewTopicTarget(conversation, providers, () => bad), undefined)
    }
    assert.deepEqual(conversationNewTopicTarget(conversation, providers, () => doc), {
      ...target, draftScope: { pluginId: 'team', id: 'a' },
    })
  })

  test('opening the same scoped target in a locked split never mounts a second composer', async () => {
    seedTeams()
    const store = await mountStandbyPane({ kind: 'conversation', conversationId: 1 }, { rightTarget: alphaTarget, rightLocked: true })
    const target = { ...alphaTarget, draftId: draftIdOf(store.getRightTarget()) }
    typeText(textarea(), 'one editor')
    await openTarget(store, target)
    assert.deepEqual(store.getPrimaryTarget(), target)
    assert.ok(!store.getRightOpen())
    await act(async () => { store.actions.expandRightStage() })
    assert.ok(!store.getRightOpen())
    assert.deepEqual(store.getRightStage().tabs, [target])
    assert.equal(document.querySelectorAll(MAIN_SEL).length, 1)
    assert.equal(textarea().value, 'one editor')
    await act(async () => { store.actions.openTarget(target, { split: true }) })
    assert.equal(store.getFocusedPanel(), 'primary')
    assert.ok(!store.getRightOpen())
    assert.equal(document.querySelectorAll(MAIN_SEL).length, 1)
    await act(async () => {
      store.actions.openTarget('conversation:1')
      store.actions.expandRightStage()
    })
    assert.deepEqual(store.getRightTarget(), target)
    assert.equal((await waitForComposerEditor(document, MAIN_SEL)).value, 'one editor')
  })

  test('background split send keeps its initial scope when another scope opens at the same path', async () => {
    seedTeams()
    state.createGate = makeGate()
    const a = { ...alphaTarget, cwd: '/same' }
    const b = { ...a, draftScope: { pluginId: 'team', id: 'beta' } }
    const store = await mountStandbyPane({ kind: 'conversation', conversationId: 1 }, { rightTarget: a, focusedPanel: 'split' })
    const input = textarea()
    await typeAndSend(input, 'alpha')
    await waitForCondition(() => state.createCalls.length === 1)
    await act(async () => { store.actions.openTarget(b, { split: true }) })
    const draftId = draftIdOf(store.getRightTarget())
    const next = await waitForComposerEditor(document, MAIN_SEL)
    typeText(next, 'beta')
    await act(async () => { state.createGate!.resolve() })
    await waitForCondition(() => state.submitCalls.length === 1 && hasNotice(store, 'Sent and conversation created'))
    assert.deepEqual(state.submitCalls[0]?.body, { text: 'alpha', meta: { team: { scopeId: 'alpha' } } })
    const active = { ...b, draftId }
    assert.deepEqual(store.getRightTarget(), active)
    assert.equal(store.getRightStage().activeKey, `a:draft:${draftId}`)
    assert.deepEqual(store.getRightStage().tabs, [{ kind: 'conversation', conversationId: 9 }, active])
    assert.equal(next.value, 'beta')
  })

  test.each(['primary', 'split'])('New Topic in %s prefers project defaults and keeps the profile shortcut independent', async panel => {
    const pluginId = 'builtin:projects', module = 'composer.tsx'
    seedPluginClientModule(pluginId, module, await importBuiltinClientModule(pluginId, module))
    state.plugins = [makePlugin({ id: pluginId, enabled: true, clientHashes: { [module]: 'seeded' } })]
    state.ui = [
      { pluginId, surface: 'sidebar.item', spec: { id: 'projects', label: 'Projects', target: `screen:${pluginId}/projects`, conversationGroups: { doc: 'directory', label: 'Project', groupParam: 'projectId' } } },
      { pluginId, surface: 'plugin.slot', spec: { id: 'project-picker', target: COMPOSER_SCOPE_SLOT, client: { module, export: 'ProjectComposer' } } },
    ]
    state.docs[`${pluginId}/directory`] = { revision: 1, defaultGroupId: 'personal', byConversation: {}, groups: [
      { id: 'personal', label: 'Personal' }, { id: 'alpha', label: 'Alpha', profileId: 'coder', nodeId: 'remote-1', cwd: '/base' },
    ] }
    await mountStandbyApp(panel === 'primary' ? '#/a/assistant' : '#/c/1?right=a/assistant')
    const pane = `[data-helmx-panel="${panel}"]`
    const editor = await waitForComposerEditor(document, `${pane} .agent-standby-pane textarea.composer-textarea`)
    await waitForCondition(() => !!q(`${pane} .agent-standby-intro .project-composer-trigger`))
    await actPointerDown(editor)
    const original = editor.closest<HTMLElement>('[data-draft-id]')!.dataset.draftId!
    typeText(editor, 'keep here')
    const key = { ...modInit('o'), shiftKey: true }
    const role = { key: ':', code: 'Semicolon', ctrlKey: true, shiftKey: true }
    assert.ok(!dispatchWindowKey({ ...role, isComposing: true }, editor).defaultPrevented)
    assert.ok(dispatchWindowKey(key, editor).defaultPrevented)
    await waitForCondition(() => !!q('.composer-scope-popover input'))
    assert.ok(document.activeElement === q('.composer-scope-popover input') && !q('.agent-standby-profile-popover'))
    assert.ok(dispatchWindowKey(key, document.activeElement!).defaultPrevented)
    await waitForCondition(() => !q('.composer-scope-popover'))
    assert.ok(dispatchWindowKey(key, editor).defaultPrevented)
    await waitForCondition(() => !!q('.composer-scope-popover input'))
    await actKey(q('.composer-scope-popover input')!, 'Enter')
    const target = `${pane} .agent-standby-pane[data-agent="coder"]`
    await waitForCondition(() => !!q(`${target} .project-composer-trigger`) && document.activeElement === q(`${target} textarea.composer-textarea`))
    assert.equal(getStandbyDraft(original).text, 'keep here')
    assert.equal(q(`${target} .project-composer-trigger`)?.textContent, 'Alpha')
    assert.match(q(`${target} .agent-standby-env-bar`)!.textContent!, /base/)
    assert.ok(dispatchWindowKey(role, document.activeElement!).defaultPrevented)
    await waitForCondition(() => !!q('.agent-standby-profile-popover'))
    assert.ok(!q('.composer-scope-popover, .composer-plus-menu'))
  })

  test('toolbar scope changes select separate drafts, then send replaces only the scoped tab', async () => {
    const env = { workspaceId: 'repo', nodeId: 'remote-1', cwd: '/base' }
    const a = { pluginId: 'team', id: 'alpha' }
    const b = { pluginId: 'team', id: 'beta' }
    function ScopeProbe(props: ComposerToolbarSlotProps) {
      return e('div', { 'data-active-scope': props.draftScope?.id ?? 'none' },
        ...[a, b].map((scope) => e('button', {
          type: 'button', key: scope.id, onClick: () => props.setDraftScope?.(scope, props.draftScope?.id === scope.id ? env : undefined),
        }, scope.id)))
    }
    seedTeams()
    seedPluginClientModule('team', 'index.tsx', { ScopeProbe })
    state.plugins = [makePlugin({ id: 'team', name: 'Team', enabled: true, clientHashes: { 'index.tsx': 'seeded' } })]
    state.ui.push({ pluginId: 'team', surface: 'plugin.slot', spec: {
      id: 'scope', target: COMPOSER_TOOLBAR_SLOT, client: { module: 'index.tsx', export: 'ScopeProbe' },
    } })
    const store = await mountStandbyPane()
    const primaryKey = draftIdOf(store.getPrimaryTarget())
    const betaKey = standbyDraftKey({ panel: 'primary', profileId: 'assistant', draftScope: b })
    const select = async (id: string) => {
      await waitForCondition(() => !!q('[data-active-scope]'))
      await actClick(buttonByText(document, new RegExp(`^${id}$`)))
      await waitForCondition(() => !!q(`[data-active-scope="${id}"]`))
      return waitForComposerEditor(document)
    }
    typeText(textarea(), 'plain')
    updateStandbyDraft(betaKey, { text: 'beta draft' })
    const alpha = await select('alpha')
    const alphaKey = draftIdOf(store.getPrimaryTarget())
    assert.deepEqual(store.getPrimaryTarget(), { ...alphaTarget, profileId: 'coder', draftId: alphaKey })
    assert.equal(alpha.value, '')
    typeText(alpha, 'alpha draft')
    act(() => { updateStandbyDraft(alphaKey, { inputMeta: { other: { keep: true }, team: { scopeId: 'wrong' } } }) })
    assert.equal((await select('beta')).value, 'beta draft')
    assert.equal(getStandbyDraft(primaryKey).text, 'plain')
    const restored = await select('alpha')
    assert.equal(draftIdOf(store.getPrimaryTarget()), alphaKey)
    assert.equal(restored.value, 'alpha draft')
    await actKey(restored, 'Enter')
    assert.equal(state.createCalls.length, 0)
    assert.match(getStandbyDraft(alphaKey).error ?? '', /inputMeta conflict.*team/)
    assert.deepEqual(getStandbyDraft(alphaKey).inputMeta?.team, { scopeId: 'wrong' })
    act(() => { updateStandbyDraft(alphaKey, { inputMeta: { other: { keep: true } } }) })
    await actClick(q('.agent-standby-env-bar')!)
    const cwd = q<HTMLInputElement>('input.composer-env-cwd-input')!
    typeText(cwd, '/edited')
    assert.equal(getStandbyDraft(alphaKey).envCwd, '/edited')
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
    await actKey(restored, 'Enter')
    await waitForCondition(() => store.getPrimaryTarget().kind === 'conversation')
    assert.deepEqual(state.createCalls, [{ profileId: 'coder', scope: a, workspaceId: 'repo' }])
    assert.deepEqual(state.submitCalls[0]?.body, { text: 'alpha draft', meta: { team: { scopeId: 'alpha' }, other: { keep: true } } })
    assert.equal(getStandbyDraft(alphaKey).text, '')
    assert.equal(getStandbyDraft(betaKey).text, 'beta draft')
    assert.equal(getStandbyDraft(primaryKey).text, 'plain')
    // This pane harness has no SSE stream. Deliver the late directory update after the HTTP response.
    act(() => store.updateLive((live) => ({ ...live, conversations: state.conversations })))
    const tabs = store.getWorkspaceTabs().strip.tabs.map((tab) => tab.key)
    assert.ok(tabs.includes('c/9'))
    assert.ok(tabs.includes(`agent:draft:${primaryKey}`) && tabs.includes(`agent:draft:${betaKey}`))
    assert.ok(!tabs.includes(`agent:draft:${alphaKey}`))
  })

  test('confirmed project move keeps the draft ID and local files, rejects stale review and never overwrites another draft', async () => {
    seedTeams()
    const env = { nodeId: 'remote-1', cwd: '/base' }
    const beta = { pluginId: 'team', id: 'beta' }
    let action: ComposerToolbarSlotProps['carryDraft']
    function MoveProbe(props: ComposerToolbarSlotProps) {
      action = props.carryDraft
      return null
    }
    seedPluginClientModule('team', 'index.tsx', { MoveProbe })
    state.plugins = [makePlugin({ id: 'team', enabled: true, clientHashes: { 'index.tsx': 'seeded' } })]
    state.ui.push({ pluginId: 'team', surface: 'plugin.slot', spec: {
      id: 'move', target: COMPOSER_TOOLBAR_SLOT, client: { module: 'index.tsx', export: 'MoveProbe' },
    } })
    const store = await mountStandbyPane({ ...alphaTarget, ...env })
    const id = draftIdOf(store.getPrimaryTarget())
    const other = standbyDraftKey({ panel: 'primary', profileId: 'assistant', draftScope: beta })
    typeText(textarea(), 'moving')
    await waitForCondition(() => !!action)
    const previous = action!
    const file = new File(['data'], 'document.txt')
    await dispatchFileInput([file])
    act(() => previous.move(beta, env))
    assert.deepEqual(store.getPrimaryTarget(), { ...alphaTarget, ...env, draftId: id })
    act(() => { updateStandbyDraft(other, { text: 'existing' }) })
    assert.equal(action?.files, 1)
    act(() => action!.move(beta, env))
    assert.ok(hasNotice(store, 'already has a draft'))
    assert.deepEqual(store.getPrimaryTarget(), { ...alphaTarget, ...env, draftId: id })
    assert.equal(getStandbyDraft(other).text, 'existing')
    act(() => { updateStandbyDraft(other, { text: '' }) })
    act(() => action!.move(beta, env))
    assert.deepEqual(store.getPrimaryTarget(), { ...alphaTarget, draftId: id, draftScope: beta })
    assert.equal(standbyDraftKey({ panel: 'split', profileId: 'assistant', draftScope: beta }), id)
    assert.ok(getStandbyDraft(id).localFiles[0]?.file === file)
    assert.equal(textarea().value, 'moving')
    assert.deepEqual(state.createCalls, [])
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
    typeText(textarea(), 'follow role')
    const draftId = draftIdOf(store.getPrimaryTarget())
    assert.equal((await switchProfile('coder')).value, 'follow role')
    assert.deepEqual(store.getPrimaryTarget(), { ...target, profileId: 'coder', draftId })
    const other = standbyDraftKey({ panel: 'primary', ...target })
    assert.notEqual(other, draftId)
    act(() => { updateStandbyDraft(other, { text: 'occupied' }) })
    assert.equal((await switchProfile('assistant')).value, 'follow role')
    assert.deepEqual(store.getPrimaryTarget(), { ...target, profileId: 'coder', draftId })
    assert.ok(hasNotice(store, 'already has a draft'))
    await waitForCondition(() => document.activeElement === textarea('Type the first message to 编码专员'))
    await actClick(q('.agent-standby-env-bar')!)
    await actClick(buttonByText(document, /^Restore defaults$/)); await settle()
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'agent', profileId: 'coder', draftScope, draftId })
    assert.equal((await waitForComposerEditor(document)).value, 'follow role')
    assert.equal(getStandbyDraft(other).text, 'occupied')
  })

  test('missing scope plugin blocks creation and deactivation during create blocks submit until retry', async () => {
    seedTeams()
    const store = await mountStandbyPane(alphaTarget, { plugins: [] })
    const alphaKey = draftIdOf(store.getPrimaryTarget())
    const input = textarea()
    await typeAndSend(input, 'keep this draft'); await settle()
    assert.equal(state.createCalls.length, 0)
    assert.match(getStandbyDraft(alphaKey).error ?? '', /team/)
    const enable = (enabled: boolean) => act(() => store.updateLive((s) => ({ ...s, plugins: [makePlugin({ id: 'team', name: 'Team', enabled })] })))
    enable(true)
    await interruptCreation(input, alphaKey, () => enable(false))
    assert.equal(getStandbyDraft(alphaKey).text, 'keep this draft')
    enable(true)
    await actKey(input, 'Enter')
    await waitForCondition(() => state.submitCalls.length === 1)
    assert.equal(state.createCalls.length, 1)
    assert.deepEqual(state.submitCalls[0]?.body.meta, { team: { scopeId: 'alpha' } })
  })

  test('a busy directory cannot take a second draft but can be typed as a path prefix', async () => {
    const store = await mountStandbyPane()
    const id = draftIdOf(store.getPrimaryTarget())
    typeText(textarea(), 'source')
    const other = standbyDraftKey({ panel: 'split', profileId: 'assistant', cwd: '/app' })
    act(() => { updateStandbyDraft(other, { text: 'destination' }) })
    await actClick(q('.agent-standby-env-bar')!)
    const cwd = q<HTMLInputElement>('input.composer-env-cwd-input')!
    typeText(cwd, '/ap')
    typeText(cwd, '/app')
    assert.equal(cwd.value, '/app')
    assert.match(q('.agent-standby-env-fields')!.textContent!, /already has a draft/)
    assert.equal(getStandbyDraft(id).envCustomized, false)
    typeText(cwd, '/app/src')
    await actKey(cwd, 'Enter')
    assert.equal(getStandbyDraft(id).envCwd, '/app/src')
    assert.equal(getStandbyDraft(other).text, 'destination')
    assert.equal(textarea().value, 'source')
    await actClick(q('.agent-standby-env-bar')!)
    typeText(q<HTMLInputElement>('input.composer-env-cwd-input')!, '/ap')
    typeText(q<HTMLInputElement>('input.composer-env-cwd-input')!, '/app')
    await actKey(q('input.composer-env-cwd-input')!, 'Escape')
    await actKey(textarea(), 'Enter')
    await waitForCondition(() => state.submitCalls.length === 1)
    assert.deepEqual(state.createCalls[0], { profileId: 'assistant', nodeId: 'local', cwd: '/app/src' })
  })

  test('explicit coordinates stay distinct from project defaults, and /new never takes over another draft', async () => {
    const base = { kind: 'agent' as const, profileId: 'assistant' }
    const store = await mountStandbyPane(base, { profiles: [{ id: 'assistant', name: '个人助理' }] })
    const id = draftIdOf(store.getPrimaryTarget())
    typeText(textarea(), 'first')
    await openTarget(store, { ...base, cwd: '/work', nodeId: 'local' })
    assert.notEqual(draftIdOf(store.getPrimaryTarget()), id)
    assert.equal((await openTarget(store, base)).value, 'first')
    act(() => { updateStandbyDraft(id, { envCustomized: true, envNodeId: 'local', envCwd: '/other' }) })
    const second = await openTarget(store, base)
    typeText(second, 'default draft')
    const other = draftIdOf(store.getPrimaryTarget())
    assert.notEqual(id, other)
    const moved = await openTarget(store, { ...base, cwd: '/other' })
    await typeAndSend(moved, '/new', 2)
    assert.equal(getStandbyDraft(id).envCwd, '/other')
    assert.equal(getStandbyDraft(id).text, '')
    assert.equal(getStandbyDraft(other).text, 'default draft')
    assert.equal((await openTarget(store, base)).value, 'default draft')
  })

  test('coordinate draft isolation, mid-send env switch, and restore defaults (clean & conflict)', async () => {
    const r1T = { kind: 'agent' as const, profileId: 'assistant', nodeId: 'remote-1', cwd: '/remote/work' }
    const r2T = { kind: 'agent' as const, profileId: 'assistant', nodeId: 'remote-2', cwd: '/remote/work2' }

    const s1 = await mountStandbyPane(r1T)
    typeText(textarea(), 'r1 草稿')
    const r2 = await openTarget(s1, r2T)
    assert.equal(r2.value, '')
    await typeAndSend(r2, 'r2 草稿')
    await waitForCondition(() => state.createCalls.length === 1)
    assert.deepEqual(state.createCalls[0], { profileId: 'assistant', nodeId: 'remote-2', cwd: '/remote/work2' })
    await openTarget(s1, r1T); assert.equal(textarea().value, 'r1 草稿')
    resetStandbyHarness(true)

    state.createGate = makeGate()
    const s2 = await mountStandbyPane(r1T)
    await typeAndSend(textarea(), 'r1 在途')
    assert.equal((await openTarget(s2, r2T)).value, '')
    const nextId = draftIdOf(s2.getPrimaryTarget())
    await act(async () => { state.createGate!.resolve() })
    await waitForCondition(() => state.submitCalls.length === 1 && hasNotice(s2, 'Sent and conversation created'))
    assert.equal((state.createCalls[0] as { nodeId?: string }).nodeId, 'remote-1')
    assert.deepEqual(s2.getPrimaryTarget(), { ...r2T, draftId: nextId })
    resetStandbyHarness(true)

    const s3 = await mountStandbyPane(r1T)
    const customId = draftIdOf(s3.getPrimaryTarget())
    typeText(textarea(), '跟随正文')
    await actClick(q('.agent-standby-env-bar')!)
    await actClick(buttonByText(document, /^Restore defaults$/)); await settle(); await waitForComposerEditor(document, MAIN_SEL)
    assert.deepEqual(s3.getPrimaryTarget(), { kind: 'agent', profileId: 'assistant', draftId: customId })
    assert.ok(textarea().value === '跟随正文' && q<HTMLElement>('.agent-standby-env-bar')?.title === 'Local · Default directory')
    resetStandbyHarness(true)

    const s4 = await mountStandbyPane()
    const defaultId = draftIdOf(s4.getPrimaryTarget())
    typeText(textarea(), '默认坐标已有草稿')
    await openTarget(s4, r1T); assert.equal(textarea().value, '')
    const draftId = draftIdOf(s4.getPrimaryTarget())
    typeText(textarea(), 'r1 正文')
    await actClick(q('.agent-standby-env-bar')!)
    await actClick(buttonByText(document, /^Restore defaults$/)); await settle(); await waitForComposerEditor(document, MAIN_SEL)
    assert.deepEqual(s4.getPrimaryTarget(), { ...r1T, draftId })
    assert.equal(textarea().value, 'r1 正文')
    assert.ok(hasNotice(s4, 'already has a draft'))
    assert.equal((await openTarget(s4, { kind: 'agent', profileId: 'assistant' })).value, '默认坐标已有草稿')
    assert.equal(draftIdOf(s4.getPrimaryTarget()), defaultId)
    assert.equal((await openTarget(s4, r1T)).value, 'r1 正文')
  })

  test('anchored config: env locked, model patchable, empty retry disabled, and escape hatches detach anchor', async () => {
    state.modelsOverride = {
      models: [{ provider: 'faux', modelId: 'glm-4.6', available: true }, { provider: 'anthropic', modelId: 'claude-opus-4-6', available: true }],
      thinkingLevels: { 'faux/glm-4.6': ['off', 'low', 'high'], 'anthropic/claude-opus-4-6': ['off', 'high'] },
      defaultModel: 'faux/glm-4.6',
    }
    state.submitFailures = 1
    const store = await mountStandbyPane()
    const input = textarea()
    await typeAndSend(input, '首发锚定')
    await waitForCondition(() => document.body.textContent?.includes('Conversation #9 created') === true)
    assert.ok(q<HTMLButtonElement>('.agent-standby-env-bar')!.disabled && !q<HTMLButtonElement>('button.composer-model-button')!.disabled)

    typeText(input, ''); await settle()
    assert.equal(q<HTMLButtonElement>('.agent-standby-error button:not([aria-label="Close"])')!.disabled, true)

    await actClick(q<HTMLButtonElement>('button.composer-model-button')!); await settle()
    await actClick([...document.body.querySelectorAll<HTMLButtonElement>('.composer-model-row-main')].find((b) => b.textContent?.includes('claude-opus-4-6'))!)
    await waitForCondition(() => state.patchCalls.length === 1)
    assert.deepEqual(state.patchCalls[0], { id: 9, body: { model: 'anthropic/claude-opus-4-6' } })
    assert.ok(q('.agent-standby-error') === null)

    await typeAndSend(input, '（已修正）')
    await waitForCondition(() => store.getPrimaryTarget().kind === 'conversation')
    assert.deepEqual([state.createCalls.length, state.submitCalls.length, store.getPrimaryTarget()], [1, 2, { kind: 'conversation', conversationId: 9 }])
    resetStandbyHarness(true)

    // Escape hatches: Start over, /new, and SSE progress
    state.submitFailures = 2
    await mountStandbyApp('#/a/assistant')
    const primaryKey = standbyDraftKey({ panel: 'primary', profileId: 'assistant' })
    const in2 = textarea()
    await typeAndSend(in2, '锚定后重新开始')
    await waitForCondition(() => q('.agent-standby-anchored') !== null)
    assert.equal(getStandbyDraft(primaryKey).conversationId, 9)

    await actClick(buttonByText(document, /^Start over$/)); await settle()
    assert.ok(getStandbyDraft(primaryKey).conversationId === undefined && q('.agent-standby-anchored') === null && readComposerText(in2) === '锚定后重新开始')

    await actKey(in2, 'Enter'); await waitForCondition(() => getStandbyDraft(primaryKey).conversationId === 10)
    await typeAndSend(in2, '/new', 2); await settle()
    assert.ok(getStandbyDraft(primaryKey).conversationId === undefined && getStandbyDraft(primaryKey).text === '' && q('.agent-standby-anchored') === null)

    state.submitFailures = 1
    await typeAndSend(in2, '别处已回复')
    await waitForCondition(() => getStandbyDraft(primaryKey).conversationId === 11)
    typeText(in2, ''); await settle()
    await act(async () => { sendStandbySseEvent({ type: 'conversation.upsert', conversation: { ...state.conversations.find((c) => c.id === 11)!, completionSeq: 1, title: '认识Helmx个人助理' } }) })
    await waitForCondition(() => q('.agent-standby-anchored') === null)
    assert.ok(getStandbyDraft(primaryKey).conversationId === undefined && q('.agent-standby-error') === null)
  })

  test('logout voids in-flight create/upload; fake-File rejected vs real File uploaded', async () => {
    state.createGate = makeGate()
    await mountStandbyApp('#/a/assistant')
    const primaryKey = standbyDraftKey({ panel: 'primary', profileId: 'assistant' })
    await typeAndSend(textarea(), '将被释放')
    await act(async () => { window.dispatchEvent(new Event('helmx:unauthorized')) }); await settle()
    assert.equal(getStandbyDraft(primaryKey).text, '')
    await act(async () => { state.createGate!.resolve() }); await flushMicrotasks(); await flushMacrotask(0)
    assert.ok(state.createCalls.length === 1 && state.submitCalls.length === 0 && getStandbyDraft(primaryKey).conversationId === undefined && !document.body.textContent?.includes('Sent and conversation created'))
    resetStandbyHarness(true)

    state.uploadGate = makeGate()
    await mountStandbyApp('#/a/assistant')
    const uploadKey = standbyDraftKey({ panel: 'primary', profileId: 'assistant' })
    await act(async () => { dropFiles(q('.agent-standby-pane .composer-box')!, [new File(['hi'], 'wait.txt', { type: 'text/plain' })]) }); await settle()
    await typeAndSend(textarea(), '上传中释放')
    await waitForCondition(() => state.uploadStarted)
    await act(async () => { window.dispatchEvent(new Event('helmx:unauthorized')) }); await settle()
    await act(async () => { state.uploadGate!.resolve() }); await flushMicrotasks(); await flushMacrotask(0)
    assert.ok(state.submitCalls.length === 0 && getStandbyDraft(uploadKey).uploaded.length === 0 && getStandbyDraft(uploadKey).text === '')
    resetStandbyHarness(true)

    const s1 = await mountStandbyPane()
    await dispatchFileInput([{ name: 'fake-attach.txt', size: 20, type: 'text/plain' }])
    assert.ok(hasNotice(s1, 'Unsupported attachment source') && document.querySelectorAll('.attachment-chip').length === 0)
    await typeAndSend(textarea(), '伪附件被拒后的正常首发')
    await waitForCondition(() => s1.getPrimaryTarget().kind === 'conversation')
    assert.deepEqual([state.createCalls.length, state.uploadCalls.length, state.submitCalls.length], [1, 0, 1])
    resetStandbyHarness(true)

    const s2 = await mountStandbyPane()
    await dispatchFileInput([new File(['real input content'], 'real-input.txt', { type: 'text/plain' })])
    assert.ok(document.body.textContent?.includes('real-input.txt') && state.uploadCalls.length === 0)
    await typeAndSend(textarea(), '真实文件首发')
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
    const store = await mountStandbyPane()
    const input = textarea()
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
    await mountStandbyPane()
    const in2 = textarea()
    typeText(in2, 'src/index'); await settle(); assert.ok(q('.agent-standby-pane .composer-popover') === null)
    typeText(in2, '请执行 /rev'); await settle()
    const p2t = q('.agent-standby-pane .composer-popover')!.textContent ?? ''
    assert.ok(/\/skill:review/.test(p2t) && !/\/skill:tally/.test(p2t))
    await act(async () => {
      in2.dispatchEvent(new Event('compositionstart', { bubbles: true }))
      in2.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }))
      in2.dispatchEvent(new Event('compositionend', { bubbles: true }))
    })
    assert.ok(readComposerText(in2) === '请执行 /rev' && q('.agent-standby-pane .composer-popover') !== null)
    await actKey(in2, 'Enter'); await settle()
    assert.ok(readComposerText(in2) === '请执行 /skill:review ' && q('.agent-standby-pane .composer-popover') === null && state.createCalls.length === 0)
    await typeAndSend(in2, '请执行 /skill:review 检查变更')
    await waitForCondition(() => state.submitCalls.length === 1)
    assert.equal(state.submitCalls[0]!.body.text, '请执行 /skill:review 检查变更')
    resetStandbyHarness(true)

    // Plugin slash execution, optimistic banner/spinner, and rollback
    seedPing({ source: 'standby' })
    const gate = makeGate(); state.actionGate = gate
    const s3 = await mountStandbyPane()
    const in3 = textarea()
    typeText(in3, '草稿前缀 /pi'); await settle(); await actKey(in3, 'Enter')
    await waitForCondition(() => state.actionCalls.length === 1)
    assert.deepEqual(state.actionCalls[0], { pluginId: 'p1', actionId: 'ping', body: { input: { source: 'standby' } } })
    assert.ok(readComposerText(in3) === '草稿前缀 ' && /\/ping/.test(q('.agent-standby-pane .composer-command-banner')?.textContent ?? ''))
    const sb = q<HTMLButtonElement>('.agent-standby-pane button.btn-send')!
    assert.ok(sb.disabled && sb.querySelector('.spin-slow') !== null)
    gate.resolve(); await waitForCondition(() => q('.agent-standby-pane .composer-command-banner') === null)

    const failGate = makeGate(); state.actionGate = failGate; state.actionError = 'plugin offline'
    typeText(in3, '保留前文 /pi'); await settle(); await actKey(in3, 'Enter')
    await waitForCondition(() => state.actionCalls.length === 2)
    assert.equal(readComposerText(in3), '保留前文 ')
    failGate.resolve(); await waitForCondition(() => q('.agent-standby-pane .composer-command-banner') === null)
    assert.ok(readComposerText(in3) === '保留前文 /pi' && hasNotice(s3, 'Command failed: /ping') && state.createCalls.length === 0)
  })

  test('draft-state @/#/:/plan completers & useComposerCommand draftMeta toggle', async () => {
    patchCompletionQueryDebounceMs(5)
    const coderRef = { provider: 'builtin:mentions', kind: 'profile', id: 'profile:coder', label: '@coder · 编码专员', hint: '编码协作', icon: 'bot', target: 'agent:coder' }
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

    const store = await mountStandbyPane()
    const primaryKey = draftIdOf(store.getPrimaryTarget())
    const input = textarea()

    // # doc & : sessionDoc guard
    typeText(input, '#'); await waitForCondition(() => (q('.composer-completion-popover')?.textContent ?? '').includes('#缺陷'))
    await actKey(input, 'Enter'); await settle(); assert.equal(readComposerText(input), '#缺陷 ')
    typeText(input, ':'); await settle()
    assert.match(q('.composer-completion-popover')?.textContent ?? '', /requires an existing conversation/)
    await actKey(input, 'Escape'); assert.ok(q('.composer-completion-popover') === null)

    // /plan local handler + hides /title
    typeText(input, '/'); await settle()
    const labels = [...document.querySelectorAll('.agent-standby-pane .composer-popover [role="option"]')].map((el) => el.textContent ?? '')
    assert.ok(labels.some((l) => l.includes('/plan')) && !labels.some((l) => l.includes('/title')))
    await actKey(input, 'Escape')

    typeText(input, '草稿前缀 /pl'); await settle(); await actKey(input, 'Enter'); await settle()
    assert.deepEqual([readComposerText(input), getStandbyDraft(primaryKey).inputMeta], ['草稿前缀 ', { 'builtin:plan': { mode: 'planning' } }])
    assert.ok(q('.plan-standby-armed-probe') !== null && state.actionCalls.length === 0 && !hasNotice(store, 'Command executed'))

    typeText(input, '/plan'); await settle(); await actKey(input, 'Escape'); await actKey(input, 'Enter'); await settle()
    assert.ok(readComposerText(input) === '' && getStandbyDraft(primaryKey).inputMeta === undefined && q('.plan-standby-armed-probe') === null)

    // @ action completer ignores email & stages reference capsule
    typeText(input, 'user@example.com'); await flushMacrotask(0)
    assert.ok(q('.composer-completion-popover') === null && state.actionCalls.length === 0)
    typeText(input, '/plan 帮我设计方案 @co')
    await waitForCondition(() => state.actionCalls.length === 1 && q('.composer-completion-popover') !== null)
    assert.deepEqual(state.actionCalls[0]!.body, { input: { query: 'co', profileId: 'assistant' } })
    assert.ok(/@coder · 编码专员/.test(q('.composer-completion-popover')!.textContent ?? '') && !/@reviewer/.test(q('.composer-completion-popover')!.textContent ?? ''))
    await actKey(input, 'Enter'); await settle()
    assert.ok(readComposerText(input) === '/plan 帮我设计方案 ' && /@coder · 编码专员/.test(q('.composer-file-ref-chip')?.textContent ?? '') && state.createCalls.length === 0)
    await actKey(input, 'Enter'); await waitForCondition(() => state.submitCalls.length === 1)
    assert.deepEqual(state.submitCalls[0]!.body, { text: '/plan 帮我设计方案', references: [coderRef] })
  })
})
