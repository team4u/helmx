import { useContext } from 'react'
import { ConversationPreviewContext } from '@helmx/plugin-client'

export function useBtwNavigation(openInWorkspace: (id: number) => void) {
  const preview = useContext(ConversationPreviewContext)
  // Only a preview page owns a local navigation stack. Workspace tabs would open behind it.
  return preview.reveal ? preview.open : openInWorkspace
}
