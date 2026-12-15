import assert from 'node:assert/strict'
import React from 'react'
import { renderToString } from 'react-dom/server'
import { test } from 'vitest'
import { Checkbox, Switch } from '../src/index.js'

const e = React.createElement
const EMOJI_RE = /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}]/u
const noop = () => {}

test.each([
  [
    'Switch off + label',
    e(Switch, { checked: false, onChange: noop, label: '网关状态', id: 'gateway-switch' }),
    [
      /<span class="helmx-switch-wrap">/, /role="switch"/, /aria-checked="false"/, /id="gateway-switch"/,
      /class="helmx-switch"/, /class="helmx-switch-thumb"/, /<label for="gateway-switch" class="helmx-switch-label">网关状态<\/label>/,
    ],
    [/<label[^>]*>[\s\S]*<button/, /is-checked/, EMOJI_RE],
  ],
  ['Switch on', e(Switch, { checked: true, onChange: noop, label: '已开启' }), [/aria-checked="true"/, /is-checked/], []],
  ['Switch disabled', e(Switch, { checked: true, disabled: true, onChange: noop, label: '只读开关' }), [/class="helmx-switch-wrap is-disabled"/, /disabled=""/], []],
  ['Switch no label', e(Switch, { checked: false, onChange: noop, 'aria-label': '静默开关' }), [/<span class="helmx-switch-wrap">/, /aria-label="静默开关"/], [/helmx-switch-label/]],
  [
    'Checkbox unchecked + label',
    e(Checkbox, { checked: false, onChange: noop, label: '多选条目', id: 'item-chk' }),
    [
      /<span class="helmx-checkbox-wrap">/, /role="checkbox"/, /aria-checked="false"/, /id="item-chk"/,
      /class="helmx-checkbox"/, /<label for="item-chk" class="helmx-checkbox-label">多选条目<\/label>/,
    ],
    [/<label[^>]*>[\s\S]*<button/, /is-checked/, /is-indeterminate/, EMOJI_RE],
  ],
  ['Checkbox checked', e(Checkbox, { checked: true, onChange: noop, label: '强制重装/重试' }), [/aria-checked="true"/, /is-checked/, /<svg/], []],
  ['Checkbox indeterminate', e(Checkbox, { checked: false, indeterminate: true, onChange: noop, label: 'Select all（部分选中）' }), [/aria-checked="mixed"/, /is-indeterminate/, /<svg/], []],
  ['Checkbox disabled', e(Checkbox, { checked: true, disabled: true, onChange: noop, label: '受保护' }), [/class="helmx-checkbox-wrap is-disabled"/, /disabled=""/], []],
  ['Checkbox no label + className', e(Checkbox, { className: 'sidebar-batch-checkbox', checked: true, onChange: noop, 'aria-label': '选择会话' }), [/class="helmx-checkbox-wrap sidebar-batch-checkbox"/], [/helmx-checkbox-label/]],
] as const)('ToggleControls SSR: %s', (_name, node, matches, excludes) => {
  const html = renderToString(node)
  for (const re of matches) assert.match(html, re)
  for (const re of excludes) assert.doesNotMatch(html, re)
})
