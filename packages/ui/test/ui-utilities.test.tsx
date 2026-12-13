import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { afterEach, describe, it } from 'vitest'
import { PLUGIN_CLIENT_SHARED_EXPORTS, UI_SHARED_EXPORTS } from '@helmx/protocol'
import { copyToClipboard } from '../src/clipboard.js'
import * as IconsModule from '../src/icons.js'
import * as HelmxUi from '../src/index.js'
import {
  HelmxIcon,
  isImeComposingEvent,
  useIsomorphicLayoutEffect,
  type HelmxIconName,
  type ImeComposingEventLike,
} from '../src/index.js'
import { joinClass } from '../src/join-class.js'
import { buildTabDisplayGroups } from '../src/primitives/tab-group-model.js'
import { resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'

afterEach(() => resetHappyDom())

describe('joinClass', () => {
  it('joins non-empty parts, drops falsy/blank parts, trims fragments, and handles conditionals', () => {
    assert.equal(joinClass(), '')
    assert.equal(joinClass('helmx-btn'), 'helmx-btn')
    assert.equal(joinClass('btn', 'btn-primary', 'btn-sm'), 'btn btn-primary btn-sm')
    assert.equal(joinClass('badge badge-ok', 'mono', 'custom-class'), 'badge badge-ok mono custom-class')
    assert.equal(joinClass(undefined, false, null, '', '   ', '\t\n'), '')
    assert.equal(
      joinClass('helmx-checkbox', false, null, undefined, '', '   ', 'is-checked'),
      'helmx-checkbox is-checked',
    )
    assert.equal(joinClass('  helmx-popover-content  ', '  extra-panel\t'), 'helmx-popover-content extra-panel')
    assert.equal(joinClass('\nhelmx-modal ', '   ', ' helmx-modal-sm\n'), 'helmx-modal helmx-modal-sm')

    const disabled = true
    const checked = false
    const size: 'sm' | 'md' | undefined = 'sm'
    const extraClassName: string | undefined = undefined
    assert.equal(
      joinClass(
        'helmx-select',
        size ? `helmx-select-${size}` : undefined,
        disabled && 'is-disabled',
        checked && 'is-checked',
        extraClassName,
      ),
      'helmx-select helmx-select-sm is-disabled',
    )
  })
})

describe('useIsomorphicLayoutEffect', () => {
  it('uses React.useLayoutEffect in DOM and runs before passive effects without throwing in SSR', async () => {
    assert.equal(typeof useIsomorphicLayoutEffect, 'function')
    assert.ok(useIsomorphicLayoutEffect === React.useLayoutEffect)
    assert.ok(useIsomorphicLayoutEffect !== React.useEffect)

    const order: string[] = []
    function Probe(): React.ReactNode {
      const ref = React.useRef<HTMLDivElement>(null)
      useIsomorphicLayoutEffect(() => {
        order.push(`layout:${ref.current?.textContent ?? 'null'}`)
      })
      React.useEffect(() => {
        order.push(`passive:${ref.current?.textContent ?? 'null'}`)
      })
      return <div ref={ref}>committed</div>
    }

    assert.equal(renderToString(<Probe />), '<div>committed</div>')
    assert.deepEqual(order, [])

    await withMountedRoot(<Probe />, () => {
      assert.deepEqual(order, ['layout:committed', 'passive:committed'])
    })
  })
})

describe('copyToClipboard', () => {
  it('prefers navigator.clipboard.writeText, falls back to execCommand, returns false if absent', async () => {
    let copiedText = ''
    assert.equal(
      await copyToClipboard('测试内容 123', {
        navigator: { clipboard: { writeText: async (text: string) => { copiedText = text } } },
      }),
      true,
    )
    assert.equal(copiedText, '测试内容 123')

    let appendedValue = ''
    let execCommandCalled = false
    const fakeDoc = {
      body: { appendChild: (el: { value: string }) => { appendedValue = el.value }, removeChild: () => {} },
      createElement: (tag: string) =>
        tag === 'textarea'
          ? { value: '', style: {}, setAttribute() {}, focus() {}, select() {}, setSelectionRange() {} }
          : {},
      execCommand: (cmd: string) => (cmd === 'copy' ? ((execCommandCalled = true), true) : false),
    } as unknown as Pick<Document, 'body' | 'createElement' | 'execCommand'>

    assert.equal(await copyToClipboard('HTTP 环境降级复制', { navigator: {}, document: fakeDoc }), true)
    assert.equal(execCommandCalled, true)
    assert.equal(appendedValue, 'HTTP 环境降级复制')
    assert.equal(await copyToClipboard('no environment', { navigator: {}, document: undefined }), false)
  })
})

describe('HelmxIcon', () => {
  it('renders mapped lucide vector icons, normalizes casing/whitespace, and falls back to Circle safely', () => {
    const cases: ReadonlyArray<[HelmxIconName, RegExp]> = [
      ['laptop', /lucide-laptop/], ['server', /lucide-server/], ['circle-slash', /lucide-circle-slash/], ['slash', /lucide-slash/],
      ['file', /lucide-file(?!-)/], ['arrow-down', /lucide-arrow-down(?!-)/],
      ['arrow-down-to-line', /lucide-arrow-down-to-line/], ['git-pull-request', /lucide-git-pull-request/],
      ['list-filter', /lucide-list-filter/], ['more-horizontal', /lucide-ellipsis/],
      ['folder-open', /lucide-folder-open/], ['home', /lucide-home/], ['eye-off', /lucide-eye-off/],
      ['book-open', /lucide-book-open/], ['notebook-pen', /lucide-notebook-pen/],
      ['grip-vertical', /lucide-grip-vertical/], ['eraser', /lucide-eraser/],
      ['arrow-up-right', /lucide-arrow-up-right/], ['bookmark-plus', /lucide-bookmark-plus/],
      ['help-circle', /lucide-circle-question-mark/], ['history', /lucide-history/],
      ['link', /lucide-link(?!-)/], ['link-2', /lucide-link-2/], ['package', /lucide-package/],
      ['user', /lucide-user(?!s)/], ['users', /lucide-users/], ['panel-right', /lucide-panel-right(?!-)/],
      ['panel-right-close', /lucide-panel-right-close/], ['panel-right-open', /lucide-panel-right-open/],
      ['corner-up-left', /lucide-corner-up-left/], ['message-circle', /lucide-message-circle/],
      ['columns', /lucide-columns-2/], ['git-compare', /lucide-git-compare/],
      ['hash', /lucide-hash/], ['inbox', /lucide-inbox/],
      ['layout-list', /lucide-layout-list/], ['rows-3', /lucide-rows-3/],
      ['star', /lucide-star/], ['table', /lucide-table/], ['wifi-off', /lucide-wifi-off/],
    ]
    for (const [name, pattern] of cases) {
      const html = renderToString(<HelmxIcon name={name} size={16} />)
      assert.match(html, /<svg\b/)
      assert.match(html, pattern)
      assert.doesNotMatch(html, /\blucide-circle(?:\s|")/)
    }
    assert.match(renderToString(<HelmxIcon name={'  Laptop  '} />), /lucide-laptop/)
    for (const bad of [undefined, '', 'does-not-exist', 'toString', 'constructor']) {
      const html = renderToString(<HelmxIcon name={bad} />)
      assert.match(html, /<svg\b/)
      assert.match(html, /lucide-circle(?:\s|")/)
    }
    assert.deepEqual(Object.keys(IconsModule), ['HelmxIcon'])
    assert.equal(typeof IconsModule.HelmxIcon, 'function')
  })
})

describe('isImeComposingEvent', () => {
  it('is registered in UI_SHARED_EXPORTS, disjoint from plugin-client, and handles native/synthetic IME flags', () => {
    const sharedUi = UI_SHARED_EXPORTS as readonly string[]
    const sharedClient = PLUGIN_CLIENT_SHARED_EXPORTS as readonly string[]
    assert.ok(sharedUi.includes('isImeComposingEvent'))
    assert.equal(sharedClient.includes('isImeComposingEvent'), false)

    assert.equal(isImeComposingEvent(null), false)
    assert.equal(isImeComposingEvent(undefined), false)
    assert.equal(isImeComposingEvent({}), false)

    const mutableEvent: ImeComposingEventLike = {}
    mutableEvent.isComposing = true
    mutableEvent.keyCode = 13
    mutableEvent.nativeEvent = { isComposing: false, keyCode: 13 }
    assert.equal(isImeComposingEvent(mutableEvent), true)

    assert.equal(isImeComposingEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true })), true)
    assert.equal(isImeComposingEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: false })), false)
    assert.equal(isImeComposingEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229 })), true)
    assert.equal(isImeComposingEvent({ keyCode: 13, nativeEvent: { isComposing: true, keyCode: 13 } }), true)
    assert.equal(isImeComposingEvent({ keyCode: 13, nativeEvent: { isComposing: false, keyCode: 229 } }), true)
    assert.equal(isImeComposingEvent({ keyCode: 229, nativeEvent: { isComposing: false, keyCode: 13 } }), true)
    assert.equal(isImeComposingEvent({ keyCode: 13, nativeEvent: { isComposing: false, keyCode: 13 } }), false)
  })
})

