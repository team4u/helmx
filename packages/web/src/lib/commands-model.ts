import {
  matchesConversationScope, RESERVED_SLASH_COMMANDS, resolveLocalizedText,
  type CommandSpec, type ConversationScopeTarget, type ConversationSummary, type HelmxLocale,
} from '@helmx/protocol/browser'
import { formatTemplateModelBadge, templateActionIcon, type ResolvedPromptTemplate } from '../conversation/prompt-templates-model.js'
import { parsePromptTemplate } from '../conversation/template-slots-model.js'
import { createWebTranslator, type WebMessageTranslator } from '../i18n/catalog.js'
import { summarizeSingleLine } from './format.js'
import { matchesUiScope, type ToastNotice } from './types.js'

export const RESERVED_SLASH_WORDS: ReadonlySet<string> = new Set(RESERVED_SLASH_COMMANDS)
export const SKILL_SLASH_PREFIX = 'skill:'

export interface QualifiedCommand { pluginId: string; spec: CommandSpec }
export interface MatchedPluginSlash { cmd: QualifiedCommand; args: string }
export interface PluginSlashCommandOptions {
  standbyTarget?: ConversationScopeTarget
  hasLocalHandler?: (pluginId: string, commandId: string) => boolean
}
export interface SlashMenuItem {
  id: string; label: string; hint?: string; badge?: string; icon?: string; searchText?: string; plainLabel?: boolean; apply?: string; run?: () => void
  /** `template` items come from prompt templates and carry their source so the `+` menu picker can apply them over the same list. */
  kind?: 'template'
  template?: ResolvedPromptTemplate
}
export interface BuildSlashMenuOptions {
  templates?: ReadonlyArray<ResolvedPromptTemplate>
  onSelectTemplate?: (template: ResolvedPromptTemplate) => void
}
export interface PluginSlashExecDeps {
  invokePluginAction: (pluginId: string, actionId: string, input: unknown, conversationId?: number) => Promise<unknown>
  pushNotice: (notice: Omit<ToastNotice, 'id' | 'createdAt'>) => void
  locale: HelmxLocale
  t?: WebMessageTranslator
  conversationId?: number
  args?: string
}

export const isValidPluginSlash = (slash: string): boolean =>
  /^[a-z0-9][a-z0-9:_-]{0,63}$/.test(slash) && !RESERVED_SLASH_WORDS.has(slash) && !slash.startsWith(SKILL_SLASH_PREFIX)

export function matchPluginSlash(payload: string, commands: ReadonlyArray<QualifiedCommand>): MatchedPluginSlash | undefined {
  const trimmed = payload.trim()
  const m = /^\/([a-z0-9][a-z0-9:_-]*)(?:\s|$)/.exec(trimmed)
  if (!m || !isValidPluginSlash(m[1]!)) return undefined
  const rest = trimmed.slice(m[0].length).trim()
  const cmd = commands.find((e) => e.spec.slash === m[1])
  if (!cmd || (rest !== '' && cmd.spec.acceptsArgs !== true)) return undefined
  return { cmd, args: rest }
}

const matchesPluginCommandScope = (cmd: QualifiedCommand, conv: ConversationSummary | undefined, opts?: PluginSlashCommandOptions): boolean =>
  !cmd.spec.scope || (conv ? matchesConversationScope(cmd.spec.scope, conv) : Boolean(opts?.standbyTarget && opts.hasLocalHandler?.(cmd.pluginId, cmd.spec.id) && matchesConversationScope(cmd.spec.scope, opts.standbyTarget)))

export function pluginSlashCommandsFor(commands: ReadonlyArray<QualifiedCommand>, conv: ConversationSummary | undefined, opts?: PluginSlashCommandOptions): QualifiedCommand[] {
  const seen = new Set<string>()
  const out: QualifiedCommand[] = []
  for (const cmd of commands) {
    const slash = cmd.spec.slash
    if (!slash || !cmd.spec.actionId || !isValidPluginSlash(slash) || seen.has(slash) || !matchesPluginCommandScope(cmd, conv, opts)) continue
    seen.add(slash); out.push(cmd)
  }
  return out
}

