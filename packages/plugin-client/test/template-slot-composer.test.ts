import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { afterEach, test } from 'vitest'
import { PLUGIN_CLIENT_SHARED_EXPORTS, UI_SHARED_EXPORTS } from '@helmx/protocol'
import * as UiPkg from '@helmx/ui'
import * as SDK from '../src/index.js'
import * as PureSDK from '../src/pure.js'
import { actKey, actRender, actType, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'

const e = React.createElement
afterEach(() => resetHappyDom())

test('template-slot exports are locked in PLUGIN_CLIENT_SHARED_EXPORTS and UI_SHARED_EXPORTS', () => {
  const runtimeSymbols = [
    'TemplateSlotComposer', 'resolveTemplateSlotComposerCopy', 'mergeTemplateSlotComposerCopy',
    'parsePromptTemplate', 'hasTemplateSlots', 'createTemplateSession', 'updateTemplateSessionValue',
    'renderTemplateText', 'findFirstMissingRequiredSlot', 'isTemplateUntouched',
    'findTemplateSlotOccurrences', 'formatTemplateSlotToken',
  ] as const
  for (const name of runtimeSymbols) {
    assert.ok((PLUGIN_CLIENT_SHARED_EXPORTS as readonly string[]).includes(name))
    assert.ok((SDK as Record<string, unknown>)[name] !== undefined)
  }
  for (const pureName of runtimeSymbols.filter((n) => n !== 'TemplateSlotComposer')) {
    assert.ok((SDK as Record<string, unknown>)[pureName] === (PureSDK as Record<string, unknown>)[pureName])
  }
  assert.ok((UI_SHARED_EXPORTS as readonly string[]).includes('TemplateSlotBuilderPopover'))
  assert.ok((UiPkg as Record<string, unknown>)['TemplateSlotBuilderPopover'] !== undefined)
})

test('TemplateSlotComposer renders SSR safely and enforces formats, validation, submit, edit-as-text', async () => {
  const created = SDK.createTemplateSession(
    'Deploy {{env:staging|prod}} target {{file@file}} with {{model@model}} note {{task}}',
  )!
  assert.ok(created !== null)

  const html = renderToString(
    e(SDK.TemplateSlotComposer, {
      session: created.session, compact: true, allowedFormats: ['directory', 'file'], locale: 'zh-CN',
      onSlotChange: () => {}, onSubmit: () => {}, onEditAsText: () => {}, onClear: () => {},
    }),
  )
  assert.ok(html.includes('template-slot-composer--compact'))
  assert.ok(html.includes('模板填空'))
  assert.ok(html.includes('data-slot-format="file"'))
  assert.equal(html.includes('data-slot-format="model"'), false)

  const handleRef = React.createRef<SDK.TemplateSlotComposerHandle>()
  let submittedCount = 0
  let editAsTextCount = 0
  let currentSession = created.session

  function Harness(): React.JSX.Element {
    const [session, setSession] = React.useState(created.session)
    currentSession = session
    return e(SDK.TemplateSlotComposer, {
      session, compact: true, inline: true, browseNodeId: 'gpu-01',
      allowedFormats: ['directory', 'file'], locale: 'zh-CN', handleRef,
      onSlotChange: (name, value) => setSession((prev) => SDK.updateTemplateSessionValue(prev, name, value).session),
      onSubmit: () => { submittedCount += 1 },
      onEditAsText: () => { editAsTextCount += 1 },
      onClear: () => {},
    })
  }

  await withMountedRoot(e(Harness), async ({ host }) => {
    assert.equal(host.querySelectorAll('select').length, 0)
    assert.ok(host.querySelector('[data-slot-name="env"][data-slot-kind="enum"]') !== null)
    assert.ok(host.querySelector('[data-slot-name="file"][data-slot-format="file"]') !== null)
    assert.ok(host.querySelector('[data-slot-name="model"][data-slot-format="model"]') === null)

    let valid = true
    await actRender(() => { valid = handleRef.current!.validateAndFocusMissing() })
    assert.equal(valid, false)
    assert.ok((host.querySelector('.template-slot-error')?.textContent ?? '').includes('file'))

    const fileInput = host.querySelector<HTMLInputElement>('[data-slot-name="file"] input')!
    const modelInput = host.querySelector<HTMLInputElement>('input[data-slot-name="model"]')!
    const taskInput = host.querySelector<HTMLInputElement>('input[data-slot-name="task"]')!
    await actType(fileInput, 'src/app.ts')
    await actType(modelInput, 'default')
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
