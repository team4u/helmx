import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { composeMarkdownWithFrontmatter, extractMarkdownFrontmatter, MarkdownFrontmatterCard } from '@helmx/ui'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { buildMarkdownOutline, extractMarkdownHeadingLines } from '../src/conversation/outline-model.js'
import { ensureHappyDom, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { makeTestStore } from './helpers/store.js'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, React })
const { FilePreviewBody } = await import('../src/conversation/FilePreviewBody.js')
const { MarkdownView } = await import('../src/conversation/MarkdownView.js')
const e = React.createElement
const zhT = createWebTranslator('zh-CN')

describe('markdown-frontmatter-model', () => {
  test('parses scalar, quoted, block > / |, inline array, multiline list, nested YAML, and BOM', () => {
    const md = [
      '\uFEFF---',
      'title: "架构: 笔记插件 \\"Micro\\""',
      "author: 'O''Neil'",
      'captured_at: 2026-12-03T01:10:00+08:00',
      'tags: ["架构", "helmx", \'笔记\']',
      'aliases:',
      '  - notes-lib',
      '  - "quick capture"',
      'summary: >',
      '  第一行摘要',
      '  第二行摘要',
      'notes: |',
      '  line one',
      '  line two',
      'meta:',
      '  owner: alice',
      '  tier: fast',
      '---',
      '',
      '# 正文主标题',
      '',
      '正文字段。',
    ].join('\n')

    const parsed = extractMarkdownFrontmatter(md)!
    assert.ok(parsed !== null)
    assert.equal(parsed.closeFenceLine, 17)
    assert.equal(parsed.body, '# 正文主标题\n\n正文字段。')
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
      fields: [{ key: 'name', kind: 'scalar', value: 'demo' }],
      body: '正文',
      rawYaml: 'name: demo',
      closeFence: '...',
      hasBom: false,
      lineEnding: '\n',
      closeFenceLine: 2,
    })
    assert.deepEqual(extractMarkdownFrontmatter('---\n   \n---\n# 标题'), {
      fields: [],
      body: '# 标题',
      rawYaml: '   ',
      closeFence: '---',
      hasBom: false,
      lineEnding: '\n',
      closeFenceLine: 2,
    })

    assert.equal(
      composeMarkdownWithFrontmatter({ rawYaml: 'title: Demo\ntags: [a, b]', body: 'Hello world' }),
      '---\ntitle: Demo\ntags: [a, b]\n---\n\nHello world',
    )
    assert.equal(composeMarkdownWithFrontmatter({ rawYaml: '   \n', body: 'Pure body' }), 'Pure body')
    assert.equal(
      composeMarkdownWithFrontmatter({
        rawYaml: 'name: demo',
        body: 'Body',
        closeFence: '...',
        hasBom: true,
        lineEnding: '\r\n',
      }),
      '\uFEFF---\r\nname: demo\r\n...\r\n\r\nBody',
    )
  })

  test('anti-swallow guards: ordinary --- rules, prose, headings, unclosed fences, and ---- return null', () => {
    for (const doc of [
      '---\n这是一段正文，不应该被当成 YAML frontmatter 吞掉。\n---\n\n# 后续标题',
      '---\n# 只是水平线后面的标题\n---',
      '---\n# 仅有注释没有字段\n---\n\n# 正文',
      '---\ntitle: 未闭合\n\n# 正文标题',
      '----\ntitle: 非标准分割线\n----\n# 正文',
      '---\ntitle: ok\n这里夹了一句普通散文\n---\n# 正文',
    ]) {
      assert.equal(extractMarkdownFrontmatter(doc), null)
    }
  })
})

describe('outline-model with frontmatter', () => {
  test('skips frontmatter YAML # comments while keeping exact 1-indexed file line numbers', () => {
    const doc = [
      '---',
      '# YAML 注释不应进大纲',
      'title: "测试文档"',
      'tags: ["a", "b"]',
      '---',
      '',
      '# 第一章',
      '内容',
      '## 第二节',
      '### 第三小节',
    ].join('\n')
    assert.deepEqual(buildMarkdownOutline(doc), [
      {
        kind: 'heading',
        key: 'outline:markdown:0',
        entryId: 'markdown-preview',
        headingIndex: 0,
        level: 1,
        text: '第一章',
      },
      {
        kind: 'heading',
        key: 'outline:markdown:1',
        entryId: 'markdown-preview',
        headingIndex: 1,
        level: 2,
        text: '第二节',
      },
      {
        kind: 'heading',
        key: 'outline:markdown:2',
        entryId: 'markdown-preview',
        headingIndex: 2,
        level: 3,
        text: '第三小节',
      },
    ])
    assert.deepEqual(extractMarkdownHeadingLines(doc), [7, 9, 10])
  })
})