describe('shared exports, tab-group-model, and consolidated primitives', () => {
  it('exposes every UI_SHARED_EXPORTS symbol and renders consolidated primitives cleanly in SSR', () => {
    for (const sym of UI_SHARED_EXPORTS) {
      assert.ok(sym in HelmxUi, `UI_SHARED_EXPORTS symbol ${sym} missing`)
    }
    const html = renderToString(
      <HelmxUi.Stack gap="sm">
        <HelmxUi.Badge tone="accent">ok</HelmxUi.Badge>
        <HelmxUi.MonoId value="id-1" />
        <HelmxUi.Kbd>Esc</HelmxUi.Kbd>
        <HelmxUi.LoadingState label="Loading" />
        <HelmxUi.Switch checked onChange={() => {}} aria-label="Flag" />
      </HelmxUi.Stack>,
    )
    assert.match(html, /helmx-stack/)
    assert.match(html, /badge badge-accent/)
    assert.match(html, /id-1/)
    assert.match(html, /Esc/)
  })

  it('groups cross-domain tabs when threshold is met and preserves stable item order', () => {
    const items = [
      { key: 'a', label: 'A' },
      { key: 'b', label: 'B' },
      { key: 'c', label: 'C' },
      { key: 'd', label: 'D' },
    ]
    const grouped = buildTabDisplayGroups(
      items,
      [
        { id: 'g1', label: 'Chats', itemKeys: ['b', 'a'] },
        { id: 'g2', label: 'Screens', itemKeys: ['d', 'c'] },
      ],
      4,
      { preserveItemOrder: true },
    )
    assert.equal(grouped.length, 2)
    assert.deepEqual(grouped[0]!.items.map((x) => x.key), ['a', 'b'])
    assert.deepEqual(grouped[1]!.items.map((x) => x.key), ['c', 'd'])

    const belowThreshold = buildTabDisplayGroups(
      items.slice(0, 3),
      [
        { id: 'g1', label: 'Chats', itemKeys: ['a', 'b'] },
        { id: 'g2', label: 'Screens', itemKeys: ['c'] },
      ],
      4,
    )
    assert.equal(belowThreshold.length, 0)
  })
})
