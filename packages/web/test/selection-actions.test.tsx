import './helpers/register-happy-dom.js'
import { workspaceFileRef } from '@helmx/protocol/browser'
import assert from 'node:assert/strict'
import { act, type ComponentProps, type ComponentType } from 'react'
import { afterEach, beforeAll, beforeEach, test } from 'vitest'
import { selectionReference, type ConversationTreeQuery } from '@helmx/protocol/browser'
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, MobilePreviewBar, MobilePreviewProvider } from '@helmx/ui'
import { useComposerAttachments } from '../src/conversation/use-composer-attachments.js'
import { ConversationPreview, createPluginClientContext, PluginClientContext, usePluginClientHost } from '@helmx/plugin-client'
import { installStandbyFetch, resetStandbyHarness, standbyState } from './helpers/standby-app-harness.js'
import {
  getStandbyDraft, standbyDirtyDraftKeys, standbyDraftKey, updateStandbyDraft,
} from '../src/conversation/agent-standby/standby-drafts.js'
import { useConversationMenuItems } from '../src/ui/use-conversation-menu-items.js'
import { Composer } from '../src/conversation/Composer.js'
import { createPluginClientHostPort } from '../src/lib/plugin-client-host.js'
import { getRecoverableDraft, resetRecoverableDrafts } from '../src/conversation/composer-recovery.js'
import { ConversationSelection, ConversationSelectionBar } from '../src/conversation/ConversationSelection.js'
import { TimelineFixture } from './helpers/timeline-fixture.js'
import { createBuiltinHostHarness, importBuiltinClientModule } from './helpers/builtin-clients.js'
import { actClick, actKey, actType, buttonByText, ensureHappyDom, mustQuery, resetHappyDom } from './helpers/dom-harness.js'
import { openMenuAndClick } from './helpers/dom-interactions.js'
import { archiveQueryFixture, archiveQueryResponse } from './helpers/overview-harness.js'
import { withFetchJson, type RecordedFetchCall } from './helpers/fetch-stub.js'
import { createViewport } from './helpers/shell-viewport.js'
import { deferred, makeAssistantEntry, makeConversation, makePlugin, makeUserEntry } from './helpers/fixtures.js'
import { assistantEntry, toolCall, toolRes } from './helpers/timeline-entries.js'

ensureHappyDom()
const collaboration = 'builtin:collaboration'
const team = 'test:team'
const alpha = { pluginId: team, id: 'a' }
const home = { pluginId: team, id: 'home' }
const homeGroup = { id: home.id, label: 'Home', profileId: 'author' }
const btw = 'builtin:btw'
let Dock: ComponentType<Record<string, unknown>>
const clients = new Map<string, ComponentType<Record<string, unknown>>>()
beforeAll(async () => {
  Dock = (await importBuiltinClientModule(btw)).BtwDockTray as ComponentType
  clients.set(collaboration, (await importBuiltinClientModule(collaboration, 'selection.tsx')).SelectionActions as ComponentType)
  clients.set(btw, (await importBuiltinClientModule(btw, 'selection.tsx')).BtwSelectionActions as ComponentType)
})
beforeEach(() => resetHappyDom())
afterEach(() => resetStandbyHarness())
const conversation = makeConversation(1, { profileId: 'author' })
const reference = { provider: collaboration, kind: 'discussion', id: 'source', label: 'Plan' }
const dialog = () => mustQuery<HTMLElement>(document.body, '[role="dialog"]')
const textarea = () => mustQuery<HTMLTextAreaElement>(dialog(), 'textarea')
const close = () => actClick(mustQuery(dialog(), '[aria-label="关闭"],[aria-label="Close"]'))
const click = (label: string) => actClick(buttonByText(document.body, label))

function DraftMenu(props: ComponentProps<typeof ConversationSelection>) {
  const { registerMenuItems, menuGroups } = useConversationMenuItems()
  return <>
    <ConversationSelection {...props} registerMenuItems={registerMenuItems} />
    {!!menuGroups.length && <DropdownMenu><DropdownMenuTrigger className="composer-plus-trigger">+</DropdownMenuTrigger>
      <DropdownMenuContent portalled>{menuGroups.flat().map(item => <DropdownMenuItem key={item.id} onSelect={item.onSelect}>{item.label}</DropdownMenuItem>)}</DropdownMenuContent>
    </DropdownMenu>}
  </>
}

function Contribution({ pluginId, conversationId, Component, slotProps }: {
  pluginId: string; conversationId?: number; Component: ComponentType<Record<string, unknown>>; slotProps?: Record<string, unknown>
}) {
  const port = usePluginClientHost()
  return <PluginClientContext.Provider value={createPluginClientContext(port, pluginId, conversationId)}><Component {...slotProps} /></PluginClientContext.Provider>
}

