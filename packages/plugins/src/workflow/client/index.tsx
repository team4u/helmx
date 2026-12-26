/**
 * Lightweight conversation-surface client entrypoint for builtin:workflow:
 * exports only timeline/tool/composer surfaces (heavy workbench & full-screen library live in separate entries).
 */
import './styles.css'

export {
  BackgroundReportCard,
  SubagentSteerCard,
  WorkflowSwitchModelToolView,
} from './ToolTraceRows.js'
export { SubagentToolDetail, WorkflowSwitchModelToolDetail, WorkflowToolDetail } from './ToolTraceDetails.js'
export { WorkflowActiveTray } from './WorkflowActiveTray.js'
