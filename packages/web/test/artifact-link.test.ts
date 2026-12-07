import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import test, { describe } from 'node:test'
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToString } from 'react-dom/server'
import { parseArtifactUrl } from '@helmx/plugin-client'
import { groupUiContributions } from '../src/lib/types.js'

;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as Record<string, unknown>).React = React
const { MarkdownView } = await import('../src/conversation/MarkdownView.js')
const { HostStoreProviders } = await import('./helpers/host-store.js')
const { makeTestStore } = await import('./helpers/store.js')
type HelmxExternalStore = import('../src/lib/helmx-store.js').HelmxExternalStore

describe('artifact-link 纯函数解析与 URL 转换', { timeout: 60_000 }, () => {
  test('parseArtifactUrl：识别 artifact:<id> 合法形态', () => {
    assert.equal(parseArtifactUrl('artifact:art_123'), 'art_123')
    assert.equal(parseArtifactUrl('artifact:8f806786-2425-4dc5-aad0-98f55015384b'), '8f806786-2425-4dc5-aad0-98f55015384b')
    assert.equal(parseArtifactUrl('artifact:file.tar.gz'), 'file.tar.gz')
    assert.equal(parseArtifactUrl('artifact:report:v1_final-2'), 'report:v1_final-2')
    assert.equal(parseArtifactUrl('  artifact:trimmed-id  '), 'trimmed-id')
  })

  test('parseArtifactUrl：识别 /api/artifacts/<id>/content(?...)? 接口路径', () => {
    assert.equal(parseArtifactUrl('/api/artifacts/art-456/content'), 'art-456')
    assert.equal(parseArtifactUrl('/api/artifacts/art-456/content?inline=1'), 'art-456')
    assert.equal(parseArtifactUrl('/api/artifacts/8f806786-2425-4dc5-aad0-98f55015384b/content?download=1&token=xyz'), '8f806786-2425-4dc5-aad0-98f55015384b')
    assert.equal(parseArtifactUrl('  /api/artifacts/art-789/content?foo=bar  '), 'art-789')
  })

  test('parseArtifactUrl：非法或不匹配 URL 返回 null', () => {
    assert.equal(parseArtifactUrl(undefined), null)
    assert.equal(parseArtifactUrl(''), null)
    assert.equal(parseArtifactUrl('   '), null)
    assert.equal(parseArtifactUrl('artifact:'), null)
    assert.equal(parseArtifactUrl('artifact:/bad-path'), null)
    assert.equal(parseArtifactUrl('artifact:bad/path/id'), null)
    assert.equal(parseArtifactUrl('artifact:bad?query=1'), null)
    assert.equal(parseArtifactUrl('/api/artifacts//content'), null)
    assert.equal(parseArtifactUrl('/api/artifacts/content'), null)
    assert.equal(parseArtifactUrl('https://example.com/api/artifacts/123/content'), null)
    assert.equal(parseArtifactUrl('https://github.com'), null)
  })
})

