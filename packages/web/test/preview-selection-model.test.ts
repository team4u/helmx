import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test } from 'vitest'
import { ensureHappyDom, resetHappyDom } from './helpers/dom-harness.js'
import {
  HELMX_ARTIFACT_DRAG_MIME,
  HELMX_CONTEXT_REF_MIME,
} from '../src/conversation/composer-drag-drop.js'
import {
  buildArtifactTextReference,
  buildAuthorizedWorkspaceReference,
  buildOutsideWorkspacePathReference,
  computeClickedLineRange,
  extractPreviewSelection,
  formatPreviewSelectionPrompt,
  writeArtifactDragData,
  writeContextRefDragData,
} from '../src/conversation/preview-selection-model.js'

function createFakeDataTransfer(): {
  effectAllowed: string
  data: Map<string, string>
  setData: (type: string, value: string) => void
} {
  const data = new Map<string, string>()
  return {
    effectAllowed: '',
    data,
    setData(type: string, value: string) {
      data.set(type, value)
    },
  }
}

describe('preview-selection-model', () => {
  beforeEach(() => {
    ensureHappyDom()
  })

  afterEach(() => {
    resetHappyDom()
  })

  test('computeClickedLineRange 支持单行、Shift 双向选区及点击同一单行取消选中', () => {
    assert.deepEqual(computeClickedLineRange(undefined, 12, false), { start: 12 })
    assert.deepEqual(computeClickedLineRange({ start: 12 }, 18, true), { start: 12, end: 18 })
    assert.deepEqual(computeClickedLineRange({ start: 12 }, 5, true), { start: 5, end: 12 })
    assert.equal(computeClickedLineRange({ start: 12 }, 12, false), null)
    assert.deepEqual(computeClickedLineRange({ start: 5, end: 12 }, 5, false), { start: 5 })
  })

  test('buildAuthorizedWorkspaceReference 对 cwd 外与越界路径严格返回 null', () => {
    const valid = buildAuthorizedWorkspaceReference({
      path: 'src/index.ts',
      insideCwd: true,
      startLine: 10,
      endLine: 20,
    })
    assert.deepEqual(valid, {
      provider: 'core:workspace',
      id: 'src/index.ts#L10-L20',
      label: 'index.ts:10-20',
      hint: 'src/index.ts',
      icon: 'file-text',
    })

    assert.equal(
      buildAuthorizedWorkspaceReference({ path: '/etc/passwd', insideCwd: false, startLine: 1 }),
      null,
    )
    assert.equal(
      buildAuthorizedWorkspaceReference({ path: '../secret.ts', insideCwd: true }),
      null,
    )
    assert.equal(
      buildAuthorizedWorkspaceReference({ path: '~/notes.md', insideCwd: true }),
      null,
    )
    assert.equal(
      buildOutsideWorkspacePathReference('/etc/passwd', 4, 9),
      '`/etc/passwd:4-9` ',
    )
    assert.equal(buildArtifactTextReference('art-1', 'report.md'), '`artifact:art-1` (report.md) ')
  })

  test('formatPreviewSelectionPrompt 区分代码块反引号转义与普通 Markdown 引用', () => {
    const codePrompt = formatPreviewSelectionPrompt({
      title: 'src/app.ts',
      text: 'const fence = "```";\nconsole.log(fence)',
      startLine: 2,
      endLine: 3,
      language: 'ts',
      isCode: true,
    })
    assert.match(codePrompt, /^`src\/app\.ts:2-3`\n````ts\n/)
    assert.match(codePrompt, /\n````\n\n$/)

    const prosePrompt = formatPreviewSelectionPrompt({
      title: 'notes.md',
      text: 'Line 1\n\nLine 2',
      isCode: false,
    })
    assert.equal(prosePrompt, '`notes.md`\n> Line 1\n>\n> Line 2\n\n')
  })

  test('extractPreviewSelection 从带 data-line 的代码预览 DOM 提取选中文本与起止行号', () => {
    const host = document.createElement('div')
    const outside = document.createElement('p')
    outside.textContent = 'outside text'
    const row1 = document.createElement('div')
    row1.setAttribute('data-line', '14')
    row1.textContent = 'const alpha = 1'
    const row2 = document.createElement('div')
    row2.setAttribute('data-line', '16')
    row2.textContent = 'const beta = 2'
    host.append(row1, row2)
    document.body.append(host, outside)

    const sel = document.getSelection()!
    const range = document.createRange()
    range.setStart(row1.firstChild!, 0)
    range.setEnd(row2.firstChild!, 10)
    sel.removeAllRanges()
    sel.addRange(range)

    assert.deepEqual(extractPreviewSelection(host), {
      text: 'const alpha = 1const beta',
      startLine: 14,
      endLine: 16,
    })

    const outRange = document.createRange()
    outRange.selectNodeContents(outside.firstChild!)
    sel.removeAllRanges()
    sel.addRange(outRange)
    assert.equal(extractPreviewSelection(host), null)
  })

  test('writeContextRefDragData 与 writeArtifactDragData 写入标准 MIME 载荷', () => {
    const dt1 = createFakeDataTransfer()
    writeContextRefDragData(dt1 as unknown as DataTransfer, {
      provider: 'core:workspace',
      id: 'src/a.ts#L5',
      label: 'a.ts:5',
    })
    assert.equal(dt1.effectAllowed, 'copy')
    assert.match(dt1.data.get(HELMX_CONTEXT_REF_MIME) ?? '', /"id":"src\/a\.ts#L5"/)
    assert.equal(dt1.data.get('text/plain'), 'src/a.ts#L5')

    const dt2 = createFakeDataTransfer()
    writeArtifactDragData(dt2 as unknown as DataTransfer, {
      artifactId: 'art-42',
      name: 'summary.md',
      mimeType: 'text/markdown',
      size: 512,
      conversationId: 7,
    })
    assert.match(dt2.data.get(HELMX_ARTIFACT_DRAG_MIME) ?? '', /"artifactId":"art-42"/)
    assert.equal(dt2.data.get('text/plain'), '`artifact:art-42` (summary.md)')
  })
})
