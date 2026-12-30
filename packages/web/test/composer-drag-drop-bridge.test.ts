/**
 * Pure unit tests for composer drag-drop MIME parsing, artifact lineage checks,
 * and conversation/panel-scoped composer insert bridge.
 */
import { workspaceFileRef } from '@helmx/protocol/browser'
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
  clearPendingComposerInserts, consumePendingComposerInserts, dispatchComposerInsert,
  flushPendingComposerInserts, registerComposerInsertTarget, type NormalizedComposerInsertPayload,
} from '../src/conversation/composer-inserts.js'

afterEach(() => clearPendingComposerInserts())

test('composer-drag-drop: MIME detection, strict parsing, and artifact normalization/validation', () => {
  assert.equal(HELMX_ARTIFACT_DRAG_MIME, 'application/x-helmx-artifact-ref')
  for (const [dt, exp] of [
    [null, false],
    [{ types: ['text/plain'] }, false],
    [{ types: ['application/x-helmx-artifact'] }, false],
    [{ types: ['Files'] }, true],
    [{ types: [HELMX_CONTEXT_REF_MIME] }, true],
    [{ types: [HELMX_ARTIFACT_DRAG_MIME] }, true],
  ] as const) assert.equal(dataTransferHasSupportedComposerDrop(dt as DataTransfer | null), exp)

  const parsed = parseComposerDrop({
    types: [HELMX_CONTEXT_REF_MIME, HELMX_ARTIFACT_DRAG_MIME],
    files: [] as unknown as FileList,
    getData: (type: string) =>
      type === HELMX_CONTEXT_REF_MIME
        ? JSON.stringify([
            { ...workspaceFileRef({ cwd: '/repo' }, 'src/app.ts'), range: { startLine: 10, endLine: 20 }, expectedRevision: 'a'.repeat(64), label: 'app.ts:10-20', icon: 'file-code' },
            { provider: '', kind: 'document', id: 'bad', label: 'bad' },
            { provider: 'core:workspace', kind: 'file', id: 'bad\npath', label: 'bad' },
          ])
        : type === HELMX_ARTIFACT_DRAG_MIME
          ? JSON.stringify([
              { artifactId: 'art-1', conversationId: 5, name: 'diff.patch', mimeType: 'text/plain', size: 512 },
              { artifactId: 'art-too-big', conversationId: 5, name: 'huge.bin', mimeType: 'application/octet-stream', size: HELMX_MAX_ATTACHMENT_BYTES + 1 },
              { artifactId: 'art-bad-conv', conversationId: -1, name: 'bad.txt', mimeType: 'text/plain', size: 10 },
            ])
          : '',
  })
  assert.equal(parsed.files.length, 0)
  assert.deepEqual(parsed.references, [{ ...workspaceFileRef({ cwd: '/repo' }, 'src/app.ts'), range: { startLine: 10, endLine: 20 }, expectedRevision: 'a'.repeat(64), label: 'app.ts:10-20', icon: 'file-code' }])
  assert.deepEqual(parsed.artifacts, [{ artifactId: 'art-1', conversationId: 5, name: 'diff.patch', mimeType: 'text/plain', size: 512 }])
  assert.equal(parsed.rejectedArtifactCount, 2)

  assert.deepEqual(normalizeDroppedArtifact({ artifactId: 'a', name: 'x.txt', size: 0 }), { artifactId: 'a', name: 'x.txt', mimeType: 'application/octet-stream', size: 0 })
  assert.ok(isValidArtifactId('art-1_ok.bin') && isValidArtifactId('ns:art-2'))
  for (const badId of ['', '../secret', 'a..b', 'dir/file', 'dir\\file', 'art?x=1', 'art#L1', 'art 1', '.hidden', 'art\n1']) {
    assert.equal(isValidArtifactId(badId), false)
    assert.equal(normalizeDroppedArtifact({ artifactId: badId, name: 'x.txt', size: 1 }), null)
  }
  assert.equal(normalizeDroppedArtifact(null), null)
  assert.equal(normalizeDroppedArtifact({ artifactId: 'a', name: 'x\0.txt', size: 1 }), null)
})

