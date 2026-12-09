/**
 * 插件命令（CommandSpec）纯逻辑：输入框 '/' 斜杠补全与 ⌘K 命令面板共用。
 *
 * 斜杠菜单三源合并（宿主内置管理命令、技能 /skill: 引用、插件 action 命令）、
 * 光标插入/触发词清理的纯文本计算，以及命令面板的会话作用域过滤与 hint 派生。
 * 纯函数无 React 依赖，供 Composer / CommandPaletteModal 与单测共同消费。
 */
import {
  RESERVED_SLASH_COMMANDS,
  matchesConversationScope,
  resolveLocalizedText,
  type CommandSpec,
  type ConversationScopeTarget,
  type ConversationSummary,
  type HelmxLocale,
} from '@helmx/protocol/browser'
import { createWebTranslator, type WebMessageTranslator } from '../i18n/catalog.js'
import {
  formatTemplateModelBadge,
  templateActionIcon,
  type ResolvedPromptTemplate,
} from '../conversation/prompt-templates-model.js'
import { parsePromptTemplate } from '../conversation/template-slots-model.js'
import { matchesUiScope, type ToastNotice } from './types.js'
import { summarizeSingleLine } from './format.js'

/** 宿主保留的会话内管理命令斜杠词；插件 slash 声明不得覆盖（后端注册边界拒绝，前端防御性跳过）。 */
export const RESERVED_SLASH_WORDS: ReadonlySet<string> = new Set(RESERVED_SLASH_COMMANDS)

/** 宿主保留的技能引用斜杠命名空间前缀。 */
export const SKILL_SLASH_PREFIX = 'skill:'

/** 斜杠菜单 / 命令面板共用的命令限定形态（插件 ID + spec）。 */
export interface QualifiedCommand {
  pluginId: string
  spec: CommandSpec
}

/** 协议约定的合法插件斜杠词：小写字母数字开头，长度 1-64，且不得占用宿主保留词与 skill: 前缀。 */
export function isValidPluginSlash(slash: string): boolean {
  if (!/^[a-z0-9][a-z0-9:_-]{0,63}$/.test(slash)) return false
  if (RESERVED_SLASH_WORDS.has(slash)) return false
  return !slash.startsWith(SKILL_SLASH_PREFIX)
}

export interface MatchedPluginSlash {
  cmd: QualifiedCommand
  args: string
}

/** 草稿首 token 命中插件斜杠词：常规命令仅无参命中；声明 `acceptsArgs: true` 时可携带后续参数。 */
export function matchPluginSlash(
  payload: string,
  commands: ReadonlyArray<QualifiedCommand>,
): MatchedPluginSlash | undefined {
  const trimmed = payload.trim()
  const m = /^\/([a-z0-9][a-z0-9:_-]*)(?:\s|$)/.exec(trimmed)
  if (m === null) return undefined
  const word = m[1] ?? ''
  if (!isValidPluginSlash(word)) return undefined
  const rest = trimmed.slice(m[0].length).trim()
  const cmd = commands.find((entry) => entry.spec.slash === word)
  if (cmd === undefined) return undefined
  if (rest !== '' && cmd.spec.acceptsArgs !== true) return undefined
  return { cmd, args: rest }
}

export interface PluginSlashCommandOptions {
  /** Prospective conversation target for a standby draft (when `conversation === undefined`). */
  standbyTarget?: ConversationScopeTarget
  /** Whether a mounted composer plugin component handles `(pluginId, commandId)` locally. */
  hasLocalHandler?: (pluginId: string, commandId: string) => boolean
}

function matchesPluginCommandScope(
  cmd: QualifiedCommand,
  conversation: ConversationSummary | undefined,
  options?: PluginSlashCommandOptions,
): boolean {
  if (cmd.spec.scope === undefined) return true
  if (conversation !== undefined) return matchesConversationScope(cmd.spec.scope, conversation)
  return (
    options?.standbyTarget !== undefined &&
    options.hasLocalHandler?.(cmd.pluginId, cmd.spec.id) === true &&
    matchesConversationScope(cmd.spec.scope, options.standbyTarget)
  )
}

/**
 * 可出现在当前会话输入框 '/' 补全中的插件命令：
 * 声明 slash + actionId（无 actionId 无从执行）、命中会话作用域；
 * 处于待命草稿态时，仅放行命中待命作用域且已在当前输入框注册本地 handler 的命令；
 * 相同 slash 多插件声明时取注册顺序首个（重复声明由后端注册边界拒绝）。
 */
