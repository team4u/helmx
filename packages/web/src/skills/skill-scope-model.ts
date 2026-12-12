import type { SelectOption } from '@helmx/ui'
import type { NodeInfo, SkillSummary } from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'

export interface SkillScope {
  nodeId: string
  cwd?: string
}

export const HUB_SKILL_NODE_ID = 'local'

export const normalizeSkillScopeNodeId = (nodeId: string | undefined): string =>
  (nodeId ?? '').trim() || HUB_SKILL_NODE_ID

export function parseSkillCenterNodeId(rawNodeId: string | undefined): {
  nodeId: string | undefined
  shouldNormalize: boolean
} {
  if (rawNodeId === undefined) return { nodeId: undefined, shouldNormalize: false }
  const trimmed = rawNodeId.trim()
  if (trimmed === '' || trimmed === HUB_SKILL_NODE_ID) return { nodeId: undefined, shouldNormalize: true }
  return { nodeId: trimmed, shouldNormalize: trimmed !== rawNodeId }
}

export function skillCenterTarget(
  nodeId: string | undefined,
  keep?: { skillId?: string },
): { kind: 'skills'; skillId?: string; nodeId?: string } {
  const normalized = nodeId?.trim() ?? ''
  const skillId = keep?.skillId !== undefined && keep.skillId !== '' ? keep.skillId : undefined
  return {
    kind: 'skills',
    ...(skillId !== undefined ? { skillId } : {}),
    ...(normalized !== '' && normalized !== HUB_SKILL_NODE_ID ? { nodeId: normalized } : {}),
  }
}

function formatOnlineNodeMeta(node: NodeInfo, statusLabel: string): string {
  const host = node.hostname && node.hostname !== node.id ? node.hostname : undefined
  return [host, node.platform || undefined, statusLabel].filter(Boolean).join(' · ')
}

/**
 * Build Skill Center node selector options: Hub (`local`) first, then online remote nodes.
 * If a URL deep-link targets an offline or unknown node, keep that selection honestly instead of falling back to Hub.
 */
export function buildSkillNodeOptions(
  nodes: ReadonlyArray<NodeInfo>,
  selectedNodeId: string | undefined,
  t: WebMessageTranslator,
): Array<SelectOption<string>> {
  const options: Array<SelectOption<string>> = [
    { value: HUB_SKILL_NODE_ID, label: t('skills.scope.hub'), icon: 'monitor', meta: t('skills.scope.hubMeta') },
    ...nodes
      .filter((n) => n.id !== HUB_SKILL_NODE_ID && n.online)
      .map((n) => ({
        value: n.id,
        label: n.id,
        icon: 'network' as const,
        meta: formatOnlineNodeMeta(n, t('common.online')),
      })),
  ]
  if (selectedNodeId && selectedNodeId !== HUB_SKILL_NODE_ID && !options.some((o) => o.value === selectedNodeId)) {
    const matched = nodes.find((n) => n.id === selectedNodeId)
    options.push(
      matched
        ? {
            value: matched.id,
            label: matched.id,
            icon: 'network',
            meta: formatOnlineNodeMeta(matched, t('common.offline')),
          }
        : {
            value: selectedNodeId,
            label: selectedNodeId,
            icon: 'alert-circle',
            meta: t('skills.scope.nodeUnavailableMeta'),
          },
    )
  }
  return options
}

function buildScope(rawNodeId: string | undefined, rawCwd: string | undefined): SkillScope | undefined {
  const nodeId = normalizeSkillScopeNodeId(rawNodeId)
  const cwd = (rawCwd ?? '').trim()
  if (cwd !== '') return { nodeId, cwd }
  return nodeId !== HUB_SKILL_NODE_ID ? { nodeId } : undefined
}

export const conversationSkillScope = (conversation: { nodeId?: string; cwd?: string }): SkillScope | undefined =>
  buildScope(conversation.nodeId, conversation.cwd)

export const standbySkillScope = (
  draft: { envCustomized: boolean; envNodeId?: string; envCwd?: string },
  profile: { nodeId?: string; cwd?: string } | undefined,
): SkillScope | undefined =>
  buildScope(draft.envCustomized ? draft.envNodeId : profile?.nodeId, draft.envCustomized ? draft.envCwd : profile?.cwd)

export const isNodeSourceSkill = (skill: SkillSummary): boolean => skill.source === 'node'
