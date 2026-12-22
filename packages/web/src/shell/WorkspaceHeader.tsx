import { GlobalNotices } from './GlobalNotices.js'
import { WorkspaceTabBar } from './WorkspaceTabBar.js'

export function WorkspaceHeader({ connectionDelayMs }: { connectionDelayMs?: number }) {
  return (
    <div className="workspace-header">
      <WorkspaceTabBar />
      <GlobalNotices connectionDelayMs={connectionDelayMs} />
    </div>
  )
}