describe('FilePreviewBody & MarkdownFrontmatterCard rendering', () => {
  beforeEach(() => ensureHappyDom())
  afterEach(async () => {
    await act(async () => resetHappyDom())
  })

  test('FilePreviewBody renders KvGrid + Badge card in rich mode (zero Setext h2) and keeps raw YAML in source mode', async () => {
    const previewRef = React.createRef<HTMLDivElement>()
    const store = makeTestStore({})
    const sampleMd = [
      '---',
      'title: "并发锁边界思考"',
      'tags: ["架构", "helmx"]',
      'captured_at: 2026-12-03T01:10:00+08:00',
      '---',
      '',
      '# 核心结论',
      '',
      '按规范路径做细粒度锁。',
    ].join('\n')
    const makeEl = (view: 'rich' | 'source') =>
      e(
        HostStoreProviders,
        { value: store },
        e(FilePreviewBody, {
          name: 'note.md',
          mime: 'text/markdown',
          blobUrl: 'blob:test',
          text: sampleMd,
          textState: 'idle',
          isTextLike: true,
          markdown: true,
          view,
          language: 'markdown',
          markdownPreviewRef: previewRef,
        }),
      )

    await withMountedRoot(makeEl('rich'), async ({ host, rerender }) => {
      const card = host.querySelector('.md-frontmatter-card')!
      assert.ok(card !== null && card.querySelector('.kv-grid') !== null)
      assert.equal(
        card.querySelector('.md-frontmatter-header .md-frontmatter-heading')?.textContent?.replace(/\s+/g, ''),
        'Metadata·yaml',
      )
      assert.deepEqual([...card.querySelectorAll('.badge')].map((el) => el.textContent), ['架构', 'helmx'])
      assert.ok(card.textContent?.includes('并发锁边界思考') && card.textContent?.includes('2026-12-03T01:10:00+08:00'))

      const indexed = [...host.querySelectorAll('[data-heading-index]')]
      assert.equal(indexed.length, 1)
      assert.equal(indexed[0]!.getAttribute('data-heading-index'), '0')
      assert.equal(indexed[0]!.textContent, '核心结论')
      assert.equal(host.querySelectorAll('.msg-ai-body h2').length, 0)

      await rerender(makeEl('source'))
      assert.ok(host.querySelector('.md-frontmatter-card') === null)
      assert.ok(host.textContent?.includes('title: "并发锁边界思考"'))
    })
  })

  test('MarkdownFrontmatterCard handles empty list, block scalar, and returns null on empty fields', async () => {
    await withMountedRoot(
      e(MarkdownFrontmatterCard, { fields: [], title: zhT('conv.preview.metadataHeading') }),
      async ({ host, rerender }) => {
        assert.ok(host.querySelector('.md-frontmatter-card') === null)
        await rerender(
          e(MarkdownFrontmatterCard, {
            title: zhT('conv.preview.metadataHeading'),
            fields: [
              { key: 'empty_tags', kind: 'list', items: [] },
              { key: 'meta', kind: 'block', value: 'a: 1\nb: 2' },
            ],
          }),
        )
        const card = host.querySelector('.md-frontmatter-card')!
        assert.ok(card !== null && card.textContent?.includes('--'))
        assert.ok(card.querySelector('pre.md-frontmatter-block')?.textContent?.includes('a: 1\nb: 2'))
      },
    )
  })

  test('MarkdownView natively renders YAML frontmatter with MarkdownFrontmatterCard for all callers (Notes, Skills, FilePreview)', async () => {
    const doc = ['---', 'title: External Note', 'tags: [obsidian, md]', '---', '', 'Actual note body.'].join('\n')
    await withMountedRoot(
      e(
        HostStoreProviders,
        { value: makeTestStore() },
        e(MarkdownView, { text: doc, className: 'notes-markdown-body' }),
      ),
      ({ host }) => {
        const card = host.querySelector('.notes-markdown-body .md-frontmatter-card')!
        assert.ok(card !== null && card.textContent?.includes('External Note'))
        assert.deepEqual([...card.querySelectorAll('.badge')].map((el) => el.textContent), ['obsidian', 'md'])
        assert.equal(host.querySelectorAll('.notes-markdown-body h2').length, 0)
        assert.ok(host.textContent?.includes('Actual note body.'))
      },
    )
  })
})
