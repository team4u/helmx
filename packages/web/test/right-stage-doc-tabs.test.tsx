/**
 * Right-stage document tabs: `workspaceTabs.keyParams` derive independent right-stage
 * frame keys, dedupe by target, and stay closed per target.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import { waitForCondition } from './helpers/dom-harness.js'
import { rightStageFrameKey } from '../src/lib/right-stage-model.js'
import {
  conversations, doAndSettle, mount, originalMatchMedia, reset, storeHandle,
} from './helpers/right-stage-nav-harness.js'

const NOTES_UI = {
  pluginId: 'builtin:notes',
  surface: 'screen',
  spec: {
    id: 'library', label: 'Notes Library', icon: 'book-open',
    workspaceTabs: { keyParams: ['vault', 'path'], requiredKeyParams: ['path'], itemIcon: 'file-text', titleParam: 'path' },
  },
}

describe('right-stage-doc-tabs', () => {
  afterEach(() => { reset(); window.matchMedia = originalMatchMedia })

  test('split note targets become independent right-stage tabs derived from keyParams', async () => {
    await mount('#/c/1', { list: conversations, ui: [NOTES_UI] })
    await doAndSettle(() => {
      storeHandle!.openTarget({ kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { path: 'inbox/a.md' } }, { split: true })
      storeHandle!.openTarget({ kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { path: 'inbox/b.md' } }, { split: true })
    })
    const stage = storeHandle!.rightStage
    assert.equal(stage.tabs.length, 2)
    assert.deepEqual(stage.tabs.map(rightStageFrameKey), [
      'views:builtin:notes/library?path=inbox%2Fa.md',
      'views:builtin:notes/library?path=inbox%2Fb.md',
    ])
    assert.equal(stage.activeKey, 'views:builtin:notes/library?path=inbox%2Fb.md')

    await doAndSettle(() => {
      storeHandle!.openTarget({ kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { path: 'inbox/a.md' } }, { split: true })
    })
    assert.equal(storeHandle!.rightStage.tabs.length, 2)
    assert.equal(storeHandle!.rightStage.activeKey, 'views:builtin:notes/library?path=inbox%2Fa.md')

    await doAndSettle(() => { storeHandle!.setScreenParams({ anchor: 'section' }, { split: true }) })
    await doAndSettle(() => { storeHandle!.closeTarget('screen:builtin:notes/library?path=inbox%2Fa.md', { force: true }) })
    await waitForCondition(() => storeHandle!.rightStage.tabs.length === 1)
    assert.deepEqual(storeHandle!.rightStage.tabs.map(rightStageFrameKey), ['views:builtin:notes/library?path=inbox%2Fb.md'])
    assert.equal(storeHandle!.rightStage.activeKey, 'views:builtin:notes/library?path=inbox%2Fb.md')
  })
})
