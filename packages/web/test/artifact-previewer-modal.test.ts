/**
 * ArtifactPreviewModal 插件预览器闭环测试（真实 DOM + happy-dom）。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test, onTestFinished } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import {
  PREVIEW_TOOLBAR_SLOT,
  type ArtifactMetadata,
  type ConversationSummary,
  type PreviewToolbarSlotProps,
} from '@helmx/protocol'
import { ArtifactPreviewModal } from '../src/conversation/ArtifactPreviewModal.js'
import { FilePreviewBody } from '../src/conversation/FilePreviewBody.js'
import { seedPluginClientModule } from '../src/lib/plugin-client.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'
import { actClick, flushMacrotask, withMountedRoot, type MountedDomRoot } from './helpers/dom-harness.js'
import { jsonOk, withFetchStub } from './helpers/fetch-stub.js'
import { makeConversation, makePlugin } from './helpers/fixtures.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { readHostStyles } from './helpers/host-styles.js'
import { makeTestStore } from './helpers/store.js'

const e = React.createElement
Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })

interface TestArtifact {
  id: string
  name?: string
  mimeType?: string
  bytes: Uint8Array
}

const makeArtifact = (id: string, bytes: Uint8Array, name?: string, mimeType?: string): TestArtifact => ({
  id,
  name,
  mimeType,
  bytes,
})
const utf8 = (s: string) => new TextEncoder().encode(s)

function installObjectUrlShim(): { active: () => string[]; created: () => string[] } {
  const origCreate = URL.createObjectURL
  const origRevoke = URL.revokeObjectURL
  const created: string[] = []
  const live = new Set<string>()
  let seq = 0
  URL.createObjectURL = (() => {
    const url = `blob:helmx-test-${++seq}`
    created.push(url)
    live.add(url)
    return url
  }) as typeof URL.createObjectURL
  URL.revokeObjectURL = ((url: string) => {
    live.delete(url)
  }) as typeof URL.revokeObjectURL
  onTestFinished(() => {
    URL.createObjectURL = origCreate
    URL.revokeObjectURL = origRevoke
  })
  return { active: () => [...live], created: () => [...created] }
}

const artifactFetch = (artifacts: TestArtifact[]): typeof fetch =>
  async (input) => {
    const raw = String(input)
    if (raw.startsWith('/api/plugins/')) return new Response(
      '',
      { status: 200, headers: { 'x-helmx-client-hash': 'seeded' } },
    )
    const match = /^\/api\/artifacts\/([^/]+)\/content/.exec(raw)
    if (match !== null) {
      const artifact = artifacts.find((a) => a.id === decodeURIComponent(match[1]!))
      if (artifact === undefined) return new Response('not found', { status: 404 })
      const blob =
        artifact.mimeType !== undefined
          ? new Blob([artifact.bytes as BlobPart], { type: artifact.mimeType })
          : new Blob([artifact.bytes as BlobPart])
      return new Response(blob, { status: 200 })
    }
    return jsonOk([])
  }

const artifactMeta = (a: TestArtifact, conversationId: number): ArtifactMetadata => ({
  id: a.id,
  conversationId,
  kind: 'upload',
  name: a.name ?? '',
  path: `artifacts/${conversationId}/${a.name ?? a.id}`,
  mimeType: a.mimeType ?? '',
  size: a.bytes.byteLength,
  createdAt: 1767225600000,
})

const buildStore = (over: {
  conversations?: ConversationSummary[]
  artifacts?: TestArtifact[]
  conversationId?: number
  asyncMeta?: boolean
}): HelmxExternalStore => {
  const cid = over.conversationId ?? 7
  const metas = (over.artifacts ?? []).map((a) => artifactMeta(a, cid))
  return makeTestStore({
    uiContributions: [],
    conversations: over.conversations ?? [makeConversation(cid, { title: `会话 ${cid}` })],
    conversationArtifacts: over.asyncMeta === true ? {} : { [cid]: metas },
  })
}

const modalEl = (store: HelmxExternalStore, artifactId: string, conversationId?: number) =>
  e(
    HostStoreProviders,
    { value: store },
    e(ArtifactPreviewModal, { artifactId, conversationId, onClose: () => {}, inline: true }),
  )

const flush = async (): Promise<void> => {
  for (let i = 0; i < 8; i += 1) await flushMacrotask(0)
}

async function withModal(
  artifacts: TestArtifact[],
  store: HelmxExternalStore,
  artifactId: string,
  fn: (m: MountedDomRoot & { rerenderArtifact: (nextId: string) => Promise<void> }) => Promise<void>,
  cid = 7,
): Promise<void> {
  await withFetchStub(artifactFetch(artifacts), async () => {
    await withMountedRoot(modalEl(store, artifactId, cid), async (m) => {
      await flush()
      await fn({ ...m, rerenderArtifact: (nextId) => m.rerender(modalEl(store, nextId, cid)) })
    })
  })
}

test('Markdown 富文本预览复用会话大纲：显示章节数量并精确滚动到标题', async () => {
  installObjectUrlShim()
  const md = makeArtifact(
    'art-outline',
    utf8('# 总览\n\n正文\n\n## 安装\n\n安装步骤\n\n### 验证\n\n验证步骤'),
    'guide.md',
    'text/markdown',
  )
  await withModal([md], buildStore({ artifacts: [md] }), 'art-outline', async () => {
    const seg = document.querySelector<HTMLElement>('.helmx-tabs-segmented.helmx-tabs-sm')!
    const trigger = document.querySelector<HTMLButtonElement>('.conversation-outline-trigger')!
    assert.ok(seg !== null && trigger !== null)
    assert.ok((seg.compareDocumentPosition(trigger) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0)
    assert.match(trigger.textContent ?? '', /3/)

    await actClick(trigger)
    const options = [...document.querySelectorAll<HTMLButtonElement>('.conversation-outline-item')]
    assert.equal(options.length, 3)
    const installOpt = options.find((o) => (o.textContent ?? '').includes('安装'))!
    assert.ok(installOpt !== undefined)

    const scrolled: HTMLElement[] = []
    const origScroll = HTMLElement.prototype.scrollIntoView
    HTMLElement.prototype.scrollIntoView = function () {
      scrolled.push(this)
    }
    try {
      await actClick(installOpt)
      const last = scrolled.at(-1)!
      assert.ok(last !== undefined)
      assert.equal(last.tagName.toLowerCase(), 'h2')
      assert.equal(last.dataset.headingIndex, '1')

      const sourceTab = [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((el) =>
        el.textContent?.includes('Source'),
      )!
      assert.ok(sourceTab !== undefined)
      await act(async () => {
        sourceTab.dispatchEvent(new MouseEvent('mousedown', { button: 0, bubbles: true }))
        sourceTab.click()
      })
      await flush()

      const sourceSeg = document.querySelector<HTMLElement>('.helmx-tabs-segmented')!
      const sourceTrigger = document.querySelector<HTMLButtonElement>('.conversation-outline-trigger')!
      assert.ok(sourceSeg !== null && sourceTrigger !== null)
      assert.ok((sourceSeg.compareDocumentPosition(sourceTrigger) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0)

      const line5 = document.querySelector<HTMLElement>('.code-line[data-line="5"]')!
      assert.ok(line5 !== null)

      await actClick(sourceTrigger)
      await flush()
      const srcInstall = [...document.querySelectorAll<HTMLButtonElement>('.conversation-outline-item')].find((o) =>
        (o.textContent ?? '').includes('安装'),
      )!
      assert.ok(srcInstall !== undefined)
      await actClick(srcInstall)
      await flush()
      assert.ok(scrolled.at(-1) === line5)
    } finally {
      HTMLElement.prototype.scrollIntoView = origScroll
    }
  })
})

test('切产物竞态：旧 blob/text/name 不混入新产物 + ObjectURL 回收', async () => {
  const shim = installObjectUrlShim()
  const csv = makeArtifact('art-a', utf8('a,b\n1,2'), 'a.csv', 'text/csv')
  const json = makeArtifact('art-b', utf8('{"x":1}'), 'b.json', 'application/json')
  await withModal([csv, json], buildStore({ artifacts: [csv, json] }), 'art-a', async ({ rerenderArtifact }) => {
    assert.match(document.body.textContent ?? '', /a\.csv/)
    await rerenderArtifact('art-b')
    await flush()
    assert.match(document.body.textContent ?? '', /b\.json/)
    assert.doesNotMatch(document.body.textContent ?? '', /a\.csv/)
    assert.doesNotMatch(document.body.textContent ?? '', /a,b/)
    assert.ok(shim.created().length >= 2)
    assert.equal(shim.active().length, 1)
  })
  assert.equal(shim.active().length, 0)
})

test('文本超 1MiB：默认渲染显式超限说明（不截断伪装）', async () => {
  installObjectUrlShim()
  const big = makeArtifact('art-big', new Uint8Array(1024 * 1024 + 10), 'big.json', 'application/json')
  await withModal([big], buildStore({ artifacts: [big] }), 'art-big', async () => {
    assert.match(document.body.textContent ?? '', /1\s*MiB|preview limit|过大/i)
  })
})

test('ArtifactPreviewModal switches UI copy between en and zh-CN', async () => {
  installObjectUrlShim()
  const md = makeArtifact('art-i18n', utf8('# Hello\n\nBody'), 'notes.md', 'text/markdown')
  const store = buildStore({ artifacts: [md] })
  store.setLocale('zh-CN')
  try {
    await withModal([md], store, 'art-i18n', async ({ rerenderArtifact }) => {
      assert.equal(document.querySelector('[role="dialog"]')?.getAttribute('aria-label'), '产物预览：notes.md')
      assert.ok(document.querySelector('button[aria-label="关闭预览"]') !== null)
      for (const re of [/富文本/, /源码/, /复制/, /下载/]) assert.match(document.body.textContent ?? '', re)

      await act(async () => store.setLocale('en'))
      await rerenderArtifact('art-i18n')
      await flush()
      assert.equal(document.querySelector('[role="dialog"]')?.getAttribute('aria-label'), 'Artifact preview: notes.md')
      assert.ok(document.querySelector('button[aria-label="Close preview"]') !== null)
      for (const re of [/Rich text/, /Source/, /Copy/, /Download/]) assert.match(document.body.textContent ?? '', re)
    })
  } finally {
    localStorage.removeItem('helmx:locale')
  }
})

test('Markdown 产物预览期间元数据对象引用刷新时不卸载 MarkdownView 且保留滚动位置；深链命名后到仍正常解码', async () => {
  installObjectUrlShim()
  const md = makeArtifact('art-stable-scroll', utf8('# 标题一\n\n第一段\n\n## 标题二\n\n第二段'), 'doc.md', 'text/markdown')
  const extra = makeArtifact('art-extra', utf8('other'), 'other.txt', 'text/plain')
  const store = buildStore({ artifacts: [md] })
  await withModal([md, extra], store, 'art-stable-scroll', async ({ rerenderArtifact }) => {
    const modalBody = document.querySelector<HTMLElement>('.preview-modal-body')!
    const previewBefore = document.querySelector<HTMLElement>('.artifact-markdown-preview')!
    assert.ok(modalBody !== null && previewBefore !== null)
    modalBody.scrollTop = 240
    assert.equal(modalBody.scrollTop, 240)

    store.setConversationArtifacts({ 7: [artifactMeta(md, 7), artifactMeta(extra, 7)] })
    await rerenderArtifact('art-stable-scroll')
    await flush()
    assert.ok(document.querySelector<HTMLElement>('.artifact-markdown-preview') === previewBefore)
    assert.equal(modalBody.scrollTop, 240)
    assert.ok(document.querySelector('.preview-modal-code') === null)
  })

  const lateMd = makeArtifact('art-late-md', utf8('# 延迟识别\n\n内容'), 'late.md', 'application/octet-stream')
  const lateStore = buildStore({ artifacts: [lateMd], asyncMeta: true })
  await withModal([lateMd], lateStore, 'art-late-md', async ({ rerenderArtifact }) => {
    assert.ok(document.querySelector('.artifact-markdown-preview') === null)
    lateStore.setConversationArtifacts({ 7: [artifactMeta(lateMd, 7)] })
    await rerenderArtifact('art-late-md')
    await flush()
    const latePreview = document.querySelector('.artifact-markdown-preview')
    assert.ok(latePreview !== null)
    assert.match(latePreview.textContent ?? '', /延迟识别/)
  })
})

test('产物 Markdown 预览复用会话回合同一套样式与字体计算契约', async () => {
  installObjectUrlShim()
  const md = makeArtifact('art-style-parity', utf8('# 标题一\n\n## 标题二\n\n正文与 `inline` 代码'), 'parity.md', 'text/markdown')
  const styleEl = document.createElement('style')
  styleEl.textContent = readHostStyles()
  document.head.appendChild(styleEl)
  const convRef = document.createElement('div')
  convRef.className = 'msg-ai-block'
  convRef.innerHTML = '<div class="msg-ai-body"><h1>标题一</h1><h2>标题二</h2><p>正文与 <code>inline</code></p></div>'
  document.body.appendChild(convRef)

  try {
    await withModal([md], buildStore({ artifacts: [md] }), 'art-style-parity', async () => {
      const convBody = convRef.querySelector('.msg-ai-body')!
      const previewBody = document.querySelector('.artifact-markdown-preview .msg-ai-body')!
      assert.equal(getComputedStyle(previewBody).fontFamily, getComputedStyle(convBody).fontFamily)
      assert.equal(getComputedStyle(previewBody).fontSize, getComputedStyle(convBody).fontSize)
      assert.equal(getComputedStyle(previewBody).lineHeight, getComputedStyle(convBody).lineHeight)
      assert.equal(getComputedStyle(previewBody).fontSize, '15px')
      for (const sel of ['h1', 'h2', 'code']) {
        assert.equal(
          getComputedStyle(previewBody.querySelector(sel)!).fontSize,
          getComputedStyle(convBody.querySelector(sel)!).fontSize,
        )
      }
      assert.equal(
        getComputedStyle(previewBody.querySelector('code')!).fontFamily,
        getComputedStyle(convBody.querySelector('code')!).fontFamily,
      )
    })
  } finally {
    styleEl.remove()
    convRef.remove()
  }
})

test('FilePreviewBody：textState="binary"（含文本类文件解码失败回退）显示明确不支持在线预览提示而非卡在读取中', async () => {
  const store = buildStore({ artifacts: [] })
  await withMountedRoot(
    e(
      HostStoreProviders,
      { value: store },
      e(FilePreviewBody, {
        name: 'corrupt.md',
        mime: 'text/markdown',
        blobUrl: 'blob:test-binary',
        text: null,
        textState: 'binary',
        isTextLike: true,
        markdown: true,
        view: 'rich',
        language: 'markdown',
        markdownPreviewRef: React.createRef<HTMLDivElement>(),
      }),
    ),
    async ({ host }) => {
      const callout = host.querySelector('.callout')
      assert.ok(callout !== null)
      assert.match(callout.textContent ?? '', /no inline preview|暂不支持在线预览/i)
      assert.ok(host.querySelector('.preview-modal-code') === null)
    },
  )

  installObjectUrlShim()
  const brokenBlob = new Blob([new Uint8Array([0xff, 0xfe, 0x00])], { type: 'text/plain' })
  brokenBlob.text = () => Promise.reject(new Error('decode failed'))
  const brokenMeta = artifactMeta(
    makeArtifact('art-broken-text', new Uint8Array([0xff, 0xfe, 0x00]), 'broken.txt', 'text/plain'),
    7,
  )
  const brokenStore = buildStore({ artifacts: [] })
  brokenStore.setConversationArtifacts({ 7: [brokenMeta] })
  await withFetchStub(
    async (input) =>
      String(input).includes('/api/artifacts/art-broken-text')
        ? ({
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'text/plain' }),
          blob: async () => brokenBlob,
        } as unknown as Response)
        : new Response('not found', { status: 404 }),
    async () => {
      await withMountedRoot(modalEl(brokenStore, 'art-broken-text', 7), async () => {
        await flush()
        const modalCallout = document.querySelector('.preview-modal-body .callout')
        assert.ok(modalCallout !== null)
        assert.match(modalCallout.textContent ?? '', /no inline preview|暂不支持在线预览/i)
        assert.ok(document.querySelector('.preview-modal-code') === null)
      })
    },
  )
})

test('PreviewModalShell 分流文档工具条与纯媒体顶栏、锁定标题单行省略链并支持失败重试', async () => {
  installObjectUrlShim()
  const md = makeArtifact(
    'art-layout-md',
    utf8('# 标题一\n\n正文'),
    'very-long-architecture-report-name-for-docked-preview.md',
    'text/markdown',
  )
  const csv = makeArtifact('art-layout-csv', utf8('col1,col2\n1,2'), 'metrics.csv', 'text/csv')
  const styleEl = document.createElement('style')
  styleEl.textContent = readHostStyles()
  document.head.appendChild(styleEl)

  try {
    await withModal([md, csv], buildStore({ artifacts: [md, csv] }), 'art-layout-md', async ({ rerenderArtifact }) => {
      const header = document.querySelector<HTMLElement>('.preview-modal .helmx-modal-header')!
      const toolbar = document.querySelector<HTMLElement>('.preview-modal .helmx-modal-toolbar')!
      const titleRow = document.querySelector<HTMLElement>('.preview-modal .helmx-modal-title-row')!
      const titleEl = document.querySelector<HTMLElement>('.preview-modal .preview-modal-title')!
      assert.ok(header !== null && toolbar !== null && titleRow !== null && titleEl !== null)
      assert.ok(header.querySelector('.helmx-modal-header-tools') === null)
      const paneToolbar = toolbar.querySelector<HTMLElement>('.helmx-pane-toolbar[role="toolbar"]')!
      const startSlot = paneToolbar?.querySelector<HTMLElement>('.helmx-pane-toolbar-start')!
      const actionsSlot = paneToolbar?.querySelector<HTMLElement>('.helmx-pane-toolbar-actions')!
      assert.ok(startSlot !== null && actionsSlot !== null)
      assert.ok(startSlot.querySelector('.helmx-tabs-segmented') !== null)
      assert.ok(startSlot.querySelector('.conversation-outline-trigger') !== null)
      assert.ok(
        actionsSlot.querySelector(
          'button[aria-label="Copy"] .pane-action-label, button[aria-label="复制"] .pane-action-label'
        ) !== null
      )
      assert.ok(
        actionsSlot.querySelector(
          'button[aria-label="Download"] .pane-action-label, button[aria-label="下载"] .pane-action-label'
        ) !== null
      )

      const ts = getComputedStyle(titleEl)
      assert.equal(ts.display, 'block')
      assert.equal(ts.overflowX, 'clip')
      assert.notEqual(ts.overflowY, 'hidden')
      assert.equal(ts.textOverflow, 'ellipsis')
      assert.equal(ts.whiteSpace, 'nowrap')
      assert.equal(getComputedStyle(titleRow).flexWrap, 'nowrap')

      await rerenderArtifact('art-layout-csv')
      await flush()
      assert.ok(document.querySelector('.preview-modal .helmx-modal-toolbar') === null)
      assert.ok(
        document.querySelector(
          '.preview-modal .helmx-modal-header-tools button[aria-label="Download"] .pane-action-label, .preview-modal .helmx-modal-header-tools button[aria-label="下载"] .pane-action-label',
        ) !== null,
      )
    })
  } finally {
    styleEl.remove()
  }

  let attempt = 0
  const retryStore = buildStore({ artifacts: [] })
  retryStore.setConversationArtifacts({ 7: [artifactMeta(
    makeArtifact('art-retry-md', new Uint8Array([1, 2, 3]), 'retry.md', 'text/markdown'),
    7,
  )] })
  await withFetchStub(
    async (input) => {
      if (String(input).includes('/api/artifacts/art-retry-md/content')) {
        attempt += 1
        return attempt === 1
          ? jsonOk({ error: 'temporary upstream error' }, 500)
          : new Response(new Blob(['# 恢复成功\n\n已重载'], { type: 'text/markdown' }), { status: 200 })
      }
      return jsonOk([])
    },
    async () => {
      await withMountedRoot(modalEl(retryStore, 'art-retry-md', 7), async () => {
        await flush()
        const retryBtn = document.querySelector<HTMLButtonElement>('.preview-modal-error-row button')!
        assert.ok(retryBtn !== null)
        assert.match(retryBtn.textContent ?? '', /Retry|重试/)
        await actClick(retryBtn)
        await flush()
        assert.equal(attempt, 2)
        assert.ok(document.querySelector('.preview-modal-error-row') === null)
        assert.match(document.querySelector('.artifact-markdown-preview')?.textContent ?? '', /恢复成功/)
      })
    },
  )
})

test('ArtifactPreviewModal mounts PREVIEW_TOOLBAR_SLOT with PreviewToolbarSlotProps and removes it cleanly when plugin is disabled', async () => {
  installObjectUrlShim()
  const md = makeArtifact('art-slot-md', utf8('# Hello\n\nBody'), 'hello.md', 'text/markdown')
  const received: PreviewToolbarSlotProps[] = []
  seedPluginClientModule('demo-notes', 'preview-action.tsx', {
    SaveStub: (props: PreviewToolbarSlotProps) => {
      received.push(props)
      return props.markdown && props.loaded
        ? e('button', { type: 'button', 'data-preview-slot-probe': props.source.kind }, `Save ${props.name}`)
        : null
    },
  })
  const store = makeTestStore({
    conversations: [makeConversation(7, { title: '会话 7' })],
    conversationArtifacts: { 7: [artifactMeta(md, 7)] },
    plugins: [makePlugin({
      id: 'demo-notes',
      name: 'Demo Notes',
      version: '0.0.0',
      clientHashes: { 'preview-action.tsx': 'seeded' },
    })],
    uiContributions: [
      {
        pluginId: 'demo-notes',
        surface: 'plugin.slot',
        spec: {
          id: 'preview-save-stub',
          target: PREVIEW_TOOLBAR_SLOT,
          client: { module: 'preview-action.tsx', export: 'SaveStub' },
        },
      },
    ],
  })

  await withModal([md], store, 'art-slot-md', async () => {
    const btn = document.querySelector<HTMLButtonElement>('[data-preview-slot-probe="artifact"]')!
    assert.ok(btn !== null)
    assert.equal(btn.textContent, 'Save hello.md')
    const last = received.at(-1)
    assert.deepEqual(last?.source, { kind: 'artifact', artifactId: 'art-slot-md', conversationId: 7 })
    assert.equal(last?.markdown, true)
    assert.equal(last?.loaded, true)
    assert.equal(last?.surface, 'modal')

    await act(async () => store.updateLive((s) => ({ ...s, uiContributions: [] })))
    await flush()
    assert.ok(document.querySelector('[data-preview-slot-probe]') === null)
  })
})
