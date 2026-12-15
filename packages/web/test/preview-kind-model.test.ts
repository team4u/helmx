/**
 * 产物 / 工作区文件预览共用模块契约测试（deriveFilePreviewKind / workspace-refresh-model / useRefreshablePreviewBlobLoad）。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { flushMacrotask, flushMicrotasks, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'
import { deriveFilePreviewKind } from '../src/conversation/preview-modal/preview-kind-model.js'
import { useRefreshablePreviewBlobLoad, type RefreshablePreviewBlobState } from '../src/conversation/preview-modal/use-preview-blob-load.js'
import { areBlobBytesEqual, hasWorkspaceConversationSettled, shouldTriggerFocusRevalidate } from '../src/conversation/preview-modal/workspace-refresh-model.js'
import type { FilePreviewLoadState } from '../src/conversation/use-file-preview.js'

afterEach(() => resetHappyDom())

function stubObjectUrls(prefix: string) {
  const origCreate = URL.createObjectURL, origRevoke = URL.revokeObjectURL
  const created: string[] = [], revoked: string[] = []
  let seq = 0
  URL.createObjectURL = ((b: Blob) => { const u = `blob:${prefix}-${++seq}-${b.size}`; created.push(u); return u }) as typeof URL.createObjectURL
  URL.revokeObjectURL = ((u: string) => { revoked.push(u) }) as typeof URL.revokeObjectURL
  return { created, revoked, restore: () => { URL.createObjectURL = origCreate; URL.revokeObjectURL = origRevoke } }
}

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
  assert.equal(areBlobBytesEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3])), true)
  assert.equal(areBlobBytesEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2])), false)
  assert.equal(areBlobBytesEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 9, 3])), false)
})

test('useRefreshablePreviewBlobLoad：加载/切目标回收/abort、显式错误与 SWR 静默重校验', async () => {
  // 1. 正常加载、切换目标回收并 abort、卸载全部回收
  const urls = stubObjectUrls('test')
  const signals: AbortSignal[] = []
  const load = (signal: AbortSignal) => new Promise<Blob>((resolve, reject) => {
    signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
    signals.push(signal)
    setTimeout(() => resolve(new Blob(['hello'], { type: 'text/plain' })), 0)
  })
  const probe: { state: FilePreviewLoadState | null } = { state: null }
  const phases: string[] = []
  function ProbeA({ target }: { target: string }) {
    probe.state = useRefreshablePreviewBlobLoad(target, load).state
    phases.push(probe.state.phase)
    return null
  }
  try {
    await withMountedRoot(React.createElement(ProbeA, { target: 'a' }), async ({ rerender }) => {
      await flushMicrotasks(); await flushMacrotask(5)
      assert.ok(probe.state?.phase === 'loaded' && probe.state.blobUrl === urls.created[0] && urls.created.length === 1)
      await rerender(React.createElement(ProbeA, { target: 'b' }))
      assert.deepEqual(urls.revoked, [urls.created[0]])
      assert.ok(signals.length === 2 && signals[0]!.aborted)
      await flushMacrotask(5)
      assert.ok(probe.state?.phase === 'loaded' && probe.state.blobUrl === urls.created[1])
      assert.deepEqual(phases.filter((p, i) => i === 0 || p !== phases[i - 1]), ['loading', 'loaded', 'loading', 'loaded'])
    })
    assert.deepEqual(urls.revoked, urls.created)
  } finally { urls.restore() }

  // 2. 加载失败显式落 error + SWR 恢复/同字节短路/变更无闪烁替换/失败保旧
  const swrUrls = stubObjectUrls('swr')
  let mode: 'v1' | 'v2' | 'fail' = 'fail'
  const holder: { latest: RefreshablePreviewBlobState | null } = { latest: null }
  const swrPhases: string[] = []
  function ProbeSwr() {
    holder.latest = useRefreshablePreviewBlobLoad('file:1:doc.md', async () => {
      if (mode === 'fail') throw new Error('network error')
      return new Blob([mode === 'v1' ? '# v1' : '# v2 updated'], { type: 'text/markdown' })
    })
    swrPhases.push(holder.latest.state.phase)
    return null
  }
  try {
    await withMountedRoot(React.createElement(ProbeSwr), async () => {
      await flushMicrotasks()
      assert.equal(holder.latest?.state.phase, 'error')
      assert.equal(holder.latest?.state.phase === 'error' ? holder.latest.state.message : '', 'network error')
      assert.deepEqual(swrPhases, ['loading', 'loading', 'error'])

      mode = 'v1'
      assert.deepEqual(await act(async () => holder.latest!.revalidate()), { ok: true, changed: true })
      await flushMicrotasks()
      const afterV1 = holder.latest!
      assert.equal(afterV1.state.phase, 'loaded')
      assert.equal(afterV1.refreshError, null)
      assert.equal(swrUrls.created.length, 1)
      const firstUrl = afterV1.state.phase === 'loaded' ? afterV1.state.blobUrl : ''

      const beforeSame = swrPhases.length
      assert.deepEqual(await act(async () => afterV1.revalidate()), { ok: true, changed: false })
      await flushMicrotasks()
      assert.equal(swrUrls.created.length, 1)
      assert.equal(swrUrls.revoked.length, 0)
      assert.equal(swrPhases.slice(beforeSame).includes('loading'), false)

      mode = 'v2'
      const beforeChange = swrPhases.length
      assert.deepEqual(await act(async () => holder.latest!.revalidate()), { ok: true, changed: true })
      await flushMicrotasks()
      assert.equal(swrUrls.created.length, 2)
      assert.equal(swrPhases.slice(beforeChange).includes('loading'), false)
      assert.deepEqual(swrUrls.revoked, [firstUrl])

      mode = 'fail'
      assert.deepEqual(await act(async () => holder.latest!.revalidate()), { ok: false, changed: false, error: 'network error' })
      await flushMicrotasks()
      const afterFail = holder.latest!
      assert.equal(afterFail.state.phase, 'loaded')
      assert.equal(afterFail.refreshError, 'network error')
      assert.equal(swrUrls.revoked.length, 1)
    })
  } finally { swrUrls.restore() }
})
