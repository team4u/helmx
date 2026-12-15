import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test } from 'vitest'
import { ensureHappyDom, resetHappyDom } from './helpers/dom-harness.js'
import { HELMX_ARTIFACT_DRAG_MIME, HELMX_CONTEXT_REF_MIME } from '../src/conversation/composer-drag-drop.js'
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

const makeDt = () => {
  const data = new Map<string, string>()
  return { effectAllowed: '', data, setData(k: string, v: string) { data.set(k, v) } }
}

describe('preview-selection-model', () => {
  beforeEach(ensureHappyDom)
  afterEach(resetHappyDom)

  test('line range, authorized workspace refs, prompt formatting, DOM selection & drag MIME payloads', () => {
    assert.deepEqual(computeClickedLineRange(undefined, 12, false), { start: 12 })
    assert.deepEqual(computeClickedLineRange({ start: 12 }, 18, true), { start: 12, end: 18 })
    assert.deepEqual(computeClickedLineRange({ start: 12 }, 5, true), { start: 5, end: 12 })
    assert.equal(computeClickedLineRange({ start: 12 }, 12, false), null)
    assert.deepEqual(computeClickedLineRange({ start: 5, end: 12 }, 5, false), { start: 5 })

    assert.deepEqual(buildAuthorizedWorkspaceReference({ path: 'src/index.ts', insideCwd: true, startLine: 10, endLine: 20 }), {
      provider: 'core:workspace', id: 'src/index.ts#L10-L20', label: 'index.ts:10-20', hint: 'src/index.ts', icon: 'file-text',
    })
    for (const bad of [{ path: '/etc/passwd', insideCwd: false, startLine: 1 }, { path: '../secret.ts', insideCwd: true }, { path: '~/notes.md', insideCwd: true }]) {
      assert.equal(buildAuthorizedWorkspaceReference(bad), null)
    }
    assert.equal(buildOutsideWorkspacePathReference('/etc/passwd', 4, 9), '`/etc/passwd:4-9` ')
    assert.equal(buildArtifactTextReference('art-1', 'report.md'), '`artifact:art-1` (report.md) ')

    const codePrompt = formatPreviewSelectionPrompt({ title: 'src/app.ts', text: 'const fence = "```";\nconsole.log(fence)', startLine: 2, endLine: 3, language: 'ts', isCode: true })
    assert.ok(codePrompt.startsWith('`src/app.ts:2-3`\n````ts\n') && codePrompt.endsWith('\n````\n\n'))
    assert.equal(formatPreviewSelectionPrompt({ title: 'notes.md', text: 'Line 1\n\nLine 2', isCode: false }), '`notes.md`\n> Line 1\n>\n> Line 2\n\n')

    const host = document.createElement('div'), outside = document.createElement('p')
    outside.textContent = 'outside text'
    const r1 = document.createElement('div'), r2 = document.createElement('div')
    r1.setAttribute('data-line', '14'); r1.textContent = 'const alpha = 1'
    r2.setAttribute('data-line', '16'); r2.textContent = 'const beta = 2'
    host.append(r1, r2); document.body.append(host, outside)
    const sel = document.getSelection()!, range = document.createRange()
    range.setStart(r1.firstChild!, 0); range.setEnd(r2.firstChild!, 10)
    sel.removeAllRanges(); sel.addRange(range)
    assert.deepEqual(extractPreviewSelection(host), { text: 'const alpha = 1const beta', startLine: 14, endLine: 16 })
    const outRange = document.createRange(); outRange.selectNodeContents(outside.firstChild!)
    sel.removeAllRanges(); sel.addRange(outRange)
    assert.equal(extractPreviewSelection(host), null)

    const dt1 = makeDt()
    writeContextRefDragData(dt1 as unknown as DataTransfer, { provider: 'core:workspace', id: 'src/a.ts#L5', label: 'a.ts:5' })
    assert.ok(dt1.effectAllowed === 'copy' && /"id":"src\/a\.ts#L5"/.test(dt1.data.get(HELMX_CONTEXT_REF_MIME) ?? '') && dt1.data.get('text/plain') === 'src/a.ts#L5')

    const dt2 = makeDt()
    writeArtifactDragData(dt2 as unknown as DataTransfer, { artifactId: 'art-42', name: 'summary.md', mimeType: 'text/markdown', size: 512, conversationId: 7 })
    assert.ok(/"artifactId":"art-42"/.test(dt2.data.get(HELMX_ARTIFACT_DRAG_MIME) ?? '') && dt2.data.get('text/plain') === '`artifact:art-42` (summary.md)')
  })
})
