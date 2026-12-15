/** Pure display model and copy for the builtin:token-speed badge (Fast Refresh friendly). */
import { DEFAULT_HELMX_LOCALE, resolveLocalizedText, type HelmxLocale, type LocalizedText } from '@helmx/ui'
import type { TokenSpeedBasis } from '../contracts.js'

const SOURCE_LABELS: Record<string, LocalizedText> = {
  provider: { en: 'provider usage', 'zh-CN': '供应商 usage' },
  mixed: { en: 'provider usage + CJK-aware char estimate', 'zh-CN': '供应商 usage + 中英字符估算混合' },
  estimate: { en: 'CJK-aware char estimate', 'zh-CN': '中英字符估算' },
}

const loc = (en: string, zh: string, locale: HelmxLocale): string => resolveLocalizedText({ en, 'zh-CN': zh }, locale)
const secLabel = (ms: number): string => (ms / 1000 < 10 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms / 1000)}s`)

export function tokenSpeedLabelOf(
  status: {
    phase: 'decoding' | 'tools' | 'settled'
    tps?: number
    basis?: TokenSpeedBasis
    outputTokens: number
    decodeMs: number
    source: string
    ttftMs?: number
    windowMs: number
  },
  locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
): { text: string; title: string } | null {
  const tps = status.tps
  if (typeof tps !== 'number' || !Number.isFinite(tps) || tps <= 0) return null
  const r = String(Math.max(1, Math.round(tps)))
  const tok = Math.max(1, Math.round(status.outputTokens))
  const dec = secLabel(status.decodeMs)
  const src = resolveLocalizedText(SOURCE_LABELS[status.source] ?? SOURCE_LABELS.estimate!, locale)
  const ttft =
    typeof status.ttftMs === 'number' && Number.isFinite(status.ttftMs) && status.ttftMs >= 0
      ? loc(`; TTFT ${Math.round(status.ttftMs)}ms`, `；首字延迟 ${Math.round(status.ttftMs)}ms`, locale)
      : ''
  const text = `${r} t/s`
  const e2e = status.basis === 'end_to_end'
  if (status.phase === 'settled') {
    return {
      text,
      title: e2e
        ? loc(`Last turn ${r} tok/s (buffered single-chunk response: ${tok} tok over ${dec} end-to-end incl. request latency, basis ${src}${ttft})`, `最近回合 ${r} tok/s（整包响应：${tok} tok / 端到端 ${dec}，含请求等待，口径 ${src}${ttft}）`, locale)
        : loc(`Last turn decode ${r} tok/s (settled total ${tok} tok, net decode time ${dec}, basis ${src}; excludes TTFT and tool execution${ttft})`, `最近回合解码 ${r} tok/s（对账累计 ${tok} tok，解码净耗时 ${dec}，口径 ${src}；不含首字延迟与工具执行${ttft}）`, locale),
    }
  }
  if (status.phase === 'tools') {
    return {
      text,
      title: e2e
        ? loc(`Timer paused during tools · latest ${r} tok/s (buffered response, basis ${src}; tool execution time is excluded; ${tok} tok / ${dec} end-to-end${ttft})`, `工具执行暂停计时 · 最近 ${r} tok/s（整包响应，口径 ${src}；工具执行耗时不计入；已生成 ${tok} tok / 端到端 ${dec}${ttft}）`, locale)
        : loc(`Timer paused during tools · latest decode ${r} tok/s (basis ${src}; tool execution time is not counted as decode time; ${tok} tok generated / ${dec} net decode${ttft})`, `工具执行暂停计时 · 最近解码 ${r} tok/s（口径 ${src}；工具执行耗时不计入解码时间；已生成 ${tok} tok / 解码 ${dec}${ttft}）`, locale),
    }
  }
  const winSec = status.windowMs / 1000
  const win = winSec.toFixed(winSec < 10 ? 1 : 0)
  return {
    text,
    title: loc(
      `Live decode ${r} tok/s (${win}s sliding-window rate, basis ${src}; excludes TTFT and tool execution; ${tok} tok generated / ${dec} net decode${ttft})`,
      `实时解码 ${r} tok/s（${win}s 滑动窗口速率，口径 ${src}；不含首字延迟与工具执行；已生成 ${tok} tok / 解码 ${dec}${ttft}）`,
      locale,
    ),
  }
}
