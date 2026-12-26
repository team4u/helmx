/**
 * ArtifactPreviewModal 插件预览器闭环测试（真实 DOM + happy-dom）。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { onTestFinished, test } from 'vitest'
import { act, createElement as e, createRef } from 'react'
import { PREVIEW_TOOLBAR_SLOT, type ArtifactMetadata, type PreviewToolbarSlotProps } from '@helmx/protocol'
import { ArtifactPreviewModal } from '../src/conversation/ArtifactPreviewModal.js'
import { FilePreviewBody } from '../src/conversation/FilePreviewBody.js'
import { seedPluginClientModule } from '../src/lib/plugin-client.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'
import { actClick, type MountedDomRoot } from './helpers/dom-harness.js'
import { clickTab, flushPreview as flush, trackObjectUrls } from './helpers/preview.js'
import { jsonOk, withFetchStub } from './helpers/fetch-stub.js'
import { makeConversation, makePlugin, makeTestStore } from './helpers/fixtures.js'
import { withStoreRoot } from './helpers/host-store.js'
import { readHostStyles } from './helpers/host-styles.js'


interface TestArtifact { id: string; name?: string; mimeType?: string; bytes: Uint8Array }
const mkArt = (id: string, bytes: Uint8Array, name?: string, mimeType?: string): TestArtifact => ({ id, name, mimeType, bytes })
const utf8 = (s: string) => new TextEncoder().encode(s)

function installObjectUrlShim() {
  const shim = trackObjectUrls('helmx-test')
  onTestFinished(shim.restore)
  return shim
}

const artifactMeta = (a: TestArtifact, cid: number): ArtifactMetadata => ({
  id: a.id, conversationId: cid, kind: 'upload', name: a.name ?? '',
  path: `artifacts/${cid}/${a.name ?? a.id}`, mimeType: a.mimeType ?? '', size: a.bytes.byteLength, createdAt: 1767225600000,
})

const buildStore = (artifacts: TestArtifact[], asyncMeta = false, cid = 7) =>
  makeTestStore({
    uiContributions: [],
    conversations: [makeConversation(cid, { title: `会话 ${cid}` })],
    conversationArtifacts: asyncMeta ? {} : { [cid]: artifacts.map((a) => artifactMeta(a, cid)) },
  })

const artifactFetch = (artifacts: TestArtifact[]): typeof fetch => async (input) => {
  const raw = String(input)
  if (raw.startsWith('/api/plugins/')) return new Response('', { status: 200, headers: { 'x-helmx-client-hash': 'seeded' } })
  const m = /^\/api\/artifacts\/([^/]+)\/content/.exec(raw)
  if (m !== null) {
    const a = artifacts.find((x) => x.id === decodeURIComponent(m[1]!))
    if (!a) return new Response('not found', { status: 404 })
    return new Response(new Blob([a.bytes as BlobPart], a.mimeType ? { type: a.mimeType } : undefined), { status: 200 })
  }
  return jsonOk([])
}

async function withModal(
  artifacts: TestArtifact[] | typeof fetch,
  store: HelmxExternalStore,
  artifactId: string,
  fn: (m: MountedDomRoot & { rerenderArtifact: (id: string) => Promise<void> }) => Promise<void>,
  cid = 7,
) {
  const modal = (id: string) => e(ArtifactPreviewModal, { artifactId: id, conversationId: cid, onClose: () => {}, inline: true })
  const fetch = typeof artifacts === 'function' ? artifacts : artifactFetch(artifacts)
  await withFetchStub(fetch, () => withStoreRoot(store, modal(artifactId), async m => {
    await flush()
    await fn({ ...m, rerenderArtifact: async id => {
      await m.rerender(modal(id))
      await flush()
    } })
  }))
}

test('Markdown 富文本与源码大纲定位、切产物竞态/URL 回收、1MiB 超限、en/zh-CN 切换', async () => {
  const shim = installObjectUrlShim()
  // 1. 富文本 & 源码大纲定位
  const md = mkArt('art-outline', utf8('# 总览\n\n正文\n\n## 安装\n\n安装步骤\n\n### 验证\n\n验证步骤'), 'guide.md', 'text/markdown')
  await withModal([md], buildStore([md]), 'art-outline', async () => {
    const seg = document.querySelector<HTMLElement>('.helmx-tabs-segmented.helmx-tabs-sm')!
    const trigger = document.querySelector<HTMLButtonElement>('.conversation-outline-trigger')!
    assert.ok(seg && trigger && (seg.compareDocumentPosition(trigger) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0 && trigger.textContent === 'Outline')
    await actClick(trigger)
    const opts = [...document.querySelectorAll<HTMLButtonElement>('.conversation-outline-item')]
    assert.equal(opts.length, 3)

    const scrolled: HTMLElement[] = []
    const origScroll = HTMLElement.prototype.scrollIntoView
    HTMLElement.prototype.scrollIntoView = function () { scrolled.push(this) }
    try {
      await actClick(opts.find((o) => (o.textContent ?? '').includes('安装'))!)
      assert.ok(scrolled.at(-1)?.tagName.toLowerCase() === 'h2' && scrolled.at(-1)?.dataset.headingIndex === '1')

      await clickTab(document, 'Source')
      const srcSeg = document.querySelector<HTMLElement>('.helmx-tabs-segmented')!
      const srcTrigger = document.querySelector<HTMLButtonElement>('.conversation-outline-trigger')!
      assert.ok((srcSeg.compareDocumentPosition(srcTrigger) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0)
      const line5 = document.querySelector<HTMLElement>('.code-line[data-line="5"]')!
      await actClick(srcTrigger); await flush()
      await actClick([...document.querySelectorAll<HTMLButtonElement>('.conversation-outline-item')].find((o) => (o.textContent ?? '').includes('安装'))!)
      await flush()
      assert.ok(scrolled.at(-1) === line5)
    } finally { HTMLElement.prototype.scrollIntoView = origScroll }
  })

  // 2. 切产物竞态 + ObjectURL 回收 + 1MiB 超限
  const csv = mkArt('art-a', utf8('a,b\n1,2'), 'a.csv', 'text/csv')
  const json = mkArt('art-b', utf8('{"x":1}'), 'b.json', 'application/json')
  await withModal([csv, json], buildStore([csv, json]), 'art-a', async ({ rerenderArtifact }) => {
    assert.match(document.body.textContent ?? '', /a\.csv/)
    await rerenderArtifact('art-b')
    assert.match(document.body.textContent ?? '', /b\.json/)
    assert.doesNotMatch(document.body.textContent ?? '', /a\.csv|a,b/)
    assert.ok(shim.created().length >= 2 && shim.active().length === 1)
  })
  assert.equal(shim.active().length, 0)

  const big = mkArt('art-big', new Uint8Array(1024 * 1024 + 10), 'big.json', 'application/json')
  await withModal([big], buildStore([big]), 'art-big', async () => {
    assert.match(document.body.textContent ?? '', /1\s*MiB|preview limit|过大/i)
  })

  // 3. en / zh-CN 切换
  const i18nMd = mkArt('art-i18n', utf8('# Hello\n\nBody'), 'notes.md', 'text/markdown')
  const i18nStore = buildStore([i18nMd])
  i18nStore.setLocale('zh-CN')
  try {
    await withModal([i18nMd], i18nStore, 'art-i18n', async ({ rerenderArtifact }) => {
      assert.equal(document.querySelector('[role="dialog"]')?.getAttribute('aria-label'), '产物预览：notes.md')
      assert.ok(document.querySelector('button[aria-label="关闭预览"]') !== null)
      for (const re of [/富文本/, /源码/, /复制/, /下载/]) assert.match(document.body.textContent ?? '', re)
      await act(async () => i18nStore.setLocale('en'))
      await rerenderArtifact('art-i18n')
      assert.equal(document.querySelector('[role="dialog"]')?.getAttribute('aria-label'), 'Artifact preview: notes.md')
      assert.ok(document.querySelector('button[aria-label="Close preview"]') !== null)
      for (const re of [/Rich text/, /Source/, /Copy/, /Download/]) assert.match(document.body.textContent ?? '', re)
    })
  } finally { localStorage.removeItem('helmx:locale') }
})

test('元数据刷新保活滚动、深链延迟解码、样式与会话同源、binary 回退、Shell 工具条分流与失败重试', async () => {
  installObjectUrlShim()
  // 1. 元数据对象引用刷新保活滚动 + 深链延迟识别
  const md = mkArt('art-stable', utf8('# 标题一\n\n第一段\n\n## 标题二\n\n第二段'), 'doc.md', 'text/markdown')
  const extra = mkArt('art-extra', utf8('other'), 'other.txt', 'text/plain')
  const stableStore = buildStore([md])
  await withModal([md, extra], stableStore, 'art-stable', async ({ rerenderArtifact }) => {
    const body = document.querySelector<HTMLElement>('.preview-modal-body')!
    const before = document.querySelector<HTMLElement>('.artifact-markdown-preview')!
    body.scrollTop = 240
    act(() => stableStore.setConversationArtifacts({ 7: [artifactMeta(md, 7), artifactMeta(extra, 7)] }))
    await rerenderArtifact('art-stable')
    assert.ok(document.querySelector('.artifact-markdown-preview') === before && body.scrollTop === 240 && !document.querySelector('.preview-modal-code'))
  })

  const lateMd = mkArt('art-late-md', utf8('# 延迟识别\n\n内容'), 'late.md', 'application/octet-stream')
  const lateStore = buildStore([lateMd], true)
  await withModal([lateMd], lateStore, 'art-late-md', async ({ rerenderArtifact }) => {
    assert.ok(document.querySelector('.artifact-markdown-preview') === null)
    act(() => lateStore.setConversationArtifacts({ 7: [artifactMeta(lateMd, 7)] }))
    await rerenderArtifact('art-late-md')
    assert.match(document.querySelector('.artifact-markdown-preview')?.textContent ?? '', /延迟识别/)
  })

  // 2. 样式与会话同源 + Shell 分流/标题单行省略链
  const parityMd = mkArt('art-parity', utf8('# 标题一\n\n## 标题二\n\n正文与 `inline` 代码'), 'very-long-architecture-report-name-for-docked-preview.md', 'text/markdown')
  const csv = mkArt('art-csv', utf8('col1,col2\n1,2'), 'metrics.csv', 'text/csv')
  const styleEl = document.createElement('style')
  styleEl.textContent = readHostStyles()
  document.head.appendChild(styleEl)
  const convRef = document.createElement('div')
  convRef.className = 'msg-ai-block'
  convRef.innerHTML = '<div class="msg-ai-body"><h1>标题一</h1><h2>标题二</h2><p>正文与 <code>inline</code></p></div>'
  document.body.appendChild(convRef)
  try {
    await withModal([parityMd, csv], buildStore([parityMd, csv]), 'art-parity', async ({ rerenderArtifact }) => {
      const convBody = convRef.querySelector('.msg-ai-body')!
      const prevBody = document.querySelector('.artifact-markdown-preview .msg-ai-body')!
      assert.equal(getComputedStyle(prevBody).fontFamily, getComputedStyle(convBody).fontFamily)
      assert.equal(getComputedStyle(prevBody).fontSize, '15px')
      assert.equal(getComputedStyle(prevBody).lineHeight, getComputedStyle(convBody).lineHeight)
      for (const sel of ['h1', 'h2', 'code']) assert.equal(getComputedStyle(prevBody.querySelector(sel)!).fontSize, getComputedStyle(convBody.querySelector(sel)!).fontSize)
      assert.equal(getComputedStyle(prevBody.querySelector('code')!).fontFamily, getComputedStyle(convBody.querySelector('code')!).fontFamily)

      const header = document.querySelector<HTMLElement>('.preview-modal .helmx-modal-header')!
      const toolbar = document.querySelector<HTMLElement>('.preview-modal .helmx-modal-toolbar')!
      const titleRow = document.querySelector<HTMLElement>('.preview-modal .helmx-modal-title-row')!
      const titleEl = document.querySelector<HTMLElement>('.preview-modal .preview-modal-title')!
      assert.ok(header && toolbar && header.querySelector('button[aria-label="Open in workbench"], button[aria-label="在工作台打开"]'))
      assert.ok(toolbar.querySelector('.helmx-pane-toolbar-start .helmx-tabs-segmented') && toolbar.querySelector('.helmx-pane-toolbar-start .conversation-outline-trigger'))
      assert.ok(toolbar.querySelector('.helmx-pane-toolbar-actions button[aria-label="Copy"] .pane-action-label, .helmx-pane-toolbar-actions button[aria-label="复制"] .pane-action-label'))
      assert.ok(toolbar.querySelector('.helmx-pane-toolbar-actions button[aria-label="Download"] .pane-action-label, .helmx-pane-toolbar-actions button[aria-label="下载"] .pane-action-label'))
      const ts = getComputedStyle(titleEl)
      assert.deepEqual([ts.display, ts.overflowX, ts.textOverflow, ts.whiteSpace, getComputedStyle(titleRow).flexWrap], ['block', 'clip', 'ellipsis', 'nowrap', 'nowrap'])
      assert.notEqual(ts.overflowY, 'hidden')

      await rerenderArtifact('art-csv')
      const csvToolbar = document.querySelector('.preview-modal .helmx-modal-toolbar')!
      assert.ok(csvToolbar.querySelector('button[aria-label="Copy"], button[aria-label="复制"]'))
      assert.ok(csvToolbar.querySelector('button[aria-label="Download"], button[aria-label="下载"]'))
    })
  } finally { styleEl.remove(); convRef.remove() }

  // 3. FilePreviewBody binary & blob.text() 解码失败回退
  await withStoreRoot(buildStore([]), e(FilePreviewBody, {
    name: 'corrupt.md', mime: 'text/markdown', blobUrl: 'blob:test-binary', text: null, textState: 'binary',
    isTextLike: true, markdown: true, view: 'rich', language: 'markdown', markdownPreviewRef: createRef<HTMLDivElement>(),
  }), ({ host }) => {
    assert.match(host.querySelector('.callout')?.textContent ?? '', /no inline preview|暂不支持在线预览/i)
    assert.ok(!host.querySelector('.preview-modal-code'))
  })

  const brokenBlob = new Blob([new Uint8Array([0xff, 0xfe, 0x00])], { type: 'text/plain' })
  brokenBlob.text = () => Promise.reject(new Error('decode failed'))
  const brokenStore = buildStore([mkArt('art-broken', new Uint8Array([0xff, 0xfe, 0x00]), 'broken.txt', 'text/plain')])
  await withModal(async (input) =>
    String(input).includes('/api/artifacts/art-broken')
      ? ({ ok: true, status: 200, headers: new Headers({ 'content-type': 'text/plain' }), blob: async () => brokenBlob } as unknown as Response)
      : new Response('not found', { status: 404 }),
  brokenStore, 'art-broken', async () => {
    assert.match(document.querySelector('.preview-modal-body .callout')?.textContent ?? '', /no inline preview|暂不支持在线预览/i)
    assert.ok(!document.querySelector('.preview-modal-code'))
  })

  // 4. 失败重试恢复
  let attempt = 0
  const retryStore = buildStore([mkArt('art-retry-md', new Uint8Array([1, 2, 3]), 'retry.md', 'text/markdown')])
  await withModal(async (input) => {
    if (String(input).includes('/api/artifacts/art-retry-md/content')) {
      return ++attempt === 1 ? jsonOk({ error: 'temporary upstream error' }, 500) : new Response(new Blob(['# 恢复成功\n\n已重载'], { type: 'text/markdown' }), { status: 200 })
    }
    return jsonOk([])
  }, retryStore, 'art-retry-md', async () => {
    const retryBtn = document.querySelector<HTMLButtonElement>('.preview-modal-error-row button')!
    assert.match(retryBtn.textContent ?? '', /Retry|重试/)
    await actClick(retryBtn); await flush()
    assert.ok(attempt === 2 && !document.querySelector('.preview-modal-error-row') && /恢复成功/.test(document.querySelector('.artifact-markdown-preview')?.textContent ?? ''))
  })
})

test('ArtifactPreviewModal mounts PREVIEW_TOOLBAR_SLOT and removes it cleanly when plugin is disabled', async () => {
  installObjectUrlShim()
  const md = mkArt('art-slot-md', utf8('# Hello\n\nBody'), 'hello.md', 'text/markdown')
  const received: PreviewToolbarSlotProps[] = []
  seedPluginClientModule('demo-notes', 'preview-action.tsx', {
    SaveStub: (props: PreviewToolbarSlotProps) => {
      received.push(props)
      return props.markdown && props.loaded ? e('button', { type: 'button', 'data-preview-slot-probe': props.source.kind }, `Save ${props.name}`) : null
    },
  })
  const store = makeTestStore({
    conversations: [makeConversation(7, { title: '会话 7' })],
    conversationArtifacts: { 7: [artifactMeta(md, 7)] },
    plugins: [makePlugin({ id: 'demo-notes', name: 'Demo Notes', version: '0.0.0', clientHashes: { 'preview-action.tsx': 'seeded' } })],
    uiContributions: [{ pluginId: 'demo-notes', surface: 'plugin.slot', spec: { id: 'preview-save-stub', target: PREVIEW_TOOLBAR_SLOT, client: { module: 'preview-action.tsx', export: 'SaveStub' } } }],
  })
  await withModal([md], store, 'art-slot-md', async () => {
    assert.equal(document.querySelector<HTMLButtonElement>('[data-preview-slot-probe="artifact"]')?.textContent, 'Save hello.md')
    const last = received.at(-1)
    assert.deepEqual(last?.source, { kind: 'artifact', artifactId: 'art-slot-md', conversationId: 7 })
    assert.deepEqual([last?.markdown, last?.loaded, last?.surface], [true, true, 'modal'])
    await act(async () => store.updateLive((s) => ({ ...s, uiContributions: [] })))
    await flush()
    assert.ok(document.querySelector('[data-preview-slot-probe]') === null)
  })
})

test('HTML artifacts open in isolation, opt into scripts and reset to static after source or artifact changes', async () => {
  installObjectUrlShim()
  const { waitForCondition } = await import('./helpers/dom-harness.js')
  const first = mkArt('art-1', utf8('<h1 id="only-inside">First</h1><script>run()</script>'), 'first.html', 'text/html')
  const second = mkArt('art-2', utf8('<h1>Second</h1>'), 'second.htm', 'application/octet-stream')
  const items = [first, second]
  const store = buildStore(items)
  const control = (label: string) => document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)
  await withModal(items, store, first.id, async ({ rerenderArtifact }) => {
    await waitForCondition(() => !!control('Run JavaScript') && !control('Run JavaScript')?.disabled)
    assert.ok(document.querySelector('.html-preview-stage iframe') && !document.querySelector('#only-inside'))
    await actClick(control('Run JavaScript'))
    assert.ok(control('Stop JavaScript'))
    await actClick(control('Hide toolbar'))
    assert.ok(control('Show toolbar') && !control('Stop JavaScript'))
    await actClick(control('Show toolbar'))
    await clickTab(document, 'Source')
    assert.ok(!document.querySelector('iframe') && document.querySelector('.preview-modal-code')?.textContent?.includes('First'))
    await clickTab(document, 'Preview')
    assert.ok(control('Run JavaScript'))
    await actClick(control('Run JavaScript'))
    await rerenderArtifact(second.id)
    await waitForCondition(() => !!control('Run JavaScript') && !control('Run JavaScript')?.disabled)
    await actClick(control('Viewport width'))
    await actClick([...document.querySelectorAll('.html-preview-sizes button')].find(b => b.textContent?.includes('Phone')))
    assert.equal(document.querySelector<HTMLElement>('.html-preview-viewport')?.style.width, '390px')
    await clickTab(document, 'Source')
    assert.ok(document.querySelector('.preview-modal-code')?.textContent?.includes('Second'))
  })
})

test('ZIP artifact switches pages and shows the original source of the selected page', async () => {
  installObjectUrlShim()
  const { zipSync, strToU8 } = await import('fflate')
  const { waitForCondition } = await import('./helpers/dom-harness.js')
  const { openMenuAndClick } = await import('./helpers/dom-interactions.js')
  const file = mkArt('site', zipSync({ 'index.html': strToU8('<a href="a.html">Go</a>'), 'a.html': strToU8('<p>Details</p>') }), 'site.zip', 'application/zip')
  await withModal([file], buildStore([file]), file.id, async () => {
    const picker = () => document.querySelector('button[aria-label="Switch page"]')
    await waitForCondition(() => !!picker() && !!document.querySelector('.html-preview-stage iframe'))
    await actClick(document.querySelector('button[aria-label="Run JavaScript"]'))
    assert.ok(document.querySelector('button[aria-label="Stop JavaScript"]'))
    await openMenuAndClick(picker(), 'a.html')
    await waitForCondition(() => picker()?.getAttribute('title') === 'a.html' && !!document.querySelector('.html-preview-stage iframe'))
    assert.ok(document.querySelector('button[aria-label="Run JavaScript"]'))
    await clickTab(document, 'Source')
    assert.ok(document.querySelector('.preview-modal-code')?.textContent?.includes('Details'))
  })
})
