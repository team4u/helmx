/** Pure display model and copy for the builtin:token-speed badge (Fast Refresh friendly). */
import {
  DEFAULT_HELMX_LOCALE,
  resolveLocalizedText,
  type HelmxLocale,
  type LocalizedText,
} from '@helmx/ui'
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
  const tpsText = String(Math.max(1, Math.round(tps)))
  const tokens = Math.max(1, Math.round(status.outputTokens))
  const decode = secLabel(status.decodeMs)
  const source = resolveLocalizedText(SOURCE_LABELS[status.source] ?? SOURCE_LABELS.estimate!, locale)
  const ttft =
    typeof status.ttftMs === 'number' && Number.isFinite(status.ttftMs) && status.ttftMs >= 0
      ? loc(`; TTFT ${Math.round(status.ttftMs)}ms`, `；首字延迟 ${Math.round(status.ttftMs)}ms`, locale)
      : ''
  const text = `${tpsText} t/s`
  if (status.phase === 'settled') {
    if (status.basis === 'end_to_end') {
      return {
        text,
        title: loc(
          `Last turn ${tpsText} tok/s (buffered single-chunk response: ${tokens} tok over ${decode} end-to-end incl. request latency, basis ${source}${ttft})`,
          `最近回合 ${tpsText} tok/s（整包响应：${tokens} tok / 端到端 ${decode}，含请求等待，口径 ${source}${ttft}）`,
          locale,
        ),
      }
    }
    return {
      text,
      title: loc(
        `Last turn decode ${tpsText} tok/s (settled total ${tokens} tok, net decode time ${decode}, basis ${source}; excludes TTFT and tool execution${ttft})`,
        `最近回合解码 ${tpsText} tok/s（对账累计 ${tokens} tok，解码净耗时 ${decode}，口径 ${source}；不含首字延迟与工具执行${ttft}）`,
        locale,
      ),
    }
  }
  if (status.phase === 'tools') {
    if (status.basis === 'end_to_end') {
      return {
        text,
        title: loc(
          `Timer paused during tools · latest ${tpsText} tok/s (buffered response, basis ${source}; tool execution time is excluded; ${tokens} tok / ${decode} end-to-end${ttft})`,
          `工具执行暂停计时 · 最近 ${tpsText} tok/s（整包响应，口径 ${source}；工具执行耗时不计入；已生成 ${tokens} tok / 端到端 ${decode}${ttft}）`,
          locale,
        ),
      }
    }
    return {
      text,
      title: loc(
        `Timer paused during tools · latest decode ${tpsText} tok/s (basis ${source}; tool execution time is not counted as decode time; ${tokens} tok generated / ${decode} net decode${ttft})`,
        `工具执行暂停计时 · 最近解码 ${tpsText} tok/s（口径 ${source}；工具执行耗时不计入解码时间；已生成 ${tokens} tok / 解码 ${decode}${ttft}）`,
        locale,
      ),
    }
  }
  const winSec = status.windowMs / 1000
  const win = winSec.toFixed(winSec < 10 ? 1 : 0)
  return {
    text,
    title: loc(
      `Live decode ${tpsText} tok/s (${win}s sliding-window rate, basis ${source}; excludes TTFT and tool execution; ${tokens} tok generated / ${decode} net decode${ttft})`,
      `实时解码 ${tpsText} tok/s（${win}s 滑动窗口速率，口径 ${source}；不含首字延迟与工具执行；已生成 ${tokens} tok / 解码 ${decode}${ttft}）`,
      locale,
    ),
  }
}
