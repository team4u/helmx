import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { afterEach, describe, it } from 'vitest'
import { PLUGIN_CLIENT_SHARED_EXPORTS, UI_SHARED_EXPORTS } from '@helmx/protocol'
import { copyToClipboard } from '../src/clipboard.js'
import * as IconsModule from '../src/icons.js'
import * as HelmxUi from '../src/index.js'
import { HelmxIcon, isImeComposingEvent, useIsomorphicLayoutEffect, type HelmxIconName, type ImeComposingEventLike } from '../src/index.js'
import { joinClass } from '../src/join-class.js'
import { buildTabDisplayGroups } from '../src/primitives/tab-group-model.js'
import { resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'

afterEach(() => resetHappyDom())

describe('joinClass & useIsomorphicLayoutEffect & copyToClipboard', () => {
  it('joinClass joins non-empty parts, drops falsy/blank parts, trims fragments, and handles conditionals', () => {
    const disabled = true, checked = false, size: 'sm' | 'md' | undefined = 'sm', extra: string | undefined = undefined
    const cases: Array<[string, string]> = [
      [joinClass(), ''],
      [joinClass('helmx-btn'), 'helmx-btn'],
      [joinClass('btn', 'btn-primary', 'btn-sm'), 'btn btn-primary btn-sm'],
      [joinClass('badge badge-ok', 'mono', 'custom-class'), 'badge badge-ok mono custom-class'],
      [joinClass(undefined, false, null, '', '   ', '\t\n'), ''],
      [joinClass('helmx-checkbox', false, null, undefined, '', '   ', 'is-checked'), 'helmx-checkbox is-checked'],
      [joinClass('  helmx-popover-content  ', '  extra-panel\t'), 'helmx-popover-content extra-panel'],
      [joinClass('\nhelmx-modal ', '   ', ' helmx-modal-sm\n'), 'helmx-modal helmx-modal-sm'],
      [joinClass('helmx-select', size ? `helmx-select-${size}` : undefined, disabled && 'is-disabled', checked && 'is-checked', extra), 'helmx-select helmx-select-sm is-disabled'],
    ]
    for (const [actual, exp] of cases) assert.equal(actual, exp)
  })

  it('useIsomorphicLayoutEffect uses useLayoutEffect in DOM and runs before passive effects without throwing in SSR', async () => {
    assert.ok(useIsomorphicLayoutEffect === React.useLayoutEffect && useIsomorphicLayoutEffect !== React.useEffect)
    const order: string[] = []
    function Probe(): React.ReactNode {
      const ref = React.useRef<HTMLDivElement>(null)
      useIsomorphicLayoutEffect(() => { order.push(`layout:${ref.current?.textContent ?? 'null'}`) })
      React.useEffect(() => { order.push(`passive:${ref.current?.textContent ?? 'null'}`) })
      return <div ref={ref}>committed</div>
    }
    assert.equal(renderToString(<Probe />), '<div>committed</div>')
    assert.deepEqual(order, [])
    await withMountedRoot(<Probe />, () => assert.deepEqual(order, ['layout:committed', 'passive:committed']))
  })

  it('copyToClipboard prefers clipboard.writeText, falls back to execCommand, returns false if absent', async () => {
    let copied = ''
    assert.equal(await copyToClipboard('测试内容 123', { navigator: { clipboard: { writeText: async (t: string) => { copied = t } } } }), true)
    assert.equal(copied, '测试内容 123')
    let appended = '', execCalled = false
    const fakeDoc = {
      body: { appendChild: (el: { value: string }) => { appended = el.value }, removeChild: () => {} },
      createElement: (tag: string) => tag === 'textarea' ? { value: '', style: {}, setAttribute() {}, focus() {}, select() {}, setSelectionRange() {} } : {},
      execCommand: (cmd: string) => (cmd === 'copy' ? ((execCalled = true), true) : false),
    } as unknown as Pick<Document, 'body' | 'createElement' | 'execCommand'>
    assert.equal(await copyToClipboard('HTTP 环境降级复制', { navigator: {}, document: fakeDoc }), true)
    assert.deepEqual([execCalled, appended], [true, 'HTTP 环境降级复制'])
    assert.equal(await copyToClipboard('no environment', { navigator: {}, document: undefined }), false)
  })
})

describe('HelmxIcon & isImeComposingEvent', () => {
  it('renders mapped lucide vector icons, normalizes casing/whitespace, and falls back to Circle safely', () => {
    const cases: ReadonlyArray<[HelmxIconName, RegExp]> = [
      ['pencil', /lucide-pencil/], ['image', /lucide-image/],
      ['laptop', /lucide-laptop/], ['server', /lucide-server/], ['circle-slash', /lucide-circle-slash/], ['slash', /lucide-slash/],
      ['file', /lucide-file(?!-)/], ['arrow-down', /lucide-arrow-down(?!-)/], ['arrow-down-to-line', /lucide-arrow-down-to-line/],
      ['git-pull-request', /lucide-git-pull-request/], ['list-filter', /lucide-list-filter/], ['more-horizontal', /lucide-ellipsis/],
      ['folder-open', /lucide-folder-open/], ['home', /lucide-home/], ['eye-off', /lucide-eye-off/], ['book-open', /lucide-book-open/],
      ['notebook-pen', /lucide-notebook-pen/], ['grip-vertical', /lucide-grip-vertical/], ['eraser', /lucide-eraser/],
      ['arrow-up-right', /lucide-arrow-up-right/], ['bookmark-plus', /lucide-bookmark-plus/], ['help-circle', /lucide-circle-question-mark/],
      ['history', /lucide-history/], ['link', /lucide-link(?!-)/], ['link-2', /lucide-link-2/], ['package', /lucide-package/],
      ['user', /lucide-user(?!s)/], ['users', /lucide-users/], ['panel-right', /lucide-panel-right(?!-)/],
      ['panel-right-close', /lucide-panel-right-close/], ['panel-right-open', /lucide-panel-right-open/],
      ['corner-up-left', /lucide-corner-up-left/], ['message-circle', /lucide-message-circle/], ['columns', /lucide-columns-2/],
      ['git-compare', /lucide-git-compare/], ['hash', /lucide-hash/], ['inbox', /lucide-inbox/], ['layout-list', /lucide-layout-list/],
      ['rows-3', /lucide-rows-3/], ['star', /lucide-star/], ['table', /lucide-table/], ['wifi-off', /lucide-wifi-off/],
    ]
    for (const [name, pat] of cases) {
      const html = renderToString(<HelmxIcon name={name} size={16} />)
      assert.match(html, /<svg\b/); assert.match(html, pat); assert.doesNotMatch(html, /\blucide-circle(?:\s|")/)
    }
    assert.match(renderToString(<HelmxIcon name={'  Laptop  '} />), /lucide-laptop/)
    for (const bad of [undefined, '', 'does-not-exist', 'toString', 'constructor']) {
      const html = renderToString(<HelmxIcon name={bad} />)
      assert.match(html, /<svg\b/); assert.match(html, /lucide-circle(?:\s|")/)
    }
    assert.deepEqual(Object.keys(IconsModule), ['HelmxIcon'])
    assert.equal(typeof IconsModule.HelmxIcon, 'function')
  })

  it('isImeComposingEvent is in UI_SHARED_EXPORTS only and handles native/synthetic IME flags', () => {
    assert.ok((UI_SHARED_EXPORTS as readonly string[]).includes('isImeComposingEvent'))
    assert.equal((PLUGIN_CLIENT_SHARED_EXPORTS as readonly string[]).includes('isImeComposingEvent'), false)
    const mutable: ImeComposingEventLike = { isComposing: true, keyCode: 13, nativeEvent: { isComposing: false, keyCode: 13 } }
    const cases: Array<[unknown, boolean]> = [
      [null, false], [undefined, false], [{}, false], [mutable, true],
      [new KeyboardEvent('keydown', { key: 'Enter', isComposing: true }), true],
      [new KeyboardEvent('keydown', { key: 'Enter', isComposing: false }), false],
      [new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229 }), true],
      [{ keyCode: 13, nativeEvent: { isComposing: true, keyCode: 13 } }, true],
      [{ keyCode: 13, nativeEvent: { isComposing: false, keyCode: 229 } }, true],
      [{ keyCode: 229, nativeEvent: { isComposing: false, keyCode: 13 } }, true],
      [{ keyCode: 13, nativeEvent: { isComposing: false, keyCode: 13 } }, false],
    ]
    for (const [ev, exp] of cases) assert.equal(isImeComposingEvent(ev as ImeComposingEventLike), exp)
  })
})

describe('shared exports, tab-group-model, and consolidated primitives', () => {
  it('exposes every UI_SHARED_EXPORTS symbol and renders consolidated primitives cleanly in SSR', () => {
    for (const sym of UI_SHARED_EXPORTS) assert.ok(sym in HelmxUi, `missing ${sym}`)
    const html = renderToString(
      <HelmxUi.Stack gap="sm">
        <HelmxUi.Badge tone="accent">ok</HelmxUi.Badge>
        <HelmxUi.MonoId value="id-1" />
        <HelmxUi.Kbd>Esc</HelmxUi.Kbd>
        <HelmxUi.LoadingState label="Loading" />
        <HelmxUi.Switch checked onChange={() => {}} aria-label="Flag" />
      </HelmxUi.Stack>,
    )
    for (const re of [/helmx-stack/, /badge badge-accent/, /id-1/, /Esc/]) assert.match(html, re)
  })

  it('groups cross-domain tabs when threshold is met and preserves stable item order', () => {
    const items = ['a', 'b', 'c', 'd'].map((k) => ({ key: k, label: k.toUpperCase() }))
    const grouped = buildTabDisplayGroups(items, [
      { id: 'g1', label: 'Chats', itemKeys: ['b', 'a'] },
      { id: 'g2', label: 'Screens', itemKeys: ['d', 'c'] },
    ], 4, { preserveItemOrder: true })
    assert.deepEqual(grouped.map((g) => g.items.map((x) => x.key)), [['a', 'b'], ['c', 'd']])
    assert.equal(buildTabDisplayGroups(items.slice(0, 3), [
      { id: 'g1', label: 'Chats', itemKeys: ['a', 'b'] },
      { id: 'g2', label: 'Screens', itemKeys: ['c'] },
    ], 4).length, 0)
  })
})
