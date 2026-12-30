import assert from 'node:assert/strict'
import { test } from 'vitest'
import { createCommentAnchor, indexCommentSource, locateCommentAnchor } from '../src/notes/comment-anchor.js'

function select(text: string, quote: string, start = text.indexOf(quote)) {
  const anchor = createCommentAnchor(text, start, start + quote.length)
  assert.ok(anchor)
  return anchor
}

test('locates rendered inline markup and multiline prose in physical lines after BOM, metadata and edits', () => {
  const markdown = '\uFEFF---\r\ntitle: API\r\n---\r\n\r\n## Overview\r\n- [x] **API** [文档](./guide.md)\r\n\r\n> `cache_key` here'
  const anchor = select('Overview API 文档 cache_key here', 'API 文档 cache_key')
  assert.deepEqual(locateCommentAnchor(markdown, anchor), { startLine: 6, endLine: 8, quote: anchor.quote })
  assert.deepEqual(locateCommentAnchor(markdown.replace('## Overview', 'Extra\n## Overview'), anchor), { startLine: 7, endLine: 9, quote: anchor.quote })
  assert.equal(locateCommentAnchor(markdown.replace('API**', 'SDK**'), anchor), null)
  assert.equal(locateCommentAnchor(markdown, select('API', 'API'))?.startLine, 6)
  assert.equal(locateCommentAnchor(markdown, select('guide.md', 'guide.md')), null)
})

test('keeps literal fences and maps GFM table cells without including the delimiter row', () => {
  const locate = indexCommentSource('~~~md\n# **literal**\n~~~\n\n| col | value |\n| --- | --- |\n| key | 123 |')
  assert.deepEqual(locate(select('# **literal**', '# **literal**')), { startLine: 2, endLine: 2, quote: '# **literal**' })
  assert.deepEqual(locate(select('value key', 'value key')), { startLine: 5, endLine: 7, quote: 'value key' })
  assert.equal(locate(select('~~~', '~~~')), null)
})

test('repeated quotes require a unique context, including after deleting the selected occurrence', () => {
  const text = 'first word second word'
  const second = select(text, 'word', text.lastIndexOf('word'))
  assert.equal(second.repeated, true)
  assert.deepEqual(locateCommentAnchor('first word\nsecond word', second), { startLine: 2, endLine: 2, quote: 'word', column: 8 })
  assert.equal(locateCommentAnchor(text, second)?.column, 19)
  assert.equal(locateCommentAnchor(text, select(text, 'word'))?.column, 7)
  assert.equal(locateCommentAnchor('first word', second), null)
  assert.equal(locateCommentAnchor(text, select('word', 'word')), null)
  assert.equal(createCommentAnchor('a'.repeat(130), 50, 52), null)
  assert.equal(locateCommentAnchor('abc', { ...second, quote: '' }), null)
  assert.equal(locateCommentAnchor('abc', { ...second, prefix: 'x'.repeat(49) }), null)
})
