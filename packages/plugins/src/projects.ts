import { COMPOSER_MENU_SLOT, COMPOSER_TOOLBAR_SLOT, CONVERSATION_HEADER_SLOT, type PluginDefinition } from '@helmx/protocol'
import { loadManagedSkillAsset, resolvePluginClientAssets } from './asset-paths.js'
import { hasExecutions } from './collaboration/activity.js'
import { registerProjectQueries } from './projects/activity.js'
import { registerProjectArtifacts } from './projects/artifacts.js'
import { registerProjectContext } from './projects/context.js'
import { PROJECT_DIRECTORY_DOC, PROJECTS_PANEL_ID, PROJECTS_PLUGIN_ID, PROJECTS_SCREEN_ID } from './projects/contracts.js'
import { createProjectStore } from './projects/store.js'

export { PROJECTS_PLUGIN_ID }

export function createProjectsPlugin(): PluginDefinition {
  const label = { en: 'Projects', 'zh-CN': '项目' }
  const description = {
    en: 'Organize conversations, share instructions, resources and memory, and review project progress.',
    'zh-CN': '把相关会话放在一起，共享项目指令、资料和记忆，查看进展与待处理事项。',
  }
  return {
    id: PROJECTS_PLUGIN_ID, name: label, description, icon: 'folder', version: '0.1.0',
    ...resolvePluginClientAssets(PROJECTS_PLUGIN_ID, 'projects', 'projects_plugin_client_missing'),
    definePlugin(ctx) {
      ctx.service({
        id: 'projects-skill',
        stop() {},
        async start() {
          await ctx.host.skills.ensureSkill(loadManagedSkillAsset({
            pluginId: PROJECTS_PLUGIN_ID, skillId: 'projects', relativeDir: 'projects/skill', missingErrorCode: 'projects_skill_missing',
          }))
        },
      })
      const store = createProjectStore(ctx, {
        busy: ids => hasExecutions(ctx, ids),
      })
      registerProjectQueries(ctx, store)
      registerProjectArtifacts(ctx, store)
      registerProjectContext(ctx, store)

      ctx.ui.sidebarItem({
        id: 'projects', label, icon: 'folder', order: 15,
        target: `screen:${PROJECTS_PLUGIN_ID}/${PROJECTS_SCREEN_ID}`,
        conversationGroups: {
          doc: PROJECT_DIRECTORY_DOC, label: { en: 'Project', 'zh-CN': '项目' }, groupParam: 'projectId', homeParams: { tab: 'home' },
          links: [
            { label: { en: 'Link conversation', 'zh-CN': '关联已有会话' }, icon: 'link', params: { tab: 'home', dialog: 'attach' } },
            { label: { en: 'Project resources', 'zh-CN': '项目资料' }, icon: 'folder', params: { tab: 'resources' } },
            { label: { en: 'Project settings', 'zh-CN': '项目设置' }, icon: 'settings', params: { tab: 'home', dialog: 'settings' } },
          ],
        },
      })
      ctx.ui.screen({
        id: PROJECTS_SCREEN_ID, label, description, icon: 'folder', keywords: ['project', 'workspace', '项目', '资料', '跟进'],
        workspaceTabs: { keyParams: ['projectId'], requiredKeyParams: ['projectId'], itemIcon: 'folder' },
        client: { module: 'index.tsx', export: 'ProjectsScreen' },
      })
      ctx.ui.workbenchPanel({
        id: PROJECTS_PANEL_ID, label: { en: 'Project', 'zh-CN': '项目' }, icon: 'folder', order: 12,
        visibleFor: { doc: PROJECT_DIRECTORY_DOC, byConversationField: 'byConversation' },
        client: { module: 'index.tsx', export: 'ProjectsPanel' },
      })
      ctx.ui.slot({ id: 'group-main-setup', target: `${ctx.pluginId}/group-main-setup`, client: { module: 'main.tsx', export: 'MainSetup' } })
      ctx.ui.slot({ id: 'project-picker', target: COMPOSER_TOOLBAR_SLOT, order: 10, client: { module: 'composer.tsx', export: 'ProjectComposer' } })
      ctx.ui.slot({ id: 'project-menu', target: COMPOSER_MENU_SLOT, order: 24, client: { module: 'composer.tsx', export: 'ProjectMenuItem' } })
      ctx.ui.slot({ id: 'project-header', target: CONVERSATION_HEADER_SLOT, scope: { topLevelOnly: true }, order: 10, client: { module: 'composer.tsx', export: 'ProjectHeader' } })
    },
  }
}
