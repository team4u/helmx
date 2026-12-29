import type { LocalizedText } from '@helmx/protocol/browser'
import type { Action, Kind } from './types.js'
import type { ConfigList, ProviderMode } from './model.js'

const copy = (en: string, zh: string) => ({ en, 'zh-CN': zh })

export const KIND_LABEL: Record<Kind, LocalizedText> = {
  API_KEY: copy('API key', 'API 密钥'), TOKEN: copy('Token', '令牌'), PASSWORD: copy('Password', '密码'),
  PRIVATE_KEY: copy('Private key', '私钥'), EMAIL: copy('Email address', '邮箱地址'), PHONE: copy('Phone number', '电话号码'),
  ID_CARD: copy('ID card number', '身份证号'), IP: copy('IP address', 'IP 地址'), CUSTOM: copy('Custom match', '自定义命中'),
}

export const ACTION_LABEL: Record<Action, LocalizedText> = {
  mask: copy('Mask', '掩码'), warn: copy('Warn', '提醒'), block: copy('Block', '阻止'), ignore: copy('Ignore', '忽略'),
}

export const LIST_LABEL: Record<ConfigList, LocalizedText> = {
  words: copy('Sensitive words', '敏感词'), prefixes: copy('Prefixes', '前缀'), patterns: copy('Regular expressions', '正则表达式'),
  allow: copy('Allowed exceptions', '例外'), skipProviders: copy('Skip protection', '跳过保护'), maskProviders: copy('Force masking', '强制掩码'),
}

export const PROVIDER_LABEL: Record<ProviderMode, LocalizedText> = {
  default: copy('Default', '默认'), skip: LIST_LABEL.skipProviders, mask: LIST_LABEL.maskProviders,
}

export const C = {
  actions: copy('Actions by kind', '按类型处理'),
  actionHint: copy('Warn sends the original value. Block stops the request. Protected replies appear after scanning.', '提醒会原样发送。阻止会拦截请求。开启保护后，回复经完整检测再显示。'),
  defaultAction: (label: string) => copy(`Default · ${label}`, `默认 · ${label}`),
  rules: copy('Custom detection and exceptions', '自定义检测与例外'),
  rulesHint: copy('Enter one rule per line. Words, prefixes and RE2 expressions use Custom match. Exceptions match whole values. Saved rules are stored on the Hub. Avoid real credentials.', '每行一条规则。敏感词、前缀和 RE2 正则表达式使用「自定义命中」动作。例外按完整值匹配。保存后这些设置会写入 Hub，请勿填写真实凭据。'),
  providers: copy('Provider overrides', '供应商覆盖'),
  providersHint: copy('Enter one provider ID per line. Ollama and LM Studio skip masking only on standard loopback endpoints by default. Custom and LAN providers are protected by default.', '每行一个供应商 ID。Ollama 和 LM Studio 仅在本机默认端口跳过掩码（Ollama 11434、LM Studio 1234）。自定义和局域网供应商默认启用保护。'),
  providerConflict: copy('Each provider ID can appear in only one override list.', '每个供应商 ID 只能出现在一份覆盖名单中。'),
  providerPolicy: copy('Privacy protection', '隐私保护'),
  defaultProtected: copy('This provider uses your privacy rules by default.', '此供应商默认按隐私规则处理。'),
  defaultSkipped: copy('This provider skips protection by default only on standard loopback endpoints.', '此供应商仅在本机默认端口跳过掩码（Ollama 11434、LM Studio 1234）。'),
  preview: copy('Live preview', '实时预览'),
  sample: copy('Sample text', '样例文本'),
  previewHint: copy('Use sample values. Preview applies the current draft and sends the text only to the Hub for evaluation. The text is kept in memory while this panel is open.', '请使用样例值。预览使用当前草稿，文本仅发送给 Hub 检测。面板打开期间，文本只保存在内存中。'),
  output: copy('Preview output', '预览结果'),
  noHits: copy('No matches', '无命中'),
  blocked: copy('A blocking rule matched. Sending would be stopped.', '命中阻止规则，发送会被拦截。'),
  privacyReceipt: copy('Privacy receipt', '隐私回执'),
  loading: copy('Loading privacy rules…', '正在加载隐私规则…'),
  previewing: copy('Evaluating…', '正在检测…'),
  loadFailed: copy('Could not load privacy rules.', '无法加载隐私规则。'),
  conflict: copy('These rules changed elsewhere. Copy your edits, then cancel to load the latest rules.', '同一项规则已在别处修改。请先复制草稿，再点取消载入最新规则。'),
  saveFailed: copy('Could not save privacy rules. Check the rules and try again.', '无法保存隐私规则。请检查规则后重试。'),
  previewFailed: copy('Could not evaluate the sample. Check the rules and try again.', '无法检测样例。请检查规则后重试。'),
  historyFailed: copy('Could not load the privacy receipt.', '无法加载隐私回执。'),
  save: copy('Save', '保存'),
  cancel: copy('Cancel', '取消'),
  unsaved: copy('Unsaved', '未保存'),
  saveProvider: copy('Save protection', '保存保护设置'),
  saved: copy('Saved', '已保存'),
  retry: copy('Retry', '重试'),
}
