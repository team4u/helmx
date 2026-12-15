/**
 * builtin:mentions cross-Profile collaboration catalog (pure functions, zero IO / zero host deps).
 *
 * Purpose: tells the current turn which roles can be `@`-mentioned or targeted via `agentType` / `profileId`
 * when dispatch tools are active. Cognitive catalog only (not an access control boundary).
 *
 * Exclusion rules:
 * - Excludes the current conversation's own Profile;
 * - Excludes Profiles whose `managedByPlugin` points to an inactive plugin (`core:*` owners are always active).
 */
import { escapeXml, isProfileOwnerActive, type Profile } from '@helmx/protocol'

export const PROFILE_SUMMARY_MAX_CODEPOINTS = 100

export interface ProfileCatalogEntry {
  id: string
  name: string
  /** First non-heading natural paragraph summary from candidate SYSTEM.md; undefined when missing. */
  summary?: string
  nodeId?: string
  cwd?: string
}

export function isCollaborationCandidate(
  profile: Profile,
  currentProfileId: string,
  enabledPluginIds: ReadonlySet<string>,
): boolean {
  if (profile.id === currentProfileId) return false
  if (!isProfileOwnerActive(profile.managedByPlugin, enabledPluginIds)) return false
  return true
}

export function toCatalogEntry(profile: Profile): ProfileCatalogEntry {
  return {
    id: profile.id,
    name: profile.name ?? profile.id,
    summary: undefined,
    nodeId: profile.nodeId,
    cwd: profile.cwd,
  }
}

export function extractSystemSummary(systemMd: string): string | undefined {
  if (typeof systemMd !== 'string') return undefined
  const lines = systemMd.split(/\r?\n/)
  let inFrontmatter = false
  let frontmatterSeen = false
  let fence: string | undefined
  const paragraph: string[] = []
  let started = false

  for (const rawLine of lines) {
    const line = rawLine.trimEnd()

    if (fence !== undefined) {
      if (line.trimStart().startsWith(fence)) fence = undefined
      continue
    }
    if (!started && !frontmatterSeen && line.trim() === '---') {
      inFrontmatter = true
      frontmatterSeen = true
      continue
    }
    if (inFrontmatter) {
      if (line.trim() === '---' || line.trim() === '...') inFrontmatter = false
      continue
    }
    const fenceMatch = /^(\s*)(```|~~~)/.exec(line)
    if (fenceMatch !== null) {
      fence = fenceMatch[2]!
      continue
    }
    if (paragraph.length > 0 && line.trim() === '') break
    const candidate = line.trim()
    if (candidate === '') continue
    if (/^(#{1,6}\s|[-*+]\s|\d+[.)]\s|>\s|<[A-Za-z/!]|\\?<!--|\|)/.test(candidate)) continue
    paragraph.push(candidate)
    started = true
    if (paragraph.length >= 12) break
  }
  if (paragraph.length === 0) return undefined
  return truncateCodePoints(paragraph.join(' '), PROFILE_SUMMARY_MAX_CODEPOINTS)
}

export function truncateCodePoints(text: string, maxCodePoints: number): string {
  const chars = [...text]
  if (chars.length <= maxCodePoints) return text
  return `${chars.slice(0, Math.max(0, maxCodePoints - 1)).join('')}…`
}

export function renderProfileCatalogSection(
  entries: readonly ProfileCatalogEntry[],
  options: { dispatchToolNames: readonly string[] },
): string {
  const lines = entries.map((entry) => {
    const attrs = [`id="${escapeXml(entry.id)}"`, `name="${escapeXml(entry.name)}"`, `mention="@${escapeXml(entry.id)}"`]
    const position = describePosition(entry)
    if (position !== undefined) attrs.push(`at="${escapeXml(position)}"`)
    const inner = entry.summary !== undefined ? escapeXml(entry.summary) : ''
    return `<profile ${attrs.join(' ')}>${inner}</profile>`
  })
  const tools = options.dispatchToolNames.length > 0 ? options.dispatchToolNames.join(' / ') : '（本回合无派工工具）'
  const hasSwarmDispatch = options.dispatchToolNames.includes('swarm_dispatch_worker')
  const hasWorkflowDispatch = options.dispatchToolNames.some((name) => name === 'subagent' || name === 'SubagentWorkflow')
  const profileParamHint =
    hasSwarmDispatch && hasWorkflowDispatch
      ? 'agentType（subagent/SubagentWorkflow）或 profileId（swarm_dispatch_worker）'
      : hasSwarmDispatch
        ? 'profileId'
        : 'agentType'
  return [
    '<available_profiles>',
    '可 @点名 协作的角色（通过 @ 菜单选中的角色会以 <context_reference provider="builtin:mentions" id="profile:<id>"> 显式附带；纯正文代码或引用中的 @ 非派工）：',
    ...lines,
    `- 委派子任务并等待回传时，用 ${tools} 的 ${profileParamHint} 指定 Profile id；不自动读取对方 SYSTEM/MEMORY 全文或本会话全部历史，仅按需转述上下文与当前会话有权使用的产物。`,
    '- 勿用子代理替代整会话交接：若用户要求把当前对话 handoff / 交接给另一角色独立接管，先通过 load_skill 加载对应交接技能，或在受限时提示用户直接使用斜杠交接命令。',
    '- 不同 node/cwd 没有自动文件同步（执行位置见 at，缺省继承当前会话）；受限会话（restrictToCwd）下子代理不得越出当前会话节点与工作目录。',
    '</available_profiles>',
  ].join('\n')
}

export function describePosition(entry: Pick<ProfileCatalogEntry, 'nodeId' | 'cwd'>): string | undefined {
  if (entry.nodeId === undefined && entry.cwd === undefined) return undefined
  return [entry.nodeId ?? '继承当前会话节点', entry.cwd ?? '继承当前会话目录'].join(' · ')
}

export function describeHint(entry: ProfileCatalogEntry): string {
  const parts: string[] = []
  const position = describePosition(entry)
  if (position !== undefined) parts.push(position)
  else parts.push('继承当前会话节点与目录')
  if (entry.summary !== undefined) parts.push(entry.summary)
  return parts.join(' · ')
}
