/**
 * Host viewer window pool pure state machine & `ViewerWindowStage` DOM integration tests.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act, useState } from 'react'
import { ModalDialog, ModalDockStageSlot, ModalMinimizedBar, ModalWindowProvider, ModalWindowRegistry } from '@helmx/ui'
import {
  applyViewerWindowModeChange,
  loadModalDockRatio,
  pruneDeletedConversationsFromPool,
  reconcileViewerPoolOnActiveModal,
  removeViewerByKey,
  saveModalDockRatio,
  type ViewerPoolItem,
} from '../src/shell/viewer-window-pool-model.js'
import { ViewerWindowStage } from '../src/shell/ViewerWindowStage.js'
import type { ArtifactPreviewModalProps } from '../src/conversation/ArtifactPreviewModal.js'
import type { WorkspaceFilePreviewModalProps } from '../src/conversation/WorkspaceFilePreviewModal.js'
import type { HubChangelogModalProps } from '../src/modals/HubChangelogModal.js'
import type { SkillPreviewModalProps } from '../src/skills/SkillPreviewModal.js'
import { HelmxExternalStoreContext, makeTestStore } from './helpers/store.js'
import { actClick, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'
import { makeConversation } from './helpers/fixtures.js'

afterEach(() => resetHappyDom())
const makeSummary = (id: number) => makeConversation({ id, title: `Conv ${id}`, profileId: 'default', cwd: '/workspace', model: 'faux/model' })

describe('viewer-window-pool', () => {
  test('pure state machine: dock ratio clamping, parked/transient Mod+K suspend-restore, retained shelf items, skill-preview keys & conv pruning', () => {
    const mem = new Map<string, string>()
    const io = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v) } }
    assert.equal(loadModalDockRatio(io), 0.42)
    assert.equal(saveModalDockRatio(0.95, io), 0.66)
    assert.equal(loadModalDockRatio(io), 0.66)
    assert.equal(saveModalDockRatio(0.1, io), 0.24)
    assert.equal(loadModalDockRatio(io), 0.24)

    let pool: ViewerPoolItem[] = []
    const art1 = { kind: 'artifact-preview' as const, artifactId: 'a1', conversationId: 1 }
    const file2 = { kind: 'workspace-file' as const, conversationId: 2, path: 'docs/spec.md' }
    pool = reconcileViewerPoolOnActiveModal(pool, null, art1).pool
    assert.deepEqual([pool.length, pool[0]!.parked], [1, false])
    pool = applyViewerWindowModeChange(pool, 'artifact:a1', 'docked')
    pool = reconcileViewerPoolOnActiveModal(pool, art1, null).pool
    assert.deepEqual([pool.length, pool[0]!.parked], [1, true])
    pool = reconcileViewerPoolOnActiveModal(pool, null, file2).pool
    assert.deepEqual([pool.find((i) => i.key === 'artifact:a1')?.parked, pool.find((i) => i.key === 'file:2:docs/spec.md')?.parked], [true, false])

    pool = reconcileViewerPoolOnActiveModal(pool, file2, { kind: 'command-palette' }).pool
    assert.equal(pool.find((i) => i.key === 'file:2:docs/spec.md')?.suspendedByTransient, true)
    const onEsc = reconcileViewerPoolOnActiveModal(pool, { kind: 'command-palette' }, null, { navigatedWhileTransient: false })
    assert.deepEqual(onEsc.restoreSuspendedSpec, file2)
    pool = reconcileViewerPoolOnActiveModal(onEsc.pool, file2, { kind: 'command-palette' }).pool
    const onNav = reconcileViewerPoolOnActiveModal(pool, { kind: 'command-palette' }, null, { navigatedWhileTransient: true })
    assert.equal(onNav.restoreSuspendedSpec, null)
    assert.deepEqual(onNav.pool.map((i) => i.key), ['artifact:a1'])

    pool = onNav.pool
    for (let idx = 2; idx <= 8; idx += 1) {
      pool = reconcileViewerPoolOnActiveModal(pool, null, { kind: 'artifact-preview', artifactId: `a${idx}`, conversationId: idx }).pool
      pool = applyViewerWindowModeChange(pool, `artifact:a${idx}`, 'minimized')
    }
    assert.equal(pool.length, 8)
    assert.equal(pool[0]?.key, 'artifact:a1')
    assert.ok(pool.every((item) => item.parked))
    pool = pruneDeletedConversationsFromPool(pool, new Set([3, 5]))
    assert.deepEqual(pool.map((i) => i.key), ['artifact:a3', 'artifact:a5'])
    assert.deepEqual(removeViewerByKey(pool, 'artifact:a3').map((i) => i.key), ['artifact:a5'])

    // skill-preview pool keys + Mod+K restore + conv pruning
    const convSkill = { kind: 'skill-preview' as const, skillId: 'git-commit', conversationId: 1 }
    const hubSkill = { kind: 'skill-preview' as const, skillId: 'helmx-cli' }
    let sp = reconcileViewerPoolOnActiveModal([], null, convSkill).pool
    assert.equal(sp[0]?.key, 'skill:1:git-commit')
    sp = applyViewerWindowModeChange(sp, 'skill:1:git-commit', 'minimized')
    sp = reconcileViewerPoolOnActiveModal(sp, convSkill, hubSkill).pool
    sp = reconcileViewerPoolOnActiveModal(sp, hubSkill, { kind: 'command-palette' }).pool
    const restored = reconcileViewerPoolOnActiveModal(sp, { kind: 'command-palette' }, null, { navigatedWhileTransient: false })
    assert.deepEqual(restored.restoreSuspendedSpec, hubSkill)
    assert.deepEqual(pruneDeletedConversationsFromPool(restored.pool, new Set([2])).map((i) => i.key), ['skill:hub:helmx-cli'])
  })

  test('ViewerWindowStage retains floating previews across navigation and replaces them without losing their shelf entries', async () => {
    function StubArtifact({ artifactId, windowId, onWindowModeChange, onClose }: ArtifactPreviewModalProps) {
      const [mode, setMode] = useState<'rich' | 'source'>('rich')
      return (
        <ModalDialog open dockable windowId={windowId} onWindowModeChange={onWindowModeChange} onClose={onClose} size="lg" title={`Artifact ${artifactId}`}>
          <button type="button" id={`toggle-${artifactId}`} onClick={() => setMode((m) => (m === 'rich' ? 'source' : 'rich'))}>{`mode:${mode}`}</button>
        </ModalDialog>
      )
    }
    const StubFile = ({ conversationId, path, startLine, windowId, onWindowModeChange, onClose }: WorkspaceFilePreviewModalProps) => (
      <ModalDialog open dockable windowId={windowId} onWindowModeChange={onWindowModeChange} onClose={onClose} size="lg" title={path}>
        <div id={`file-${conversationId}-${path}`}>{`${path}:${startLine ?? 0}`}</div>
      </ModalDialog>
    )
    const StubChangelog = ({ from, windowId, onWindowModeChange, onClose }: HubChangelogModalProps) => (
      <ModalDialog open dockable windowId={windowId} onWindowModeChange={onWindowModeChange} onClose={onClose} size="lg" title={`Changelog ${from ?? 'all'}`}><div>changelog</div></ModalDialog>
    )
    const StubSkill = ({ skillId, conversationId, windowId, onWindowModeChange, onClose }: SkillPreviewModalProps) => (
      <ModalDialog open dockable windowId={windowId} onWindowModeChange={onWindowModeChange} onClose={onClose} size="lg" title={`Skill ${skillId}`}>
        <div id={`skill-preview-${conversationId ?? 'hub'}-${skillId}`}>{`${skillId}@${conversationId ?? 'hub'}`}</div>
      </ModalDialog>
    )

    const store = makeTestStore({ conversations: [makeSummary(1), makeSummary(2)] })
    const registry = new ModalWindowRegistry({ canDock: true })
    await withMountedRoot(
      <HelmxExternalStoreContext.Provider value={store}>
        <ModalWindowProvider registry={registry} canDock>
          <ModalMinimizedBar /><ModalDockStageSlot />
          <ViewerWindowStage ArtifactPreviewModal={StubArtifact} WorkspaceFilePreviewModal={StubFile} HubChangelogModal={StubChangelog} SkillPreviewModal={StubSkill} />
        </ModalWindowProvider>
      </HelmxExternalStoreContext.Provider>,
      async () => {
        await act(async () => store.actions.setActiveModal({ kind: 'artifact-preview', artifactId: 'spec-1', conversationId: 1 }))
        const toggle = document.getElementById('toggle-spec-1') as HTMLButtonElement
        await actClick(toggle); assert.equal(toggle.textContent, 'mode:source')

        await act(async () => registry.setMode('artifact:spec-1', 'floating'))
        assert.ok(store.getActiveModal() === null && document.getElementById('toggle-spec-1') === toggle && toggle.textContent === 'mode:source')

        await act(async () => store.actions.openTarget({ kind: 'conversation', conversationId: 2 }))
        assert.ok(document.getElementById('toggle-spec-1') === toggle && registry.getEntry('artifact:spec-1')?.mode === 'floating')

        const fileModal = { kind: 'workspace-file' as const, conversationId: 2, path: 'README.md', startLine: 10 }
        await act(async () => store.actions.setActiveModal(fileModal))
        assert.deepEqual(store.getActiveModal(), fileModal)
        assert.ok(document.getElementById('toggle-spec-1') === toggle && document.getElementById('file-2-README.md')?.textContent === 'README.md:10')

        await act(async () => registry.setMode('file:2:README.md', 'floating'))
        assert.deepEqual([store.getActiveModal(), registry.getEntry('artifact:spec-1')?.mode, registry.getEntry('file:2:README.md')?.mode], [null, 'minimized', 'floating'])

        await act(async () => store.actions.setActiveModal({ ...fileModal, startLine: 42 }))
        assert.ok(store.getActiveModal() === null && document.getElementById('file-2-README.md')?.textContent === 'README.md:42')

        await act(async () => store.actions.setActiveModal({ kind: 'skill-preview', skillId: 'git-commit', conversationId: 1 }))
        assert.equal(document.getElementById('skill-preview-1-git-commit')?.textContent, 'git-commit@1')
        await act(async () => registry.setMode('skill:1:git-commit', 'minimized'))

        await act(async () => store.updateLive((prev) => ({ ...prev, conversations: [makeSummary(2)] })))
        assert.ok(!document.getElementById('toggle-spec-1') && !document.getElementById('skill-preview-1-git-commit') && document.getElementById('file-2-README.md')?.textContent === 'README.md:42')

        await act(async () => store.actions.setActiveModal({ kind: 'skill-preview', skillId: 'helmx-cli' }))
        await act(async () => registry.setMode('skill:hub:helmx-cli', 'minimized'))
        await act(async () => store.updateLive((prev) => ({ ...prev, conversations: [] })))
        assert.ok(!registry.getEntry('file:2:README.md') && registry.getEntry('skill:hub:helmx-cli')?.mode === 'minimized')
      },
    )
  })
})
