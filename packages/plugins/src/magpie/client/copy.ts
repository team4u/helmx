/**
 * Display copy for `builtin:magpie` settings panel and composer quota status
 * (Fast Refresh friendly; zero Emoji).
 */
import { resolveLocalizedText, type HelmxLocale, type LocalizedText } from '@helmx/ui'

export const MAGPIE_COPY = {
  title: { en: 'Magpie Gateway', 'zh-CN': 'Magpie 网关' },
  refreshing: { en: 'Refreshing…', 'zh-CN': '刷新中...' },
  refresh: { en: 'Refresh model catalog', 'zh-CN': '刷新模型目录' },
  refreshedNotice: { en: 'Magpie model catalog refreshed.', 'zh-CN': '已刷新 Magpie 模型目录。' },
  loading: { en: 'Loading gateway status…', 'zh-CN': '网关状态读取中...' },
  yes: { en: 'Yes', 'zh-CN': '是' },
  no: { en: 'No', 'zh-CN': '否' },
  kvGatewayUrl: { en: 'Gateway URL', 'zh-CN': '网关地址' },
  kvLocalLoopback: { en: 'Local loopback', 'zh-CN': '本机 loopback' },
  kvReachable: { en: 'Reachable', 'zh-CN': '可达' },
  kvModels: { en: 'Models', 'zh-CN': '模型数' },
  kvModelsCached: { en: 'Models (cached)', 'zh-CN': '模型数（缓存）' },
  kvAutoRefresh: { en: 'Auto-refresh interval', 'zh-CN': '自动刷新间隔' },
  kvLastRefreshed: { en: 'Last refreshed', 'zh-CN': '最近刷新' },
  kvLastError: { en: 'Last error', 'zh-CN': '最近错误' },
  autoRefreshOff: { en: 'Off', 'zh-CN': '已关闭' },
  diagnosticsSection: { en: 'Diagnostics', 'zh-CN': '诊断' },
  diagnosticsEmpty: { en: 'No diagnostics', 'zh-CN': '无诊断信息' },
  quotaSection: { en: 'Quotas', 'zh-CN': '配额' },
  quotaEmpty: { en: 'No quota data', 'zh-CN': '暂无配额数据' },
  composerQuotaAria: { en: 'Current model quota details', 'zh-CN': '当前模型配额详情' },
  composerRefreshNow: { en: 'Refresh now', 'zh-CN': '立即刷新' },
  composerClose: { en: 'Close', 'zh-CN': '关闭' },
  composerActiveAccount: { en: 'active', 'zh-CN': '当前' },
  composerDefaultAccount: { en: 'Default account', 'zh-CN': '默认账号' },
  composerQuotaNaShort: { en: 'Quota n/a', 'zh-CN': '配额不可用' },
  composerNoWindowData: { en: 'No quota window reported', 'zh-CN': '网关未返回配额窗口' },
  composerRoutingGroupPrefix: { en: 'Primary route source:', 'zh-CN': '主路由源：' },
  composerJustNow: { en: 'just now', 'zh-CN': '刚刚' },
} as const satisfies Record<string, LocalizedText>

export const magpieBoolLabel = (value: boolean, locale: HelmxLocale): string =>
  resolveLocalizedText(value ? MAGPIE_COPY.yes : MAGPIE_COPY.no, locale)

export const magpieRefreshIntervalLabel = (seconds: number, locale: HelmxLocale): string =>
  !Number.isFinite(seconds) || seconds <= 0 ? resolveLocalizedText(MAGPIE_COPY.autoRefreshOff, locale) : `${Math.round(seconds)}s`

export function magpieRelativeAgeLabel(timestampMs: number | undefined, nowMs: number | undefined, locale: HelmxLocale): string | undefined {
  if (timestampMs === undefined || nowMs === undefined || !Number.isFinite(timestampMs) || !Number.isFinite(nowMs)) return undefined
  const sec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000))
  if (sec < 10) return resolveLocalizedText(MAGPIE_COPY.composerJustNow, locale)
  const zh = locale === 'zh-CN'
  if (sec < 60) return zh ? `${sec}秒前` : `${sec}s ago`
  const min = Math.floor(sec / 60)
  if (min < 60) return zh ? `${min}分钟前` : `${min}m ago`
  const hours = Math.floor(min / 60)
  if (hours < 24) return zh ? `${hours}小时前` : `${hours}h ago`
  const days = Math.floor(hours / 24)
  return zh ? `${days}天前` : `${days}d ago`
}

export const magpieQuietQuotaTitle = (summaryText: string, locale: HelmxLocale): string =>
  locale === 'zh-CN' ? `配额 ${summaryText}，点击查看详情` : `Quota ${summaryText} — click for details`

/** Accessible name for a trigger whose gateway / poll failed while cached readings for the same gateway are still shown. */
export const magpieQuotaStaleTitle = (summaryText: string, error: string, locale: HelmxLocale): string => {
  const reading = summaryText !== '' ? summaryText : locale === 'zh-CN' ? '暂无配额窗口读数' : 'no quota window reading'
  return locale === 'zh-CN'
    ? `配额读数可能已过期：${reading}（最近错误：${error}），点击查看`
    : `Quota readings may be stale: ${reading} (last error: ${error}) — click for details`
}

export const magpieMoreAccountsTitle = (totalAccounts: number, locale: HelmxLocale): string =>
  locale === 'zh-CN' ? `共 ${totalAccounts} 个相关账号，点击查看列表` : `${totalAccounts} related accounts, click to view list`
