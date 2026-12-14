/**
 * @helmx/ui decoupled context & pure formatter tests:
 * UiScope, UiLocaleProvider reactive subscribe/getLocale, shared primitive localization,
 * ViewBoundary localized error/retry UI, and timing/byte formatters.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { UI_SHARED_EXPORTS, type HelmxLocale } from '@helmx/protocol'
import * as HelmxUi from '../src/index.js'
import { actClick, actRender, withMountedRoot } from './helpers/dom-harness.js'

const e = React.createElement

function createLocaleStore(initial: HelmxLocale = 'en') {
  let current: HelmxLocale = initial
  const listeners = new Set<() => void>()
  return {
    getLocale: () => current,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    emit: () => {
      for (const l of listeners) l()
    },
    setLocale: (next: HelmxLocale) => {
      current = next
      for (const l of listeners) l()
    },
  }
}

test('UiScope & useUiScopeId: stamps display:contents when scoped, inherits ancestor, unwraps when absent', () => {
  let observedOutside: string | undefined = 'sentinel'
  let observedInside: string | undefined
  let observedOverride: string | undefined

  function Probe({ explicit, onRead }: { explicit?: string; onRead: (v: string | undefined) => void }) {
    onRead(HelmxUi.useUiScopeId(explicit))
    return e('span', { className: 'probe' }, 'ok')
  }

  const outsideHtml = renderToString(e(HelmxUi.UiScope, null, e(Probe, { onRead: (v) => (observedOutside = v) })))
  assert.doesNotMatch(outsideHtml, /data-plugin-id/)
  assert.equal(observedOutside, undefined)

  const insideHtml = renderToString(
    e(
      HelmxUi.UiScope,
      { scopeId: 'builtin:alpha' },
      e(Probe, { onRead: (v) => (observedInside = v) }),
      e(Probe, { explicit: 'ext:override', onRead: (v) => (observedOverride = v) }),
    ),
  )
  assert.match(insideHtml, /data-plugin-id="builtin:alpha"/)
  assert.match(insideHtml, /display:contents/)
  assert.equal(observedInside, 'builtin:alpha')
  assert.equal(observedOverride, 'ext:override')
})

test('UiLocaleProvider: static locale, reactive subscribe/getLocale, and bare default fallback', async () => {
  const seen: Array<{ locale: string; translated: string }> = []
  function LocaleProbe(): React.ReactNode {
    const locale = HelmxUi.useUiLocale()
    const t = HelmxUi.useUiTranslator()
    seen.push({ locale, translated: t({ en: 'Hello', 'zh-CN': '你好' }) })
    return e('div', null, locale)
  }

  assert.equal(renderToString(e(LocaleProbe)), '<div>en</div>')
  assert.equal(renderToString(e(HelmxUi.UiLocaleProvider, { locale: 'zh-CN' }, e(LocaleProbe))), '<div>zh-CN</div>')

  const store = createLocaleStore('en')
  let renderCount = 0
  const CountingProbe = React.memo(function CountingProbe(): React.ReactNode {
    renderCount += 1
    return e('span', null, HelmxUi.useUiLocale())
  })

  await withMountedRoot(
    e(HelmxUi.UiLocaleProvider, { subscribe: store.subscribe, getLocale: store.getLocale }, e(CountingProbe)),
    async ({ host }) => {
      assert.equal(host.textContent, 'en')
      const baseCount = renderCount
      await actRender(() => store.emit())
      assert.equal(renderCount, baseCount)
      await actRender(() => store.setLocale('zh-CN'))
      assert.equal(host.textContent, 'zh-CN')
      assert.equal(renderCount, baseCount + 1)
    },
  )

  assert.deepEqual(seen, [
    { locale: 'en', translated: 'Hello' },
    { locale: 'zh-CN', translated: '你好' },
  ])
})

test('shared UI primitives update labels with UiLocaleProvider without changing selected values', async () => {
  const store = createLocaleStore('en')
  const options = Array.from({ length: 5 }, (_, index) => ({ value: `v${index}`, label: `Option ${index}` }))
  const changes: string[][] = []

  await withMountedRoot(
    e(
      HelmxUi.UiLocaleProvider,
      { subscribe: store.subscribe, getLocale: store.getLocale },
      e(
        'div',
        null,
        e(HelmxUi.CopyButton, { text: 'user text' }),
        e(HelmxUi.DataTable, { loading: true, children: null }),
        e(HelmxUi.DataTable, { empty: true, children: null }),
        e(HelmxUi.MultiSelect, {
          options,
          value: ['v0', 'v1'],
          open: true,
          inline: true,
          onValuesChange: (values: string[]) => changes.push(values),
        }),
      ),
    ),
    async ({ host }) => {
      assert.equal(host.querySelector('button')?.getAttribute('title'), 'Copy')
      assert.equal(host.querySelector('[role="status"]')?.textContent, 'Loading…')
      assert.equal(host.querySelector('.table-empty')?.textContent, 'No data')
      assert.equal(host.querySelector('.helmx-select-label')?.textContent, '2 selected')
      assert.equal(host.querySelector('input')?.getAttribute('placeholder'), 'Search options…')

      await actRender(() => store.setLocale('zh-CN'))
      assert.equal(host.querySelector('button')?.getAttribute('title'), '复制')
      assert.equal(host.querySelector('[role="status"]')?.textContent, '加载中…')
      assert.equal(host.querySelector('.table-empty')?.textContent, '暂无数据')
      assert.equal(host.querySelector('.helmx-select-label')?.textContent, '已选择 2 项')
      assert.equal(host.querySelector('input')?.getAttribute('placeholder'), '搜索选项…')
      assert.equal(host.querySelectorAll('[role="option"][aria-selected="true"]').length, 2)
      assert.deepEqual(changes, [])

      await actRender(() => store.setLocale('en'))
      assert.equal(host.querySelector('.helmx-select-label')?.textContent, '2 selected')
      assert.equal(host.querySelector('button')?.getAttribute('title'), 'Copy')
    },
  )
})

test('ViewBoundary translates retry UI & empty error fallback across UiLocaleProvider changes', async () => {
  const previousConsoleError = console.error
  console.error = () => {}
  try {
    for (const c of [
      {
        label: undefined,
        errMsg: 'stable render diagnostic',
        enTitle: 'View failed to render',
        enBody: 'stable render diagnostic',
        zhTitle: '视图渲染失败',
        zhBody: 'stable render diagnostic',
        restored: 'restored user content',
      },
      {
        label: 'Plugin',
        errMsg: '',
        enTitle: 'Plugin failed to render',
        enBody: 'Unexpected render error',
        zhTitle: 'Plugin渲染失败',
        zhBody: '发生未知渲染错误',
        restored: 'recovered content',
      },
    ]) {
      const store = createLocaleStore('en')
      let failing = true
      function Content(): React.ReactNode {
        if (failing) throw new Error(c.errMsg)
        return e('span', null, c.restored)
      }
      await withMountedRoot(
        e(
          HelmxUi.UiLocaleProvider,
          { subscribe: store.subscribe, getLocale: store.getLocale },
          e(HelmxUi.ViewBoundary, { ...(c.label ? { label: c.label } : {}), children: e(Content) }),
        ),
        async ({ host }) => {
          assert.ok(host.querySelector('[role="alert"]') !== null)
          assert.equal(host.querySelector('strong')?.textContent, c.enTitle)
          assert.equal(host.querySelector('p')?.textContent, c.enBody)
          await actRender(() => store.setLocale('zh-CN'))
          assert.equal(host.querySelector('strong')?.textContent, c.zhTitle)
          assert.equal(host.querySelector('p')?.textContent, c.zhBody)
          const retry = host.querySelector<HTMLButtonElement>('button')!
          assert.equal(retry.textContent, '重新渲染')
          failing = false
          await actClick(retry)
          assert.ok(host.querySelector('[role="alert"]') === null)
          assert.equal(host.textContent, c.restored)
        },
      )
    }
  } finally {
    console.error = previousConsoleError
  }
})

test('timing & byte formatters and resolveConversationTiming contract', () => {
  for (const name of [
    'formatTime',
    'formatCompactTimestamp',
    'formatDurationMs',
    'formatStopwatchMs',
    'formatOffsetMs',
    'resolveConversationTiming',
    'formatBytes',
    'normalizeProjectPathKey',
    'formatProjectPathLabel',
  ] as const) {
    assert.ok((UI_SHARED_EXPORTS as readonly string[]).includes(name))
    assert.equal(typeof HelmxUi[name], 'function')
  }

  for (const [ms, out] of [
    [undefined, ''],
    [-1, ''],
    [500, '500ms'],
    [1500, '1.5s'],
    [59_950, '1m0s'],
    [125_000, '2m5s'],
    [3_660_000, '1h1m'],
  ] as const) {
    assert.equal(HelmxUi.formatDurationMs(ms), out)
  }

  const badInputs = [undefined, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1] as const
  for (const bad of [...badInputs, -0.01]) assert.equal(HelmxUi.formatStopwatchMs(bad), '')
  for (const [ms, out] of [
    [0, '0s'],
    [999, '0s'],
    [1_000, '1s'],
    [12_345, '12s'],
    [59_999, '59s'],
    [60_000, '1m00s'],
    [65_999, '1m05s'],
    [750_000, '12m30s'],
    [3_599_999, '59m59s'],
    [3_600_000, '1h00m'],
    [3_900_000, '1h05m'],
    [3_959_999, '1h05m'],
    [36_000_000, '10h00m'],
  ] as const) {
    assert.equal(HelmxUi.formatStopwatchMs(ms), out)
  }

  for (const bad of [...badInputs, -0.5]) assert.equal(HelmxUi.formatOffsetMs(bad), '')
  for (const [ms, out] of [
    [0, '+00:00'],
    [999, '+00:00'],
    [15_000, '+00:15'],
    [15_999, '+00:15'],
    [135_000, '+02:15'],
    [3_599_999, '+59:59'],
    [3_600_000, '+1:00:00'],
    [3_735_000, '+1:02:15'],
    [36_000_000, '+10:00:00'],
  ] as const) {
    assert.equal(HelmxUi.formatOffsetMs(ms), out)
  }
  assert.equal(HelmxUi.formatBytes(1024), '1.0 KiB')
  assert.equal(HelmxUi.normalizeProjectPathKey(' /root/code/helm/// '), '/root/code/helm')
  assert.equal(HelmxUi.normalizeProjectPathKey('/'), '/')
  assert.equal(HelmxUi.normalizeProjectPathKey('c:\\\\'), 'C:\\')
  assert.equal(HelmxUi.normalizeProjectPathKey(''), '')
  const projectKeys = ['/root/code/helm', '/srv/work/helm', '/root/code/docs']
  assert.equal(HelmxUi.formatProjectPathLabel('/root/code/helm', projectKeys), 'code/helm')
  assert.equal(HelmxUi.formatProjectPathLabel('/srv/work/helm', projectKeys), 'work/helm')
  assert.equal(HelmxUi.formatProjectPathLabel('/root/code/docs', projectKeys), 'docs')
})
