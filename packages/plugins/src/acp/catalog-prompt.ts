/**
 * Byte-constant `<available_acp_agents>` prompt catalog builder for `before_turn`.
 *
 * Strictly zero dynamic runtime fields (no active process counts, no probe timestamps, no volatile
 * ordering) so main-conversation Prompt Prefix Cache is never busted.
 */
import type { AcpAgentConfig } from './contracts.js'

export function renderAvailableAcpAgentsSection(agents: readonly AcpAgentConfig[]): string | undefined {
  const ready = agents
    .filter((a) => a.enabled && a.selectedModels.length > 0)
    .slice()
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

  if (ready.length === 0) return undefined

  const lines: string[] = [
    '<available_acp_agents>',
    'External ACP coding agents are available via `subagent` / `SubagentWorkflow` by passing `agentType: "acp:<id>"` and one of the listed model IDs (do NOT pass `tier/*` references to ACP agents).',
  ]

  for (const agent of ready) {
    const defaultModel = agent.defaultModelId ?? agent.selectedModels[0]!.id
    const modelsDesc = agent.selectedModels
      .map((m) => {
        const thinking =
          m.supportedThinkingValues && m.supportedThinkingValues.length > 0
            ? ` [effort: ${m.supportedThinkingValues.join('|')}]`
            : ''
        return `${m.id}${thinking}`
      })
      .join(', ')
    const cwdPart = agent.defaultCwd
      ? `, defaultCwd: "${agent.defaultCwd}"`
      : agent.defaultNodeId !== 'local'
        ? ' (requires explicit cwd from other nodes)'
        : ''
    const thinkingDefault = agent.defaultThinkingLevel ? `, defaultEffort: "${agent.defaultThinkingLevel}"` : ''
    lines.push(
      `- agentType: "acp:${agent.id}" (${agent.name}, dialect: ${agent.dialect}, defaultNode: "${agent.defaultNodeId}"${cwdPart}, defaultModel: "${defaultModel}"${thinkingDefault}) — allowed models: ${modelsDesc}`,
    )
  }

  lines.push('</available_acp_agents>')
  return lines.join('\n')
}
