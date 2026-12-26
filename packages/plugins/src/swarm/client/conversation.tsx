/**
 * Lightweight conversation-surface client entrypoint for builtin:swarm:
 * exports tool details, receipt cards, and composer active tray without pulling in the workbench panel.
 */
import './styles-tray.css'
import './styles-receipts.css'

export { SwarmActiveTray } from './SwarmActiveTray.tsx'
export { SwarmBoardReportCard, SwarmBoardWakeupCard, SwarmSilentExitNudgeCard } from './BoardReceipts.tsx'
export { SwarmToolDetail } from './SwarmToolDetail.tsx'
