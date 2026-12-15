import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { afterEach, test } from 'vitest'
import { PLUGIN_CLIENT_SHARED_EXPORTS, UI_SHARED_EXPORTS } from '@helmx/protocol'
import * as UiPkg from '@helmx/ui'
import * as SDK from '../src/index.js'
import * as PureSDK from '../src/pure.js'
import { actKey, actRender, actType, e, mustQuery, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'

afterEach(() => resetHappyDom())

test('template-slot exports are locked and TemplateSlotComposer enforces SSR, formats, validation, submit, edit-as-text', async () => {
  const syms = [
    'TemplateSlotComposer', 'resolveTemplateSlotComposerCopy', 'mergeTemplateSlotComposerCopy',
    'parsePromptTemplate', 'hasTemplateSlots', 'createTemplateSession', 'updateTemplateSessionValue',
    'renderTemplateText', 'findFirstMissingRequiredSlot', 'isTemplateUntouched',
    'findTemplateSlotOccurrences', 'formatTemplateSlotToken',
  ] as const
  for (const name of syms) {
    assert.ok((PLUGIN_CLIENT_SHARED_EXPORTS as readonly string[]).includes(name) && (SDK as Record<string, unknown>)[name] !== undefined)
    if (name !== 'TemplateSlotComposer') assert.ok((SDK as Record<string, unknown>)[name] === (PureSDK as Record<string, unknown>)[name])
  }
  assert.ok((UI_SHARED_EXPORTS as readonly string[]).includes('TemplateSlotBuilderPopover') && (UiPkg as Record<string, unknown>)['TemplateSlotBuilderPopover'] !== undefined)

  const created = SDK.createTemplateSession('Deploy {{env:staging|prod}} target {{file@file}} with {{model@model}} note {{task}}')!
  assert.ok(created !== null)
  const base = { compact: true, allowedFormats: ['directory', 'file'] as Array<'directory' | 'file'>, locale: 'zh-CN' as const, onClear: () => {} }
  const html = renderToString(e(SDK.TemplateSlotComposer, {
    ...base, session: created.session, onSlotChange: () => {}, onSubmit: () => {}, onEditAsText: () => {},
  }))
  assert.ok(html.includes('template-slot-composer--compact') && html.includes('模板填空') && html.includes('data-slot-format="file"'))
  assert.equal(html.includes('data-slot-format="model"'), false)

  const handleRef = React.createRef<SDK.TemplateSlotComposerHandle>()
  let submittedCount = 0, editAsTextCount = 0, currentSession = created.session
  function Harness() {
    const [session, setSession] = React.useState(created.session)
    currentSession = session
    return e(SDK.TemplateSlotComposer, {
      ...base, session, inline: true, browseNodeId: 'gpu-01', handleRef,
      onSlotChange: (name, value) => setSession((prev) => SDK.updateTemplateSessionValue(prev, name, value).session),
      onSubmit: () => { submittedCount += 1 }, onEditAsText: () => { editAsTextCount += 1 },
    })
  }
  await withMountedRoot(e(Harness), async ({ host }) => {
    assert.equal(host.querySelectorAll('select').length, 0)
    assert.ok(host.querySelector('[data-slot-name="env"][data-slot-kind="enum"]') !== null)
    assert.ok(host.querySelector('[data-slot-name="file"][data-slot-format="file"]') !== null)
    assert.ok(host.querySelector('[data-slot-name="model"][data-slot-format="model"]') === null)

    let valid = true
    await actRender(() => { valid = handleRef.current!.validateAndFocusMissing() })
    assert.ok(!valid && (host.querySelector('.template-slot-error')?.textContent ?? '').includes('file'))

    await actType(mustQuery<HTMLInputElement>(host, '[data-slot-name="file"] input'), 'src/app.ts')
    await actType(mustQuery<HTMLInputElement>(host, 'input[data-slot-name="model"]'), 'default')
    const taskInput = mustQuery<HTMLInputElement>(host, 'input[data-slot-name="task"]')
    await actType(taskInput, 'check logs')
    await actRender(() => { valid = handleRef.current!.validateAndFocusMissing() })
    assert.equal(valid, true)

    await actKey(taskInput, 'Enter')
    assert.equal(submittedCount, 1)
    assert.equal(
      SDK.renderTemplateText(SDK.parsePromptTemplate(currentSession.template), currentSession.values),
      'Deploy staging target src/app.ts with default note check logs',
    )
    await actKey(taskInput, 'Escape')
    assert.equal(editAsTextCount, 1)
  })
})
