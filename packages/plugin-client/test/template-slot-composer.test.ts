/**
 * Shared `<TemplateSlotComposer />` and template-slot SDK tests:
 * - Manifest lock (`PLUGIN_CLIENT_SHARED_EXPORTS`) & `@helmx/plugin-client/pure` parity;
 * - SSR safety outside `<PluginClientHostContext.Provider>`;
 * - Inline text, enum `<Select>` (zero native `<select>`), `@file`/`@directory` via `<SchemaFieldControl>`,
 *   `allowedFormats` downgrade, required validation, `Enter` submit, and `Esc` edit-as-text / clear.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import * as ReactDOMClient from 'react-dom/client'
import { renderToString } from 'react-dom/server'
import { PLUGIN_CLIENT_SHARED_EXPORTS, UI_SHARED_EXPORTS } from '@helmx/protocol'
import * as UiPkg from '@helmx/ui'
import * as SDK from '../src/index.js'
import * as PureSDK from '../src/pure.js'

const e = React.createElement

function setInputVal(input: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto = Object.getPrototypeOf(input)
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
  setter?.call(input, value)
  const reactPropsKey = Object.keys(input).find((k) => k.startsWith('__reactProps$'))
  assert.ok(reactPropsKey !== undefined, 'expected React props handle on input')
  const props = (input as unknown as Record<string, Record<string, unknown>>)[reactPropsKey]!
  ;(props['onChange'] as (ev: { target: Element; currentTarget: Element }) => void)({
    target: input,
    currentTarget: input,
  })
}

test('template-slot exports are locked in PLUGIN_CLIENT_SHARED_EXPORTS, shared with pure entry, and TemplateSlotBuilderPopover is locked in UI_SHARED_EXPORTS', () => {
  const runtimeSymbols = [
    'TemplateSlotComposer',
    'resolveTemplateSlotComposerCopy',
    'mergeTemplateSlotComposerCopy',
    'parsePromptTemplate',
    'hasTemplateSlots',
    'createTemplateSession',
    'updateTemplateSessionValue',
    'renderTemplateText',
    'findFirstMissingRequiredSlot',
    'isTemplateUntouched',
    'findTemplateSlotOccurrences',
    'formatTemplateSlotToken',
  ] as const

  for (const name of runtimeSymbols) {
    assert.ok(
      (PLUGIN_CLIENT_SHARED_EXPORTS as readonly string[]).includes(name),
      `PLUGIN_CLIENT_SHARED_EXPORTS must include ${name}`,
    )
    assert.ok(
      (SDK as Record<string, unknown>)[name] !== undefined,
      `@helmx/plugin-client must export ${name}`,
    )
  }

  for (const pureName of runtimeSymbols.filter((n) => n !== 'TemplateSlotComposer')) {
    assert.ok(
      (SDK as Record<string, unknown>)[pureName] === (PureSDK as Record<string, unknown>)[pureName],
      `@helmx/plugin-client/pure must share exact reference for ${pureName}`,
    )
  }

  assert.ok(
    (UI_SHARED_EXPORTS as readonly string[]).includes('TemplateSlotBuilderPopover'),
    'UI_SHARED_EXPORTS must include TemplateSlotBuilderPopover',
  )
  assert.ok(
    (UiPkg as Record<string, unknown>)['TemplateSlotBuilderPopover'] !== undefined,
    '@helmx/ui must export TemplateSlotBuilderPopover',
  )
})

test('TemplateSlotComposer renders SSR safely and enforces allowedFormats, validation, submit, and edit-as-text in DOM', async () => {
  const created = SDK.createTemplateSession(
    'Deploy {{env:staging|prod}} target {{file@file}} with {{model@model}} note {{task}}',
  )
  assert.ok(created !== null)

  // 1. SSR safety outside host provider
  const html = renderToString(
    e(SDK.TemplateSlotComposer, {
      session: created.session,
      compact: true,
      allowedFormats: ['directory', 'file'],
      locale: 'zh-CN',
      onSlotChange: () => {},
      onSubmit: () => {},
      onEditAsText: () => {},
      onClear: () => {},
    }),
  )
  assert.ok(html.includes('template-slot-composer--compact'))
  assert.ok(html.includes('模板填空'))
  assert.ok(html.includes('data-slot-format="file"'))
  assert.equal(
    html.includes('data-slot-format="model"'),
    false,
    'disallowed @model format falls back to plain text slot when excluded from allowedFormats',
  )

  // 2. Interactive DOM behavior: validation, submit, edit-as-text, zero native <select>
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)
  const handleRef = React.createRef<SDK.TemplateSlotComposerHandle>()
  let submittedCount = 0
  let editAsTextCount = 0
  let currentSession = created.session

  function Harness(): React.JSX.Element {
    const [session, setSession] = React.useState(created!.session)
    currentSession = session
    return e(SDK.TemplateSlotComposer, {
      session,
      compact: true,
      inline: true,
      browseNodeId: 'gpu-01',
      allowedFormats: ['directory', 'file'],
      locale: 'zh-CN',
      handleRef,
      onSlotChange: (name, value) => {
        setSession((prev) => SDK.updateTemplateSessionValue(prev, name, value).session)
      },
      onSubmit: () => {
        submittedCount += 1
      },
      onEditAsText: () => {
        editAsTextCount += 1
      },
      onClear: () => {},
    })
  }

  try {
    await act(async () => {
      root.render(e(Harness))
    })

    assert.equal(container.querySelectorAll('select').length, 0, 'zero native <select>')
    assert.ok(container.querySelector('[data-slot-name="env"][data-slot-kind="enum"]') !== null)
    assert.ok(container.querySelector('[data-slot-name="file"][data-slot-format="file"]') !== null)
    assert.ok(container.querySelector('[data-slot-name="model"][data-slot-format="model"]') === null)

    // Validation fails when required slots are empty
    let valid = true
    await act(async () => {
      valid = handleRef.current!.validateAndFocusMissing()
    })
    assert.equal(valid, false)
    assert.ok((container.querySelector('.template-slot-error')?.textContent ?? '').includes('file'))

    // Fill all required slots
    const fileInput = container.querySelector<HTMLInputElement>('[data-slot-name="file"] input')
    const modelInput = container.querySelector<HTMLInputElement>('input[data-slot-name="model"]')
    const taskInput = container.querySelector<HTMLInputElement>('input[data-slot-name="task"]')
    assert.ok(fileInput !== null && modelInput !== null && taskInput !== null)

    await act(async () => {
      setInputVal(fileInput, 'src/app.ts')
      setInputVal(modelInput, 'default')
      setInputVal(taskInput, 'check logs')
    })

    await act(async () => {
      valid = handleRef.current!.validateAndFocusMissing()
    })
    assert.equal(valid, true)

    // Pressing Enter inside slot submits
    await act(async () => {
      taskInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    assert.equal(submittedCount, 1)

    const rendered = SDK.renderTemplateText(SDK.parsePromptTemplate(currentSession.template), currentSession.values)
    assert.equal(rendered, 'Deploy staging target src/app.ts with default note check logs')

    // Pressing Escape when touched triggers edit-as-text
    await act(async () => {
      taskInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    assert.equal(editAsTextCount, 1)
  } finally {
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})
