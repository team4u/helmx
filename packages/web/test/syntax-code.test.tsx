/**
 * SyntaxCode 语法高亮流式稳定性测试（happy-dom）：
 * - 流式增量帧与高亮同帧提交：模块就绪后 append 增量当帧必须仍是高亮形态，
 *   不得退回纯文本（回归锁：旧实现先渲一帧 <code>{code}</code> 纯文本，异步
 *   import 回调 setState 后再换高亮 HTML，流式期间彩色↔无色两帧交替即闪烁）；
 * - 模块缓存就绪后新挂载的代码块首帧即高亮（不闪一下纯文本）；
 * - 高亮 HTML 的 textContent 与源码一致（复制与原文展示同源）。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { SyntaxCode } from '../src/conversation/SyntaxCode.js'
import { languageFromFilename } from '../src/conversation/code-language.js'
import { classifyDiffLine, resolveHighlightLanguage } from '../src/conversation/syntax-code-model.js'

const e = React.createElement

;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as Record<string, unknown>).React = React

interface Mount {
  host: HTMLElement
  render: (element: React.ReactElement) => void
  unmount: () => void
}

function createMount(): Mount {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root: Root = createRoot(container)
  return {
    host: container,
    render: (element) => {
      act(() => {
        root.render(element)
      })
    },
    unmount: () => {
      act(() => {
        root.unmount()
      })
      container.remove()
    },
  }
}

/** 等待谓词成立（真实定时器让首次动态 import 与其回调跑完），超时抛错。 */
async function waitUntil(predicate: () => boolean, what: string, attempts = 200): Promise<void> {
  for (let i = 0; i < attempts; i++) {
    if (predicate()) return
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
    })
  }
  if (!predicate()) throw new Error(`等待超时：${what}`)
}

function codeEl(host: HTMLElement): HTMLElement {
  const el = host.querySelector('pre code')
  assert.ok(el instanceof HTMLElement, '代码块应渲染 pre > code')
  return el
}

const TS_HEAD = 'const answer: number = 42\n'
const TS_APPENDED = TS_HEAD + 'export { answer }\n'

test('流式增量帧与高亮同帧提交，不退回纯文本', { timeout: 60_000 }, async () => {
  const m = createMount()
  try {
    m.render(e(SyntaxCode, { code: TS_HEAD, language: 'typescript' }))
    // 首块：等 highlight.js/lib/common 首次加载并完成高亮（延时包进 act，异步 setState 在 act 边界提交）
    await waitUntil(() => codeEl(m.host).querySelector('span') !== null, '首次语法高亮')
    assert.equal(codeEl(m.host).textContent, TS_HEAD)

    // 流式增量：同步 act 提交的当帧（import 微任务回调尚未运行）必须仍是高亮形态
    m.render(e(SyntaxCode, { code: TS_APPENDED, language: 'typescript' }))
    assert.ok(codeEl(m.host).querySelector('span') !== null, '增量帧退回纯文本即闪烁回归')
    assert.equal(codeEl(m.host).textContent, TS_APPENDED)
  } finally {
    m.unmount()
  }
})

test('模块缓存就绪后新挂载代码块首帧即高亮', { timeout: 60_000 }, async () => {
  // 预热：确保同进程模块级缓存就绪
  const warm = createMount()
  warm.render(e(SyntaxCode, { code: 'let x = 1\n', language: 'typescript' }))
  try {
    await act(async () => {
      await waitUntil(() => codeEl(warm.host).querySelector('span') !== null, '模块缓存就绪')
    })
  } finally {
    warm.unmount()
  }

  // 重新挂载的首帧（无任何异步等待）即高亮形态
  const fresh = createMount()
  try {
    fresh.render(e(SyntaxCode, { code: TS_HEAD, language: 'typescript' }))
    assert.ok(codeEl(fresh.host).querySelector('span') !== null, '新挂载首帧应为高亮形态')
    assert.equal(codeEl(fresh.host).textContent, TS_HEAD)
  } finally {
    fresh.unmount()
  }
})

test('扩展语言（dockerfile/protobuf/nginx/powershell）与别名（docker/proto/vue）同步高亮且文件名推导对齐', { timeout: 60_000 }, async () => {
  assert.equal(resolveHighlightLanguage('docker'), 'dockerfile')
  assert.equal(resolveHighlightLanguage('proto'), 'protobuf')
  assert.equal(resolveHighlightLanguage('vue'), 'xml')
  assert.equal(resolveHighlightLanguage('svelte'), 'xml')
  assert.equal(languageFromFilename('Dockerfile'), 'dockerfile')
  assert.equal(languageFromFilename('deploy/Dockerfile.prod'), 'dockerfile')
  assert.equal(languageFromFilename('service.proto'), 'protobuf')

  const m = createMount()
  try {
    const dockerSrc = 'FROM node:22-alpine\nRUN npm ci\n'
    m.render(e(SyntaxCode, { code: dockerSrc, language: 'docker' }))
    await waitUntil(() => codeEl(m.host).querySelector('span') !== null, 'dockerfile 高亮')
    assert.equal(codeEl(m.host).textContent, dockerSrc)

    const protoSrc = 'syntax = "proto3";\nmessage Ping { string id = 1; }\n'
    m.render(e(SyntaxCode, { code: protoSrc, language: 'proto' }))
    assert.ok(codeEl(m.host).querySelector('span') !== null, 'protobuf 别名应同步高亮')
    assert.equal(codeEl(m.host).textContent, protoSrc)
  } finally {
    m.unmount()
  }
})

test('diff / patch 代码块按行施加语义底色且保留 +++ / --- 文件头中性样式', { timeout: 60_000 }, async () => {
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

  const m = createMount()
  try {
    m.render(e(SyntaxCode, { code: diffSrc, language: 'diff' }))
    await waitUntil(() => m.host.querySelector('.code-diff-pre') !== null, 'diff 行模式渲染')
    const rows = [...m.host.querySelectorAll('.code-diff-line')]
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

    // 带行号预览模式同样附着 diff 行语义类
    m.render(e(SyntaxCode, { code: diffSrc, language: 'patch', showLineNumbers: true }))
    const numberedRows = [...m.host.querySelectorAll('.code-line')]
    assert.equal(numberedRows.length, 6)
    assert.ok(numberedRows[4]!.classList.contains('code-line--diff-del'))
    assert.ok(numberedRows[5]!.classList.contains('code-line--diff-add'))
  } finally {
    m.unmount()
  }
})
