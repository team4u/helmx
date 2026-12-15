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
import { actClick, actRender, mustQuery, withMountedRoot } from './helpers/dom-harness.js'

const e = React.createElement

function createLocaleStore(initial: HelmxLocale = 'en') {
  let cur: HelmxLocale = initial
  const ls = new Set<() => void>()
  return {
    getLocale: () => cur,
    subscribe: (l: () => void) => { ls.add(l); return () => ls.delete(l) },
    emit: () => { for (const l of ls) l() },
    setLocale: (next: HelmxLocale) => { cur = next; for (const l of ls) l() },
  }
}

test('UiScope & useUiScopeId: stamps display:contents when scoped, inherits ancestor, unwraps when absent', () => {
  let out: string | undefined = 'sentinel', inside: string | undefined, override: string | undefined
  function Probe({ explicit, onRead }: { explicit?: string; onRead: (v: string | undefined) => void }) {
    onRead(HelmxUi.useUiScopeId(explicit))
    return e('span', { className: 'probe' }, 'ok')
  }
  assert.doesNotMatch(renderToString(e(HelmxUi.UiScope, null, e(Probe, { onRead: (v) => (out = v) }))), /data-plugin-id/)
  assert.equal(out, undefined)
  const insideHtml = renderToString(e(HelmxUi.UiScope, { scopeId: 'builtin:alpha' },
    e(Probe, { onRead: (v) => (inside = v) }), e(Probe, { explicit: 'ext:override', onRead: (v) => (override = v) })))
  assert.match(insideHtml, /data-plugin-id="builtin:alpha"/)
  assert.match(insideHtml, /display:contents/)
  assert.deepEqual([inside, override], ['builtin:alpha', 'ext:override'])
})

test('UiLocaleProvider: static locale, reactive subscribe/getLocale, and bare default fallback', async () => {
  const seen: Array<{ locale: string; translated: string }> = []
  function LocaleProbe(): React.ReactNode {
    const locale = HelmxUi.useUiLocale()
    seen.push({ locale, translated: HelmxUi.useUiTranslator()({ en: 'Hello', 'zh-CN': '你好' }) })
    return e('div', null, locale)
  }
  assert.equal(renderToString(e(LocaleProbe)), '<div>en</div>')
  assert.equal(renderToString(e(HelmxUi.UiLocaleProvider, { locale: 'zh-CN' }, e(LocaleProbe))), '<div>zh-CN</div>')

  const store = createLocaleStore('en')
  let renderCount = 0
  const CountingProbe = React.memo(() => { renderCount += 1; return e('span', null, HelmxUi.useUiLocale()) })
  await withMountedRoot(e(HelmxUi.UiLocaleProvider, { subscribe: store.subscribe, getLocale: store.getLocale }, e(CountingProbe)),
    async ({ host }) => {
      assert.equal(host.textContent, 'en')
      const base = renderCount
      await actRender(() => store.emit())
      assert.equal(renderCount, base)
      await actRender(() => store.setLocale('zh-CN'))
      assert.equal(host.textContent, 'zh-CN')
      assert.equal(renderCount, base + 1)
    })
  assert.deepEqual(seen, [{ locale: 'en', translated: 'Hello' }, { locale: 'zh-CN', translated: '你好' }])
})

test('shared UI primitives update labels with UiLocaleProvider without changing selected values', async () => {
  const store = createLocaleStore('en')
  const options = Array.from({ length: 5 }, (_, i) => ({ value: `v${i}`, label: `Option ${i}` }))
  const changes: string[][] = []
  await withMountedRoot(e(HelmxUi.UiLocaleProvider, { subscribe: store.subscribe, getLocale: store.getLocale },
    e('div', null,
      e(HelmxUi.CopyButton, { text: 'user text' }),
      e(HelmxUi.DataTable, { loading: true, children: null }),
      e(HelmxUi.DataTable, { empty: true, children: null }),
      e(HelmxUi.MultiSelect, { options, value: ['v0', 'v1'], open: true, inline: true, onValuesChange: (v: string[]) => changes.push(v) }),
    )),
    async ({ host }) => {
      const snap = () => [
        host.querySelector('button')?.getAttribute('title'),
        host.querySelector('[role="status"]')?.textContent,
        host.querySelector('.table-empty')?.textContent,
        host.querySelector('.helmx-select-label')?.textContent,
        host.querySelector('input')?.getAttribute('placeholder'),
      ]
      assert.deepEqual(snap(), ['Copy', 'Loading…', 'No data', '2 selected', 'Search options…'])
      await actRender(() => store.setLocale('zh-CN'))
      assert.deepEqual(snap(), ['复制', '加载中…', '暂无数据', '已选择 2 项', '搜索选项…'])
      assert.equal(host.querySelectorAll('[role="option"][aria-selected="true"]').length, 2)
      assert.deepEqual(changes, [])
      await actRender(() => store.setLocale('en'))
      assert.deepEqual([snap()[3], snap()[0]], ['2 selected', 'Copy'])
    })
})

