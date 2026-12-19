import assert from 'node:assert/strict'
import { test } from 'vitest'
import { deriveFilePreviewKind, hasWorkspaceConversationSettled, shouldTriggerFocusRevalidate } from '../src/conversation/preview-blob-hooks.js'

test('deriveFilePreviewKind 与 workspace-refresh-model 纯函数契约', () => {
  const img = deriveFilePreviewKind('a.png', 'image/png')
  assert.deepEqual([img.isImage, img.isTextLike], [true, false])
  assert.equal(deriveFilePreviewKind('a.mp4', 'video/mp4').isVideo, true)
  assert.equal(deriveFilePreviewKind('doc.pdf', 'application/pdf').isPdf, true)
  const md = deriveFilePreviewKind('README.md', 'text/markdown')
  assert.deepEqual([md.markdown, md.language, md.isTextLike], [true, 'markdown', true])
  const code = deriveFilePreviewKind('index.ts', 'application/octet-stream')
  assert.deepEqual([code.isTextLike, code.language], [true, 'typescript'])
  const unk = deriveFilePreviewKind('blob', '')
  assert.deepEqual([unk.isTextLike, unk.language], [false, ''])

  assert.equal(hasWorkspaceConversationSettled({}, { id: 1, status: 'idle', completionSeq: 1 }), false)
  assert.equal(hasWorkspaceConversationSettled({ id: 1, status: 'working', completionSeq: 1 }, { id: 2, status: 'idle', completionSeq: 2 }), false)
  assert.equal(hasWorkspaceConversationSettled({ id: 1, status: 'idle', completionSeq: 1 }, { id: 1, status: 'idle', completionSeq: 2 }), true)
  assert.equal(hasWorkspaceConversationSettled({ id: 1, status: 'working', completionSeq: 1 }, { id: 1, status: 'idle', completionSeq: 1 }), true)
  assert.equal(hasWorkspaceConversationSettled({ id: 1, status: 'idle', completionSeq: 1 }, { id: 1, status: 'working', completionSeq: 1 }), false)

  assert.deepEqual([shouldTriggerFocusRevalidate(0, 100), shouldTriggerFocusRevalidate(1000, 1500, 1000), shouldTriggerFocusRevalidate(1000, 2000, 1000)], [true, false, true])
})
