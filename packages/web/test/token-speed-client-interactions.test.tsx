/**
 * builtin:token-speed compiled client TSX interactive DOM & contract tests (live and last-turn composer status badge).
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, beforeAll, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ComposerStatusSlotProps, PluginClientContext as PluginClientContextType } from '@helmx/protocol'
import { TOKEN_SPEED_DOC, TOKEN_SPEED_PLUGIN_ID, type TokenSpeedStatus } from '../../plugins/src/token-speed/contracts.js'
import { createSessionDocHost } from './helpers/plugin-session-doc.js'
import { importBuiltinClientModule, mountSharedPluginNamespaces } from './helpers/builtin-clients.js'
import { ensureHappyDom, resetHappyDom } from './helpers/dom-harness.js'
import { makeSpyHost } from './helpers/fixtures.js'

ensureHappyDom()

const e = React.createElement
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{1F1E6}-\u{1F1FF}]/u

let rawModule: Record<string, unknown>
let TokenSpeedStatusBadge: (props: ComposerStatusSlotProps) => React.ReactElement | null

const CONV = 10
const LIVE: TokenSpeedStatus = {
  phase: 'decoding', rate: { tps: 52.35, basis: 'decode', tokens: 45, ms: 860, source: 'mixed' },
  outputTokens: 500, source: 'mixed', ttftMs: 180, windowMs: 1000, updatedAt: 5_000,
}
const SETTLED: TokenSpeedStatus = {
  ...LIVE, phase: 'settled', rate: { tps: 125, basis: 'decode', tokens: 1_000, ms: 8_000, source: 'provider', excludesUnobservedReasoning: true },
  outputTokens: 1_200, source: 'provider', updatedAt: 12_000,
}

async function withBadge(
  ctx: PluginClientContextType, initial: TokenSpeedStatus | undefined,
  check: (container: HTMLElement, badge: () => HTMLElement | null, publish: (value: TokenSpeedStatus | null) => Promise<void>) => void | Promise<void>,
) {
  const harness = createSessionDocHost(TOKEN_SPEED_PLUGIN_ID, TOKEN_SPEED_DOC)
  if (initial) harness.setDocValue(CONV, initial)
  const publish = async (value: TokenSpeedStatus | null) => { await act(async () => harness.setDocValue(CONV, value)) }
  await harness.withRoot(ctx, e(TokenSpeedStatusBadge, { conversation: undefined }), ({ container }) =>
    check(container, () => container.querySelector<HTMLElement>('.token-speed-status'), publish))
}

describe('token-speed-client-interactions', () => {
  beforeAll(async () => {
    mountSharedPluginNamespaces({ realHooks: true })
    rawModule = await importBuiltinClientModule(TOKEN_SPEED_PLUGIN_ID, 'index.tsx')
    TokenSpeedStatusBadge = rawModule['TokenSpeedStatusBadge'] as typeof TokenSpeedStatusBadge
  })
  afterEach(resetHappyDom)

  test('Fast Refresh export, waiting placeholder, and live decode / tool-pause readings', async () => {
    assert.deepEqual(Object.keys(rawModule).filter((k) => k !== '__helmxClientCss'), ['TokenSpeedStatusBadge'])
    const ctx = makeSpyHost({ pluginId: TOKEN_SPEED_PLUGIN_ID, conversationId: CONV, theme: 'dark', locale: 'en' })
    await withBadge(ctx, undefined, async (container, badge, publish) => {
      assert.equal(container.innerHTML, '')
      await publish({ ...LIVE, rate: undefined, outputTokens: 0, ttftMs: undefined })
      const waiting = badge()
      assert.equal(waiting?.textContent, '— t/s')
      assert.equal(waiting?.getAttribute('title'), 'Waiting for enough output to measure speed')
      await publish(LIVE)
      const live = badge()!
      assert.ok(live === waiting)
      assert.ok(live !== null && live.classList.contains('mono') && live.classList.contains('tabular-nums') && live.tagName === 'SPAN')
      assert.equal(live.textContent, '52 t/s')
      assert.equal(live.getAttribute('title'), 'Live decode 52 tok/s (45 tok / 860 ms · provider usage + CJK-aware char estimate · TTFT 180 ms)')

      await publish({ ...LIVE, phase: 'tools', rate: { ...LIVE.rate!, tps: 62, tokens: 31, ms: 500 } })
      assert.equal(badge()!.textContent, '62 t/s')
      assert.match(badge()!.getAttribute('title') ?? '', /^Tools running · latest decode 62 tok\/s/)
      await publish(null)
      assert.ok(badge() === null)
    })
  })

  test('settled readings stay in the status row as the last turn rate, including the live -> settled transition, with zh-CN copy', async () => {
    const zh = makeSpyHost({ pluginId: TOKEN_SPEED_PLUGIN_ID, conversationId: CONV, theme: 'dark', locale: 'zh-CN' })
    await withBadge(zh, SETTLED, (_, badge) => {
      assert.equal(badge()!.textContent, '125 t/s')
      assert.equal(badge()!.getAttribute('title'), '最近回合解码 125 tok/s（1000 token / 8.0 s · 供应商 usage · 扣除未能计时的推理 token · 累计输出 1200 token · 首字延迟 180 ms）')
    })

    await withBadge(zh, LIVE, async (_, badge, publish) => {
      const live = badge()!
      assert.equal(live.textContent, '52 t/s')
      const title = live.getAttribute('title') ?? ''
      assert.equal(title, '实时解码 52 tok/s（45 token / 860 ms · 供应商 usage + 中英字符估算混合 · 首字延迟 180 ms）')
      assert.equal(EMOJI_RE.test(title), false)

      // Turn settlement keeps the reconciled last-turn rate in the row; the tooltip switches from live decode to the settled reconciliation.
      await publish(SETTLED)
      assert.equal(badge()!.textContent, '125 t/s')
      assert.match(badge()!.getAttribute('title') ?? '', /^最近回合解码 125 tok\/s（1000 token \/ 8\.0 s/)

      await publish({ ...LIVE, rate: undefined, previousRate: SETTLED.rate, outputTokens: 0, ttftMs: 999 })
      assert.ok(badge() === live)
      assert.equal(badge()?.textContent, '125 t/s')
      assert.equal(badge()?.getAttribute('title'), '最近有效测速 · 解码 125 tok/s（1000 token / 8.0 s · 供应商 usage · 扣除未能计时的推理 token）')
      await publish({ ...LIVE, rate: { ...LIVE.rate!, tps: 30, tokens: 18, ms: 600 }, outputTokens: 20, ttftMs: undefined })
      assert.equal(badge()!.textContent, '30 t/s')
      assert.doesNotMatch(badge()!.getAttribute('title') ?? '', /首字延迟 \d+ ms/)
      assert.match(badge()!.getAttribute('title') ?? '', /（18 token \/ 600 ms · 供应商 usage \+ 中英字符估算混合）$/)
      await publish({ ...SETTLED, rate: undefined, previousRate: SETTLED.rate, outputTokens: 1 })
      assert.ok(badge() === live)
      assert.equal(badge()?.textContent, '125 t/s')
      assert.match(badge()?.getAttribute('title') ?? '', /^最近有效测速 · 解码 125 tok\/s/)
      assert.doesNotMatch(badge()?.getAttribute('title') ?? '', /累计输出|首字延迟/)
    })
  })
})
