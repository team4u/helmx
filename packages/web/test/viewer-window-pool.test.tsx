import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { act } from 'react'
import { MobilePreviewBar, MobilePreviewProvider, getOpenOverlayCount } from '@helmx/ui'
import { reconcileViewerPoolOnActiveModal } from '../src/shell/viewer-window-pool-model.js'
import { ViewerWindowStage } from '../src/shell/ViewerWindowStage.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { withPreviewFetch } from './helpers/fetch-stub.js'
import { clickTab, flushPreview, trackObjectUrls } from './helpers/preview.js'
import { makeTestStore } from './helpers/store.js'
import { actClick, flushMacrotask, mockMatchMedia, mustQuery, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'
import { makeConversation } from './helpers/fixtures.js'

afterEach(() => resetHappyDom())
const summary = (id: number) => makeConversation({ id, title: `Conv ${id}`, profileId: 'default', cwd: '/workspace', model: 'faux/model' })
const artifact = { kind: 'artifact' as const, artifactId: 'a1', conversationId: 1 }
const file = { kind: 'file' as const, conversationId: 2, path: 'docs/spec.md', startLine: 10 }

test('a transient command restores the reader unless it navigated to another stage', () => {
  const palette = { kind: 'command-palette' as const }
  const kept = { key: 'artifact:a1', slot: 0, spec: artifact, suspension: {} }
  const foreground = reconcileViewerPoolOnActiveModal([kept], null, file).pool
  const covered = reconcileViewerPoolOnActiveModal(foreground, file, palette).pool
  assert.deepEqual(reconcileViewerPoolOnActiveModal(covered, palette, null), { pool: foreground, restore: file })
  assert.deepEqual(reconcileViewerPoolOnActiveModal(covered, palette, null, true), { pool: [kept] })
})

test('mobile previews retain state, focus origins and line targets across navigation and are pruned with their conversations', async () => {
  const store = makeTestStore({ conversations: [summary(1), summary(2)] })
  const media = mockMatchMedia(q => q.includes('max-width'))
  const open = async (spec: typeof artifact | typeof file) => {
    await act(async () => store.actions.setActiveModal(spec))
    await flushPreview()
  }
  const click = (selector: string) => actClick(mustQuery(document, selector))
  const suspend = async () => {
    await click('[aria-label="Suspend preview"]')
    await flushMacrotask()
    assert.equal(getOpenOverlayCount(), 0)
    assert.equal(store.getActiveModal(), null)
  }
  const entries = () => document.querySelectorAll('[data-resume-preview]')
  const urls = trackObjectUrls('viewer')
  try {
    await withPreviewFetch(async () => new Response('# Title\n\nBody\n'.repeat(20), { headers: { 'content-type': 'text/markdown' } }), () => withMountedRoot(
      <HostStoreProviders value={store}>
        <MobilePreviewProvider>
          <main><button type="button" id="source">View</button><MobilePreviewBar /></main>
          <ViewerWindowStage HubChangelogModal={() => null} SkillPreviewModal={() => null} />
        </MobilePreviewProvider>
      </HostStoreProviders>,
      async () => {
        const origin = mustQuery<HTMLButtonElement>(document, '#source')
        store.previews.origin = origin
        const promote = () => {}
        store.previews.onPromote = promote
        await open(artifact)
        const first = mustQuery(document, '.preview-modal')
        await click('[aria-label="Fullscreen"]')
        await open(file)
        assert.ok(document.querySelector('.preview-modal.helmx-modal-fullscreen') === first)
        await open(artifact)
        assert.ok(document.querySelector('.preview-modal') === first)
        await clickTab(first, 'Source')
        await suspend()
        assert.equal(entries().length, 1)
        assert.equal(store.previews.onPromote, undefined)
        await act(async () => store.actions.openTarget({ kind: 'conversation', conversationId: 2 }))
        await open(file)
        const fileDialog = mustQuery(document, '.preview-modal:not(.helmx-modal-fullscreen)')
        await actClick(fileDialog.querySelector('[aria-label="Suspend preview"]'))
        await flushMacrotask()
        assert.equal(entries().length, 2)
        await open({ ...file, startLine: 42 })
        assert.ok(fileDialog.querySelector('[data-line="42"][data-highlighted="true"]'))
        assert.equal(entries().length, 1)
        await act(async () => store.actions.setActiveModal(null))
        await flushMacrotask()
        await actClick(entries()[0])
        assert.ok(document.querySelector('.preview-modal') === first && first.querySelector('.preview-modal-code'))
        assert.deepEqual(store.getActiveModal(), artifact)
        assert.ok(store.previews.onPromote === promote)
        await click('.helmx-modal-header-actions [aria-label="Close preview"]')
        await flushMacrotask()
        assert.ok(document.activeElement === origin)
        await open(artifact)
        await suspend()
        await act(async () => store.updateLive(prev => ({ ...prev, conversations: [summary(2)] })))
        assert.equal(entries().length, 1, 'A sparse directory is not evidence of deletion')
        await act(async () => store.observeConversationDeletion(1, 5))
        assert.equal(entries().length, 0)
        assert.ok(!document.querySelector('.preview-modal'))
      },
    ))
  } finally { media.restore(); urls.restore(); store.dispose() }
})
