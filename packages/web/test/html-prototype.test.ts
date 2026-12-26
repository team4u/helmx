import assert from 'node:assert/strict'
import { test } from 'vitest'
import { strToU8, zipSync } from 'fflate'
import { openHtmlArchive, prepareHtmlPage, readHtmlSource, prototypePath, type HtmlPrototype } from '../src/conversation/html-prototype.js'
import { htmlPreviewType } from '../src/conversation/artifact-preview-text.js'

const zip = (items: Record<string, string>) => new Blob([zipSync(Object.fromEntries(Object.entries(items).map(([path, value]) => [path, strToU8(value)]))) as BlobPart])
const signal = new AbortController().signal

test('HTML preview detection and directory-relative resource boundaries', () => {
  assert.equal(htmlPreviewType('prototype.HTM', 'application/octet-stream'), 'html')
  assert.equal(htmlPreviewType('unknown', 'text/html; charset=UTF-8'), 'html')
  assert.equal(htmlPreviewType('site.zip', 'application/zip'), 'zip')
  assert.equal(htmlPreviewType('not.html', 'image/png'), undefined)
  assert.equal(htmlPreviewType('code.md', 'text/markdown'), undefined)
  assert.equal(prototypePath('pages/help.html', '../img/a%20b.png?v=1'), 'img/a b.png')
  for (const href of ['../a.js', '/root.js', 'C:/a.css', '%2froot.js', 'https://example.org/image.png', '//host/a.js',
    'dir/%2e%2e/a.js', 'dir/../../x.js', 'a%5cb.js', 'foo/..%2fprivate.js', '.secrets/a.js', 'x.js:stream', 'a%00.js', '~/foo.js', 'a%zz']) {
    assert.equal(prototypePath('index.html', href), undefined, href)
  }
})

test('ZIP pages, linked JS and nested CSS resolve offline without modifying the source view', async () => {
  const source = '<!doctype html><link rel="stylesheet" href="css/main.css"><a href="pages/help.html">Help</a><script src="app.js"></script><img src="assets/icon.png">'
  const bundle = await openHtmlArchive(zip({
    'site/index.html': source, 'site/pages/help.html': '<a href="../index.html">Home</a>',
    'site/app.js': 'document.title="prototype"', 'site/css/main.css': '@import "base.css"; .logo{background:url(../assets/icon.png)}',
    'site/css/base.css': '.logo{color:green}', 'site/assets/icon.png': 'png',
  }))
  assert.deepEqual(bundle.pages, ['site/index.html', 'site/pages/help.html'])
  const home = await prepareHtmlPage(bundle, bundle.entry, await readHtmlSource(bundle, bundle.entry, signal), signal)
  assert.deepEqual(home.missing, [])
  assert.equal(home.source, source)
  assert.ok(home.html.includes(`data:text/javascript;base64,${btoa('document.title="prototype"')}`))
  const css = atob(/data:text\/css;base64,([a-z0-9+/=]+)/i.exec(home.html)![1]!)
  assert.ok(css.includes(`data:text/css;base64,${btoa('.logo{color:green}')}`))
  assert.ok(css.includes('data:image/png;base64,cG5n'))
  const path = home.links.get('pages/help.html')!
  const help = await prepareHtmlPage(bundle, path, await readHtmlSource(bundle, path, signal), signal)
  assert.equal(help.links.get('../index.html'), bundle.entry)
})

test('Workspace page reads only declared asset types, deduplicates, bounds recursion and reports missing files', async () => {
  const files: string[] = []
  const bundle: HtmlPrototype = {
    entry: 'home.html', pages: ['home.html'], source: `<style>@import 'cycle.css';</style><img src="same.png"><img src="same.png"><img src="../escape.png">
      <a href="secret.txt">private</a><a href="about.html">About</a><script src="photo.png"></script><link rel="stylesheet" href="https://example.org/a.css">
      <img src="absent.png"><img src="data:image/gif;base64,AQ=="><img src=".env"><div style="background:url(same.png)"></div>`,
    async read(path) {
      files.push(path)
      if (path === 'absent.png') throw new Error(path)
      return strToU8(path === 'cycle.css' ? '@import "cycle.css";' : 'pic')
    },
  }
  const result = await prepareHtmlPage(bundle, bundle.entry, await readHtmlSource(bundle, bundle.entry, signal), signal)
  assert.equal(files.filter(path => path === 'same.png').length, 1)
  assert.ok(files.length < 10 && files.every(path => ['same.png', 'absent.png', 'cycle.css'].includes(path)))
  assert.deepEqual([...result.links], [['about.html', 'about.html']])
  assert.deepEqual(result.missing, ['cycle.css', '../escape.png', 'photo.png', 'https://example.org/a.css', 'absent.png', '.env'])
  assert.equal(result.html.split('data:image/png;base64,cGlj').length, 4)
  const aborted = AbortSignal.abort()
  await assert.rejects(prepareHtmlPage(bundle, bundle.entry, bundle.source!, aborted), { name: 'AbortError' })
})

test('Archive limits and invalid roots fail explicitly, including excess expanded HTML', async () => {
  await assert.rejects(openHtmlArchive(zip({ 'index.html': '<b>', '../escape.js': 'a' })), /path/)
  await assert.rejects(openHtmlArchive(zip({ 'a.html': 'x' })), /index.html/)
  await assert.rejects(openHtmlArchive(zip({ 'index.html': 'a'.repeat(1024 * 1024 + 1) })), /limit/)
  await assert.rejects(openHtmlArchive(zip(Object.fromEntries(Array.from({ length: 257 }, (_, i) => [`${i}.css`, ''])))), /256/)
  const source = '<img src="large.png">'.repeat(64)
  await assert.rejects(prepareHtmlPage({ source, entry: 'a.html', pages: ['a.html'], read: async () => new Uint8Array(512 * 1024) }, 'a.html', source, signal), /Embedded data/)
})
