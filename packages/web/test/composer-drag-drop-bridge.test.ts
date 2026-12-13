/**
 * Pure unit tests for composer drag-drop MIME parsing, artifact lineage checks,
 * and conversation/panel-scoped composer insert bridge.
 */
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import {
  HELMX_ARTIFACT_DRAG_MIME,
  HELMX_CONTEXT_REF_MIME,
  HELMX_MAX_ATTACHMENT_BYTES,
  dataTransferHasSupportedComposerDrop,
  isArtifactLineageAuthorized,
  isValidArtifactId,
  normalizeDroppedArtifact,
  parseComposerDrop,
  resolveVerifiedAuthorizedArtifact,
} from '../src/conversation/composer-drag-drop.js'
import {
  clearPendingComposerInserts,
  consumePendingComposerInserts,
  dispatchComposerInsert,
  flushPendingComposerInserts,
  registerComposerInsertTarget,
  type NormalizedComposerInsertPayload,
} from '../src/conversation/composer-insert-bridge.js'

afterEach(() => {
  clearPendingComposerInserts()
})

test('composer-drag-drop: recognizes Files, context-ref, and artifact-ref MIMEs without hijacking text/plain', () => {
  assert.equal(HELMX_ARTIFACT_DRAG_MIME, 'application/x-helmx-artifact-ref')
  assert.equal(dataTransferHasSupportedComposerDrop(null), false)
  assert.equal(dataTransferHasSupportedComposerDrop({ types: ['text/plain'] }), false)
  assert.equal(dataTransferHasSupportedComposerDrop({ types: ['application/x-helmx-artifact'] }), false)
  assert.equal(dataTransferHasSupportedComposerDrop({ types: ['Files'] }), true)
  assert.equal(dataTransferHasSupportedComposerDrop({ types: [HELMX_CONTEXT_REF_MIME] }), true)
  assert.equal(dataTransferHasSupportedComposerDrop({ types: [HELMX_ARTIFACT_DRAG_MIME] }), true)
})

test('composer-drag-drop: parses and validates context-ref and artifact-ref payloads strictly', () => {
  const dt = {
    types: [HELMX_CONTEXT_REF_MIME, HELMX_ARTIFACT_DRAG_MIME],
    files: [] as unknown as FileList,
    getData(type: string) {
      if (type === HELMX_CONTEXT_REF_MIME) {
        return JSON.stringify([
          { provider: 'core:workspace', id: 'src/app.ts#L10-L20', label: 'app.ts:10-20', icon: 'file-code' },
          { provider: '', id: 'bad', label: 'bad' },
          { provider: 'core:workspace', id: 'bad\npath', label: 'bad' },
        ])
      }
      if (type === HELMX_ARTIFACT_DRAG_MIME) {
        return JSON.stringify([
          { artifactId: 'art-1', conversationId: 5, name: 'diff.patch', mimeType: 'text/plain', size: 512 },
          { artifactId: 'art-too-big', conversationId: 5, name: 'huge.bin', mimeType: 'application/octet-stream', size: HELMX_MAX_ATTACHMENT_BYTES + 1 },
          { artifactId: 'art-bad-conv', conversationId: -1, name: 'bad.txt', mimeType: 'text/plain', size: 10 },
        ])
      }
      return ''
    },
  }
  const parsed = parseComposerDrop(dt)
  assert.equal(parsed.files.length, 0)
  assert.deepEqual(parsed.references, [
    { provider: 'core:workspace', id: 'src/app.ts#L10-L20', label: 'app.ts:10-20', icon: 'file-code' },
  ])
  assert.deepEqual(parsed.artifacts, [
    { artifactId: 'art-1', conversationId: 5, name: 'diff.patch', mimeType: 'text/plain', size: 512 },
  ])
  assert.equal(parsed.rejectedArtifactCount, 2)
})

test('composer-drag-drop: normalizeDroppedArtifact sets default mimeType and rejects invalid payloads and malformed artifactIds', () => {
  assert.deepEqual(normalizeDroppedArtifact({ artifactId: 'a', name: 'x.txt', size: 0 }), {
    artifactId: 'a',
    name: 'x.txt',
    mimeType: 'application/octet-stream',
    size: 0,
  })
  assert.equal(isValidArtifactId('art-1_ok.bin'), true)
  assert.equal(isValidArtifactId('ns:art-2'), true)
  for (const badId of ['', '../secret', 'a..b', 'dir/file', 'dir\\file', 'art?x=1', 'art#L1', 'art 1', '.hidden', 'art\n1']) {
    assert.equal(isValidArtifactId(badId), false, `expected ${JSON.stringify(badId)} to be invalid`)
    assert.equal(normalizeDroppedArtifact({ artifactId: badId, name: 'x.txt', size: 1 }), null)
  }
  assert.equal(normalizeDroppedArtifact(null), null)
  assert.equal(normalizeDroppedArtifact({ artifactId: 'a', name: 'x\0.txt', size: 1 }), null)
})

test('isArtifactLineageAuthorized: allows self, parent chain, and fork source chain; blocks unrelated, deleted ancestors, and cycles', () => {
  const convs = [
    { id: 1 },
    { id: 2, parentConversationId: 1 },
    { id: 3, forkedFrom: { conversationId: 2, entryId: 10 } },
    { id: 4 },
    { id: 5, parentConversationId: 6 },
    { id: 6, parentConversationId: 5 },
    { id: 7, parentConversationId: 999 }, // deleted ancestor not present in live conversations
  ]
  assert.equal(isArtifactLineageAuthorized(convs, 3, 3), true)
  assert.equal(isArtifactLineageAuthorized(convs, 3, 2), true)
  assert.equal(isArtifactLineageAuthorized(convs, 3, 1), true)
  assert.equal(isArtifactLineageAuthorized(convs, 3, 4), false)
  assert.equal(isArtifactLineageAuthorized(convs, 1, 3), false)
  assert.equal(isArtifactLineageAuthorized(convs, 5, 4), false)
  assert.equal(isArtifactLineageAuthorized(convs, 7, 999), false)
})

