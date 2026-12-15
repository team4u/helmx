import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { parseArtifactUrl } from '@helmx/plugin-client'
import { actClick } from './helpers/dom-harness.js'
import { HostStoreProviders, withStoreRoot } from './helpers/host-store.js'
import { makeTestStore } from './helpers/store.js'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, React })
const { MarkdownView } = await import('../src/conversation/MarkdownView.js')
const e = React.createElement

describe('artifact-link & MarkdownView links/anchors', () => {
  const ssrMd = (text: string, conversationId = 1) =>
    renderToString(e(HostStoreProviders, { value: makeTestStore() }, e(MarkdownView, { text, conversationId })))

  test('parseArtifactUrl：artifact:<id> 与 /api/artifacts/<id>/content 解析及非法拒绝', () => {
    for (const [input, expected] of [
      ['artifact:art_123', 'art_123'],
      ['artifact:8f806786-2425-4dc5-aad0-98f55015384b', '8f806786-2425-4dc5-aad0-98f55015384b'],
      ['artifact:file.tar.gz', 'file.tar.gz'],
      ['artifact:report:v1_final-2', 'report:v1_final-2'],
      ['  artifact:trimmed-id  ', 'trimmed-id'],
      ['/api/artifacts/art-456/content', 'art-456'],
      ['/api/artifacts/art-456/content?inline=1', 'art-456'],
      ['/api/artifacts/8f806786-2425-4dc5-aad0-98f55015384b/content?download=1&token=xyz', '8f806786-2425-4dc5-aad0-98f55015384b'],
      ['  /api/artifacts/art-789/content?foo=bar  ', 'art-789'],
    ] as const) assert.equal(parseArtifactUrl(input), expected)

    for (const bad of [
      undefined, '', '   ', 'artifact:', 'artifact:/bad-path', 'artifact:bad/path/id', 'artifact:bad?query=1',
      '/api/artifacts//content', '/api/artifacts/content', 'https://example.com/api/artifacts/123/content', 'https://github.com',
    ]) assert.equal(parseArtifactUrl(bad), null)
  })

  test('SSR：artifact chip、外链、图片骨架与危险协议降级', () => {
    const art = ssrMd('请查看输出：[数据报告.csv](artifact:art-csv-101)')
    assert.ok(/<button[^>]*class="attachment-chip"[^>]*title="Click to preview artifact"/.test(art) && /数据报告\.csv/.test(art) && !/<a href="artifact:/.test(art))

    const ext = ssrMd('访问官网：[Helmx Docs](https://helmx.dev)')
    assert.ok(/<a href="https:\/\/helmx\.dev"/.test(ext) && /Helmx Docs/.test(ext) && !/attachment-chip/.test(ext))

    const img = ssrMd('流程图预览：\n\n![架构图](artifact:arch-img-202)', 2)
    assert.ok(/class="attachment-chip"/.test(img) && /架构图/.test(img))

    const unsafe = ssrMd('[Js](javascript:alert(1)) [Vbs](vbscript:msgbox(1)) [Data](data:text/html,<script>alert(1)</script>) [Custom](custom:foo) ![Bad](javascript:alert(1))')
    assert.ok(!/<a\b|<img\b/.test(unsafe))
    for (const f of ['javascript:', 'vbscript:', 'data:text/html', 'custom:foo']) assert.equal(unsafe.includes(f), false)
    for (const l of ['Js', 'Vbs', 'Data', 'Custom']) assert.match(unsafe, new RegExp(`<span>${l}</span>`))
    assert.ok(/class="attachment-chip"/.test(unsafe) && /Bad/.test(unsafe))
  })

  test('DOM：# 锚点 onLinkClick 拦截、GFM 脚注就近滚动与标题 slug 确定性滚动', async () => {
    const clicked: Array<{ href: string; defaultPrevented: boolean }> = []
    let bodyPrevented: boolean | undefined
    const onBodyClick = (ev: Event) => { bodyPrevented = ev.defaultPrevented; ev.preventDefault() }
    document.body.addEventListener('click', onBodyClick)
    try {
      await withStoreRoot(makeTestStore(), e(MarkdownView, {
        text: '参见 [#7](#swarm-post-7) 或 [官网](https://helmx.dev)',
        conversationId: 1,
        onLinkClick: (href, ev) => { if (href.startsWith('#swarm-post-')) ev.preventDefault(); clicked.push({ href, defaultPrevented: ev.defaultPrevented }) },
      }), async ({ host }) => {
        const hashA = host.querySelector<HTMLAnchorElement>('a[href="#swarm-post-7"]')!
        const extA = host.querySelector<HTMLAnchorElement>('a[href="https://helmx.dev"]')!
        assert.ok(hashA.getAttribute('target') === null && hashA.getAttribute('rel') === null)
        assert.ok(extA.getAttribute('target') === '_blank' && extA.getAttribute('rel') === 'noreferrer noopener')
        await actClick(hashA, {}); assert.equal(bodyPrevented, true)
        await actClick(extA, {}); assert.equal(bodyPrevented, false)
        assert.deepEqual(clicked, [{ href: '#swarm-post-7', defaultPrevented: true }, { href: 'https://helmx.dev', defaultPrevented: false }])
      })

      const fnMd = '正文引用[^1]。\n\n[^1]: 脚注说明。'
      await withStoreRoot(makeTestStore(), e(React.Fragment, null, e(MarkdownView, { text: fnMd, conversationId: 1 }), e(MarkdownView, { text: fnMd, conversationId: 1 })), async ({ host }) => {
        const bodies = [...host.querySelectorAll('.msg-ai-body')]
        const fn1 = bodies[0]!.querySelector<HTMLElement>('#user-content-fn-1')!
        const fn2 = bodies[1]!.querySelector<HTMLElement>('#user-content-fn-1')!
        const ref1 = bodies[0]!.querySelector<HTMLAnchorElement>('a[data-footnote-ref]')!
        const ref2 = bodies[1]!.querySelector<HTMLAnchorElement>('a[data-footnote-ref]')!
        const back2 = bodies[1]!.querySelector<HTMLAnchorElement>('a.data-footnote-backref[data-footnote-backref]')!
        assert.deepEqual([ref2.getAttribute('id'), ref2.getAttribute('href'), back2.getAttribute('href')], ['user-content-fnref-1', '#user-content-fn-1', '#user-content-fnref-1'])
        assert.ok(!back2.textContent!.includes('\u21a9') && back2.querySelector('svg') !== null)
        const scrolled: string[] = []
        fn1.scrollIntoView = () => scrolled.push('first-fn'); fn2.scrollIntoView = () => scrolled.push('second-fn')
        ref1.scrollIntoView = () => scrolled.push('first-ref'); ref2.scrollIntoView = () => scrolled.push('second-ref')
        await actClick(ref2, {}); assert.ok(bodyPrevented && scrolled[0] === 'second-fn')
        await actClick(back2, {}); assert.deepEqual(scrolled, ['second-fn', 'second-ref'])
      })
    } finally { document.body.removeEventListener('click', onBodyClick) }

    const slugMd = '目录：[概览](#Overview) · [架构设计](#架构设计) · [重复节](#架构设计-1)\n\n## Overview\n\n### 架构设计\n\n#### 架构设计'
    await withStoreRoot(makeTestStore(), e(MarkdownView, { text: slugMd, conversationId: 1 }), async ({ host }) => {
      const hs = ['h2', 'h3', 'h4'].map((t) => host.querySelector<HTMLElement>(t)!)
      assert.deepEqual(hs.map((x) => x.id), ['overview', '架构设计', '架构设计-1'])
      const scrolled: Array<{ id: string; block?: ScrollLogicalPosition }> = []
      for (const el of hs) el.scrollIntoView = ((o?: ScrollIntoViewOptions | boolean) => scrolled.push({ id: el.id, block: typeof o === 'object' ? o.block : undefined })) as typeof el.scrollIntoView
      for (const link of host.querySelectorAll<HTMLAnchorElement>('a[href^="#"]')) await actClick(link, {})
      assert.deepEqual(scrolled, [{ id: 'overview', block: 'start' }, { id: '架构设计', block: 'start' }, { id: '架构设计-1', block: 'start' }])
    })
  })
})