function fixture(canCompare = true) {
  const state = { fail: false, delay: undefined as Promise<void> | undefined, wrongEntry: false, homeWorkspace: undefined as { nodeId: string; cwd: string } | undefined }
  const h = createBuiltinHostHarness({ pluginId: collaboration, conversationId: 1, locale: 'zh-CN', conversations: [conversation],
    profiles: [{ id: 'author', name: 'Author' }],
    models: [{ id: 'test/model', provider: 'test', modelId: 'model', available: true, thinkingLevels: ['off'] }], modelDefaults: { defaultModel: 'test/model' },
    plugins: [collaboration, btw, team].map(id => makePlugin({ id, enabled: true })),
    uiContributions: [{ pluginId: btw, surface: 'commandPalette', spec: { id: 'btw', title: '临时问', slash: 'btw',
      acceptsArgs: true, requiresClient: true, composerDraft: true, argField: 'question', actionId: 'ask', scope: {} } }, { pluginId: team, surface: 'sidebar.item', spec: {
      id: 'teams', label: 'Teams', target: 'screen:test:team/teams',
      conversationGroups: { doc: 'directory', label: 'Team', groupParam: 'team' },
    } }],
    onAction: async (_, actionId, input) => {
      await state.delay
      if (state.fail) throw new Error('offline')
      if (actionId === 'ask') return { btwConversationId: 53 }
      assert.equal(actionId, 'discussion_source')
      const entry = state.wrongEntry ? 71 : input.sourceEntryId
      return { ...input, ...(!input.targetScope && state.homeWorkspace), profileId: 'author', scope: input.expectedScope, reference: { ...reference, ...(input.targetScope !== undefined && { label: '#1' }), target: `conversation:1${entry ? `?entry=${entry}` : ''}` } }
    },
  })
  h.store.actions.queryConversationTrees = async input => archiveQueryFixture(h.store, input)
  h.port.conversationPane = ({ conversationId }) => <div data-peer={conversationId} />
  const navigation = { active: false, canCompare, toggle() {}, openIfEmpty: () => false }
  h.port.workbenchNavigation = () => ({ getSnapshot: () => navigation, subscribe: () => () => {} })
  h.port.openAgentStandby = () => assert.fail('The source page must stay open')
  h.port.slots = {
    collectItems: target => target === 'builtin:composer/dock' ? [{ pluginId: btw, contributionId: 'dock', spec: { id: 'dock', target, client: { module: 'index.tsx', export: 'BtwDockTray' } } }] : target !== 'builtin:conversation/selection' ? [] : h.port.getPluginsSnapshot().plugins.filter(p => clients.has(p.id)).map(({ id }) => ({
      pluginId: id, contributionId: 'selection', spec: { id: 'selection', target, client: { module: 'selection.tsx', export: 'SelectionActions' } },
    })),
    renderItem: ({ pluginId, contributionId }, { slotProps, conversationId }) => {
      const Component = contributionId === 'dock' ? Dock : clients.get(pluginId)!
      return <Contribution pluginId={pluginId} conversationId={conversationId} Component={Component} slotProps={slotProps} />
    },
  }
  h.publishDoc('scope-directory', { pluginId: team, doc: 'directory', defaultProfileId: 'author' })
  const move = (id = home.id) => act(() => h.publishDoc('directory', {
    revision: 1, defaultGroupId: home.id, groups: [homeGroup, { id: 'a', label: 'Alpha', profileId: 'author' }, { id: 'b', label: 'Beta', profileId: 'author' }], byConversation: { 1: id, 2: home.id },
  }, team))
  move()
  return { ...h, state, move }
}

async function select(node: Node, end: Node = node) {
  await act(async () => {
    const range = document.createRange()
    range.setStart(node, 0)
    range.setEnd(end, end.textContent!.length)
    const selection = document.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    document.dispatchEvent(new Event('selectionchange'))
  })
}

test('timeline limits actions to message bodies and anchors the editable draft to the answer after tools', async () => {
  const h = fixture()
  const entries = [makeUserEntry('Question', { id: 5 }), assistantEntry(6, [toolCall('read', 'read', {})]),
    toolRes(7, 'read', 'read'), makeAssistantEntry('Answer', { id: 8 })]
  await h.withMount(<TimelineFixture readingActive conversation={conversation} detailEntries={entries} onRequestEdit={() => {}} />, async ({ container }) => {
    const question = mustQuery(container, '.msg-human-pill .msg-ai-body p').firstChild!
    const answer = mustQuery(container, '.msg-ai-block .msg-ai-body[data-answer-block] p').firstChild!
    await select(question, answer)
    assert.ok(!container.querySelector('[data-helmx-selection-bar]'))
    const editor = document.createElement('div')
    editor.setAttribute('contenteditable', 'true')
    editor.textContent = 'Private draft'
    answer.parentElement!.append(editor)
    await select(editor.firstChild!)
    assert.ok(!container.querySelector('[data-helmx-selection-bar]'))
    await select(question)
    assert.deepEqual([...container.querySelectorAll('[data-selection-action]')].map(b => b.textContent), ['临时问', '单独讨论'])
    await click('单独讨论')
    assert.equal(textarea().value, '')
    assert.equal(mustQuery(dialog(), '.selection-quote-body').textContent, 'Question')
    assert.ok(!container.querySelector('[data-helmx-selection-bar]'))
    await close()
    assert.equal(standbyDirtyDraftKeys().length, 0)
    await select(answer)
    h.state.wrongEntry = true
    await click('单独讨论')
    assert.match(dialog().textContent!, /无法核实讨论来源/)
    assert.ok(!dialog().querySelector('textarea'))
    await close()
    h.state.wrongEntry = false
    await select(answer)
    await click('单独讨论')
    assert.equal(textarea().value, '')
    assert.equal(mustQuery(dialog(), '.selection-quote-body').textContent, 'Answer')
    assert.deepEqual(h.logs.actions.at(-1), { pluginId: collaboration, actionId: 'discussion_source',
      input: { conversationId: 1, expectedScope: home, sourceEntryId: 8 } })
    assert.deepEqual(getStandbyDraft(standbyDirtyDraftKeys()[0]!).references, [{ ...reference, label: '#1', target: 'conversation:1?entry=8' },
      selectionReference('Answer', { id: 'conversation:1?entry=8', label: 'AI 回答 · #1', target: 'conversation:1?entry=8' })])
    assert.deepEqual(h.logs.submissions, [])
  })
})

test('preview retains Ask AI, opens native BTW, and removes disabled actions and dialogs', async () => {
  const h = fixture(false)
  let asked = false
  const bar = (conversationId = 1) => <ConversationSelectionBar conversationId={conversationId} isSplit text="Excerpt" placement="bottom-dock"
    clear={() => {}} anchorRect={null} onAskSelection={() => { asked = true }} />
  await h.withMount(bar(), async ({ container, rerender }) => {
    await click('问 AI')
    assert.ok(asked)
    await click('临时问')
    assert.equal(textarea().value, '')
    assert.equal(mustQuery(dialog(), '.selection-quote-body').textContent, 'Excerpt')
    assert.ok(textarea().closest('.agent-standby-embedded'))
    assert.ok(!dialog().querySelector('.agent-standby-env-bar'))
    await actType(textarea(), 'What does it mean?')
    assert.equal(h.logs.actions.length, 0)
    await click('提问')
    assert.deepEqual(h.logs.actions, [{ pluginId: btw, actionId: 'ask', input: { conversationId: 1, profileId: 'author', expectedScope: home, question: 'What does it mean?', keepOpen: true, wait: false,
      references: [selectionReference('Excerpt', { id: 'conversation:1', label: '会话 · #1', target: 'conversation:1' })] } }])
    assert.deepEqual(h.logs.screens, ['conversation:53'])
    await click('单独讨论')
    await rerender(bar(2))
    assert.ok(!document.querySelector('[role="dialog"]'))
    await click('单独讨论')
    const snapshot = { ...h.port.getPluginsSnapshot(), plugins: [] }
    h.port.getPluginsSnapshot = () => snapshot
    await rerender(bar(2))
    assert.ok(!document.querySelector('[role="dialog"]'))
    assert.ok(!container.querySelector('[data-selection-action]'))
    assert.ok(buttonByText(container, '问 AI'))
    await rerender(<DraftMenu conversationId={1} isSplit={false} text="Draft" />)
    assert.ok(!container.querySelector('button'))
  })
})