export const findComposerShortcutCommand = (
  commands: ReadonlyArray<QualifiedCommand>,
  pluginId: string,
  commandId: string,
  conv: ConversationSummary | undefined,
  opts?: PluginSlashCommandOptions,
): QualifiedCommand | undefined =>
  commands.find((c) => c.pluginId === pluginId && c.spec.id === commandId && (c.spec.actionId !== undefined || opts?.hasLocalHandler?.(pluginId, commandId) === true) && matchesPluginCommandScope(c, conv, opts))

export const commandsForConversation = (commands: ReadonlyArray<QualifiedCommand>, conv: ConversationSummary | undefined): QualifiedCommand[] =>
  commands.filter((c) => matchesUiScope(conv, c.spec.scope))

export const commandActionPluginId = (cmd: QualifiedCommand): string => cmd.spec.actionPluginId ?? cmd.pluginId

export function commandHint(spec: CommandSpec, pluginId: string, locale: HelmxLocale): string {
  const desc = spec.description ? resolveLocalizedText(spec.description, locale) : undefined
  if (desc) return desc
  return spec.actionId !== undefined ? `${spec.actionPluginId ?? pluginId} / ${spec.actionId}` : (spec.actionPluginId ?? pluginId)
}

export function formatPluginCommandLabel(cmd: QualifiedCommand, locale: HelmxLocale): string {
  const title = resolveLocalizedText(cmd.spec.title, locale)
  return cmd.spec.slash !== undefined ? `/${cmd.spec.slash} · ${title}` : title
}

function isSubsequence(haystack: string, needle: string): boolean {
  let pos = 0
  for (let i = 0; i < needle.length; i += 1) {
    const found = haystack.indexOf(needle[i]!, pos)
    if (found === -1) return false
    pos = found + 1
  }
  return true
}

function scoreSlashMenuItem(item: SlashMenuItem, q: string): number {
  const l = item.label.toLowerCase(), id = item.id.toLowerCase()
  const lc = l.startsWith('/') ? l.slice(1) : l, ic = id.startsWith('/') ? id.slice(1) : id
  const s = item.searchText?.toLowerCase() ?? ''
  if (lc.startsWith(q) || ic.startsWith(q) || l.startsWith(q)) return 3
  if (l.includes(q) || id.includes(q) || (s && s.includes(q))) return 2
  if (isSubsequence(lc, q) || (s && isSubsequence(s, q))) return 1
  return 0
}

export function filterSlashMenuItems<T extends SlashMenuItem>(items: ReadonlyArray<T>, query: string): T[] {
  const q = query.trim().toLowerCase()
  if (!q) return [...items]
  return items.map((item) => ({ item, score: scoreSlashMenuItem(item, q) })).filter((e) => e.score > 0).sort((a, b) => b.score - a.score).map((e) => e.item)
}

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
    id: `/${SKILL_SLASH_PREFIX}${s.id}`, label: `/${SKILL_SLASH_PREFIX}${s.id}`,
    hint: summarizeSingleLine(s.description) || s.name, apply: `/${SKILL_SLASH_PREFIX}${s.id} `,
  }))
  const plugins: SlashMenuItem[] = pluginSlash.map((cmd) => {
    const desc = cmd.spec.description ? resolveLocalizedText(cmd.spec.description, locale) : ''
    return {
      id: `plugin:${cmd.pluginId}/${cmd.spec.id}`, label: `/${cmd.spec.slash}`,
      hint: desc || resolveLocalizedText(cmd.spec.title, locale),
      ...(cmd.spec.acceptsArgs === true ? { apply: `/${cmd.spec.slash} ` } : { run: () => runPluginCommand(cmd) }),
    }
  })
  const scopeLabels = { session: t('composer.model.defaultModeLabel'), nextTurn: t('composer.model.nextTurnModeLabel') }
  const templates: SlashMenuItem[] = options?.templates && options.onSelectTemplate
    ? options.templates.map((tpl) => {
        const parsed = parsePromptTemplate(tpl.prompt)
        const hint = [
          !parsed.hasSlots && tpl.autoSend === true ? t('composer.starter.autoSendBadge') : undefined,
          formatTemplateModelBadge(tpl, scopeLabels),
          summarizeSingleLine(tpl.prompt) || undefined,
        ].filter(Boolean).join(' · ')
        const searchText = [tpl.label, tpl.templateId].filter(Boolean).join(' ')
        return {
          id: `template:${tpl.key}`, label: tpl.label, plainLabel: true, kind: 'template', template: tpl,
          icon: templateActionIcon(parsed.hasSlots, tpl.autoSend),
          badge: tpl.source === 'profile' ? t('composer.command.templateProfileBadge') : t('composer.command.templateGlobalBadge'),
          ...(hint ? { hint } : {}),
          ...(searchText ? { searchText } : {}),
          run: () => options.onSelectTemplate!(tpl),
        }
      })
    : []
  return [...builtin, ...plugins, ...templates, ...skills]
}

