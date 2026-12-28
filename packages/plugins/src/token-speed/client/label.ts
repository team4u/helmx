/** Pure display model and copy for the builtin:token-speed badge. */
import { DEFAULT_HELMX_LOCALE, resolveLocalizedText, type HelmxLocale, type LocalizedText } from '@helmx/ui'
import type { TokenSpeedSource, TokenSpeedStatus } from '../contracts.js'

const SPEED_UNIT = 't/s'

const SOURCE_LABELS: Record<TokenSpeedSource, LocalizedText> = {
  provider: { en: 'provider usage', 'zh-CN': '供应商 usage' },
  mixed: { en: 'provider usage + CJK-aware char estimate', 'zh-CN': '供应商 usage + 中英字符估算混合' },
  estimate: { en: 'CJK-aware char estimate', 'zh-CN': '中英字符估算' },
}

const loc = (en: string, zh: string, locale: HelmxLocale): string => resolveLocalizedText({ en, 'zh-CN': zh }, locale)
const secLabel = (ms: number): string => ms < 1_000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`

export function tokenSpeedLabelOf(
  status: TokenSpeedStatus,
  locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
): { text: string; title: string } {
  const rate = status.rate ?? status.previousRate
  if (!rate || !Number.isFinite(rate.tps) || rate.tps <= 0) {
    const title = status.phase === 'decoding'
      ? loc('Waiting for enough output to measure speed', '等待足够的输出样本', locale)
      : loc('No measurable speed for this turn', '本回合无可用测速样本', locale)
    return { text: `— ${SPEED_UNIT}`, title }
  }
  const tps = Math.max(1, Math.round(rate.tps))
  const tokens = Math.round(rate.tokens)
  const elapsed = secLabel(rate.ms)
  const source = resolveLocalizedText(SOURCE_LABELS[rate.source], locale)
  const showingPrevious = status.rate === undefined
  const phase = showingPrevious ? loc('Last measured', '最近有效测速 · ', locale)
    : status.phase === 'tools' ? loc('Tools running · latest', '工具执行中 · 最近', locale)
    : status.phase === 'settled' ? loc('Last turn', '最近回合', locale) : loc('Live', '实时', locale)
  const basis = rate.basis === 'end_to_end' ? loc('end-to-end', '端到端', locale) : loc('decode', '解码', locale)
  const details = [loc(`${tokens} tok / ${elapsed}`, `${tokens} token / ${elapsed}`, locale), source]
  if (rate.basis === 'end_to_end') details.push(loc('includes request latency', '含请求等待', locale))
  if (rate.excludesUnobservedReasoning) details.push(loc('untimed reasoning excluded', '扣除未能计时的推理 token', locale))
  if (!showingPrevious && status.phase === 'settled' && status.outputTokens !== rate.tokens) {
    const total = Math.round(status.outputTokens)
    details.push(loc(`${total} total output tokens`, `累计输出 ${total} token`, locale))
  }
  if (!showingPrevious && status.ttftMs !== undefined) details.push(loc(`TTFT ${Math.round(status.ttftMs)} ms`, `首字延迟 ${Math.round(status.ttftMs)} ms`, locale))
  const sample = details.join(' · ')
  return { text: `${tps} ${SPEED_UNIT}`, title: loc(`${phase} ${basis} ${tps} tok/s (${sample})`, `${phase}${basis} ${tps} tok/s（${sample}）`, locale) }
}