describe('MarkdownView 产物内联渲染', { timeout: 60_000 }, () => {
  function makeMockStore(activeModalFn?: (modal: unknown) => void): HelmxExternalStore {
    const store = makeTestStore({})
    if (activeModalFn !== undefined) {
      ;(store.actions as unknown as { setActiveModal: (modal: unknown) => void }).setActiveModal = activeModalFn
    }
    return store
  }

  test('MarkdownView：[文件名](artifact:<id>) 渲染为 attachment-chip 按钮', () => {
    const store = makeMockStore()
    const html = renderToString(
      React.createElement(
        HostStoreProviders,
        { value: store },
        React.createElement(MarkdownView, {
          text: '请查看输出：[数据报告.csv](artifact:art-csv-101)',
          conversationId: 1,
        }),
      ),
    )
    assert.match(html, /<button[^>]*class="attachment-chip"[^>]*title="Click to preview artifact"/)
    assert.match(html, /数据报告\.csv/)
    assert.doesNotMatch(html, /<a href="artifact:/)
  })

  test('MarkdownView：普通外链仍渲染为 <a> 标签', () => {
    const store = makeMockStore()
    const html = renderToString(
      React.createElement(
        HostStoreProviders,
        { value: store },
        React.createElement(MarkdownView, {
          text: '访问官网：[Helmx Docs](https://helmx.dev)',
          conversationId: 1,
        }),
      ),
    )
    assert.match(html, /<a href="https:\/\/helmx\.dev"/)
    assert.match(html, /Helmx Docs/)
    assert.doesNotMatch(html, /attachment-chip/)
  })

  test('MarkdownView：![图片标题](artifact:<id>) 渲染产物内联组件骨架', () => {
    const store = makeMockStore()
    const html = renderToString(
      React.createElement(
        HostStoreProviders,
        { value: store },
        React.createElement(MarkdownView, {
          text: '流程图预览：\n\n![架构图](artifact:arch-img-202)',
          conversationId: 2,
        }),
      ),
    )
    // 服务端 SSR 阶段 loading 态直出 attachment-chip 加载骨架
    assert.match(html, /class="attachment-chip"/)
    assert.match(html, /架构图/)
  })

  test('MarkdownView：危险协议链接与未知 scheme 渲染为惰性 <span> 且图片不渲染 <img>', { timeout: 60_000 }, () => {
    const store = makeMockStore()
    const html = renderToString(
      React.createElement(
        HostStoreProviders,
        { value: store },
        React.createElement(MarkdownView, {
          text: [
            '[Js](javascript:alert(1))',
            '[Vbs](vbscript:msgbox(1))',
            '[Data](data:text/html,<script>alert(1)</script>)',
            '[Custom](custom:foo)',
            '![Bad](javascript:alert(1))',
          ].join(' '),
          conversationId: 1,
        }),
      ),
    )
    assert.doesNotMatch(html, /<a\b/)
    assert.doesNotMatch(html, /<img\b/)
    for (const forbidden of ['javascript:', 'vbscript:', 'data:text/html', 'custom:foo']) {
      assert.equal(html.includes(forbidden), false, `SSR output must not contain ${forbidden}`)
    }
    assert.match(html, /<span>Js<\/span>/)
    assert.match(html, /<span>Vbs<\/span>/)
    assert.match(html, /<span>Data<\/span>/)
    assert.match(html, /<span>Custom<\/span>/)
    assert.match(html, /class="attachment-chip"/)
    assert.match(html, /Bad/)
  })

  test('MarkdownView：# 锚点链接不带 target="_blank" 并支持 onLinkClick 拦截', { timeout: 60_000 }, () => {
    const store = makeMockStore()
    const clicked: Array<{ href: string; defaultPrevented: boolean }> = []
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    let defaultPreventedAtBody: boolean | undefined
    const blockRealNavigation = (event: Event): void => {
      defaultPreventedAtBody = event.defaultPrevented
      event.preventDefault()
    }
    document.body.addEventListener('click', blockRealNavigation)
    try {
      act(() => {
        root.render(
          React.createElement(
            HostStoreProviders,
            { value: store },
            React.createElement(MarkdownView, {
              text: '参见 [#7](#swarm-post-7) 或 [官网](https://helmx.dev)',
              conversationId: 1,
              onLinkClick: (href, event) => {
                if (href.startsWith('#swarm-post-')) {
                  event.preventDefault()
                }
                clicked.push({ href, defaultPrevented: event.defaultPrevented })
              },
            }),
          ),
        )
      })

      const hashAnchor = host.querySelector<HTMLAnchorElement>('a[href="#swarm-post-7"]')
      assert.ok(hashAnchor !== null)
      assert.equal(hashAnchor.getAttribute('target'), null, '# 锚点链接不得附加 target="_blank"')
      assert.equal(hashAnchor.getAttribute('rel'), null)

      const extAnchor = host.querySelector<HTMLAnchorElement>('a[href="https://helmx.dev"]')
      assert.ok(extAnchor !== null)
      assert.equal(extAnchor.getAttribute('target'), '_blank')
      assert.equal(extAnchor.getAttribute('rel'), 'noreferrer noopener')

      const hashEv = new MouseEvent('click', { bubbles: true, cancelable: true })
      act(() => {
        hashAnchor.dispatchEvent(hashEv)
      })
      assert.equal(defaultPreventedAtBody, true, 'onLinkClick 调用 preventDefault() 应生效')

      const extEv = new MouseEvent('click', { bubbles: true, cancelable: true })
      act(() => {
        extAnchor.dispatchEvent(extEv)
      })
      assert.equal(defaultPreventedAtBody, false, '未拦截的外链在冒泡到宿主文档前不应被阻止')

      assert.deepEqual(clicked, [
        { href: '#swarm-post-7', defaultPrevented: true },
        { href: 'https://helmx.dev', defaultPrevented: false },
      ])
    } finally {
      document.body.removeEventListener('click', blockRealNavigation)
      act(() => {
        root.unmount()
      })
      host.remove()
    }
  })

  test('MarkdownView：无 onLinkClick 时点击 GFM 脚注等 # 锚点阻止污染 Hash 路由并在当前正文容器内就近滚动', { timeout: 60_000 }, () => {
    const store = makeMockStore()
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    let defaultPreventedAtBody: boolean | undefined
    const captureBubble = (event: Event): void => {
      defaultPreventedAtBody = event.defaultPrevented
      event.preventDefault()
    }
    document.body.addEventListener('click', captureBubble)
    try {
      const md = '正文引用[^1]。\n\n[^1]: 脚注说明。'
      act(() => {
        root.render(
          React.createElement(
            HostStoreProviders,
            { value: store },
            React.createElement(
              React.Fragment,
              null,
              React.createElement(MarkdownView, { text: md, conversationId: 1 }),
              React.createElement(MarkdownView, { text: md, conversationId: 1 }),
            ),
          ),
        )
      })

      const bodies = [...host.querySelectorAll('.msg-ai-body')]
      assert.equal(bodies.length, 2)
      const firstFootnote = bodies[0]!.querySelector<HTMLElement>('#user-content-fn-1')
      const secondFootnote = bodies[1]!.querySelector<HTMLElement>('#user-content-fn-1')
      const firstRef = bodies[0]!.querySelector<HTMLAnchorElement>('a[data-footnote-ref]')
      const secondRef = bodies[1]!.querySelector<HTMLAnchorElement>('a[data-footnote-ref]')
      const secondBackref = bodies[1]!.querySelector<HTMLAnchorElement>('a.data-footnote-backref[data-footnote-backref]')
      assert.ok(firstFootnote !== null && secondFootnote !== null && firstRef !== null && secondRef !== null && secondBackref !== null)
      assert.equal(secondRef.getAttribute('id'), 'user-content-fnref-1', '脚注引用必须保留 id 供双向返回定位')
      assert.equal(secondRef.getAttribute('href'), '#user-content-fn-1')
      assert.equal(secondBackref.getAttribute('href'), '#user-content-fnref-1')
      assert.ok(!secondBackref.textContent!.includes('\u21a9'), '脚注返回链接不得渲染原始 Emoji 箭头')
      assert.ok(secondBackref.querySelector('svg') !== null, '脚注返回链接应使用矢量 HelmxIcon')

      const scrolled: string[] = []
      firstFootnote.scrollIntoView = () => { scrolled.push('first-fn') }
      secondFootnote.scrollIntoView = () => { scrolled.push('second-fn') }
      firstRef.scrollIntoView = () => { scrolled.push('first-ref') }
      secondRef.scrollIntoView = () => { scrolled.push('second-ref') }

      act(() => {
        secondRef.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
      })
      assert.equal(defaultPreventedAtBody, true, '未传 onLinkClick 时 # 锚点也必须 preventDefault 避免破坏 Hash 路由')
      assert.deepEqual(scrolled, ['second-fn'], '多轮对话重复脚注 ID 必须优先滚动到当前 .msg-ai-body 内的目标')

      act(() => {
        secondBackref.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
      })
      assert.deepEqual(scrolled, ['second-fn', 'second-ref'], '点击脚注返回链接应双向滚回当前正文内的引用处')
    } finally {
      document.body.removeEventListener('click', captureBubble)
      act(() => {
        root.unmount()
      })
      host.remove()
    }
  })

  test('MarkdownView：标题自动生成确定性 slug id，文内 #锚点 链接就近滚动至当前正文对应标题', { timeout: 60_000 }, () => {
    const store = makeTestStore()
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    try {
      const md = [
        '目录：[概览](#Overview) · [架构设计](#架构设计) · [重复节](#架构设计-1)',
        '',
        '## Overview',
        '',
        '### 架构设计',
        '',
        '#### 架构设计',
      ].join('\n')
      act(() => {
        root.render(
          React.createElement(
            HostStoreProviders,
            { value: store },
            React.createElement(MarkdownView, { text: md, conversationId: 1 }),
          ),
        )
      })

      const h2 = host.querySelector<HTMLElement>('h2')
      const h3 = host.querySelector<HTMLElement>('h3')
      const h4 = host.querySelector<HTMLElement>('h4')
      assert.ok(h2 !== null && h3 !== null && h4 !== null)
      assert.equal(h2.id, 'overview')
      assert.equal(h3.id, '架构设计')
      assert.equal(h4.id, '架构设计-1')

      const scrolled: Array<{ id: string; block?: ScrollLogicalPosition }> = []
      for (const el of [h2, h3, h4]) {
        el.scrollIntoView = ((opts?: ScrollIntoViewOptions | boolean) => {
          scrolled.push({ id: el.id, block: typeof opts === 'object' ? opts.block : undefined })
        }) as typeof el.scrollIntoView
      }

      const links = [...host.querySelectorAll<HTMLAnchorElement>('a[href^="#"]')]
      assert.equal(links.length, 3)
      for (const link of links) {
        act(() => {
          link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
        })
      }
      assert.deepEqual(scrolled, [
        { id: 'overview', block: 'start' },
        { id: '架构设计', block: 'start' },
        { id: '架构设计-1', block: 'start' },
      ])
    } finally {
      act(() => {
        root.unmount()
      })
      host.remove()
    }
  })
})
