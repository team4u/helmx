import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { act, type ComponentType } from 'react'
import { beforeAll, afterEach, test } from 'vitest'
import { collaboration as pluginId, loadCollaborationClient } from './collaboration-fixture.js'
import { createBuiltinHostHarness } from './helpers/builtin-clients.js'
import { actClick, buttonByText, ensureHappyDom, mustQuery, resetHappyDom } from './helpers/dom-harness.js'
import { makeConversation, makePlugin } from './helpers/fixtures.js'

ensureHappyDom()
const scope = { pluginId: 'builtin:projects', id: 'alpha' }
const dialog = () => mustQuery(document.body, '[role="dialog"]')
let Results: ComponentType<{ scope: typeof scope; directoryDoc: string }>
beforeAll(async () => { Results = (await loadCollaborationClient('results.tsx')).RecentResults as typeof Results })
afterEach(() => resetHappyDom())

test('recent results count project replies, load a page on demand and discard stale evidence when the directory changes', async () => {
  const message = { messageId: 'c'.repeat(32), intent: 'result', title: 'Mobile preview', text: 'Layout checked', createdAt: 100,
    sourceConversationId: 2, targetConversationId: 1, evidence: [{ conversationId: 2, artifactId: 'screenshot' }] }
  let visible = true
  const h = createBuiltinHostHarness({ pluginId, conversations: [makeConversation(1), makeConversation(2)],
    plugins: [makePlugin({ id: scope.pluginId })], docs: { revision: { revision: 1, generation: 'start' } },
    pluginDocs: { [`${scope.pluginId}/directory`]: { revision: 1, byConversation: { 1: scope.id, 2: scope.id } } },
    onAction: (_, action, input) => {
      assert.equal(action, 'messages')
      assert.equal(input.range, 'project')
      assert.equal(input.intent, 'result')
      assert.deepEqual(input.scope, scope)
      return { total: Number(visible), items: visible && input.limit !== 0 ? [message] : [], unavailable: [] }
    },
  })
  const artifacts: unknown[] = []
  h.port.openArtifactPreview = (...args) => artifacts.push(args)
  await h.withMount(<Results scope={scope} directoryDoc="directory" />, async ({ container }) => {
    assert.deepEqual(h.logs.actions.map(a => a.input.limit), [0])
    const open = async () => {
      await actClick(buttonByText(container, 'Recent results 1'))
      assert.equal(h.logs.actions.at(-1)?.input.limit, 10)
      await actClick(buttonByText(dialog(), /Mobile preview/))
      assert.equal(h.logs.actions.at(-1)?.input.messageId, message.messageId)
      assert.match(dialog().textContent!, /Layout checked/)
    }
    await open()
    await actClick(buttonByText(dialog(), 'screenshot'))
    assert.deepEqual(artifacts, [['screenshot', 2, undefined]])
    assert.ok(!document.querySelector('[role="dialog"]'))
    await open()
    visible = false
    await act(async () => h.publishDoc('directory', { revision: 2, byConversation: { 1: scope.id, 2: 'other' } }, scope.pluginId))
    assert.doesNotMatch(document.body.textContent!, /Layout checked|screenshot/)
    assert.doesNotMatch(container.textContent!, /Recent results/)
  })
})
