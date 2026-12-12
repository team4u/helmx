/**
 * SyntaxCode 语法高亮流式稳定性测试（happy-dom）：
 * - 流式增量帧与高亮同帧提交，不得退回纯文本；
 * - 模块缓存就绪后新挂载的代码块首帧即高亮；
 * - 扩展语言别名、diff/patch 语义底色及带行号模式校验。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import * as React from 'react'
import { resetHappyDom, waitForCondition, withMountedRoot } from './helpers/dom-harness.js'
import { SyntaxCode } from '../src/conversation/SyntaxCode.js'
import { languageFromFilename } from '../src/conversation/code-language.js'
import { classifyDiffLine, resolveHighlightLanguage } from '../src/conversation/syntax-code-model.js'

const e = React.createElement
afterEach(() => resetHappyDom())

function codeEl(host: HTMLElement): HTMLElement {
  const el = host.querySelector('pre code')
  assert.ok(el instanceof HTMLElement, '代码块应渲染 pre > code')
  return el
}

const TS_HEAD = 'const answer: number = 42\n'
const TS_APPENDED = TS_HEAD + 'export { answer }\n'

test('流式增量帧与高亮同帧提交，不退回纯文本', async () => {
  await withMountedRoot(e(SyntaxCode, { code: TS_HEAD, language: 'typescript' }), async ({ host, rerender }) => {
    await waitForCondition(() => codeEl(host).querySelector('span') !== null, 2000)
    assert.equal(codeEl(host).textContent, TS_HEAD)

    await rerender(e(SyntaxCode, { code: TS_APPENDED, language: 'typescript' }))
    assert.ok(codeEl(host).querySelector('span') !== null, '增量帧退回纯文本即闪烁回归')
    assert.equal(codeEl(host).textContent, TS_APPENDED)
  })
})

test('模块缓存就绪后新挂载代码块首帧即高亮', async () => {
  await withMountedRoot(e(SyntaxCode, { code: 'let x = 1\n', language: 'typescript' }), async ({ host }) => {
    await waitForCondition(() => codeEl(host).querySelector('span') !== null, 2000)
  })

  await withMountedRoot(e(SyntaxCode, { code: TS_HEAD, language: 'typescript' }), ({ host }) => {
    assert.ok(codeEl(host).querySelector('span') !== null, '新挂载首帧应为高亮形态')
    assert.equal(codeEl(host).textContent, TS_HEAD)
  })
})

test('扩展语言（dockerfile/protobuf/nginx/powershell）与别名（docker/proto/vue）同步高亮且文件名推导对齐', async () => {
  assert.equal(resolveHighlightLanguage('docker'), 'dockerfile')
  assert.equal(resolveHighlightLanguage('proto'), 'protobuf')
  assert.equal(resolveHighlightLanguage('vue'), 'xml')
  assert.equal(resolveHighlightLanguage('svelte'), 'xml')
  assert.equal(languageFromFilename('Dockerfile'), 'dockerfile')
  assert.equal(languageFromFilename('deploy/Dockerfile.prod'), 'dockerfile')
  assert.equal(languageFromFilename('service.proto'), 'protobuf')

  const dockerSrc = 'FROM node:22-alpine\nRUN npm ci\n'
  const protoSrc = 'syntax = "proto3";\nmessage Ping { string id = 1; }\n'
  await withMountedRoot(e(SyntaxCode, { code: dockerSrc, language: 'docker' }), async ({ host, rerender }) => {
    await waitForCondition(() => codeEl(host).querySelector('span') !== null, 2000)
    assert.equal(codeEl(host).textContent, dockerSrc)

    await rerender(e(SyntaxCode, { code: protoSrc, language: 'proto' }))
    assert.ok(codeEl(host).querySelector('span') !== null, 'protobuf 别名应同步高亮')
    assert.equal(codeEl(host).textContent, protoSrc)
  })
})

test('diff / patch 代码块按行施加语义底色且保留 +++ / --- 文件头中性样式', async () => {
  assert.equal(classifyDiffLine('@@ -1,2 +1,2 @@'), 'meta')
  assert.equal(classifyDiffLine('+added'), 'add')
  assert.equal(classifyDiffLine('-removed'), 'del')
  assert.equal(classifyDiffLine('+++ b/file.ts'), null)
  assert.equal(classifyDiffLine('--- a/file.ts'), null)
  assert.equal(classifyDiffLine(' context'), null)

  const diffSrc = [
    '--- a/app.ts',
    '+++ b/app.ts',
    '@@ -1,3 +1,3 @@',
    ' const a = 1',
    '-const b = 2',
    '+const b = 3',
  ].join('\n')

  await withMountedRoot(e(SyntaxCode, { code: diffSrc, language: 'diff' }), async ({ host, rerender }) => {
    await waitForCondition(() => host.querySelector('.code-diff-pre') !== null, 2000)
    const rows = [...host.querySelectorAll('.code-diff-line')]
    assert.equal(rows.length, 6)
    assert.equal(rows[0]!.getAttribute('data-diff-kind'), null)
    assert.equal(rows[1]!.getAttribute('data-diff-kind'), null)
    assert.equal(rows[2]!.getAttribute('data-diff-kind'), 'meta')
    assert.ok(rows[2]!.classList.contains('code-diff-line--meta'))
    assert.equal(rows[3]!.getAttribute('data-diff-kind'), null)
    assert.equal(rows[4]!.getAttribute('data-diff-kind'), 'del')
    assert.ok(rows[4]!.classList.contains('code-diff-line--del'))
    assert.equal(rows[5]!.getAttribute('data-diff-kind'), 'add')
    assert.ok(rows[5]!.classList.contains('code-diff-line--add'))

    await rerender(e(SyntaxCode, { code: diffSrc, language: 'patch', showLineNumbers: true }))
    const numberedRows = [...host.querySelectorAll('.code-line')]
    assert.equal(numberedRows.length, 6)
    assert.ok(numberedRows[4]!.classList.contains('code-line--diff-del'))
    assert.ok(numberedRows[5]!.classList.contains('code-line--diff-add'))
  })
})
