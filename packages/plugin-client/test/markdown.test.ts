import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { renderToString } from 'react-dom/server'
import { afterEach, test } from 'vitest'
import { MarkdownText } from '../src/index.js'
import { actClick, e, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'

afterEach(() => resetHappyDom())

test('disableMedia keeps image descriptions and links, without embedding or preloading any source', async () => {
  const text = [
    '| **Title** | Details |', '| --- | --- |',
    '| [![Report][map]](https://example.org/report) | ![Local](/private.png) |',
    '', '[map]: //example.invalid/map.png?state=west', '',
    '![File](artifact:private) ![Inline](data:image/png;base64,YQ==) ![](https://example.invalid/x "Caption")',
  ].join('\n')
  const clicked: string[] = []
  const view = e(MarkdownText, { text, disableMedia: true, onLinkClick(href, event) { event.preventDefault(); clicked.push(href) } })
  const html = renderToString(view)
  assert.doesNotMatch(html, /<img|<link|example\.invalid|private|base64/)
  await withMountedRoot(view, async ({ host }) => {
    assert.equal(host.querySelector('th strong')?.textContent, 'Title')
    assert.equal(host.querySelector('td a')?.textContent, 'Report')
    for (const label of ['Local', 'File', 'Inline', 'Caption']) assert.ok(host.textContent?.includes(label))
    assert.deepEqual(clicked, [])
    await actClick(host.querySelector('td a'))
    assert.deepEqual(clicked, ['https://example.org/report'])
  })
})

test('raw HTML remains inert and ordinary MarkdownText still supports images outside disableMedia mode', async () => {
  const text = '![Logo](logo.png)\n\n<img src="other.png"><video poster="poster.png"></video><audio src="a.mp3"></audio><iframe src="page"></iframe>'
  await withMountedRoot(e(MarkdownText, { text, disableMedia: true }), async ({ host, rerender }) => {
    assert.ok(!host.querySelector('[src], [poster], [srcset], video, audio, iframe'))
    await rerender(e(MarkdownText, { text }))
    assert.equal(host.querySelector('img')?.getAttribute('src'), 'logo.png')
  })
})