export function pluginSlashCommandsFor(
  commands: ReadonlyArray<QualifiedCommand>,
  conversation: ConversationSummary | undefined,
  options?: PluginSlashCommandOptions,
): QualifiedCommand[] {
  const seen = new Set<string>()
  const out: QualifiedCommand[] = []
  for (const cmd of commands) {
    const slash = cmd.spec.slash
    if (slash === undefined || cmd.spec.actionId === undefined) continue
    if (!isValidPluginSlash(slash)) continue
    if (seen.has(slash)) continue
    if (!matchesPluginCommandScope(cmd, conversation, options)) continue
    seen.add(slash)
    out.push(cmd)
  }
  return out
}

/**
 * Resolve an in-scope composer plugin command triggered by a global shortcut
 * (`run-plugin-command`), matching `(pluginId, commandId)` without requiring `slash`.
 */
export function findComposerShortcutCommand(
  commands: ReadonlyArray<QualifiedCommand>,
  pluginId: string,
  commandId: string,
  conversation: ConversationSummary | undefined,
  options?: PluginSlashCommandOptions,
): QualifiedCommand | undefined {
  return commands.find(
    (cmd) =>
      cmd.pluginId === pluginId &&
      cmd.spec.id === commandId &&
      (cmd.spec.actionId !== undefined || options?.hasLocalHandler?.(pluginId, commandId) === true) &&
      matchesPluginCommandScope(cmd, conversation, options),
  )
}

/** 命令面板按会话作用域过滤（无会话上下文时仅保留不限作用域的命令，与输入框 '/' 行为一致）。 */
export function commandsForConversation(
  commands: ReadonlyArray<QualifiedCommand>,
  conversation: ConversationSummary | undefined,
): QualifiedCommand[] {
  return commands.filter((cmd) => matchesUiScope(conversation, cmd.spec.scope))
}

/** 命令执行的目标插件：actionPluginId 显式跨插件路由，缺省命令所属插件。 */
export function commandActionPluginId(cmd: QualifiedCommand): string {
  return cmd.spec.actionPluginId ?? cmd.pluginId
}

/** 命令面板行 hint：优先插件声明 description（按 locale 解析的显示文案），回退 action 寻址（pluginId / actionId）。 */
export function commandHint(spec: CommandSpec, pluginId: string, locale: HelmxLocale): string {
  const description =
    spec.description !== undefined ? resolveLocalizedText(spec.description, locale) : undefined
  if (description !== undefined && description !== '') return description
  if (spec.actionId !== undefined) return `${spec.actionPluginId ?? pluginId} / ${spec.actionId}`
  return spec.actionPluginId ?? pluginId
}

/** 统一格式化插件命令展示标签：有 slash 时为 `/slash · title`，否则为 `title`。 */
export function formatPluginCommandLabel(cmd: QualifiedCommand, locale: HelmxLocale): string {
  const title = resolveLocalizedText(cmd.spec.title, locale)
  return cmd.spec.slash !== undefined ? `/${cmd.spec.slash} · ${title}` : title
}

/** 斜杠菜单条目：apply 回填草稿（内置命令/技能）；run 直接执行（插件 action 命令或引导模板，不回填死文本）。 */
export interface SlashMenuItem {
  id: string
  label: string
  hint?: string
  /** 可选紧凑来源标识（如引导模板的「角色」/「通用」）。 */
  badge?: string
  /** 可选图标名（HelmxIcon 渲染）。 */
  icon?: string
  /** 可选附加检索词（例如全局模板 id，用于 `/` 模糊检索）。 */
  searchText?: string
  /** 使用正文无衬线字体渲染标题（如人类可读的引导模板标题），省略时沿用等宽字体。 */
  plainLabel?: boolean
  apply?: string
  run?: () => void
}

export interface BuildSlashMenuOptions {
  templates?: ReadonlyArray<ResolvedPromptTemplate>
  onSelectTemplate?: (template: ResolvedPromptTemplate) => void
}

function isSubsequenceMatch(haystack: string, needle: string): boolean {
  if (needle === '') return true
  let pos = 0
  for (let i = 0; i < needle.length; i += 1) {
    const found = haystack.indexOf(needle[i]!, pos)
    if (found === -1) return false
    pos = found + 1
  }
  return true
}

function scoreSlashMenuItem(item: SlashMenuItem, query: string): number {
  const labelLower = item.label.toLowerCase()
  const idLower = item.id.toLowerCase()
  const labelClean = labelLower.startsWith('/') ? labelLower.slice(1) : labelLower
  const idClean = idLower.startsWith('/') ? idLower.slice(1) : idLower
  const searchLower = item.searchText?.toLowerCase() ?? ''

  if (labelClean.startsWith(query) || idClean.startsWith(query) || labelLower.startsWith(query)) {
    return 3
  }
  if (
    labelLower.includes(query) ||
    idLower.includes(query) ||
    (searchLower !== '' && searchLower.includes(query))
  ) {
    return 2
  }
  if (
    isSubsequenceMatch(labelClean, query) ||
    (searchLower !== '' && isSubsequenceMatch(searchLower, query))
  ) {
    return 1
  }
  return 0
}

