import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { act, useState } from 'react'
import { ModalDialog, MobilePreviewBar, MobilePreviewProvider, getOpenOverlayCount } from '@helmx/ui'
import { reconcileViewerPoolOnActiveModal } from '../src/shell/viewer-window-pool-model.js'
import { ViewerWindowStage } from '../src/shell/ViewerWindowStage.js'
import type { ArtifactPreviewModalProps } from '../src/conversation/ArtifactPreviewModal.js'
import type { WorkspaceFilePreviewModalProps } from '../src/conversation/WorkspaceFilePreviewModal.js'
import { HelmxExternalStoreContext, makeTestStore } from './helpers/store.js'
import { actClick, flushMacrotask, mockMatchMedia, mustQuery, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'
import { makeConversation } from './helpers/fixtures.js'

afterEach(() => resetHappyDom())
const summary = (id: number) => makeConversation({ id, title: `Conv ${id}`, profileId: 'default', cwd: '/workspace', model: 'faux/model' })
const artifact = { kind: 'artifact-preview' as const, artifactId: 'a1', conversationId: 1 }
const file = { kind: 'workspace-file' as const, conversationId: 2, path: 'docs/spec.md', startLine: 10 }

test('a transient command restores the reader unless it navigated to another stage', () => {
  const palette = { kind: 'command-palette' as const }
  const kept = { key: 'artifact:a1', spec: artifact, suspension: {} }
  const foreground = reconcileViewerPoolOnActiveModal([kept], null, file).pool
  const covered = reconcileViewerPoolOnActiveModal(foreground, file, palette).pool
  assert.deepEqual(reconcileViewerPoolOnActiveModal(covered, palette, null), { pool: foreground, restore: file })
  assert.deepEqual(reconcileViewerPoolOnActiveModal(covered, palette, null, true), { pool: [kept] })
})

function Artifact({ artifactId, conversationId: _, ...modal }: ArtifactPreviewModalProps) {
  const [source, setSource] = useState(false)
  return <ModalDialog open mobilePreview allowFullscreen title={artifactId} {...modal}>
    <button type="button" id="mode" onClick={() => setSource(!source)}>{source ? 'source' : 'rich'}</button>
  </ModalDialog>
}
function File({ conversationId: _, path, startLine, endLine: _end, ...modal }: WorkspaceFilePreviewModalProps) {
  return <ModalDialog open mobilePreview title={path} {...modal}><div id="line">{startLine}</div></ModalDialog>
}

test('mobile previews retain state, focus origins and line targets across navigation and are pruned with their conversations', async () => {
  const store = makeTestStore({ conversations: [summary(1), summary(2)] })
  const media = mockMatchMedia(q => q.includes('max-width'))
  const open = async (spec: typeof artifact | typeof file) => act(async () => store.actions.setActiveModal(spec))
  const click = (selector: string) => actClick(mustQuery(document, selector))
  const suspend = async () => {
    await click('[aria-label="Suspend preview"]')
    await flushMacrotask()
    assert.equal(getOpenOverlayCount(), 0)
    assert.equal(store.getActiveModal(), null)
  }
  const entries = () => document.querySelectorAll('[data-resume-preview]')
  try {
    await withMountedRoot(
      <HelmxExternalStoreContext.Provider value={store}>
        <MobilePreviewProvider>
          <main><button type="button" id="source">View</button><MobilePreviewBar /></main>
          <ViewerWindowStage ArtifactPreviewModal={Artifact} WorkspaceFilePreviewModal={File} HubChangelogModal={() => null} SkillPreviewModal={() => null} />
        </MobilePreviewProvider>
      </HelmxExternalStoreContext.Provider>,
      async () => {
        const origin = mustQuery<HTMLButtonElement>(document, '#source')
        store.previews.origin = origin
        const promote = () => {}
        store.previews.onPromote = promote
        await open(artifact)
        const toggle = mustQuery(document, '#mode')
        await actClick(toggle)
        await suspend()
        assert.equal(entries().length, 1)
        assert.equal(store.previews.onPromote, undefined)
        await act(async () => store.actions.openTarget({ kind: 'conversation', conversationId: 2 }))
        await open(file)
        const line = mustQuery(document, '#line')
        await actClick(line.closest('[role="dialog"]')!.querySelector('[aria-label="Suspend preview"]'))
        await flushMacrotask()
        assert.equal(entries().length, 2)
        await open({ ...file, startLine: 42 })
        assert.ok(document.querySelector('#line') === line && line.textContent === '42')
        assert.equal(entries().length, 1)
        await act(async () => store.actions.setActiveModal(null))
        await flushMacrotask()
        await actClick(entries()[0])
        assert.ok(document.querySelector('#mode') === toggle && toggle.textContent === 'source')
        assert.deepEqual(store.getActiveModal(), artifact)
        assert.ok(store.previews.onPromote === promote)
        await click('.helmx-modal-header-actions [aria-label="Close"]')
        await flushMacrotask()
        assert.ok(document.activeElement === origin)
        await open(artifact)
        await suspend()
        await act(async () => store.updateLive(prev => ({ ...prev, conversations: [summary(2)] })))
        assert.equal(entries().length, 0)
        assert.ok(!document.querySelector('#mode'))
      },
    )
  } finally { media.restore() }
})
