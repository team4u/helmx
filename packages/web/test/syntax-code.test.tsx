/**
 * SyntaxCode 流式高亮稳定性、扩展语言别名与 diff/patch 语义底色测试。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import * as React from 'react'
import { resetHappyDom, waitForCondition, withMountedRoot } from './helpers/dom-harness.js'
import { SyntaxCode } from '../src/conversation/SyntaxCode.js'
import { languageFromFilename } from '../src/conversation/code-language.js'
import { resolveHighlightLanguage as uiResolveHighlightLanguage, splitHighlightedHtmlLines as uiSplitHighlightedHtmlLines } from '@helmx/ui'
import { classifyDiffLine, resolveHighlightLanguage, splitHighlightedHtmlLines } from '../src/conversation/syntax-code-model.js'

const e = React.createElement
afterEach(() => resetHappyDom())
const codeEl = (host: HTMLElement) => host.querySelector<HTMLElement>('pre code')!

test('流式增量同帧高亮、缓存命中首帧高亮、扩展语言别名与 diff/patch 行语义', async () => {
  const head = 'const answer: number = 42\n', appended = `${head}export { answer }\n`
  await withMountedRoot(e(SyntaxCode, { code: head, language: 'typescript' }), async ({ host, rerender }) => {
    await waitForCondition(() => codeEl(host).querySelector('span') !== null, 2000)
    assert.equal(codeEl(host).textContent, head)
    await rerender(e(SyntaxCode, { code: appended, language: 'typescript' }))
    assert.ok(codeEl(host).querySelector('span') !== null && codeEl(host).textContent === appended)
  })

  // 模块缓存就绪后新挂载首帧即高亮
  await withMountedRoot(e(SyntaxCode, { code: head, language: 'typescript' }), ({ host }) => {
    assert.ok(codeEl(host).querySelector('span') !== null && codeEl(host).textContent === head)
  })

  // 扩展语言与别名（与 @helmx/ui 单真源一致）
  assert.ok(resolveHighlightLanguage === uiResolveHighlightLanguage && splitHighlightedHtmlLines === uiSplitHighlightedHtmlLines)
  assert.deepEqual(['docker', 'proto', 'vue', 'svelte'].map(resolveHighlightLanguage), ['dockerfile', 'protobuf', 'xml', 'xml'])
  assert.deepEqual(
    splitHighlightedHtmlLines('<span class="hljs-comment">a\nb</span>\n', true),
    ['<span class="hljs-comment">a</span>', '<span class="hljs-comment">b</span>'],
  )
  assert.deepEqual(['Dockerfile', 'deploy/Dockerfile.prod', 'service.proto'].map(languageFromFilename), ['dockerfile', 'dockerfile', 'protobuf'])
  const dockerSrc = 'FROM node:22-alpine\nRUN npm ci\n', protoSrc = 'syntax = "proto3";\nmessage Ping { string id = 1; }\n'
  await withMountedRoot(e(SyntaxCode, { code: dockerSrc, language: 'docker' }), async ({ host, rerender }) => {
    await waitForCondition(() => codeEl(host).querySelector('span') !== null, 2000)
    assert.equal(codeEl(host).textContent, dockerSrc)
    await rerender(e(SyntaxCode, { code: protoSrc, language: 'proto' }))
    assert.ok(codeEl(host).querySelector('span') !== null && codeEl(host).textContent === protoSrc)
  })

  // diff / patch 行语义与带行号模式
  assert.deepEqual(
    ['@@ -1,2 +1,2 @@', '+added', '-removed', '+++ b/file.ts', '--- a/file.ts', ' context'].map(classifyDiffLine),
    ['meta', 'add', 'del', null, null, null],
  )
  const diffSrc = ['--- a/app.ts', '+++ b/app.ts', '@@ -1,3 +1,3 @@', ' const a = 1', '-const b = 2', '+const b = 3'].join('\n')
  await withMountedRoot(e(SyntaxCode, { code: diffSrc, language: 'diff' }), async ({ host, rerender }) => {
    await waitForCondition(() => host.querySelector('.code-diff-pre') !== null, 2000)
    const rows = [...host.querySelectorAll('.code-diff-line')]
    assert.deepEqual(rows.map((r) => r.getAttribute('data-diff-kind')), [null, null, 'meta', null, 'del', 'add'])
    assert.ok(rows[2]!.classList.contains('code-diff-line--meta') && rows[4]!.classList.contains('code-diff-line--del') && rows[5]!.classList.contains('code-diff-line--add'))

    await rerender(e(SyntaxCode, { code: diffSrc, language: 'patch', showLineNumbers: true }))
    const numRows = [...host.querySelectorAll('.code-line')]
    assert.ok(numRows.length === 6 && numRows[4]!.classList.contains('code-line--diff-del') && numRows[5]!.classList.contains('code-line--diff-add'))
  })
})
