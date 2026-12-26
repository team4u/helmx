/** builtin:mentions cross-Profile collaboration catalog (summary reads via the supplied profile reader). */
import { HelmxError, escapeXml, isPluginSummaryActive, isProfileOwnerActive, type PluginSummary, type Profile } from '@helmx/protocol'

export const PROFILE_SUMMARY_MAX_CODEPOINTS = 100

export interface ProfileCatalogEntry {
  id: string
  name: string
  summary?: string
  nodeId?: string
  cwd?: string
}

export const isCollaborationCandidate = (
  profile: Profile, currentProfileId: string, enabledPluginIds: ReadonlySet<string>,
): boolean => profile.id !== currentProfileId && isProfileOwnerActive(profile.managedByPlugin, enabledPluginIds)

export const toCatalogEntry = (profile: Profile): ProfileCatalogEntry => ({
  id: profile.id, name: profile.name ?? profile.id, summary: undefined, nodeId: profile.nodeId, cwd: profile.cwd,
})

export const activeOwners = (plugins: readonly PluginSummary[]) => new Set(plugins.filter(isPluginSummaryActive).map(p => p.id))

export async function describeProfile(profile: Profile, readSystem: (id: string) => Promise<string>): Promise<ProfileCatalogEntry> {
  const entry = toCatalogEntry(profile)
  try { entry.summary = extractSystemSummary(await readSystem(profile.id)) } catch (err) {
    if (!(err instanceof HelmxError && err.code === 'not_found')) throw err
  }
  return entry
}

export function truncateCodePoints(text: string, maxCodePoints: number): string {
  const chars = [...text]
  return chars.length <= maxCodePoints ? text : `${chars.slice(0, Math.max(0, maxCodePoints - 1)).join('')}…`
}

export function extractSystemSummary(systemMd: string): string | undefined {
  if (typeof systemMd !== 'string') return undefined
  let inFrontmatter = false
  let frontmatterSeen = false
  let fence: string | undefined
  const paragraph: string[] = []
  let started = false

  for (const rawLine of systemMd.split(/\r?\n/)) {
    const line = rawLine.trimEnd()
    if (fence !== undefined) {
      if (line.trimStart().startsWith(fence)) fence = undefined
      continue
    }
    if (!started && !frontmatterSeen && line.trim() === '---') { inFrontmatter = frontmatterSeen = true; continue }
    if (inFrontmatter) {
      if (line.trim() === '---' || line.trim() === '...') inFrontmatter = false
      continue
    }
    const fenceMatch = /^\s*(```|~~~)/.exec(line)
    if (fenceMatch) { fence = fenceMatch[1]; continue }
    const candidate = line.trim()
    if (candidate === '') { if (paragraph.length > 0) break; continue }
    if (/^(#{1,6}\s|[-*+]\s|\d+[.)]\s|>\s|<[A-Za-z/!]|\\?<!--|\|)/.test(candidate)) continue
    paragraph.push(candidate)
    started = true
    if (paragraph.length >= 12) break
  }
  return paragraph.length === 0 ? undefined : truncateCodePoints(paragraph.join(' '), PROFILE_SUMMARY_MAX_CODEPOINTS)
}

export function describePosition(entry: Pick<ProfileCatalogEntry, 'nodeId' | 'cwd'>): string | undefined {
  if (entry.nodeId === undefined && entry.cwd === undefined) return undefined
  return `${entry.nodeId ?? '继承当前会话节点'} · ${entry.cwd ?? '继承当前会话目录'}`
}

export function describeHint(entry: ProfileCatalogEntry): string {
  const head = describePosition(entry) ?? '继承当前会话节点与目录'
  return entry.summary !== undefined ? `${head} · ${entry.summary}` : head
}

export function renderProfileCatalogSection(
  entries: readonly ProfileCatalogEntry[],
  options: { dispatchToolNames: readonly string[] },
): string {
  const lines = entries.map((entry) => {
    const pos = describePosition(entry)
    const atAttr = pos !== undefined ? ` at="${escapeXml(pos)}"` : ''
    return `<profile id="${escapeXml(entry.id)}" name="${escapeXml(entry.name)}" mention="@${escapeXml(entry.id)}"${atAttr}>${entry.summary !== undefined ? escapeXml(entry.summary) : ''}</profile>`
  })
  const tools = options.dispatchToolNames.length > 0 ? options.dispatchToolNames.join(' / ') : '（本回合无派工工具）'
  const hasSwarm = options.dispatchToolNames.includes('swarm_dispatch_worker')
  const hasWf = options.dispatchToolNames.some((n) => n === 'subagent' || n === 'SubagentWorkflow')
  const paramHint = hasSwarm && hasWf
    ? 'agentType（subagent/SubagentWorkflow）或 profileId（swarm_dispatch_worker）'
    : hasSwarm ? 'profileId' : 'agentType'
  return [
    '<available_profiles>',
    '可 @点名 协作的角色（通过 @ 菜单选中的角色会以 <context_reference provider="builtin:mentions" id="profile:<id>"> 显式附带；纯正文代码或引用中的 @ 非派工）：',
    ...lines,
    `- 委派子任务并等待回传时，用 ${tools} 的 ${paramHint} 指定 Profile id；不自动读取对方 SYSTEM/MEMORY 全文或本会话全部历史，仅按需转述上下文与当前会话有权使用的产物。`,
    '- 勿用子代理替代整会话交接：若用户要求把当前对话 handoff / 交接给另一角色独立接管，先通过 load_skill 加载对应交接技能，或在受限时提示用户直接使用斜杠交接命令。',
    '- 不同 node/cwd 没有自动文件同步（执行位置见 at，缺省继承当前会话）；受限会话（restrictToCwd）下子代理不得越出当前会话节点与工作目录。',
    '</available_profiles>',
  ].join('\n')
}
