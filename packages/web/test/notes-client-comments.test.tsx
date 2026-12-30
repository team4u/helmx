import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  actClick, actType, blurNoteTitle, buttonByText, createNotesMemoryActions, enterEdit, makeNotesConv, selectNoteText,
  setWysiwygBody, setupNotesTestSuite, waitForCondition, waitForReader, withMockClipboard, withNotesMounted,
} from './helpers/notes-client-harness.js'

setupNotesTestSuite()
const path = 'topics/overview.md'

test('selection bar copies and comments in the workbench, keeps comments in edit mode through rename and rejects changed text', async () => {
  const { onAction } = createNotesMemoryActions()
  await withNotesMounted({ onAction, locale: 'en', isSplit: true, conversations: [makeNotesConv(23)] }, { path, sourceConversationId: '23' },
    async ({ stageHost, harness, getParams }) => {
      await waitForReader(stageHost)
      const link = stageHost.querySelector('.notes-reader-prose-host a')!.firstChild!
      const action = (id: string) => stageHost.querySelector(`[data-selection-action="${id}"]`)
      await withMockClipboard(async clip => {
        await selectNoteText(link)
        await actClick(action('copy'))
        assert.deepEqual(clip.copied, ['Linked Guide'])
      })
      await selectNoteText(link)
      await actClick(action('comment'))
      const comment = (i: number) => stageHost.querySelector<HTMLTextAreaElement>(`textarea[aria-label="Comment ${i}"]`)
      assert.ok(document.activeElement === comment(1))
      await actType(comment(1), 'Describe this link')
      assert.match(stageHost.querySelector('[aria-label="Send to"]')!.textContent!, /#23/)
      await actClick(stageHost.querySelector('button[aria-label="Locate Comment 1"]'))
      assert.ok(!comment(1))
      const pm = await enterEdit(stageHost)
      await setWysiwygBody(stageHost, 'Linked Guide\n\nAnother passage')
      await selectNoteText(pm.querySelector('p')!.firstChild!, 'Linked Guide')
      await actClick(action('comment'))
      assert.equal(comment(1)?.value, 'Describe this link')
      assert.ok(!comment(2))
      await selectNoteText(pm.querySelector('p')!.firstChild!, 'Another passage')
      await actClick(action('comment'))
      await actType(comment(2), 'Revise this')
      await blurNoteTitle(stageHost, pm, 'Revised', harness)
      await waitForCondition(() => getParams()['path'] === 'topics/Revised.md')
      assert.equal(getParams()['sourceConversationId'], '23')
      assert.equal(comment(2)?.value, 'Revise this')
      await setWysiwygBody(stageHost, 'Another passage')
      assert.ok(buttonByText(stageHost, 'Send').disabled)
      assert.match(stageHost.textContent!, /Outdated/)
      await actClick(stageHost.querySelector('[aria-label="Delete Comment 1"]'))
      await actClick(buttonByText(document.body, 'Delete'))
      assert.equal(comment(1)?.value, 'Revise this')
      assert.ok(!buttonByText(stageHost, 'Send').disabled)
    })
})

test('standalone note shows a new assistant target and localized comment actions', async () => {
  await withNotesMounted({ onAction: createNotesMemoryActions().onAction, locale: 'zh-CN' }, { path }, async ({ stageHost }) => {
    await waitForReader(stageHost)
    await selectNoteText(stageHost.querySelector('.notes-reader-prose-host a')!.firstChild!)
    const bar = stageHost.querySelector('[data-helmx-selection-bar]')!
    assert.match(bar.textContent!, /问 AI.*复制.*批注/)
    await actClick(buttonByText(bar, '批注'))
    assert.match(stageHost.querySelector('[aria-label="目标会话"]')!.textContent!, /新建笔记助手/)
    assert.ok(buttonByText(stageHost, '发送').disabled)
  })
})
