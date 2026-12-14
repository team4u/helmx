/**
 * builtin:workflow UI 扩展点注册（自 workflow.ts 入口拆出；client.tsx 轨道）。
 *
 * 组件经 usePluginSessionDoc 自行订阅 runs 分片；后台结算汇报经
 * meta.renderer 精确匹配折叠卡；工作流库是跨会话可复用资产的独立视图
 * 空间（定义管理不属会话 workbench）。
 */
import { COMPOSER_DOCK_SLOT, type HelmxPluginContext } from '@helmx/protocol'
import { WORKFLOW_PLUGIN_ID, WORKFLOW_RUNS_SIGNAL_DOC, WORKFLOW_RUN_BADGES_DOC } from '../contracts.js'
import { BACKGROUND_REPORT_RENDERER } from './background.js'
import { SUBAGENT_STEER_RENDERER } from './steer.js'
import { WORKFLOW_SWITCH_MODEL_TOOL_NAME } from './actions.js'
import { SUBAGENT_TOOL_NAME, SUBAGENT_WORKFLOW_TOOL_NAME } from './tools.js'

const WORKFLOW_LIBRARY_SCREEN_ID = 'library' as const

export function registerWorkflowUi(ctx: HelmxPluginContext): void {
  ctx.ui.timelineRenderer({
    id: 'background-report',
    kinds: ['helmx.input'],
    matchMeta: { renderer: BACKGROUND_REPORT_RENDERER },
    client: { module: 'index.tsx', export: 'BackgroundReportCard' },
  })
  ctx.ui.timelineRenderer({
    id: 'subagent-steer',
    kinds: ['helmx.input'],
    matchMeta: { renderer: SUBAGENT_STEER_RENDERER },
    client: { module: 'index.tsx', export: 'SubagentSteerCard' },
  })
  ctx.ui.toolView({
    id: 'subagent-card',
    toolNames: [SUBAGENT_TOOL_NAME],
    replaceRow: true,
    client: { module: 'index.tsx', export: 'SubagentToolView' },
  })
  ctx.ui.toolView({
    id: 'workflow-card',
    toolNames: [SUBAGENT_WORKFLOW_TOOL_NAME],
    replaceRow: true,
    client: { module: 'index.tsx', export: 'WorkflowToolView' },
  })
  ctx.ui.toolView({
    id: 'switch-model-card',
    toolNames: [WORKFLOW_SWITCH_MODEL_TOOL_NAME],
    replaceRow: true,
    client: { module: 'index.tsx', export: 'WorkflowSwitchModelToolView' },
  })
  ctx.ui.slot({
    id: 'active-tray',
    target: COMPOSER_DOCK_SLOT,
    client: { module: 'index.tsx', export: 'WorkflowActiveTray' },
  })
  ctx.ui.workbenchPanel({
    id: 'tasks',
    label: { en: 'Workflows & Subagents', 'zh-CN': '工作流与子代理' },
    icon: 'git-branch',
    order: 10,
    badge: { doc: WORKFLOW_RUN_BADGES_DOC, byConversationField: 'byConversation' },
    client: { module: 'workbench.tsx', export: 'WorkflowWorkbenchPanel' },
  })
  // 工作流库：跨会话可复用资产的独立视图空间（定义管理不属会话 workbench），作为一级侧边栏快捷入口位于终端（order 20）下方，不重复进视图列表。
  ctx.ui.sidebarItem({
    id: 'workflow-library',
    label: { en: 'Workflow Library', 'zh-CN': '工作流库' },
    icon: 'workflow',
    target: `screen:${WORKFLOW_PLUGIN_ID}/${WORKFLOW_LIBRARY_SCREEN_ID}`,
    order: 21,
    quickEntry: true,
    badge: {
      doc: WORKFLOW_RUNS_SIGNAL_DOC,
      countField: 'standaloneRunningCount',
      toneField: 'tone',
    },
  })
  ctx.ui.screen({
    id: WORKFLOW_LIBRARY_SCREEN_ID,
    label: { en: 'Workflow Library', 'zh-CN': '工作流库' },
    description: {
      en: 'Browse saved multi-agent workflow definitions, inspect scripts, and launch runs.',
      'zh-CN': '浏览已保存的多智能体工作流定义、检视脚本源码并发起运行。',
    },
    keywords: ['workflow', 'workflows', 'library', 'template', 'subagent', 'orchestration', '工作流', '工作流库', '模板'],
    icon: 'workflow',
    activity: {
      doc: WORKFLOW_RUNS_SIGNAL_DOC,
      itemsField: 'activityItems',
      itemParam: 'run',
      defaultParams: { tab: 'runs' },
      quietNotify: false,
      markRead: {
        actionId: 'mark_read',
        itemIdParam: 'runId',
        allParam: 'all',
        tones: ['done', 'failed'],
      },
    },
    client: { module: 'library.tsx', export: 'WorkflowLibraryScreen' },
  })
  ctx.ui.command({
    id: 'view-definitions',
    title: { en: 'Show Workflow Definitions', 'zh-CN': '切换到工作流定义' },
    description: {
      en: 'Switch the Workflow Library view to saved workflow definitions.',
      'zh-CN': '将工作流库切换到已保存的工作流定义列表。',
    },
    icon: 'workflow',
    target: `screen:${WORKFLOW_PLUGIN_ID}/${WORKFLOW_LIBRARY_SCREEN_ID}`,
    keywords: ['workflow', 'workflows', 'definitions', 'library', '工作流', '工作流定义', '工作流库'],
    screenIds: [WORKFLOW_LIBRARY_SCREEN_ID],
  })
  ctx.ui.command({
    id: 'view-runs',
    title: { en: 'Show Workflow Runs', 'zh-CN': '切换到工作流运行记录' },
    description: {
      en: 'Switch the Workflow Library view to workflow execution history and active runs.',
      'zh-CN': '将工作流库切换到工作流运行历史与活跃任务列表。',
    },
    icon: 'git-branch',
    target: `screen:${WORKFLOW_PLUGIN_ID}/${WORKFLOW_LIBRARY_SCREEN_ID}?tab=runs`,
    keywords: ['workflow', 'workflows', 'runs', 'history', 'tasks', '工作流', '运行记录', '历史'],
    screenIds: [WORKFLOW_LIBRARY_SCREEN_ID],
  })
}
