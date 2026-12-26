import { useMemo } from 'react'
import type { NodeInfo } from '@helmx/protocol/browser'
import { usePluginDoc } from '@helmx/plugin-client'
import { PF_RULES_DOC, PF_RUNTIME_DOC, parseRulesDoc, parseRuntimeDoc, synthesizeMappingRow } from './models.ts'

export function useMappingRows(nodes: readonly Pick<NodeInfo, 'id' | 'online'>[] | undefined, nodeId?: string) {
  const rawRules = usePluginDoc(PF_RULES_DOC)
  const rawRuntime = usePluginDoc(PF_RUNTIME_DOC)
  const rules = useMemo(() => {
    const all = parseRulesDoc(rawRules)
    return nodeId === undefined ? all : all.filter(rule => rule.nodeId === nodeId)
  }, [rawRules, nodeId])
  const runtime = useMemo(() => parseRuntimeDoc(rawRuntime), [rawRuntime])
  const rows = useMemo(() => rules.map(rule => synthesizeMappingRow(rule, runtime, nodes)), [rules, runtime, nodes])
  return { loading: rawRules === undefined, rules, rows }
}
