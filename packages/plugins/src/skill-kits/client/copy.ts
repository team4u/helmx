import type { HelmxLocale } from '@helmx/plugin-client'

const messages = {
  'badge': ['Kit', '套件'],
  'badgeTitle': ['Bundled companion kit (helmx/kit.json)', '携带伴生套件（helmx/kit.json）'],
  'badgePendingSync': ['Kit · Sync pending', '套件 · 待同步'],
  'badgeInvalid': ['Kit · Invalid', '套件 · 清单异常'],
  'badgeInvalidTitle': ['Companion kit manifest is invalid', '伴生套件清单校验失败'],
  'invalidManifestDetail': ['Invalid kit manifest: {error}', '伴生套件清单异常：{error}'],
  'statusUninstalledTitle': ['Companion kit has not been synced yet', '伴生套件尚未同步到本地'],
  'statusOutdatedTitle': ['Companion kit has updates pending sync', '伴生套件有待同步更新'],
  'statusUpToDateTitle': ['Companion kit is up to date', '伴生套件已同步至最新'],
  'assetProfiles': ['{count} profiles', '{count} 个角色'],
  'assetTemplates': ['{count} templates', '{count} 个模板'],
  'assetPlugins': ['{count} plugins', '{count} 个插件'],
  'syncWithAssistant': ['Sync with Assistant', '交由助手同步'],
  'syncWithAssistantTitle': ['Open Assistant standby with a prefilled sync draft for {id}', '跳转本地助手待命页并预填 {id} 的同步草稿'],
  'syncDraftPrompt': ['Please inspect and sync the companion kit for {id}. Use {scope} when calling core:skills.read, builtin:skill-kits.status, and builtin:skill-kits.record.', '请检查并同步 {id} 的伴生套件。调用 core:skills.read、builtin:skill-kits.status 和 builtin:skill-kits.record 时使用作用域 {scope}。'],
  'loadFailed': ['Could not check companion kit status (catalog remains usable): {error}', '伴生套件状态检测失败（不影响技能浏览）：{error}'],
  'invalid': ['builtin:skill-kits.status invalid output: {detail}', 'builtin:skill-kits.status 输出不合法：{detail}'],
  'kitsArrayRequired': ['kits must be an array', 'kits 必须是数组'],
  'entryNotObject': ['kits[{index}] is not an object', 'kits[{index}] 不是对象'],
  'skillIdRequired': ['kits[{index}].skillId must be a non-empty string', 'kits[{index}].skillId 必须是非空字符串'],
  'statusInvalid': ['kits[{index}].status must be uninstalled|outdated|up_to_date|invalid_manifest', 'kits[{index}].status 必须是 uninstalled|outdated|up_to_date|invalid_manifest'],
  'sourceInvalid': ['kits[{index}].source must be data|agents|node', 'kits[{index}].source 必须是 data|agents|node'],
  'versionInvalid': ['kits[{index}].version must be a string', 'kits[{index}].version 必须是字符串'],
  'errorInvalid': ['kits[{index}].error must be a string', 'kits[{index}].error 必须是字符串'],
  'assetsArrayRequired': ['kits[{index}].{field} must be an array', 'kits[{index}].{field} 必须是数组'],
  'assetEntryInvalid': ['kits[{index}].{field}[{assetIndex}] must carry non-empty string id and status', 'kits[{index}].{field}[{assetIndex}] 必须包含非空字符串 id 与 status'],
  'notObject': ['return value is not an object', '返回值不是对象'],
  'retry': ['Retry', '重试'],
} as const

export function kitTranslator(locale: HelmxLocale) {
  return (key: keyof typeof messages, params?: Record<string, string | number>) => {
    const text = messages[key][locale === 'zh-CN' ? 1 : 0]
    return params ? text.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name])) : text
  }
}
export type KitTranslator = ReturnType<typeof kitTranslator>
