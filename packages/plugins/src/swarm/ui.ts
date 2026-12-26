import { COMPOSER_DOCK_SLOT, type HelmxPluginContext } from '@helmx/protocol'
import {
  BOARD_REPORT_RENDERER,
  BOARD_WAKEUP_RENDERER,
  COORDINATOR_SCOPE,
  HISTORY_PARTICIPANT_SCOPE,
  PARTICIPANT_SCOPE,
  SILENT_EXIT_NUDGE_RENDERER,
  SWARM_TOOL_NAMES,
} from './contracts.js'

export const SWARM_WORKBENCH_PANEL_ID = 'groups' as const

const TOOL_TITLES = {
  swarm_create_group: { en: 'Create group', 'zh-CN': '创建编组' },
  swarm_dispatch_worker: { en: 'Dispatch member', 'zh-CN': '派工' },
  swarm_board_post: { en: 'Board post', 'zh-CN': '黑板发帖' },
  swarm_board_read: { en: 'Read board', 'zh-CN': '读取黑板' },
  swarm_board_status: { en: 'Board status', 'zh-CN': '黑板状态' },
  swarm_abort_worker: { en: 'Abort member', 'zh-CN': '中止成员' },
  swarm_switch_worker_model: { en: 'Switch model', 'zh-CN': '切换模型' },
  swarm_inspect_worker: { en: 'Inspect member', 'zh-CN': '检视成员' },
  swarm_archive_worker: { en: 'Archive member', 'zh-CN': '归档成员' },
  swarm_close_group: { en: 'Close group', 'zh-CN': '编组结单' },
}

export function registerSwarmUi(ctx: HelmxPluginContext): void {
  const badge = { model: 'model', thinkingLevel: 'effort' }
  for (const name of SWARM_TOOL_NAMES) {
    const actionId = name.slice('swarm_'.length)
    const showsModel = actionId === 'dispatch_worker' || actionId === 'switch_worker_model'
    ctx.ui.toolView({
      id: name === 'swarm_dispatch_worker' ? 'swarm-dispatch' : name.replaceAll('_', '-'),
      toolNames: [name], actionId, title: TOOL_TITLES[name],
      line: [
        { source: 'meta', summary: 'summary', ...(showsModel && badge) },
        { source: 'input', summary: actionId === 'create_group' ? 'title' : 'name', ...(showsModel && badge) },
      ],
      detailClient: { module: 'conversation.tsx', export: 'SwarmToolDetail' },
    })
  }
  ctx.ui.slot({
    id: 'swarm-active-tray',
    target: COMPOSER_DOCK_SLOT,
    scope: COORDINATOR_SCOPE,
    client: { module: 'conversation.tsx', export: 'SwarmActiveTray' },
  })
  ctx.ui.workbenchPanel({
    id: SWARM_WORKBENCH_PANEL_ID,
    label: { en: 'Swarm Groups', 'zh-CN': 'Swarm 协同编组' },
    icon: 'network',
    order: 12,
    scope: HISTORY_PARTICIPANT_SCOPE,
    badge: { doc: 'board-badges', byConversationField: 'byConversation' },
    client: { module: 'workbench.tsx', export: 'SwarmWorkbenchPanel' },
  })
  ctx.ui.timelineRenderer({
    id: 'swarm-board-report',
    title: { en: 'Swarm Board Message', 'zh-CN': '协同看板消息' },
    matchMeta: { renderer: BOARD_REPORT_RENDERER },
    coalesceAdjacent: true,
    client: { module: 'conversation.tsx', export: 'SwarmBoardReportCard' },
  })
  ctx.ui.timelineRenderer({
    id: 'swarm-board-wakeup',
    title: { en: 'Swarm Board Wakeup', 'zh-CN': '协同看板唤醒' },
    matchMeta: { renderer: BOARD_WAKEUP_RENDERER },
    client: { module: 'conversation.tsx', export: 'SwarmBoardWakeupCard' },
  })
  ctx.ui.timelineRenderer({
    id: 'swarm-silent-exit-nudge',
    title: { en: 'Swarm Silent-Exit Nudge', 'zh-CN': '协同静默退场续催' },
    kinds: ['helmx.input'],
    matchMeta: { renderer: SILENT_EXIT_NUDGE_RENDERER },
    client: { module: 'conversation.tsx', export: 'SwarmSilentExitNudgeCard' },
  })
  ctx.ui.composerCompleter({
    id: 'swarm-board-members',
    label: { en: 'Swarm Members', 'zh-CN': '协同组成员' },
    icon: 'users',
    trigger: '@',
    priority: 120,
    scope: PARTICIPANT_SCOPE,
    source: { kind: 'action', actionId: 'complete_board_members' },
  })
}