/**
 * 过滤并按匹配紧密度排序斜杠菜单条目：
 * 前缀匹配 > 子串匹配 > 按序字符模糊匹配（支持中英文模板标题与全球模板 id）。
 */
export function filterSlashMenuItems<T extends SlashMenuItem>(
  items: ReadonlyArray<T>,
  query: string,
): T[] {
  const normalized = query.trim().toLowerCase()
  if (normalized === '') return [...items]
  const scored: Array<{ item: T; score: number }> = []
  for (const item of items) {
    const score = scoreSlashMenuItem(item, normalized)
    if (score > 0) scored.push({ item, score })
  }
  scored.sort((a, b) => b.score - a.score)
  return scored.map((entry) => entry.item)
}

/**
 * 合并斜杠菜单条目：宿主内置管理命令 → 满足作用域的插件命令 → 引导模板（角色优先，全局其次） → 可见技能。
 * 插件命令与引导模板选中即走 run（不把触发词回填死文本）；hint 消费按 locale
 * 解析后的 description/title 或模板单行预览文案。
 */
export function buildSlashMenuItems(
  visibleSkills: ReadonlyArray<{ id: string; name: string; description?: string }>,
  pluginSlash: ReadonlyArray<QualifiedCommand>,
  runPluginCommand: (cmd: QualifiedCommand) => void,
  locale: HelmxLocale,
  t: WebMessageTranslator = createWebTranslator(locale),
  options?: BuildSlashMenuOptions,
): SlashMenuItem[] {
  const builtin: SlashMenuItem[] = [
    { id: '/new', label: '/new', hint: t('composer.command.newHint'), apply: '/new' },
    { id: '/clear', label: '/clear', hint: t('composer.command.clearHint'), apply: '/clear' },
    { id: '/compact', label: '/compact', hint: t('composer.command.compactHint'), apply: '/compact' },
  ]
  const skills: SlashMenuItem[] = visibleSkills.map((s) => ({
    id: `/${SKILL_SLASH_PREFIX}${s.id}`,
    label: `/${SKILL_SLASH_PREFIX}${s.id}`,
    // The hint prefers the description summary (whitespace-collapsed, capped);
    // the name (usually equal to the id already shown in the label) is the fallback.
    hint: summarizeSingleLine(s.description) || s.name,
    apply: `/${SKILL_SLASH_PREFIX}${s.id} `,
  }))
  const plugins: SlashMenuItem[] = pluginSlash.map((cmd) => {
    const description =
      cmd.spec.description !== undefined ? resolveLocalizedText(cmd.spec.description, locale) : undefined
    return {
      id: `plugin:${cmd.pluginId}/${cmd.spec.id}`,
      label: `/${cmd.spec.slash}`,
      hint:
        description !== undefined && description !== ''
          ? description
          : resolveLocalizedText(cmd.spec.title, locale),
      ...(cmd.spec.acceptsArgs === true
        ? { apply: `/${cmd.spec.slash} ` }
        : { run: () => runPluginCommand(cmd) }),
    }
  })
  const templateScopeLabels = {
    session: t('composer.model.defaultModeLabel'),
    nextTurn: t('composer.model.nextTurnModeLabel'),
  }
  const templates: SlashMenuItem[] =
    options?.templates !== undefined && options.onSelectTemplate !== undefined
      ? options.templates.map((tpl) => {
          const parsed = parsePromptTemplate(tpl.prompt)
          const isAutoSend = !parsed.hasSlots && tpl.autoSend === true
          const autoSendLabel = isAutoSend ? t('composer.starter.autoSendBadge') : undefined
          const modelBadge = formatTemplateModelBadge(tpl, templateScopeLabels)
          const promptHint = summarizeSingleLine(tpl.prompt)
          const hintParts = [autoSendLabel, modelBadge, promptHint || undefined].filter(
            (part): part is string => part !== undefined && part !== '',
          )
          const hint = hintParts.length > 0 ? hintParts.join(' · ') : undefined
          const searchParts = [tpl.label, tpl.templateId].filter(
            (part): part is string => part !== undefined && part !== '',
          )
          return {
            id: `template:${tpl.key}`,
            label: tpl.label,
            plainLabel: true,
            icon: templateActionIcon(parsed.hasSlots, tpl.autoSend),
            badge:
              tpl.source === 'profile'
                ? t('composer.command.templateProfileBadge')
                : t('composer.command.templateGlobalBadge'),
            ...(hint !== undefined ? { hint } : {}),
            ...(searchParts.length > 0 ? { searchText: searchParts.join(' ') } : {}),
            run: () => options.onSelectTemplate!(tpl),
          }
        })
      : []
  return [...builtin, ...plugins, ...templates, ...skills]
}

