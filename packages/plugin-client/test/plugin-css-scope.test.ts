import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { afterEach, test } from 'vitest'
import { Dialog, DialogContent, DialogOverlay, DialogPortal, DialogTitle } from '@helmx/ui'
import { PluginClientContext } from '../src/plugin-context.js'
import { PluginScope } from '../src/ui/PluginScope.js'
import { makeStubPluginCtx, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'

const e = React.createElement
afterEach(() => resetHappyDom())

test('PluginScope SSR: renders display:contents anchor inside plugin context, unwraps outside', () => {
  const outside = renderToString(e(PluginScope, null, e('span', { className: 'host-chip' }, 'Host')))
  assert.doesNotMatch(outside, /data-plugin-id/)
  assert.match(outside, /host-chip/)

  const inside = renderToString(
    e(PluginClientContext.Provider, { value: makeStubPluginCtx('builtin:triggers') },
      e(PluginScope, null, e('span', { className: 'app-chip' }, 'App'))),
  )
  assert.match(inside, /data-plugin-id="builtin:triggers"/)
  assert.match(inside, /display:contents/)

  assert.match(
    renderToString(e(PluginScope, { pluginId: 'ext:custom' }, e('span', null, 'Custom'))),
    /data-plugin-id="ext:custom"/,
  )
})

test('PluginScope DOM: data-plugin-id anchor and SDK portal stamping isolate pre-scoped rules', async () => {
  const hostStyle = document.createElement('style')
  hostStyle.textContent = '.box { color: rgb(10, 10, 10); } .modal { color: rgb(20, 20, 20); }'
  const scope = ':where([data-plugin-id="ext:alpha"])'
  const pluginAStyle = document.createElement('style')
  pluginAStyle.textContent = [
    `${scope} .box, ${scope}.box { color: rgb(1, 2, 3); }`,
    `${scope} .box.box-accent, ${scope}.box.box-accent { color: rgb(4, 5, 6); }`,
    `${scope} .my-portal, ${scope}.my-portal { color: rgb(7, 8, 9); }`,
    `${scope} .my-portal .inner-note, ${scope}.my-portal .inner-note { color: rgb(11, 22, 33); }`,
  ].join('\n')
  document.head.append(hostStyle, pluginAStyle)

  try {
    await withMountedRoot(
      e(
        React.Fragment,
        null,
        e('div', { className: 'box', id: 'host-box' }, 'Host'),
        e(
          PluginClientContext.Provider,
          { value: makeStubPluginCtx('ext:alpha') },
          e(
            PluginScope,
            null,
            e('div', { className: 'box', id: 'alpha-box' }, 'Alpha'),
            e('div', { className: 'box box-accent', id: 'alpha-accent' }, 'Alpha Accent'),
            e(
              Dialog,
              { open: true },
              e(
                DialogPortal,
                null,
                e(DialogOverlay, null),
                e(
                  DialogContent,
                  { className: 'modal my-portal', id: 'alpha-portal' },
                  e(DialogTitle, null, 'Alpha Modal'),
                  e('p', { className: 'inner-note', id: 'alpha-portal-note' }, 'Note'),
                ),
              ),
            ),
          ),
        ),
        e(
          PluginClientContext.Provider,
          { value: makeStubPluginCtx('ext:beta') },
          e(PluginScope, null, e('div', { className: 'box', id: 'beta-box' }, 'Beta')),
        ),
      ),
      () => {
        assert.equal(getComputedStyle(document.getElementById('host-box')!).color, 'rgb(10, 10, 10)')
        assert.equal(getComputedStyle(document.getElementById('beta-box')!).color, 'rgb(10, 10, 10)')
        assert.equal(getComputedStyle(document.getElementById('alpha-box')!).color, 'rgb(1, 2, 3)')
        assert.equal(getComputedStyle(document.getElementById('alpha-accent')!).color, 'rgb(4, 5, 6)')
        const portal = document.getElementById('alpha-portal')!
        assert.equal(portal.getAttribute('data-plugin-id'), 'ext:alpha')
        assert.equal(getComputedStyle(portal).color, 'rgb(7, 8, 9)')
        assert.equal(getComputedStyle(document.getElementById('alpha-portal-note')!).color, 'rgb(11, 22, 33)')
      },
    )
  } finally {
    hostStyle.remove()
    pluginAStyle.remove()
  }
})
