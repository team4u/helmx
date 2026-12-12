import assert from 'node:assert/strict'
import { test } from 'vitest'
import React from 'react'
import { renderToString } from 'react-dom/server'
import { Checkbox, Switch } from '../src/index.js'

const e = React.createElement
const EMOJI_RE = /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}]/u

test('Switch：基础状态、受控 checked、WAI-ARIA 属性与零 Emoji', () => {
  const offHtml = renderToString(e(Switch, { checked: false, onChange: () => {}, label: '网关状态', id: 'gateway-switch' }))
  for (const re of [
    /<span class="helmx-switch-wrap">/,
    /role="switch"/,
    /aria-checked="false"/,
    /id="gateway-switch"/,
    /class="helmx-switch"/,
    /class="helmx-switch-thumb"/,
    /<label for="gateway-switch" class="helmx-switch-label">网关状态<\/label>/,
  ]) {
    assert.match(offHtml, re)
  }
  assert.doesNotMatch(offHtml, /<label[^>]*>[\s\S]*<button/)
  assert.doesNotMatch(offHtml, /is-checked/)
  assert.doesNotMatch(offHtml, EMOJI_RE)

  const onHtml = renderToString(e(Switch, { checked: true, onChange: () => {}, label: '已开启' }))
  assert.match(onHtml, /aria-checked="true"/)
  assert.match(onHtml, /is-checked/)

  const disabledHtml = renderToString(e(Switch, { checked: true, disabled: true, onChange: () => {}, label: '只读开关' }))
  assert.match(disabledHtml, /class="helmx-switch-wrap is-disabled"/)
  assert.match(disabledHtml, /disabled=""/)

  const noLabelHtml = renderToString(e(Switch, { checked: false, onChange: () => {}, 'aria-label': '静默开关' }))
  assert.match(noLabelHtml, /<span class="helmx-switch-wrap">/)
  assert.match(noLabelHtml, /aria-label="静默开关"/)
  assert.doesNotMatch(noLabelHtml, /helmx-switch-label/)
})

test('Checkbox：未选、勾选、半选（indeterminate）、无障碍与零 Emoji', () => {
  const uncheckedHtml = renderToString(
    e(Checkbox, { checked: false, onChange: () => {}, label: '多选条目', id: 'item-chk' }),
  )
  for (const re of [
    /<span class="helmx-checkbox-wrap">/,
    /role="checkbox"/,
    /aria-checked="false"/,
    /id="item-chk"/,
    /class="helmx-checkbox"/,
    /<label for="item-chk" class="helmx-checkbox-label">多选条目<\/label>/,
  ]) {
    assert.match(uncheckedHtml, re)
  }
  assert.doesNotMatch(uncheckedHtml, /<label[^>]*>[\s\S]*<button/)
  assert.doesNotMatch(uncheckedHtml, /is-checked/)
  assert.doesNotMatch(uncheckedHtml, /is-indeterminate/)
  assert.doesNotMatch(uncheckedHtml, EMOJI_RE)

  const checkedHtml = renderToString(e(Checkbox, { checked: true, onChange: () => {}, label: '强制重装/重试' }))
  assert.match(checkedHtml, /aria-checked="true"/)
  assert.match(checkedHtml, /is-checked/)
  assert.match(checkedHtml, /<svg/)

  const indHtml = renderToString(
    e(Checkbox, { checked: false, indeterminate: true, onChange: () => {}, label: 'Select all（部分选中）' }),
  )
  assert.match(indHtml, /aria-checked="mixed"/)
  assert.match(indHtml, /is-indeterminate/)
  assert.match(indHtml, /<svg/)

  const disabledHtml = renderToString(e(Checkbox, { checked: true, disabled: true, onChange: () => {}, label: '受保护' }))
  assert.match(disabledHtml, /class="helmx-checkbox-wrap is-disabled"/)
  assert.match(disabledHtml, /disabled=""/)

  const noLabelHtml = renderToString(
    e(Checkbox, { className: 'sidebar-batch-checkbox', checked: true, onChange: () => {}, 'aria-label': '选择会话' }),
  )
  assert.match(noLabelHtml, /class="helmx-checkbox-wrap sidebar-batch-checkbox"/)
  assert.doesNotMatch(noLabelHtml, /helmx-checkbox-label/)
})
