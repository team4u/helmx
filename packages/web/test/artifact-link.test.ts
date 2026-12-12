import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { parseArtifactUrl } from '@helmx/plugin-client'
import { actClick, withMountedRoot } from './helpers/dom-harness.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { makeTestStore } from './helpers/store.js'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, React })
const { MarkdownView } = await import('../src/conversation/MarkdownView.js')
const e = React.createElement

describe('artifact-link 纯函数解析与 URL 转换', () => {
  test('parseArtifactUrl：识别 artifact:<id> 合法形态', () => {
    for (const [input, expected] of [
      ['artifact:art_123', 'art_123'],
      ['artifact:8f806786-2425-4dc5-aad0-98f55015384b', '8f806786-2425-4dc5-aad0-98f55015384b'],
      ['artifact:file.tar.gz', 'file.tar.gz'],
      ['artifact:report:v1_final-2', 'report:v1_final-2'],
      ['  artifact:trimmed-id  ', 'trimmed-id'],
    ] as const) {
      assert.equal(parseArtifactUrl(input), expected)
    }
  })

  test('parseArtifactUrl：识别 /api/artifacts/<id>/content(?...)? 接口路径', () => {
    for (const [input, expected] of [
      ['/api/artifacts/art-456/content', 'art-456'],
      ['/api/artifacts/art-456/content?inline=1', 'art-456'],
      [
        '/api/artifacts/8f806786-2425-4dc5-aad0-98f55015384b/content?download=1&token=xyz',
        '8f806786-2425-4dc5-aad0-98f55015384b',
      ],
      ['  /api/artifacts/art-789/content?foo=bar  ', 'art-789'],
    ] as const) {
      assert.equal(parseArtifactUrl(input), expected)
    }
  })

  test('parseArtifactUrl：非法或不匹配 URL 返回 null', () => {
    for (const bad of [
      undefined,
      '',
      '   ',
      'artifact:',
      'artifact:/bad-path',
      'artifact:bad/path/id',
      'artifact:bad?query=1',
      '/api/artifacts//content',
      '/api/artifacts/content',
      'https://example.com/api/artifacts/123/content',
      'https://github.com',
    ]) {
      assert.equal(parseArtifactUrl(bad), null)
    }
  })
})

