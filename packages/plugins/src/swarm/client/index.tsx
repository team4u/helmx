/**
 * Single client barrel entrypoint for builtin:swarm:
 * exports all UI surface components with one deduplicated stylesheet chain.
 */
import './styles-tray.css'
import './styles-workbench.css'
import './styles-receipts.css'

export { SwarmActiveTray } from './SwarmActiveTray.tsx'
export { SwarmBoardReportCard, SwarmBoardWakeupCard, SwarmSilentExitNudgeCard } from './BoardReceipts.tsx'
export { SwarmToolDetail } from './SwarmToolDetail.tsx'
export { SwarmWorkbenchPanel } from './SwarmWorkbenchPanel.tsx'
