import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import test, { afterEach, beforeEach, describe } from 'node:test'
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { extractMarkdownFrontmatter } from '../src/conversation/markdown-frontmatter-model.js'
import {
  buildMarkdownOutline,
  extractMarkdownHeadingLines,
} from '../src/conversation/outline-model.js'
import { ensureHappyDom, resetHappyDom } from './helpers/dom-harness.js'

;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as Record<string, unknown>).React = React

const { FilePreviewBody } = await import('../src/conversation/FilePreviewBody.js')
const { MarkdownFrontmatterCard } = await import('../src/conversation/MarkdownFrontmatterCard.js')
const { makeTestStore } = await import('./helpers/store.js')
const { HostStoreProviders } = await import('./helpers/host-store.js')

const e = React.createElement
const TIMEOUT = { timeout: 60_000 }
const zhT = createWebTranslator('zh-CN')

describe('markdown-frontmatter-model', () => {
  test('parses scalar, quoted, block > / |, inline array, multiline list, nested YAML, and BOM', TIMEOUT, () => {
    const md = [
      '\uFEFF---',
      'title: "架构: 笔记插件 \\"Micro\\""',
      'author: \'O\'\'Neil\'',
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

    const parsed = extractMarkdownFrontmatter(md)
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

    // Closing fence with ... and empty whitespace-only frontmatter
    const dots = extractMarkdownFrontmatter('---\nname: demo\n...\n正文')
    assert.deepEqual(dots, {
      fields: [{ key: 'name', kind: 'scalar', value: 'demo' }],
      body: '正文',
      closeFenceLine: 2,
    })
    const emptyFm = extractMarkdownFrontmatter('---\n   \n---\n# 标题')
    assert.deepEqual(emptyFm, {
      fields: [],
      body: '# 标题',
      closeFenceLine: 2,
    })
  })

  test('anti-swallow guards: ordinary --- rules, prose, headings, unclosed fences, and ---- return null', TIMEOUT, () => {
    const proseBetweenRules = '---\n这是一段正文，不应该被当成 YAML frontmatter 吞掉。\n---\n\n# 后续标题'
    assert.equal(extractMarkdownFrontmatter(proseBetweenRules), null)

    const headingBetweenRules = '---\n# 只是水平线后面的标题\n---'
    assert.equal(extractMarkdownFrontmatter(headingBetweenRules), null)

    const commentOnlyBetweenRules = '---\n# 仅有注释没有字段\n---\n\n# 正文'
    assert.equal(extractMarkdownFrontmatter(commentOnlyBetweenRules), null)

    const unclosed = '---\ntitle: 未闭合\n\n# 正文标题'
    assert.equal(extractMarkdownFrontmatter(unclosed), null)

    const fourDashes = '----\ntitle: 非标准分割线\n----\n# 正文'
    assert.equal(extractMarkdownFrontmatter(fourDashes), null)

    const nonKeyMixed = '---\ntitle: ok\n这里夹了一句普通散文\n---\n# 正文'
    assert.equal(extractMarkdownFrontmatter(nonKeyMixed), null)
  })
})

describe('outline-model with frontmatter', () => {
  test('skips frontmatter YAML # comments while keeping exact 1-indexed file line numbers', TIMEOUT, () => {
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
      { kind: 'heading', key: 'outline:markdown:0', entryId: 'markdown-preview', headingIndex: 0, level: 1, text: '第一章' },
      { kind: 'heading', key: 'outline:markdown:1', entryId: 'markdown-preview', headingIndex: 1, level: 2, text: '第二节' },
      { kind: 'heading', key: 'outline:markdown:2', entryId: 'markdown-preview', headingIndex: 2, level: 3, text: '第三小节' },
    ])
    // Exact source line numbers in the original file (1-based) so source mode jumps accurately
    assert.deepEqual(extractMarkdownHeadingLines(doc), [7, 9, 10])
  })
})

describe('FilePreviewBody & MarkdownFrontmatterCard rendering', () => {
  beforeEach(() => {
    ensureHappyDom()
  }, TIMEOUT)

  afterEach(async () => {
    await act(async () => {
      resetHappyDom()
    })
  }, TIMEOUT)

  test('FilePreviewBody renders KvGrid + Badge card in rich mode (zero Setext h2) and keeps raw YAML in source mode', TIMEOUT, async () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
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

    await act(async () => {
      root.render(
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
            view: 'rich',
            language: 'markdown',
            markdownPreviewRef: previewRef,
          }),
        ),
      )
    })

    const card = host.querySelector('.md-frontmatter-card')
    assert.ok(card !== null, 'rich mode must render MarkdownFrontmatterCard')
    const kv = card.querySelector('.kv-grid')
    assert.ok(kv !== null, 'frontmatter card must use KvGrid')
    const badges = Array.from(card.querySelectorAll('.badge')).map((el) => el.textContent)
    assert.deepEqual(badges, ['架构', 'helmx'], 'array tags must render as Badge pills')
    assert.ok(card.textContent?.includes('并发锁边界思考'))
    assert.ok(card.textContent?.includes('2026-12-03T01:10:00+08:00'))

    // Zero Setext <h2> generated from YAML fence, and data-heading-index starts cleanly at body H1
    const indexedHeadings = Array.from(host.querySelectorAll('[data-heading-index]'))
    assert.equal(indexedHeadings.length, 1)
    assert.equal(indexedHeadings[0]!.getAttribute('data-heading-index'), '0')
    assert.equal(indexedHeadings[0]!.textContent, '核心结论')
    const h2s = Array.from(host.querySelectorAll('.msg-ai-body h2'))
    assert.equal(h2s.length, 0, 'YAML frontmatter must never degrade into Setext <h2>')

    // Source mode keeps exact raw YAML frontmatter verbatim
    await act(async () => {
      root.render(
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
            view: 'source',
            language: 'markdown',
            markdownPreviewRef: previewRef,
          }),
        ),
      )
    })

    assert.ok(host.querySelector('.md-frontmatter-card') === null)
    assert.ok(host.textContent?.includes('title: "并发锁边界思考"'))

    await act(async () => {
      root.unmount()
    })
  })

  test('MarkdownFrontmatterCard handles empty list, block scalar, and returns null on empty fields', TIMEOUT, async () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)

    await act(async () => {
      root.render(e(MarkdownFrontmatterCard, { fields: [], title: zhT('conv.preview.metadataHeading') }))
    })
    assert.ok(host.querySelector('.md-frontmatter-card') === null)

    await act(async () => {
      root.render(
        e(MarkdownFrontmatterCard, {
          title: zhT('conv.preview.metadataHeading'),
          fields: [
            { key: 'empty_tags', kind: 'list', items: [] },
            { key: 'meta', kind: 'block', value: 'a: 1\nb: 2' },
          ],
        }),
      )
    })

    const card = host.querySelector('.md-frontmatter-card')
    assert.ok(card !== null)
    assert.ok(card.textContent?.includes('--'))
    assert.ok(card.querySelector('pre.md-frontmatter-block')?.textContent?.includes('a: 1\nb: 2'))

    await act(async () => {
      root.unmount()
    })
  })
})
