import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { composeMarkdownWithFrontmatter, extractMarkdownFrontmatter, MarkdownFrontmatterCard } from '@helmx/ui'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { buildMarkdownOutline, extractMarkdownHeadingLines } from '../src/conversation/outline-model.js'
import { ensureHappyDom, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'
import { withStoreRoot } from './helpers/host-store.js'
import { makeTestStore } from './helpers/store.js'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, React })
const { FilePreviewBody } = await import('../src/conversation/FilePreviewBody.js')
const { MarkdownView } = await import('../src/conversation/MarkdownView.js')
const e = React.createElement
const zhT = createWebTranslator('zh-CN')

describe('markdown-frontmatter', () => {
  beforeEach(ensureHappyDom)
  afterEach(() => act(() => resetHappyDom()))

  test('model parse, compose, anti-swallow guards & outline 1-indexed heading lines', () => {
    const md = [
      '\uFEFF---', 'title: "架构: 笔记插件 \\"Micro\\""', "author: 'O''Neil'", 'captured_at: 2026-12-03T01:10:00+08:00',
      'tags: ["架构", "helmx", \'笔记\']', 'aliases:', '  - notes-lib', '  - "quick capture"',
      'summary: >', '  第一行摘要', '  第二行摘要', 'notes: |', '  line one', '  line two',
      'meta:', '  owner: alice', '  tier: fast', '---', '', '# 正文主标题', '', '正文字段。',
    ].join('\n')
    const parsed = extractMarkdownFrontmatter(md)!
    assert.deepEqual([parsed.closeFenceLine, parsed.body], [17, '# 正文主标题\n\n正文字段。'])
    assert.deepEqual(parsed.fields, [
      { key: 'title', kind: 'scalar', value: '架构: 笔记插件 "Micro"' },
      { key: 'author', kind: 'scalar', value: "O'Neil" },
      { key: 'captured_at', kind: 'scalar', value: '2026-12-03T01:10:00+08:00' },
      { key: 'tags', kind: 'list', items: ['架构', 'helmx', '笔记'] },
      { key: 'aliases', kind: 'list', items: ['notes-lib', 'quick capture'] },
      { key: 'summary', kind: 'scalar', value: '第一行摘要 第二行摘要' },
      { key: 'notes', kind: 'block', value: 'line one\nline two' },
      { key: 'meta', kind: 'block', value: 'owner: alice\ntier: fast' },
    ])

    assert.deepEqual(extractMarkdownFrontmatter('---\nname: demo\n...\n正文'), {
      fields: [{ key: 'name', kind: 'scalar', value: 'demo' }], body: '正文', rawYaml: 'name: demo', closeFence: '...', hasBom: false, lineEnding: '\n', closeFenceLine: 2, bodyLineOffset: 3,
    })
    assert.deepEqual(extractMarkdownFrontmatter('---\n   \n---\n# 标题'), {
      fields: [], body: '# 标题', rawYaml: '   ', closeFence: '---', hasBom: false, lineEnding: '\n', closeFenceLine: 2, bodyLineOffset: 3,
    })
    assert.equal(composeMarkdownWithFrontmatter({ rawYaml: 'title: Demo\ntags: [a, b]', body: 'Hello world' }), '---\ntitle: Demo\ntags: [a, b]\n---\n\nHello world')
    assert.equal(composeMarkdownWithFrontmatter({ rawYaml: '   \n', body: 'Pure body' }), 'Pure body')
    assert.equal(composeMarkdownWithFrontmatter({ rawYaml: 'name: demo', body: 'Body', closeFence: '...', hasBom: true, lineEnding: '\r\n' }), '\uFEFF---\r\nname: demo\r\n...\r\n\r\nBody')

    for (const bad of [
      '---\n普通正文\n---\n\n# 标题', '---\n# 水平线后标题\n---', '---\n# 仅注释\n---\n\n# 正文',
      '---\ntitle: 未闭合\n\n# 标题', '----\ntitle: 非标准\n----\n# 正文', '---\ntitle: ok\n散文\n---\n# 正文',
    ]) assert.equal(extractMarkdownFrontmatter(bad), null)

    const outlineDoc = ['---', '# YAML 注释', 'title: "测试"', 'tags: ["a", "b"]', '---', '', '# 第一章', '内容', '## 第二节', '### 第三小节'].join('\n')
    assert.deepEqual(buildMarkdownOutline(outlineDoc).map((n) => [n.headingIndex, n.level, n.text]), [[0, 1, '第一章'], [1, 2, '第二节'], [2, 3, '第三小节']])
    assert.deepEqual(extractMarkdownHeadingLines(outlineDoc), [7, 9, 10])
  })

  test('FilePreviewBody, MarkdownFrontmatterCard & MarkdownView frontmatter rendering', async () => {
    const store = makeTestStore()
    const sampleMd = ['---', 'title: "并发锁边界思考"', 'tags: ["架构", "helmx"]', 'captured_at: 2026-12-03T01:10:00+08:00', '---', '', '# 核心结论', '', '按规范路径做细粒度锁。'].join('\n')
    const previewEl = (view: 'rich' | 'source') =>
      e(FilePreviewBody, { name: 'note.md', mime: 'text/markdown', blobUrl: 'blob:test', text: sampleMd, textState: 'idle', isTextLike: true, markdown: true, view, language: 'markdown', markdownPreviewRef: React.createRef<HTMLDivElement>() })

    await withStoreRoot(store, previewEl('rich'), async ({ host, rerender }) => {
      const card = host.querySelector('.md-frontmatter-card')!
      assert.ok(card && card.querySelector('.kv-grid'))
      assert.equal(card.querySelector('.md-frontmatter-header .md-frontmatter-heading')?.textContent?.replace(/\s+/g, ''), 'Metadata·yaml')
      assert.deepEqual([...card.querySelectorAll('.badge')].map((el) => el.textContent), ['架构', 'helmx'])
      assert.ok(card.textContent?.includes('并发锁边界思考') && card.textContent?.includes('2026-12-03T01:10:00+08:00'))
      const indexed = [...host.querySelectorAll('[data-heading-index]')]
      assert.deepEqual(indexed.map((x) => [x.getAttribute('data-heading-index'), x.textContent]), [['0', '核心结论']])
      assert.equal(host.querySelectorAll('.msg-ai-body h2').length, 0)

      await rerender(previewEl('source'))
      assert.ok(!host.querySelector('.md-frontmatter-card') && host.textContent?.includes('title: "并发锁边界思考"'))
    })

    await withMountedRoot(e(MarkdownFrontmatterCard, { fields: [], title: zhT('conv.preview.metadataHeading') }), async ({ host, rerender }) => {
      assert.ok(host.querySelector('.md-frontmatter-card') === null)
      await rerender(e(MarkdownFrontmatterCard, {
        title: zhT('conv.preview.metadataHeading'),
        fields: [{ key: 'empty_tags', kind: 'list', items: [] }, { key: 'meta', kind: 'block', value: 'a: 1\nb: 2' }],
      }))
      const card = host.querySelector('.md-frontmatter-card')!
      assert.ok(card.textContent?.includes('--') && card.querySelector('pre.md-frontmatter-block')?.textContent?.includes('a: 1\nb: 2'))
    })

    await withStoreRoot(store, e(MarkdownView, { text: ['---', 'title: External Note', 'tags: [obsidian, md]', '---', '', 'Actual note body.'].join('\n'), className: 'notes-markdown-body' }), ({ host }) => {
      const card = host.querySelector('.notes-markdown-body .md-frontmatter-card')!
      assert.ok(card.textContent?.includes('External Note') && host.querySelectorAll('.notes-markdown-body h2').length === 0 && host.textContent?.includes('Actual note body.'))
      assert.deepEqual([...card.querySelectorAll('.badge')].map((el) => el.textContent), ['obsidian', 'md'])
    })
  })
})
