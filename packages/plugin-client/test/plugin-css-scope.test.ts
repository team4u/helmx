import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { afterEach, test } from 'vitest'
import { Dialog, DialogContent, DialogOverlay, DialogPortal, DialogTitle } from '@helmx/ui'
import { PluginScope } from '../src/ui/PluginScope.js'
import { e, makeStubPluginCtx, resetHappyDom, withMountedRoot, withPluginCtx } from './helpers/dom-harness.js'

afterEach(() => resetHappyDom())

test('PluginScope: SSR unwraps outside context, stamps display:contents inside, and isolates DOM/portal CSS', async () => {
  const outside = renderToString(e(PluginScope, null, e('span', { className: 'host-chip' }, 'Host')))
  assert.doesNotMatch(outside, /data-plugin-id/)
  assert.match(outside, /host-chip/)
  const inside = renderToString(
    withPluginCtx(makeStubPluginCtx('builtin:triggers'), e(PluginScope, null, e('span', { className: 'app-chip' }, 'App'))),
  )
  assert.ok(/data-plugin-id="builtin:triggers"/.test(inside) && /display:contents/.test(inside))
  assert.match(renderToString(e(PluginScope, { pluginId: 'ext:custom' }, e('span', null, 'Custom'))), /data-plugin-id="ext:custom"/)

  const hostStyle = document.createElement('style')
  hostStyle.textContent = '.box { color: rgb(10, 10, 10); } .modal { color: rgb(20, 20, 20); }'
  const s = ':where([data-plugin-id="ext:alpha"])'
  const pluginAStyle = document.createElement('style')
  pluginAStyle.textContent = [
    `${s} .box, ${s}.box { color: rgb(1, 2, 3); }`,
    `${s} .box.box-accent, ${s}.box.box-accent { color: rgb(4, 5, 6); }`,
    `${s} .my-portal, ${s}.my-portal { color: rgb(7, 8, 9); }`,
    `${s} .my-portal .inner-note, ${s}.my-portal .inner-note { color: rgb(11, 22, 33); }`,
  ].join('\n')
  document.head.append(hostStyle, pluginAStyle)
  try {
    await withMountedRoot(
      e(React.Fragment, null,
        e('div', { className: 'box', id: 'host-box' }, 'Host'),
        withPluginCtx(makeStubPluginCtx('ext:alpha'), e(PluginScope, null,
          e('div', { className: 'box', id: 'alpha-box' }, 'Alpha'),
          e('div', { className: 'box box-accent', id: 'alpha-accent' }, 'Alpha Accent'),
          e(Dialog, { open: true }, e(DialogPortal, null, e(DialogOverlay, null),
            e(DialogContent, { className: 'modal my-portal', id: 'alpha-portal' },
              e(DialogTitle, null, 'Alpha Modal'), e('p', { className: 'inner-note', id: 'alpha-portal-note' }, 'Note')))))),
        withPluginCtx(makeStubPluginCtx('ext:beta'), e(PluginScope, null, e('div', { className: 'box', id: 'beta-box' }, 'Beta')))),
      () => {
        for (const [id, color] of [
          ['host-box', 'rgb(10, 10, 10)'], ['beta-box', 'rgb(10, 10, 10)'], ['alpha-box', 'rgb(1, 2, 3)'],
          ['alpha-accent', 'rgb(4, 5, 6)'], ['alpha-portal', 'rgb(7, 8, 9)'], ['alpha-portal-note', 'rgb(11, 22, 33)'],
        ] as const) assert.equal(getComputedStyle(document.getElementById(id)!).color, color)
        assert.equal(document.getElementById('alpha-portal')!.getAttribute('data-plugin-id'), 'ext:alpha')
      },
    )
  } finally { hostStyle.remove(); pluginAStyle.remove() }
})
