/** builtin:json-render: declarative safe JSON card rendering for chat ```ui blocks + generative-ui skill. */
import type { PluginDefinition } from '@helmx/protocol'
import { loadManagedSkillAsset, resolvePluginClientAssets } from './asset-paths.js'

const JSON_RENDER_PLUGIN_ID = 'builtin:json-render'

export function createJsonRenderPlugin(): PluginDefinition {
  return {
    id: JSON_RENDER_PLUGIN_ID,
    name: { en: 'JSON Card Rendering', 'zh-CN': 'JSON 卡片渲染' },
    description: {
      en: 'Chat ```ui code-block rendering: turns model-emitted safe JSON specs into interactive cards (form/list/chart primitives) and maintains the generative-ui skill with the plugin lifecycle.',
      'zh-CN': '聊天 ```ui 代码块渲染：把模型输出的安全 JSON Spec 渲染为交互卡片（表单/列表/图表原语），并随插件启停维护 generative-ui 技能。',
    },
    icon: 'layout',
    version: '0.1.0',
    ...resolvePluginClientAssets(JSON_RENDER_PLUGIN_ID, 'json-render', 'json_render_client_missing'),
    definePlugin(ctx) {
      ctx.ui.markdownCodeBlock({
        id: 'json-cards',
        languages: ['ui', 'json-render'],
        client: { module: 'index.tsx', export: 'JsonRenderCodeBlock' },
      })
      ctx.service({
        id: 'generative-ui-skill',
        async start() {
          await ctx.host.skills.ensureSkill(loadManagedSkillAsset({
            pluginId: JSON_RENDER_PLUGIN_ID,
            skillId: 'generative-ui',
            relativeDir: 'json-render/skill',
            missingErrorCode: 'json_render_skill_missing',
            references: ['primitives.md', 'actions.md'],
          }))
        },
        async stop() {},
      })
    },
  }
}
