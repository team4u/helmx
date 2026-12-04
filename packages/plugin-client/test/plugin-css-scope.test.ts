/**
 * PluginScope & SDK Portal `data-plugin-id` attribute stamping contract tests:
 * - `<PluginScope>` renders a layout-transparent `display: contents` anchor stamping
 *   `data-plugin-id="<id>"` inside a plugin context and passes through unwrapped outside;
 * - SDK portalled surfaces (e.g. `DialogContent`) automatically stamp `data-plugin-id`
 *   so build-time pre-scoped `:where([data-plugin-id="..."])` CSS from `@helmx/plugin-build`
 *   isolates inline subtrees and portals from host chrome and sibling plugins.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import React from 'react'

const { act } = await import('react')
const { createRoot } = await import('react-dom/client')
const { renderToString } = await import('react-dom/server')
const { PluginClientContext } = await import('../src/plugin-context.js')
const { PluginScope } = await import('../src/ui/PluginScope.js')
const { Dialog, DialogContent, DialogOverlay, DialogPortal, DialogTitle } = await import('@helmx/ui')

const e = React.createElement

function makePluginCtx(pluginId: string) {
  return {
    pluginId,
    callAction: async () => ({}),
    fetchRoute: async () => { throw new Error('fetchRoute not implemented in test stub') },
    submitInput: async () => {},
    openScreen: () => {},
    openSplitScreen: () => {},
    openAgentStandby: () => {},
    openConversationDrawer: () => {},
    openArtifact: () => {},
    openWorkbench: () => {},
    closeWorkbench: () => {},
    notify: () => {},
    getPluginDoc: async () => undefined,
    getPluginSessionDoc: async () => undefined,
    theme: 'dark' as const,
    locale: 'en' as const,
    translate: (text: unknown) => (typeof text === 'string' ? text : ''),
  }
}

test('PluginScope SSR: renders display:contents anchor inside plugin context and passes through unwrapped outside', { timeout: 60_000 }, () => {
  const outside = renderToString(e(PluginScope, null, e('span', { className: 'host-chip' }, 'Host')))
  assert.doesNotMatch(outside, /data-plugin-id/)
  assert.match(outside, /host-chip/)

  const inside = renderToString(
    e(
      PluginClientContext.Provider,
      { value: makePluginCtx('builtin:triggers') },
      e(PluginScope, null, e('span', { className: 'app-chip' }, 'App')),
    ),
  )
  assert.match(inside, /data-plugin-id="builtin:triggers"/)
  assert.match(inside, /display:contents/)

  const explicit = renderToString(
    e(PluginScope, { pluginId: 'ext:custom' }, e('span', null, 'Custom')),
  )
  assert.match(explicit, /data-plugin-id="ext:custom"/)
})

test('PluginScope DOM: data-plugin-id anchor and SDK portal stamping isolate pre-scoped rules across host, plugins, and portals', { timeout: 60_000 }, async () => {
  const hostStyle = document.createElement('style')
  hostStyle.textContent = `
    .box { color: rgb(10, 10, 10); }
    .modal { color: rgb(20, 20, 20); }
  `
  const scope = ':where([data-plugin-id="ext:alpha"])'
  const pluginAStyle = document.createElement('style')
  pluginAStyle.textContent = `
    ${scope} .box, ${scope}.box { color: rgb(1, 2, 3); }
    ${scope} .box.box-accent, ${scope}.box.box-accent { color: rgb(4, 5, 6); }
    ${scope} .my-portal, ${scope}.my-portal { color: rgb(7, 8, 9); }
    ${scope} .my-portal .inner-note, ${scope}.my-portal .inner-note { color: rgb(11, 22, 33); }
  `
  document.head.append(hostStyle, pluginAStyle)

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)

  try {
    await act(async () => {
      root.render(
        e(
          React.Fragment,
          null,
          e('div', { className: 'box', id: 'host-box' }, 'Host'),
          e(
            PluginClientContext.Provider,
            { value: makePluginCtx('ext:alpha') },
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
            { value: makePluginCtx('ext:beta') },
            e(PluginScope, null, e('div', { className: 'box', id: 'beta-box' }, 'Beta')),
          ),
        ),
      )
    })

    const hostBox = document.getElementById('host-box')!
    const alphaBox = document.getElementById('alpha-box')!
    const alphaAccent = document.getElementById('alpha-accent')!
    const betaBox = document.getElementById('beta-box')!
    const alphaPortal = document.getElementById('alpha-portal')!
    const alphaPortalNote = document.getElementById('alpha-portal-note')!

    assert.equal(getComputedStyle(hostBox).color, 'rgb(10, 10, 10)', 'plugin A CSS must never leak onto host chrome')
    assert.equal(getComputedStyle(betaBox).color, 'rgb(10, 10, 10)', 'plugin A CSS must never leak onto plugin B')
    assert.equal(getComputedStyle(alphaBox).color, 'rgb(1, 2, 3)', 'pre-scoped plugin rule cleanly overrides host rule')
    assert.equal(getComputedStyle(alphaAccent).color, 'rgb(4, 5, 6)', 'intra-plugin specificity is preserved under :where(...)')
    assert.equal(alphaPortal.getAttribute('data-plugin-id'), 'ext:alpha', 'portalled DialogContent carries data-plugin-id')
    assert.equal(getComputedStyle(alphaPortal).color, 'rgb(7, 8, 9)', 'portalled DialogContent root matches self-scoped plugin selector')
    assert.equal(getComputedStyle(alphaPortalNote).color, 'rgb(11, 22, 33)', 'descendants inside portalled DialogContent match scoped selector')
  } finally {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    hostStyle.remove()
    pluginAStyle.remove()
  }
})