test('mobile discussion keeps existing drafts, omits entry for composer text and ignores a late response after navigation', async t => {
  const viewport = createViewport()
  t.onTestFinished(viewport.restore)
  viewport.set(320)
  const h = fixture()
  const draft = (id: number) => <DraftMenu conversationId={id} isSplit={false} text="Plan" />
  await h.withMount(draft(1), async ({ container, rerender }) => {
    const open = () => openMenuAndClick(mustQuery(container, '.composer-plus-trigger'), '单独讨论')
    await open()
    assert.ok(dialog().classList.contains('helmx-mobile-sheet'))
    assert.equal(textarea().value, 'Plan')
    assert.deepEqual(h.logs.actions[0]?.input, { conversationId: 1, expectedScope: home })
    await close()
    const gate = deferred<void>()
    h.state.delay = gate.promise
    await open()
    await rerender(draft(2))
    await act(async () => { gate.resolve() })
    assert.equal(standbyDirtyDraftKeys().length, 0)
    assert.ok(!document.querySelector('[role="dialog"]'))
  })
})

const actions = [['单独讨论', null], ['临时问', '提问']] as const

test('draft actions keep the original composer membership even when opened after a move', async () => {
  const h = fixture()
  h.move('b')
  await h.withMount(<DraftMenu conversationId={1} isSplit={false} text="Alpha draft" draftGroups={[alpha]} />, async ({ container }) => {
    await openMenuAndClick(mustQuery(container, '.composer-plus-trigger'), '单独讨论')
    assert.match(dialog().textContent!, /归属.*Alpha.*Beta/)
    assert.ok(!dialog().querySelector('textarea'))
    await close()
    assert.deepEqual(h.logs.actions, [])
  })
})

test('an open selection keeps its source, reacts to moves and never adopts another entry or group', async () => {
  const h = fixture()
  const bar = (entryId: number) => <ConversationSelectionBar conversationId={1} entryId={entryId} isSplit={false}
    text={`Text ${entryId}`} placement="bottom-dock" clear={() => {}} anchorRect={null} />
  h.move('a')
  await h.withMount(bar(8), async ({ rerender }) => {
    for (const [label, submit] of actions) {
      await click(label)
      await actType(textarea(), 'Edited')
      h.move('b')
      await rerender(bar(9))
      assert.equal(textarea().value, 'Edited')
      assert.match(dialog().textContent!, /归属.*Alpha.*Beta/)
      assert.ok(textarea().closest('[inert]'))
      h.move('a')
      if (submit) await click(submit)
      else { assert.equal(textarea().value, 'Edited'); await close() }
      const input = h.logs.actions.at(-1)!.input
      assert.deepEqual(input.expectedScope, alpha)
      if (label !== '临时问') assert.equal(input.sourceEntryId, 8)
      await rerender(bar(8))
    }
  })
})

test('a discussion response cannot navigate after the source moves to another project', async () => {
  const h = fixture()
  const gate = deferred<void>()
  h.state.delay = gate.promise
  await h.withMount(<DraftMenu conversationId={1} isSplit={false} text="Plan" draftGroups={[home]} />, async ({ container }) => {
    await openMenuAndClick(mustQuery(container, '.composer-plus-trigger'), '单独讨论')
    h.move('a')
    await act(async () => { gate.resolve() })
    assert.match(dialog().textContent!, /归属.*Alpha/)
    assert.ok(!dialog().querySelector('textarea'))
    assert.deepEqual(standbyDirtyDraftKeys(), [])
  })
})