test('resolveVerifiedAuthorizedArtifact: verifies real server metadata and rejects malformed IDs, spoofed conversationId or size', async () => {
  const convs = [{ id: 10 }, { id: 11, parentConversationId: 10 }, { id: 99 }]
  const serverArtifacts: Record<number, Array<{ id: string; conversationId: number; kind: 'upload'; name: string; path: string; mimeType: string; size: number; createdAt: number }>> = {
    10: [{ id: 'art-parent', conversationId: 10, kind: 'upload', name: 'real-parent.pdf', path: 'artifacts/10/real-parent.pdf', mimeType: 'application/pdf', size: 2048, createdAt: 1 }],
    11: [{ id: 'art-huge', conversationId: 11, kind: 'upload', name: 'huge.bin', path: 'artifacts/11/huge.bin', mimeType: 'application/octet-stream', size: HELMX_MAX_ATTACHMENT_BYTES + 10, createdAt: 2 }],
    99: [{ id: 'art-other', conversationId: 99, kind: 'upload', name: 'secret.txt', path: 'artifacts/99/secret.txt', mimeType: 'text/plain', size: 64, createdAt: 3 }],
  }
  const lookup = {
    fetchConversationArtifacts: async (cid: number) => serverArtifacts[cid] ?? [],
  }

  // Ancestor artifact succeeds and uses server metadata (not claimed payload name/size)
  const okRes = await resolveVerifiedAuthorizedArtifact(11, convs, { artifactId: 'art-parent', conversationId: 10 }, lookup)
  assert.deepEqual(okRes, {
    ok: true,
    attachment: { artifactId: 'art-parent', name: 'real-parent.pdf', mimeType: 'application/pdf', size: 2048 },
  })

  // Malformed artifactId -> untrusted_source without calling fetch
  const badId = await resolveVerifiedAuthorizedArtifact(11, convs, { artifactId: '../art-parent', conversationId: 10 }, lookup)
  assert.deepEqual(badId, { ok: false, reason: 'untrusted_source' })

  // Spoofed conversationId claiming target 11 for an artifact actually belonging to 99 -> rejected
  const spoofConv = await resolveVerifiedAuthorizedArtifact(11, convs, { artifactId: 'art-other', conversationId: 11 }, lookup)
  assert.deepEqual(spoofConv, { ok: false, reason: 'cross_conversation' })

  // Oversized artifact in real server metadata -> rejected even if DataTransfer lied size
  const spoofSize = await resolveVerifiedAuthorizedArtifact(11, convs, { artifactId: 'art-huge', conversationId: 11 }, lookup)
  assert.deepEqual(spoofSize, { ok: false, reason: 'oversized' })

  // Missing conversationId -> untrusted_source
  const noConv = await resolveVerifiedAuthorizedArtifact(11, convs, { artifactId: 'art-parent' }, lookup)
  assert.deepEqual(noConv, { ok: false, reason: 'untrusted_source' })
})

test('composer-insert-bridge: immediate delivery to active target, queued delivery on mount/reveal, and isolation by conversationId/panel', () => {
  const delivered: NormalizedComposerInsertPayload[] = []
  let active = true
  const off = registerComposerInsertTarget({
    conversationId: 10,
    panel: 'primary',
    isActive: () => active,
    apply: (p) => delivered.push(p),
  })

  try {
    const syncHit = dispatchComposerInsert({
      conversationId: 10,
      references: [{ provider: 'core:workspace', id: 'src/a.ts', label: 'a.ts' }],
      insertText: '> quoted line\n',
    })
    assert.equal(syncHit, true)
    assert.equal(delivered.length, 1)
    assert.equal(delivered[0]!.insertText, '> quoted line\n')

    // Inactive/inert target must NOT consume synchronously; flush delivers once active again
    active = false
    const deferredHit = dispatchComposerInsert({
      conversationId: 10,
      insertText: 'queued while inert',
    })
    assert.equal(deferredHit, false)
    assert.equal(delivered.length, 1)
    assert.equal(flushPendingComposerInserts(10), 0)

    active = true
    assert.equal(flushPendingComposerInserts(10), 1)
    assert.equal(delivered.length, 2)
    assert.equal(delivered[1]!.insertText, 'queued while inert')

    const queuedMiss = dispatchComposerInsert({
      conversationId: 20,
      panel: 'split',
      insertText: 'delayed quote',
    })
    assert.equal(queuedMiss, false)
    assert.equal(consumePendingComposerInserts(20, 'primary').length, 0)

    const lateDelivered: NormalizedComposerInsertPayload[] = []
    const off20 = registerComposerInsertTarget({
      conversationId: 20,
      panel: 'split',
      isActive: () => true,
      apply: (p) => lateDelivered.push(p),
    })
    try {
      assert.equal(lateDelivered.length, 1)
      assert.equal(lateDelivered[0]!.insertText, 'delayed quote')
      assert.equal(consumePendingComposerInserts(20, 'split').length, 0)
    } finally {
      off20()
    }
  } finally {
    off()
  }
})