test('ViewBoundary translates retry UI & empty error fallback across UiLocaleProvider changes', async () => {
  const origErr = console.error
  console.error = () => {}
  try {
    for (const c of [
      { label: undefined, errMsg: 'stable render diagnostic', en: ['View failed to render', 'stable render diagnostic'], zh: ['视图渲染失败', 'stable render diagnostic'], restored: 'restored user content' },
      { label: 'Plugin', errMsg: '', en: ['Plugin failed to render', 'Unexpected render error'], zh: ['Plugin渲染失败', '发生未知渲染错误'], restored: 'recovered content' },
    ]) {
      const store = createLocaleStore('en')
      let failing = true
      const Content = () => { if (failing) throw new Error(c.errMsg); return e('span', null, c.restored) }
      await withMountedRoot(e(HelmxUi.UiLocaleProvider, { subscribe: store.subscribe, getLocale: store.getLocale },
        e(HelmxUi.ViewBoundary, { ...(c.label ? { label: c.label } : {}), children: e(Content) })),
        async ({ host }) => {
          assert.ok(host.querySelector('[role="alert"]') !== null)
          assert.deepEqual([host.querySelector('strong')?.textContent, host.querySelector('p')?.textContent], c.en)
          await actRender(() => store.setLocale('zh-CN'))
          assert.deepEqual([host.querySelector('strong')?.textContent, host.querySelector('p')?.textContent], c.zh)
          const retry = mustQuery<HTMLButtonElement>(host, 'button')
          assert.equal(retry.textContent, '重新渲染')
          failing = false
          await actClick(retry)
          assert.ok(host.querySelector('[role="alert"]') === null)
          assert.equal(host.textContent, c.restored)
        })
    }
  } finally { console.error = origErr }
})

test('timing & byte formatters and resolveConversationTiming contract', () => {
  for (const name of [
    'formatTime', 'formatCompactTimestamp', 'formatDurationMs', 'formatStopwatchMs', 'formatOffsetMs',
    'resolveConversationTiming', 'formatBytes', 'normalizeProjectPathKey', 'formatProjectPathLabel',
  ] as const) {
    assert.ok((UI_SHARED_EXPORTS as readonly string[]).includes(name) && typeof HelmxUi[name] === 'function')
  }
  for (const [ms, out] of [[undefined, ''], [-1, ''], [500, '500ms'], [1500, '1.5s'], [59_950, '1m0s'], [125_000, '2m5s'], [3_660_000, '1h1m']] as const) {
    assert.equal(HelmxUi.formatDurationMs(ms), out)
  }
  const bad = [undefined, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1] as const
  for (const b of [...bad, -0.01]) assert.equal(HelmxUi.formatStopwatchMs(b), '')
  for (const [ms, out] of [
    [0, '0s'], [999, '0s'], [1_000, '1s'], [12_345, '12s'], [59_999, '59s'], [60_000, '1m00s'], [65_999, '1m05s'],
    [750_000, '12m30s'], [3_599_999, '59m59s'], [3_600_000, '1h00m'], [3_900_000, '1h05m'], [3_959_999, '1h05m'], [36_000_000, '10h00m'],
  ] as const) assert.equal(HelmxUi.formatStopwatchMs(ms), out)

  for (const b of [...bad, -0.5]) assert.equal(HelmxUi.formatOffsetMs(b), '')
  for (const [ms, out] of [
    [0, '+00:00'], [999, '+00:00'], [15_000, '+00:15'], [15_999, '+00:15'], [135_000, '+02:15'],
    [3_599_999, '+59:59'], [3_600_000, '+1:00:00'], [3_735_000, '+1:02:15'], [36_000_000, '+10:00:00'],
  ] as const) assert.equal(HelmxUi.formatOffsetMs(ms), out)

  assert.equal(HelmxUi.formatBytes(1024), '1.0 KiB')
  for (const [raw, norm] of [[' /root/code/helm/// ', '/root/code/helm'], ['/', '/'], ['c:\\\\', 'C:\\'], ['', '']] as const) {
    assert.equal(HelmxUi.normalizeProjectPathKey(raw), norm)
  }
  const keys = ['/root/code/helm', '/srv/work/helm', '/root/code/docs']
  for (const [p, label] of [['/root/code/helm', 'code/helm'], ['/srv/work/helm', 'work/helm'], ['/root/code/docs', 'docs']] as const) {
    assert.equal(HelmxUi.formatProjectPathLabel(p, keys), label)
  }
})