/** 在光标处插入文本片段；caret 越界时收敛到 [0, text.length]。 */
export function insertAtCaret(text: string, caret: number, fragment: string, selectionEnd = caret): { next: string; nextCaret: number } {
  const pos = Math.max(0, Math.min(text.length, Math.trunc(caret) || 0))
  const end = Math.max(pos, Math.min(text.length, Math.trunc(selectionEnd) || 0))
  return { next: text.slice(0, pos) + fragment + text.slice(end), nextCaret: pos + fragment.length }
}

const SLASH_REPLACE_RE = /(?:^|\s)(\/[^\s/]*)$/

/** 用 apply 替换光标前最近的 '/' 触发 token（含 '/'），保留前后文本。 */
export function replaceSlashToken(
  text: string,
  caret: number,
  apply: string,
): { next: string; nextCaret: number } {
  const pos = Math.max(0, Math.min(text.length, Math.trunc(caret) || 0))
  const m = SLASH_REPLACE_RE.exec(text.slice(0, pos))
  const start = m !== null ? pos - (m[1]?.length ?? 0) : pos
  return {
    next: `${text.slice(0, start)}${apply}${text.slice(pos)}`,
    nextCaret: start + apply.length,
  }
}

export interface PluginSlashExecDeps {
  invokePluginAction: (pluginId: string, actionId: string, input: unknown, conversationId?: number) => Promise<unknown>
  pushNotice: (notice: Omit<ToastNotice, 'id' | 'createdAt'>) => void
  /** 通知正文中命令 title（LocalizedText 显示文案）的解析 locale。 */
  locale: HelmxLocale
  /** 可选显示文案翻译器；缺省按 deps.locale 解析。 */
  t?: WebMessageTranslator
  conversationId?: number
  /** Optional trailing slash arguments merged into `[cmd.spec.argField]` when non-empty. */
  args?: string
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 执行插件斜杠命令绑定的动作并推送统一成功/失败通知；失败原样抛出供调用方保留草稿。 */
export async function executePluginSlashAction(cmd: QualifiedCommand, deps: PluginSlashExecDeps): Promise<void> {
  const actionId = cmd.spec.actionId
  if (actionId === undefined) throw new Error('Plugin command has no bound action')
  const t = deps.t ?? createWebTranslator(deps.locale)
  const target =
    deps.conversationId !== undefined
      ? ({ kind: 'conversation', conversationId: deps.conversationId } as const)
      : undefined
  const argField = cmd.spec.argField
  const actionInput =
    deps.args !== undefined && deps.args !== '' && argField !== undefined
      ? { ...(isPlainObject(cmd.spec.input) ? cmd.spec.input : {}), [argField]: deps.args }
      : cmd.spec.input
  try {
    await deps.invokePluginAction(commandActionPluginId(cmd), actionId, actionInput, deps.conversationId)
    deps.pushNotice({
      type: 'notification',
      level: 'info',
      title: t('composer.command.executed'),
      body: formatPluginCommandLabel(cmd, deps.locale),
      ...(target !== undefined ? { target } : {}),
    })
  } catch (err: unknown) {
    deps.pushNotice({
      type: 'notification',
      level: 'error',
      title: t('composer.command.failed', { command: `/${cmd.spec.slash ?? cmd.spec.id}` }),
      body: err instanceof Error ? err.message : String(err),
      ...(target !== undefined ? { target } : {}),
    })
    throw err
  }
}

/**
 * 移除光标前最近的 '/' 或 '@' 触发 token（插件命令执行成功后清理触发词）。
 * 光标前无 token 时文本原样返回（不吞未知草稿）。
 */
export function removeTokenBeforeCaret(text: string, caret: number): { next: string; nextCaret: number } {
  const pos = Math.max(0, Math.min(text.length, Math.trunc(caret) || 0))
  const before = text.slice(0, pos)
  const slashMatch = /(?:^|\s)(\/[^\s/]*)$/.exec(before)
  if (slashMatch !== null) {
    const start = pos - (slashMatch[1]?.length ?? 0)
    return { next: text.slice(0, start) + text.slice(pos), nextCaret: start }
  }
  const atMatch = /(?:^|\s)(@[^\s]*)$/.exec(before)
  if (atMatch !== null) {
    const start = pos - (atMatch[1]?.length ?? 0)
    return { next: text.slice(0, start) + text.slice(pos), nextCaret: start }
  }
  return { next: text, nextCaret: pos }
}