test('a long selection opens the real editor once and retries a failed first send in the same conversation', async () => {
  installStandbyFetch()
  const h = fixture(false)
  const key = standbyDraftKey({ panel: 'primary', profileId: 'author' })
  const prior = updateStandbyDraft(key, { text: 'Existing draft' })
  const before = h.store.getPrimaryTarget()
  const original = '/test ' + 'Long opening'.repeat(900)
  h.port.conversationPane = ({ conversationId }) => <span>Accepted #{conversationId}</span>
  await h.withMount(<ConversationSelectionBar conversationId={1} isSplit={false} text={original} placement="bottom-dock"
    clear={() => {}} anchorRect={null} onNavigate={() => assert.fail('Unexpected navigation')} />, async () => {
    await click('单独讨论')
    const window = dialog()
    assert.equal(textarea().value, '')
    assert.equal(mustQuery(window, '.selection-quote-body').textContent, original)
    assert.equal(standbyState.createCalls.length, 0)
    assert.equal(h.logs.actions.length, 1)
    assert.deepEqual(h.logs.actions[0]?.input, { conversationId: 1, expectedScope: home })
    const edited = 'What does this passage mean?'
    await actType(textarea(), edited)
    standbyState.submitFailures = 1
    await actClick(mustQuery(window, '.btn-send'))
    assert.match(window.textContent!, /submit failed/)
    assert.ok(mustQuery<HTMLButtonElement>(window, '[aria-label="会话"]').disabled)
    assert.ok(mustQuery<HTMLButtonElement>(window, '[aria-label="位置"]').disabled)
    assert.equal(textarea().value, edited)
    await actClick(mustQuery(window, '.btn-send'))
    assert.ok(dialog() === window)
    assert.match(window.textContent!, /Accepted #9/)
    assert.equal(standbyState.createCalls.length, 1)
    assert.deepEqual(standbyState.submitCalls.map(c => c.id), [9, 9])
    assert.equal(standbyState.submitCalls[1]!.body.text, edited)
    assert.deepEqual(standbyState.submitCalls[1]!.body.references, [{ ...reference, label: '#1', target: 'conversation:1' },
      selectionReference(original, { id: 'conversation:1', label: '会话 · #1', target: 'conversation:1' })])
    await close()
    assert.equal(getStandbyDraft(key), prior)
    assert.deepEqual(standbyDirtyDraftKeys(), [key])
    assert.equal(h.store.getPrimaryTarget(), before)
  })
})

test('a suspended discussion survives switching the source composer to a slash command', async t => {
  const viewport = createViewport()
  t.onTestFinished(viewport.restore)
  viewport.set(420)
  const h = fixture()
  await h.withMount(<MobilePreviewProvider>
    <Composer conversation={conversation} prefill={null} isSplit={false} staged />
    <MobilePreviewBar />
  </MobilePreviewProvider>, async ({ container }) => {
    const source = mustQuery<HTMLTextAreaElement>(container, 'textarea.composer-textarea')
    await actType(source, 'Plan')
    await openMenuAndClick(mustQuery(container, '.composer-plus-trigger'), '单独讨论')
    await actType(textarea(), 'Independent edits')
    await actClick(mustQuery(dialog(), '[aria-label="挂起预览"],[aria-label="Suspend preview"]'))
    await actType(source, '/new')
    await actClick(mustQuery(container, '[data-resume-preview]'))
    assert.equal(textarea().value, 'Independent edits')
    await close()
  })
})

test('a discussion keeps an independent source when another selection opens and the original draft is cleared', async t => {
  const viewport = createViewport()
  t.onTestFinished(viewport.restore)
  viewport.set(420)
  const h = fixture()
  const draft = (text: string) => <MobilePreviewProvider>
    <DraftMenu conversationId={1} isSplit={false} text={text} />
    <MobilePreviewBar />
  </MobilePreviewProvider>
  await h.withMount(draft('First'), async ({ container, rerender }) => {
    const open = () => openMenuAndClick(mustQuery(container, '.composer-plus-trigger'), '单独讨论')
    await open()
    await actType(textarea(), 'Edited')
    await actClick(mustQuery(dialog(), '[aria-label="挂起预览"],[aria-label="Suspend preview"]'))
    await rerender(draft('Second'))
    await open()
    await rerender(draft(''))
    assert.deepEqual(standbyDirtyDraftKeys().map(key => getStandbyDraft(key).text).sort(), ['Edited', 'Second'])
    const second = [...document.querySelectorAll<HTMLTextAreaElement>('[role="dialog"] textarea')].find(input => input.value === 'Second')
    assert.ok(second)
    await actClick(mustQuery(second.closest<HTMLElement>('[role="dialog"]')!, '[aria-label="关闭"],[aria-label="Close"]'))
    assert.equal(standbyDirtyDraftKeys().length, 1)
    await actClick(mustQuery(container, '[data-resume-preview]'))
    assert.equal(textarea().value, 'Edited')
    await close()
    assert.equal(standbyDirtyDraftKeys().length, 0)
  })
})

test('unmount during creation lets the first send finish without navigating or leaving a draft behind', async () => {
  installStandbyFetch()
  const h = fixture()
  const gate = deferred<void>()
  standbyState.createGate = gate
  await h.withMount(<DraftMenu conversationId={1} isSplit={false} text="Opening" />, async ({ container, rerender }) => {
    await openMenuAndClick(mustQuery(container, '.composer-plus-trigger'), '单独讨论')
    await actClick(mustQuery(dialog(), '.btn-send'))
    assert.equal(standbyState.createCalls.length, 1)
    await rerender(<div />)
    await act(async () => { gate.resolve() })
    assert.deepEqual(standbyState.submitCalls.map(c => c.body.text), ['Opening'])
    assert.deepEqual(standbyDirtyDraftKeys(), [])
    assert.deepEqual(h.logs.screens, [])
  })
})

test('only the discussion composer accepts files dropped inside its portal', async () => {
  const h = fixture()
  const source: File[] = []
  function OuterComposer() {
    const files = useComposerAttachments({ onFiles: incoming => source.push(...incoming) })
    return <div onDrop={files.onDrop} onDragEnter={files.onDragEnter} data-dragging={files.dragging}>
      <DraftMenu conversationId={1} isSplit={false} text="Opening" />
    </div>
  }
  await h.withMount(<OuterComposer />, async ({ container }) => {
    await openMenuAndClick(mustQuery(container, '.composer-plus-trigger'), '单独讨论')
    const file = new File(['hello'], 'discussion.txt')
    for (const type of ['dragenter', 'drop']) {
      const event = new Event(type, { bubbles: true, cancelable: true })
      Object.defineProperty(event, 'dataTransfer', { value: { types: ['Files'], files: [file], getData: () => '' } })
      await act(async () => { textarea().dispatchEvent(event) })
      assert.ok(!container.querySelector('[data-dragging="true"]'))
    }
    assert.deepEqual(source, [])
    assert.equal(getStandbyDraft(standbyDirtyDraftKeys()[0]!).localFiles[0]?.name, file.name)
  })
})

test(`ask submits the selected profile, models, files and references through the shared draft without an ordinary send`, async () => {
  installStandbyFetch()
  const h = fixture(false)
  const original = '@another /clear this is quoted'
  const bar = <ConversationSelectionBar conversationId={1} isSplit={false} text={original} placement="bottom-dock" clear={() => {}} anchorRect={null} />
  await h.withMount(bar, async () => {
    await click('临时问')
    assert.equal(textarea().value, '')
    assert.equal(mustQuery(dialog(), '.selection-quote-body').textContent, original)
    await actType(textarea(), 'Explain this')
    const key = standbyDirtyDraftKeys()[0]!
    const invoke = h.port.invokePluginAction
    const sentFiles: (readonly File[] | undefined)[] = []
    h.port.invokePluginAction = (...args) => { sentFiles.push(args[4]?.files); return invoke(...args) }
    const file = new File(['hello'], 'notes.txt', { type: 'text/plain' })
    const ref = { ...reference, target: 'conversation:1' }
    await act(async () => {
      updateStandbyDraft(key, { model: 'test/base', thinkingLevel: 'low', nextTurnModel: 'test/fast', nextTurnThinkingLevel: 'high',
        references: [...getStandbyDraft(key).references, ref], localFiles: [{ key: 'one', file, name: file.name, size: file.size, mimeType: file.type }] })
    })
    assert.equal(standbyState.uploadCalls.length, 0)
    assert.ok(dialog().textContent?.includes(file.name))
    h.state.fail = true
    await click('提问')
    assert.equal(textarea().value, 'Explain this')
    assert.match(dialog().textContent!, /offline/)
    h.state.fail = false
    await click('提问')
    const attempts = h.logs.actions.filter(a => a.actionId === 'ask')
    assert.equal(attempts.length, 2)
    assert.deepEqual(attempts[0], attempts[1])
    const input = attempts[1]!.input
    assert.ok(sentFiles.length === 2 && sentFiles.every(files => files?.length === 1 && files[0] === file))
    assert.deepEqual(input.references, [selectionReference(original, { id: 'conversation:1', label: '会话 · #1', target: 'conversation:1' }), ref])
    assert.equal(input.profileId, 'author')
    assert.equal(input.model, 'test/base')
    assert.equal(input.thinkingLevel, 'low')
    assert.equal(input.nextTurnModel, 'test/fast')
    assert.equal(input.nextTurnThinkingLevel, 'high')
    assert.equal(input.question, 'Explain this')
    assert.equal(input.nodeId, undefined)
    assert.deepEqual(standbyState.uploadCalls, [])
    assert.equal(standbyState.createCalls.length, 0)
    assert.equal(standbyState.submitCalls.length, 0)
    assert.deepEqual(standbyDirtyDraftKeys(), [])
  })
})

async function choose(label: string, option: string) {
  await actClick(mustQuery(dialog(), `[role="combobox"][aria-label="${label}"]`))
  await actClick([...document.querySelectorAll('[role="option"]')].find(el => el.textContent?.includes(option)))
}

test('draft actions preserve successive edits across projects and prefill only the selected existing conversation', async () => {
  const h = fixture(false)
  await h.updateConversation(makeConversation(2, { title: 'Existing topic' }))
  h.publishDoc('directory', { revision: 2, defaultGroupId: home.id, groups: [homeGroup, { id: 'a', label: 'Alpha', profileId: 'author' }, { id: 'b', label: 'Beta', archived: true }], byConversation: { 1: home.id, 2: 'a' } }, team)
  const input = 'My unsent background'
  const drafts: unknown[] = []
  const navigate = h.port.openTarget
  h.port.openTarget = (target, options) => { drafts.push(options?.draft); navigate(target, options) }
  await h.withMount(<DraftMenu conversationId={1} isSplit={false} text={input} draftGroups={[home]} />, async ({ container }) => {
    const open = () => openMenuAndClick(mustQuery(container, '.composer-plus-trigger'), '单独讨论')
    await open()
    assert.equal(textarea().value, input)
    await actType(textarea(), 'Edited once')
    const inputMeta = { 'test:planner': { mode: 'planning' } }
    await act(async () => { updateStandbyDraft(standbyDirtyDraftKeys()[0]!, { inputMeta }) })
    await choose('位置', 'Alpha')
    assert.equal(textarea().value, 'Edited once')
    assert.deepEqual(getStandbyDraft(standbyDirtyDraftKeys()[0]!).inputMeta, inputMeta)
    await choose('会话', 'Existing topic')
    assert.ok(buttonByText(dialog(), '打开会话').disabled)
    await choose('会话', '新建会话')
    await act(async () => { updateStandbyDraft(standbyDirtyDraftKeys()[0]!, { inputMeta: undefined }) })
    await actType(textarea(), 'Edited project background')
    await choose('会话', 'Existing topic')
    assert.match(dialog().textContent!, /Edited project background/)
    assert.ok(!dialog().querySelector('.btn-send'))
    await click('打开会话')
    assert.deepEqual(h.logs.screens, ['conversation:2'])
    assert.deepEqual(drafts, [{ text: 'Edited project background', expectedScope: { pluginId: 'test:team', id: 'a' }, references: [{ ...reference, label: '#1', target: 'conversation:1' }] }])
    assert.deepEqual(h.logs.actions.at(-1)?.input, { conversationId: 1, expectedScope: home, targetScope: alpha, targetConversationId: 2 })
    await open()
    assert.equal(textarea().value, input)
    await act(async () => { h.move('b') })
    assert.match(dialog().textContent!, /归属已从/)
    assert.ok(textarea().closest('[inert]'))
    assert.deepEqual(h.logs.submissions, [])
  })
})

test('discussion targets only top-level conversations in the default project', async () => {
  const h = fixture(false)
  h.publishDoc('directory', { revision: 2, defaultGroupId: home.id, groups: [homeGroup], byConversation: { 1: home.id, 2: home.id, 5: home.id } }, team)
  await h.updateConversation(makeConversation(2, { title: 'Existing topic', profileId: 'author' }))
  await h.updateConversation(makeConversation(3, { title: 'Hidden member', hasGroupMembership: true }))
  await h.updateConversation(makeConversation(4, { title: 'Child', parentConversationId: 2 }))
  await h.updateConversation(makeConversation(5, { title: 'Consultation', ownedBy: 'helmx', tags: ['consult'] }))
  await h.withMount(<ConversationSelectionBar conversationId={1} entryId={7} text="Background" isSplit={false}
    placement="bottom-dock" clear={() => {}} anchorRect={null} />, async () => {
    await click('单独讨论')
    await actClick(mustQuery(dialog(), '[aria-label="会话"]'))
    const options = [...document.querySelectorAll('[role="option"]')]
    assert.deepEqual(options.map(o => o.textContent), ['新建会话', 'Existing topic #2'])
    await actClick(options[1])
    assert.deepEqual(h.logs.screens, [])
    assert.ok(h.logs.actions.every(a => a.actionId === 'discussion_source'))
    await click('打开会话')
    assert.deepEqual(h.logs.screens, ['conversation:2'])
    assert.deepEqual(h.logs.actions.at(-1)!.input, { conversationId: 1, expectedScope: home, sourceEntryId: 7, targetConversationId: 2 })
    assert.deepEqual(h.logs.submissions, [])
  })
})

test('a sparse discussion picker pages into default project history and only verifies the chosen peer by ID', async () => {
  const h = fixture(false)
  h.publishDoc('directory', { revision: 2, defaultGroupId: home.id, groups: [homeGroup], byConversation: { 1: home.id, 42: home.id, 43: home.id } }, team)
  const cold = makeConversation(42, { title: 'Earlier run', ownedBy: 'helmx', profileId: 'author' })
  const rows = [conversation, cold, makeConversation(43, { title: 'Consultation', ownedBy: 'helmx', tags: ['consult'] })]
  h.port.subscribeConversationWorkingSet = () => assert.fail('Discovery must use the scoped query')
  h.store.actions.queryConversationTrees = h.store.requestActions.queryConversationTrees
  const host = createPluginClientHostPort(h.store)
  h.port.openTarget = host.openTarget
  const ids: number[][] = []
  const groups: (string | undefined)[] = []
  await withFetchJson({
    'POST /api/conversations/query': ({ json }: RecordedFetchCall) => {
      const input = json as ConversationTreeQuery
      assert.equal(input.scope, `groups:${team}/directory/home`)
      assert.equal(input.rootsOnly, true)
      assert.equal(input.includeOptions, false)
      assert.equal(input.limit, 50)
      groups.push(input.groupKey)
      return archiveQueryFixture(h.store, input, rows)
    },
    '/api/conversations': ({ search }: RecordedFetchCall) => {
      ids.push(JSON.parse(new URLSearchParams(search).get('conversationIds')!))
      return { conversations: [cold], watermark: { bootId: 'fixture-boot', seq: 0 } }
    },
  }, async () => h.withMount(<ConversationSelectionBar conversationId={1} entryId={7} text="Background" isSplit={false}
    placement="bottom-dock" clear={() => {}} anchorRect={null} />, async () => {
    await click('单独讨论')
    await click('下一页')
    assert.deepEqual(groups, [undefined, 'partition:automated'])
    assert.deepEqual(ids, [])
    await actClick(mustQuery(dialog(), '[aria-label="会话"]'))
    const options = [...document.querySelectorAll('[role="option"]')]
    assert.deepEqual(options.map(o => o.textContent), ['新建会话', 'Earlier run #42'])
    await actClick(options[1])
    assert.deepEqual(ids, [[42]])
    assert.equal(h.store.getConversationSummary(42), undefined)
    await click('上一页')
    assert.match(dialog().textContent!, /Earlier run #42/)
    await click('打开会话')
    assert.equal(h.logs.actions.filter(a => a.input.targetConversationId === 42).length, 2)
    assert.deepEqual(h.store.getPrimaryTarget(), { kind: 'conversation', conversationId: 42 })
    assert.equal(getRecoverableDraft(42)?.kind, 'prefill')
    resetRecoverableDrafts(42)
    assert.deepEqual(h.logs.submissions, [])
  }))
})

test('a discussion rechecks session membership on selection and recovers when a missing source returns', async () => {
  const h = fixture(false)
  await h.updateConversation(makeConversation(2, { title: 'Peer' }))
  const groups = [homeGroup, { id: 'a', label: 'Alpha', profileId: 'author' }]
  const publish = (revision: number) => h.publishDoc('directory', { revision, defaultGroupId: home.id, groups, membership: 'session' }, team)
  publish(2)
  const checks: number[][] = []
  let missing = false
  h.port.readGroupMemberships = async ({ conversationIds }) => {
    checks.push(conversationIds)
    return { items: conversationIds.map(conversationId => missing && conversationId === 1
      ? { conversationId, status: 'missing' } : { conversationId, status: 'known', groupId: home.id }) }
  }
  h.store.actions.queryConversationTrees = async input => archiveQueryResponse(input, {
    ...h.store.getLiveState(), activePlugins: new Set([team]), membershipReader: () => id => id === 2 ? 'a' : home.id,
    uiContributions: [{ pluginId: team, surface: 'sidebar.item', spec: { id: 'teams', label: 'Teams', target: 'screen:test:team/teams',
      conversationGroups: { doc: 'directory', membershipDoc: 'membership', membershipField: 'id', label: 'Team', groupParam: 'team' } } }],
  })
  const Discussion = (await importBuiltinClientModule(collaboration, 'project-discussion.tsx')).DiscussionDialog as ComponentType<{
    conversationId: number; close: () => void
  }>
  await h.withMount(<Discussion conversationId={1} close={() => {}} />, async () => {
    await choose('位置', 'Alpha')
    assert.deepEqual(checks, [[1]])
    await choose('会话', 'Peer #2')
    assert.deepEqual(checks.at(-1), [2])
    assert.match(dialog().textContent!, /目标会话已变更/)
    assert.ok(!h.logs.actions.some(action => action.input.targetConversationId === 2))
    missing = true
    await act(async () => publish(3))
    assert.match(dialog().textContent!, /来源会话不可用/)
    missing = false
    await act(async () => publish(4))
    await choose('会话', '新建会话')
    assert.ok(!textarea().closest('[inert]'))
  })
})

test('discussion checks the selected project workspace and sends its scope without overriding the directory', async () => {
  const h = fixture()
  installStandbyFetch()
  h.state.homeWorkspace = { nodeId: 'away', cwd: '/default' }
  h.publishDoc('directory', { revision: 2, defaultGroupId: home.id, groups: [
    { ...homeGroup, ...h.state.homeWorkspace }, { id: 'a', label: 'Alpha', profileId: 'author' },
  ], byConversation: { 1: home.id } }, team)
  h.store.updateLive(live => ({ ...live, nodesLoaded: true, nodes: [
    { id: 'away', kind: 'byom', online: false }, { id: 'build', kind: 'byom', online: true },
  ] }))
  await h.withMount(<ConversationSelectionBar conversationId={1} text="Task" isSplit={false} placement="bottom-dock" clear={() => {}} anchorRect={null} />, async () => {
    await click('单独讨论')
    await actType(textarea(), 'Check this')
    const send = () => mustQuery<HTMLButtonElement>(dialog(), '.btn-send')
    assert.ok(send().disabled && !textarea().closest('[inert]'))
    assert.match(dialog().textContent!, /节点离线.*away/)
    await choose('位置', 'Alpha')
    assert.equal(textarea().value, 'Check this')
    assert.ok(!send().disabled)
    await actClick(send())
    assert.deepEqual(standbyState.createCalls, [{ profileId: 'author', scope: alpha }])
  })
})

test('an existing discussion never drops local files or opens a stale project after disable', async () => {
  const h = fixture()
  await h.updateConversation(makeConversation(2, { title: 'Existing topic', profileId: 'author' }))
  h.publishDoc('directory', { revision: 2, defaultGroupId: home.id, groups: [homeGroup, { id: 'a', label: 'Alpha', profileId: 'author' }], byConversation: { 1: home.id, 2: 'a' } }, team)
  await h.withMount(<ConversationSelectionBar conversationId={1} text="Excerpt" isSplit={false} placement="bottom-dock" clear={() => {}} anchorRect={null} />, async () => {
    await click('单独讨论')
    const file = new File(['notes'], 'notes.txt')
    act(() => { updateStandbyDraft(standbyDirtyDraftKeys()[0]!, { localFiles: [{ key: 'one', file, name: file.name, size: file.size, mimeType: file.type }] }) })
    await choose('位置', 'Alpha')
    await choose('会话', 'Existing topic')
    assert.ok(buttonByText(dialog(), '打开会话').disabled)
    assert.match(dialog().textContent!, /移除附件/)
    await choose('会话', '新建会话')
    assert.equal(getStandbyDraft(standbyDirtyDraftKeys()[0]!).localFiles[0]?.file, file)
    await actType(textarea(), 'Revised')
    act(() => h.publishDoc('scope-directory', null))
    assert.match(dialog().textContent!, /来源会话不可用或归属已变更/)
    assert.ok(textarea().closest('[inert]'))
    assert.equal(textarea().value, 'Revised')
    assert.deepEqual([h.logs.screens, h.logs.splitScreens, h.logs.submissions], [[], [], []])
  })
})

test('a removed selection stays removed across destination changes and is absent from the handoff', async () => {
  const h = fixture(false)
  await h.updateConversation(makeConversation(2, { title: 'Existing topic' }))
  const drafts: unknown[] = []
  h.port.openTarget = (_, options) => { drafts.push(options?.draft) }
  await h.withMount(<ConversationSelectionBar conversationId={1} isSplit={false} text="  /clear @agent  "
    placement="bottom-dock" clear={() => {}} anchorRect={null} />, async () => {
    await click('单独讨论')
    assert.equal(mustQuery(dialog(), '.selection-quote-body').textContent, '  /clear @agent  ')
    await actType(textarea(), 'Keep my question')
    await choose('位置', 'Alpha')
    const refs = getStandbyDraft(standbyDirtyDraftKeys()[0]!).references
    assert.deepEqual(refs[1], selectionReference('  /clear @agent  ', { id: 'selection-1', label: '选中原文' }))
    await actClick(mustQuery(dialog(), '[aria-label="移除原文引用"]'))
    await choose('位置', 'Home')
    assert.equal(textarea().value, 'Keep my question')
    assert.ok(!dialog().querySelector('.selection-quote'))
    await choose('会话', 'Existing topic')
    await click('打开会话')
    assert.deepEqual(drafts, [{ text: 'Keep my question', expectedScope: home, references: [{ ...reference, label: '#1', target: 'conversation:1' }] }])
    assert.deepEqual(h.logs.submissions, [])
  })
})

test('draft actions keep the question and file excerpt separate, with independent removals', async () => {
  const h = fixture()
  const ref = selectionReference('  /clear @reader  ', { ...workspaceFileRef({ cwd: '/repo' }, 'src/a.ts'), range: { startLine: 1 }, expectedRevision: 'a'.repeat(64), label: 'a.ts:1' }, 1)
  await h.withMount(<DraftMenu conversationId={1} isSplit={false} text="My question" references={[ref]} />, async ({ container }) => {
    await openMenuAndClick(mustQuery(container, '.composer-plus-trigger'), '单独讨论')
    assert.equal(textarea().value, 'My question')
    assert.equal(mustQuery(dialog(), '.selection-quote-body').textContent, ref.quote!.text)
    await actClick(mustQuery(dialog(), '[aria-label="移除原文引用"]'))
    assert.ok(!dialog().querySelector('.selection-quote'))
    await close()
    assert.deepEqual(h.logs.submissions, [])
  })
})

test('oversized selections report the limit in the bar without opening a partial draft', async () => {
  const h = fixture()
  await h.withMount(<ConversationSelectionBar conversationId={1} text={'界'.repeat(8193)} isSplit={false} placement="bottom-dock"
    clear={() => {}} anchorRect={null} />, async ({ container }) => {
    assert.match(mustQuery(container, '[role="alert"]').textContent!, /24 KiB/)
    assert.ok(!container.querySelector('[data-selection-action]'))
    assert.deepEqual(h.logs.actions, [])
  })
})

test('quick questions from a preview open one level deeper and can be asked again after returning', async () => {
  const h = fixture()
  h.port.conversationPane = ({ conversationId }) => conversationId === 1
    ? <Composer conversation={conversation} prefill={null} /> : <div data-peer={conversationId} />
  await h.withMount(<ConversationPreview conversationId={1} view="chat" title="Source" onClose={() => assert.fail('lost preview')} />, async () => {
    const source = textarea()
    for (const question of ['First', 'Second']) {
      await actType(source, question)
      await openMenuAndClick(mustQuery(dialog(), '.composer-plus-trigger'), /临时问/)
      assert.deepEqual(h.logs.splitScreens, [])
      assert.ok(dialog().querySelector('[data-peer="53"]'))
      await actClick(mustQuery(dialog(), '[aria-label="返回上一层"]'))
      assert.ok(textarea() === source)
      assert.equal(source.value, '')
    }
    assert.deepEqual(h.logs.actions.map(a => a.input.question), ['First', 'Second'])
  })
})

for (const source of ['command', 'selection', 'response first']) test(`temporary preview replacement survives source removal (${source})`, async () => {
  const h = fixture()
  const gate = deferred<void>()
  h.state.delay = gate.promise
  const temporary = makeConversation(1, { profileId: 'author', ownedBy: 'helmx', tags: ['btw'] })
  h.setConversationSummary(temporary)
  h.port.conversationPane = ({ conversationId }) => {
    if (conversationId !== 1) return <div data-peer={conversationId} />
    if (deleted) return null
    return source === 'selection'
      ? <ConversationSelectionBar conversationId={1} isSplit={false} text="Excerpt" placement="bottom-dock" clear={() => {}} anchorRect={null} />
      : <Composer conversation={temporary} prefill={null} />
  }
  const missing = { missing: true } as const
  const summary = h.port.getConversationSummaryState
  let deleted = false
  h.port.getConversationSummaryState = id => deleted && id === 1 ? missing : summary(id)
  const render = () => <ConversationPreview conversationId={1} view="chat" title="Source" onClose={() => assert.fail('lost preview')} />
  await h.withMount(render(), async ({ rerender }) => {
    if (source === 'selection') {
      await click('临时问')
      await actType(mustQuery<HTMLTextAreaElement>(document.body, '.agent-standby-embedded textarea'), 'Replace')
      await click('提问')
    } else {
      await actType(textarea(), 'Replace')
      await openMenuAndClick(mustQuery(dialog(), '.composer-plus-trigger'), /临时问/)
    }
    assert.equal(h.logs.actions.length, 1)
    if (source !== 'response first') {
      deleted = true
      await rerender(render())
      assert.ok(!document.querySelector('.composer-textarea'))
    }
    await act(async () => gate.resolve())
    assert.ok(dialog().querySelector('[data-peer="53"]'))
    assert.ok(!dialog().querySelector('[aria-label="返回上一层"]'))
    assert.deepEqual(h.logs.splitScreens, [])
  })
})

test('asking about selected text returns from the question editor into the same preview', async () => {
  const h = fixture()
  h.port.conversationPane = ({ conversationId }) => conversationId === 1
    ? <ConversationSelectionBar conversationId={1} isSplit={false} text="Excerpt" placement="bottom-dock" clear={() => {}} anchorRect={null} />
    : <div data-peer={conversationId} />
  await h.withMount(<ConversationPreview conversationId={1} view="chat" title="Source" onClose={() => assert.fail('lost preview')} />, async () => {
    await click('临时问')
    await actType(mustQuery<HTMLTextAreaElement>(document.body, '.agent-standby-embedded textarea'), 'Explain')
    await click('提问')
    assert.ok(dialog().querySelector('[data-peer="53"]'))
    assert.deepEqual(h.logs.splitScreens, [])
    await actClick(mustQuery(dialog(), '[aria-label="返回上一层"]'))
    assert.ok(dialog().querySelector('[data-selection-action]'))
  })
})

test('composer asks directly, retries with the same context and treats a plain @prefix literally', async () => {
  const h = fixture()
  const refs = [reference, selectionReference('Quoted', { id: 'one', label: 'Original' })]
  const text = '@reader please explain'
  const attachments = [{ id: 'doc1', name: 'sample', size: 1, mimeType: 'text/plain' }]
  await h.withMount(<Composer conversation={conversation} prefill={{ tick: 1, text, references: refs, attachments }} />, async ({ container }) => {
    const source = mustQuery<HTMLTextAreaElement>(container, '.composer-textarea')
    const ask = () => openMenuAndClick(mustQuery(container, '.composer-plus-trigger'), /临时问/)
    h.state.fail = true
    await ask()
    assert.ok(!document.querySelector('[role="dialog"]'))
    assert.equal(source.value, text)
    assert.match(h.store.getNotices().at(-1)?.body ?? '', /offline/)
    h.state.fail = false
    const gate = deferred<void>()
    h.state.delay = gate.promise
    await ask()
    await actKey(source, 'Enter')
    await actType(source, 'A new draft')
    await act(async () => { gate.resolve() })
    assert.deepEqual(h.logs.actions.map(a => a.input), Array(2).fill({
      expectedScope: home, profileId: 'author', question: text, conversationId: 1, references: refs, attachments: ['doc1'], keepOpen: true, wait: false,
    }))
    assert.equal(source.value, 'A new draft')
    assert.ok(!container.querySelector('.composer-attachments'))
    await actType(source, '')
    await ask()
    assert.equal(source.value, '/btw ')
    assert.equal(h.logs.actions.length, 2)
    await actType(source, '/btw @reader explain')
    await actKey(source, 'Enter')
    assert.equal(h.logs.actions[2]?.input.profileId, 'reader')
    assert.equal(h.logs.actions[2]?.input.question, 'explain')
    assert.deepEqual(h.logs.splitScreens, ['conversation:53', 'conversation:53'])
    assert.equal(source.value, '')
    assert.deepEqual(h.logs.submissions, [])
  })
})

test('commands search and pins never replace a path or append a private command to prose', async () => {
  const h = fixture()
  await h.withMount(<Composer conversation={conversation} prefill={null} />, async ({ container }) => {
    const source = mustQuery<HTMLTextAreaElement>(container, '.composer-textarea')
    await actType(source, '/etc')
    await openMenuAndClick(mustQuery(container, '.composer-plus-trigger'), /全部命令/)
    const input = mustQuery<HTMLInputElement>(document.body, '.composer-popover input')
    await actType(input, 'btw')
    await actClick(mustQuery(document.body, '.composer-command-pin-btn'))
    await actKey(input, 'Enter')
    assert.equal(source.value, '/etc')
    const pin = mustQuery(container, '.composer-pinned-trigger')
    await actType(source, 'draft')
    await actClick(pin)
    assert.equal(source.value, 'draft')
    await actType(source, '')
    await actClick(pin)
    assert.equal(source.value, '/btw ')
    assert.deepEqual(h.logs.actions, [])
  })
})

test('an empty composer captures the current project when starting a discussion', async () => {
  const h = fixture()
  await h.withMount(<Composer conversation={conversation} prefill={null} />, async ({ container }) => {
    h.move('a')
    await openMenuAndClick(mustQuery(container, '.composer-plus-trigger'), '单独讨论')
    assert.equal(textarea().value, '')
    assert.deepEqual(h.logs.actions[0]?.input.expectedScope, alpha)
  })
})
