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
  phase: 'decoding', tps: 52.35, basis: 'decode', outputTokens: 500, decodeMs: 4_000, source: 'mixed', ttftMs: 180, windowMs: 1000, updatedAt: 5_000,
}
const SETTLED: TokenSpeedStatus = { ...LIVE, phase: 'settled', tps: 125, outputTokens: 1_200, decodeMs: 9_600, updatedAt: 12_000 }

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

  test('Fast Refresh export, no reading without a live rate, and live decode / tool-pause readings with honest tooltips', async () => {
    assert.deepEqual(Object.keys(rawModule).filter((k) => k !== '__helmxClientCss'), ['TokenSpeedStatusBadge'])
    const ctx = makeSpyHost({ pluginId: TOKEN_SPEED_PLUGIN_ID, conversationId: CONV, theme: 'dark', locale: 'en' })
    await withBadge(ctx, undefined, async (container, badge, publish) => {
      assert.equal(container.innerHTML, '')
      for (const empty of [null, { ...LIVE, tps: undefined }, { ...LIVE, tps: 0 }]) {
        await publish(empty)
        assert.ok(badge() === null)
      }
      await publish(LIVE)
      const live = badge()!
      assert.ok(live !== null && live.classList.contains('mono') && live.classList.contains('tabular-nums') && live.tagName === 'SPAN')
      assert.equal(live.textContent, '52 t/s')
      assert.match(live.getAttribute('title') ?? '', /^Live decode 52 tok\/s \(1\.0s sliding-window rate, basis provider usage \+ CJK-aware char estimate; excludes TTFT and tool execution; 500 tok generated \/ 4\.0s net decode; TTFT 180ms\)$/)

      await publish({ ...LIVE, phase: 'tools', tps: 61.6 })
      assert.equal(badge()!.textContent, '62 t/s')
      assert.match(badge()!.getAttribute('title') ?? '', /^Timer paused during tools · latest decode 62 tok\/s/)
    })
  })

  test('settled readings stay in the status row as the last turn rate, including the live -> settled transition, with zh-CN copy', async () => {
    const zh = makeSpyHost({ pluginId: TOKEN_SPEED_PLUGIN_ID, conversationId: CONV, theme: 'dark', locale: 'zh-CN' })
    await withBadge(zh, SETTLED, (_, badge) => {
      assert.equal(badge()!.textContent, '125 t/s')
      assert.match(badge()!.getAttribute('title') ?? '', /^最近回合解码 125 tok\/s（对账累计 1200 tok，解码净耗时 9\.6s，口径 供应商 usage \+ 中英字符估算混合；不含首字延迟与工具执行；首字延迟 180ms）$/)
    })

    await withBadge(zh, LIVE, async (_, badge, publish) => {
      const live = badge()!
      assert.equal(live.textContent, '52 t/s')
      const title = live.getAttribute('title') ?? ''
      assert.match(title, /^实时解码 52 tok\/s（1\.0s 滑动窗口速率，口径 供应商 usage \+ 中英字符估算混合；不含首字延迟与工具执行；已生成 500 tok \/ 解码 4\.0s；首字延迟 180ms）$/)
      assert.equal(EMOJI_RE.test(title), false)

      // Turn settlement keeps the reconciled last-turn rate in the row; the tooltip switches from live decode to the settled reconciliation.
      await publish(SETTLED)
      assert.equal(badge()!.textContent, '125 t/s')
      assert.match(badge()!.getAttribute('title') ?? '', /^最近回合解码 125 tok\/s（对账累计 1200 tok，解码净耗时 9\.6s/)

      // A new turn's first live frame replaces the settled reading without remount noise.
      await publish({ ...LIVE, phase: 'decoding', tps: 30.2, outputTokens: 20, decodeMs: 600, ttftMs: undefined })
      assert.equal(badge()!.textContent, '30 t/s')
      assert.doesNotMatch(badge()!.getAttribute('title') ?? '', /；首字延迟 \d+ms/)
      assert.match(badge()!.getAttribute('title') ?? '', /已生成 20 tok \/ 解码 0\.6s）$/)
    })
  })
})
