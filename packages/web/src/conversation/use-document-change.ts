import { useMemo } from 'react'
import { readToolChange } from '@helmx/protocol/browser'
import { useOptionalGroupedUi, useStoreActions } from '../lib/store-context.js'
import { conversationScreenRoute } from './context-references.js'
import type { ToolTrace } from './timeline-model.js'

export function useDocumentChange(tool: ToolTrace, conversationId: number) {
  const { openTarget } = useStoreActions()
  const ui = useOptionalGroupedUi()
  const change = useMemo(() => tool.status === 'done' && !tool.isError ? readToolChange(tool.presentationMeta, tool.toolView) : undefined, [tool])
  const target = change?.reference.target
  const open = target ? () => openTarget(conversationScreenRoute(target, conversationId, ui), { split: true, tabMode: 'pinned' }) : undefined
  return { change, open }
}