describe('MarkdownView 产物内联渲染', () => {
  const ssrMd = (text: string, conversationId = 1) =>
    renderToString(e(HostStoreProviders, { value: makeTestStore({}) }, e(MarkdownView, { text, conversationId })))

  test('MarkdownView：[文件名](artifact:<id>) 渲染为 attachment-chip 按钮', () => {
    const html = ssrMd('请查看输出：[数据报告.csv](artifact:art-csv-101)')
    assert.match(html, /<button[^>]*class="attachment-chip"[^>]*title="Click to preview artifact"/)
    assert.match(html, /数据报告\.csv/)
    assert.doesNotMatch(html, /<a href="artifact:/)
  })

  test('MarkdownView：普通外链仍渲染为 <a> 标签', () => {
    const html = ssrMd('访问官网：[Helmx Docs](https://helmx.dev)')
    assert.match(html, /<a href="https:\/\/helmx\.dev"/)
    assert.match(html, /Helmx Docs/)
    assert.doesNotMatch(html, /attachment-chip/)
  })

  test('MarkdownView：![图片标题](artifact:<id>) 渲染产物内联组件骨架', () => {
    const html = ssrMd('流程图预览：\n\n![架构图](artifact:arch-img-202)', 2)
    assert.match(html, /class="attachment-chip"/)
    assert.match(html, /架构图/)
  })

  test('MarkdownView：危险协议链接与未知 scheme 渲染为惰性 <span> 且图片不渲染 <img>', () => {
    const html = ssrMd(
      [
        '[Js](javascript:alert(1))',
        '[Vbs](vbscript:msgbox(1))',
        '[Data](data:text/html,<script>alert(1)</script>)',
        '[Custom](custom:foo)',
        '![Bad](javascript:alert(1))',
      ].join(' '),
    )
    assert.doesNotMatch(html, /<a\b/)
    assert.doesNotMatch(html, /<img\b/)
    for (const forbidden of ['javascript:', 'vbscript:', 'data:text/html', 'custom:foo']) {
      assert.equal(html.includes(forbidden), false)
    }
    for (const label of ['Js', 'Vbs', 'Data', 'Custom']) assert.match(html, new RegExp(`<span>${label}</span>`))
    assert.match(html, /class="attachment-chip"/)
    assert.match(html, /Bad/)
  })

  test('MarkdownView：# 锚点链接不带 target="_blank" 并支持 onLinkClick 拦截', async () => {
    const clicked: Array<{ href: string; defaultPrevented: boolean }> = []
    let defaultPreventedAtBody: boolean | undefined
    const blockRealNavigation = (event: Event): void => {
      defaultPreventedAtBody = event.defaultPrevented
      event.preventDefault()
    }
    document.body.addEventListener('click', blockRealNavigation)
    try {
      await withMountedRoot(
        e(
          HostStoreProviders,
          { value: makeTestStore({}) },
          e(MarkdownView, {
            text: '参见 [#7](#swarm-post-7) 或 [官网](https://helmx.dev)',
            conversationId: 1,
            onLinkClick: (href, event) => {
              if (href.startsWith('#swarm-post-')) event.preventDefault()
              clicked.push({ href, defaultPrevented: event.defaultPrevented })
            },
          }),
        ),
        async ({ host }) => {
          const hashAnchor = host.querySelector<HTMLAnchorElement>('a[href="#swarm-post-7"]')!
          assert.ok(hashAnchor !== null && hashAnchor.getAttribute('target') === null &&
            hashAnchor.getAttribute('rel') === null)

          const extAnchor = host.querySelector<HTMLAnchorElement>('a[href="https://helmx.dev"]')!
          assert.ok(extAnchor !== null && extAnchor.getAttribute('target') === '_blank' &&
            extAnchor.getAttribute('rel') === 'noreferrer noopener')

          await actClick(hashAnchor, {})
          assert.equal(defaultPreventedAtBody, true)
          await actClick(extAnchor, {})
          assert.equal(defaultPreventedAtBody, false)
          assert.deepEqual(clicked, [
            { href: '#swarm-post-7', defaultPrevented: true },
            { href: 'https://helmx.dev', defaultPrevented: false },
          ])
        },
      )
    } finally {
      document.body.removeEventListener('click', blockRealNavigation)
    }
  })

  test('MarkdownView：无 onLinkClick 时点击 GFM 脚注等 # 锚点阻止污染 Hash 路由并在当前正文容器内就近滚动', async () => {
    let defaultPreventedAtBody: boolean | undefined
    const captureBubble = (event: Event): void => {
      defaultPreventedAtBody = event.defaultPrevented
      event.preventDefault()
    }
    document.body.addEventListener('click', captureBubble)
    try {
      const md = '正文引用[^1]。\n\n[^1]: 脚注说明。'
      await withMountedRoot(
        e(
          HostStoreProviders,
          { value: makeTestStore({}) },
          e(
            React.Fragment,
            null,
            e(MarkdownView, { text: md, conversationId: 1 }),
            e(MarkdownView, { text: md, conversationId: 1 }),
          ),
        ),
        async ({ host }) => {
          const bodies = [...host.querySelectorAll('.msg-ai-body')]
          assert.equal(bodies.length, 2)
          const firstFn = bodies[0]!.querySelector<HTMLElement>('#user-content-fn-1')!
          const secondFn = bodies[1]!.querySelector<HTMLElement>('#user-content-fn-1')!
          const firstRef = bodies[0]!.querySelector<HTMLAnchorElement>('a[data-footnote-ref]')!
          const secondRef = bodies[1]!.querySelector<HTMLAnchorElement>('a[data-footnote-ref]')!
          const secondBackref =
            bodies[1]!.querySelector<HTMLAnchorElement>('a.data-footnote-backref[data-footnote-backref]')!
          assert.equal(secondRef.getAttribute('id'), 'user-content-fnref-1')
          assert.equal(secondRef.getAttribute('href'), '#user-content-fn-1')
          assert.equal(secondBackref.getAttribute('href'), '#user-content-fnref-1')
          assert.ok(!secondBackref.textContent!.includes('\u21a9') && secondBackref.querySelector('svg') !== null)

          const scrolled: string[] = []
          firstFn.scrollIntoView = () => scrolled.push('first-fn')
          secondFn.scrollIntoView = () => scrolled.push('second-fn')
          firstRef.scrollIntoView = () => scrolled.push('first-ref')
          secondRef.scrollIntoView = () => scrolled.push('second-ref')

          await actClick(secondRef, {})
          assert.equal(defaultPreventedAtBody, true)
          assert.deepEqual(scrolled, ['second-fn'])

          await actClick(secondBackref, {})
          assert.deepEqual(scrolled, ['second-fn', 'second-ref'])
        },
      )
    } finally {
      document.body.removeEventListener('click', captureBubble)
    }
  })

  test('MarkdownView：标题自动生成确定性 slug id，文内 #锚点 链接就近滚动至当前正文对应标题', async () => {
    const md = [
      '目录：[概览](#Overview) · [架构设计](#架构设计) · [重复节](#架构设计-1)',
      '',
      '## Overview',
      '',
      '### 架构设计',
      '',
      '#### 架构设计',
    ].join('\n')
    await withMountedRoot(
      e(HostStoreProviders, { value: makeTestStore() }, e(MarkdownView, { text: md, conversationId: 1 })),
      async ({ host }) => {
        const [h2, h3, h4] = ['h2', 'h3', 'h4'].map((tag) => host.querySelector<HTMLElement>(tag)!)
        assert.deepEqual([h2!.id, h3!.id, h4!.id], ['overview', '架构设计', '架构设计-1'])

        const scrolled: Array<{ id: string; block?: ScrollLogicalPosition }> = []
        for (const el of [h2!, h3!, h4!]) {
          el.scrollIntoView = ((opts?: ScrollIntoViewOptions | boolean) => {
            scrolled.push({ id: el.id, block: typeof opts === 'object' ? opts.block : undefined })
          }) as typeof el.scrollIntoView
        }
        const links = [...host.querySelectorAll<HTMLAnchorElement>('a[href^="#"]')]
        assert.equal(links.length, 3)
        for (const link of links) await actClick(link, {})
        assert.deepEqual(scrolled, [
          { id: 'overview', block: 'start' },
          { id: '架构设计', block: 'start' },
          { id: '架构设计-1', block: 'start' },
        ])
      },
    )
  })
})