test('artifact lineage authorization & server-metadata verification', async () => {
  const convs = [
    { id: 1 }, { id: 2, parentConversationId: 1 }, { id: 3, forkedFrom: { conversationId: 2, entryId: 10 } },
    { id: 4 }, { id: 5, parentConversationId: 6 }, { id: 6, parentConversationId: 5 }, { id: 7, parentConversationId: 999 },
  ]
  for (const [src, dst, exp] of [[3, 3, true], [3, 2, true], [3, 1, true], [3, 4, false], [1, 3, false], [5, 4, false], [7, 999, false]] as const) {
    assert.equal(isArtifactLineageAuthorized(convs, src, dst), exp)
  }

  const vConvs = [{ id: 10 }, { id: 11, parentConversationId: 10 }, { id: 99 }]
  const serverArts: Record<number, Array<{ id: string; conversationId: number; kind: 'upload'; name: string; path: string; mimeType: string; size: number; createdAt: number }>> = {
    10: [{ id: 'art-parent', conversationId: 10, kind: 'upload', name: 'real-parent.pdf', path: 'artifacts/10/real-parent.pdf', mimeType: 'application/pdf', size: 2048, createdAt: 1 }],
    11: [{ id: 'art-huge', conversationId: 11, kind: 'upload', name: 'huge.bin', path: 'artifacts/11/huge.bin', mimeType: 'application/octet-stream', size: HELMX_MAX_ATTACHMENT_BYTES + 10, createdAt: 2 }],
    99: [{ id: 'art-other', conversationId: 99, kind: 'upload', name: 'secret.txt', path: 'artifacts/99/secret.txt', mimeType: 'text/plain', size: 64, createdAt: 3 }],
  }
  const lookup = { fetchConversationArtifacts: async (cid: number) => serverArts[cid] ?? [] }

  assert.deepEqual(await resolveVerifiedAuthorizedArtifact(11, vConvs, { artifactId: 'art-parent', conversationId: 10 }, lookup), {
    ok: true, attachment: { artifactId: 'art-parent', name: 'real-parent.pdf', mimeType: 'application/pdf', size: 2048 },
  })
  assert.deepEqual(await resolveVerifiedAuthorizedArtifact(11, vConvs, { artifactId: '../art-parent', conversationId: 10 }, lookup), { ok: false, reason: 'untrusted_source' })
  assert.deepEqual(await resolveVerifiedAuthorizedArtifact(11, vConvs, { artifactId: 'art-other', conversationId: 11 }, lookup), { ok: false, reason: 'cross_conversation' })
  assert.deepEqual(await resolveVerifiedAuthorizedArtifact(11, vConvs, { artifactId: 'art-huge', conversationId: 11 }, lookup), { ok: false, reason: 'oversized' })
  assert.deepEqual(await resolveVerifiedAuthorizedArtifact(11, vConvs, { artifactId: 'art-parent' }, lookup), { ok: false, reason: 'untrusted_source' })
})

test('composer-insert-bridge: immediate delivery, inert deferral/flush, and conversationId/panel isolation', () => {
  const delivered: NormalizedComposerInsertPayload[] = []
  let active = true
  const off = registerComposerInsertTarget({ conversationId: 10, panel: 'primary', isActive: () => active, apply: (p) => delivered.push(p) })
  try {
    assert.equal(dispatchComposerInsert({ conversationId: 10, references: [{ ...workspaceFileRef({ cwd: '/repo' }, 'src/a.ts'), label: 'a.ts' }], insertText: '> quoted line\n' }), true)
    assert.equal(delivered[0]!.insertText, '> quoted line\n')

    active = false
    assert.equal(dispatchComposerInsert({ conversationId: 10, insertText: 'queued while inert' }), false)
    assert.equal(flushPendingComposerInserts(10), 0)
    active = true
    assert.equal(flushPendingComposerInserts(10), 1)
    assert.equal(delivered[1]!.insertText, 'queued while inert')

    assert.equal(dispatchComposerInsert({ conversationId: 20, panel: 'split', insertText: 'delayed quote' }), false)
    assert.equal(consumePendingComposerInserts(20, 'primary').length, 0)
    const late: NormalizedComposerInsertPayload[] = []
    const off20 = registerComposerInsertTarget({ conversationId: 20, panel: 'split', isActive: () => true, apply: (p) => late.push(p) })
    try {
      assert.equal(late[0]!.insertText, 'delayed quote')
      assert.equal(consumePendingComposerInserts(20, 'split').length, 0)
    } finally { off20() }
  } finally { off() }
})

test('a newly active composer drains queued inserts before accepting the next direct insert', () => {
  const received: string[] = []
  let active = false
  const off = registerComposerInsertTarget({ conversationId: 31, panel: 'primary', isActive: () => active, apply: p => received.push(p.insertText!) })
  try {
    dispatchComposerInsert({ conversationId: 31, insertText: 'first' })
    active = true
    assert.equal(dispatchComposerInsert({ conversationId: 31, insertText: 'second' }), true)
    flushPendingComposerInserts(31)
    assert.deepEqual(received, ['first', 'second'])
  } finally { off(); clearPendingComposerInserts(31) }
})