export function insertAtCaret(text: string, caret: number, fragment: string, selectionEnd = caret): { next: string; nextCaret: number } {
  const pos = Math.max(0, Math.min(text.length, Math.trunc(caret) || 0))
  const end = Math.max(pos, Math.min(text.length, Math.trunc(selectionEnd) || 0))
  return { next: text.slice(0, pos) + fragment + text.slice(end), nextCaret: pos + fragment.length }
}

/** Insert a `@` / `/` trigger at the caret (replacing the selection), keeping a word separator so the trigger token stays detectable. */
export function insertTriggerSymbol(text: string, caret: number, selectionEnd: number, symbol: '@' | '/'): { next: string; nextCaret: number } {
  const pos = Math.max(0, Math.min(text.length, Math.trunc(caret) || 0))
  const prevChar = pos > 0 ? text[pos - 1]! : ''
  return insertAtCaret(text, pos, prevChar !== '' && !/\s/.test(prevChar) ? ` ${symbol}` : symbol, selectionEnd)
}

const SLASH_REPLACE_RE = /(?:^|\s)(\/[^\s/]*)$/
export function replaceSlashToken(text: string, caret: number, apply: string): { next: string; nextCaret: number } {
  const pos = Math.max(0, Math.min(text.length, Math.trunc(caret) || 0))
  const m = SLASH_REPLACE_RE.exec(text.slice(0, pos))
  const start = m ? pos - (m[1]?.length ?? 0) : pos
  return { next: `${text.slice(0, start)}${apply}${text.slice(pos)}`, nextCaret: start + apply.length }
}

export async function executePluginSlashAction(cmd: QualifiedCommand, deps: PluginSlashExecDeps): Promise<void> {
  if (!cmd.spec.actionId) throw new Error('Plugin command has no bound action')
  const t = deps.t ?? createWebTranslator(deps.locale)
  const target = deps.conversationId !== undefined ? ({ kind: 'conversation', conversationId: deps.conversationId } as const) : undefined
  const argField = cmd.spec.argField
  const baseInput = cmd.spec.input !== null && typeof cmd.spec.input === 'object' && !Array.isArray(cmd.spec.input) ? (cmd.spec.input as Record<string, unknown>) : {}
  const actionInput = deps.args && argField ? { ...baseInput, [argField]: deps.args } : cmd.spec.input
  try {
    await deps.invokePluginAction(commandActionPluginId(cmd), cmd.spec.actionId, actionInput, deps.conversationId)
    deps.pushNotice({ type: 'notification', level: 'info', title: t('composer.command.executed'), body: formatPluginCommandLabel(cmd, deps.locale), ...(target ? { target } : {}) })
  } catch (err: unknown) {
    deps.pushNotice({ type: 'notification', level: 'error', title: t('composer.command.failed', { command: `/${cmd.spec.slash ?? cmd.spec.id}` }), body: err instanceof Error ? err.message : String(err), ...(target ? { target } : {}) })
    throw err
  }
}

export function removeTokenBeforeCaret(text: string, caret: number): { next: string; nextCaret: number } {
  const pos = Math.max(0, Math.min(text.length, Math.trunc(caret) || 0))
  const before = text.slice(0, pos)
  const m = /(?:^|\s)(\/[^\s/]*)$/.exec(before) ?? /(?:^|\s)(@[^\s]*)$/.exec(before)
  if (!m) return { next: text, nextCaret: pos }
  const start = pos - (m[1]?.length ?? 0)
  return { next: text.slice(0, start) + text.slice(pos), nextCaret: start }
}
