import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { PluginDefinition } from '@helmx/protocol'
import { loadManagedSkillAsset, resolvePluginClientAssets } from './asset-paths.js'

const id = 'builtin:visual'

export function createVisualPlugin(): PluginDefinition {
  const assets = resolvePluginClientAssets(id, 'visual', 'visual_client_missing')
  const pkg = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  return {
    id, version: '0.1.0', icon: 'layout-grid',
    name: { en: 'Visual Cards', 'zh-CN': '视觉卡片' },
    description: {
      en: 'Show isolated HTML and SVG illustrations in replies. Enlarge, export or pin them to the workbench.',
      'zh-CN': '在回答中隔离展示图文卡片、界面示意与 SVG 图解，可放大、导出或固定到工作台。',
    },
    ...assets,
    ...(assets.prebuiltClientDir ? {} : { npmDependencies: { parse5: pkg, 'css-tree': pkg } }),
    definePlugin(ctx) {
      ctx.ui.markdownCodeBlock({ id: 'visual', languages: ['visual', 'svg'], client: { module: 'index.tsx', export: 'VisualCodeBlock' } })
      ctx.ui.workbenchPanel({
        id: 'visual-cards', icon: 'layout-grid', label: { en: 'Visual Cards', 'zh-CN': '视觉卡片' }, order: 19,
        client: { module: 'index.tsx', export: 'VisualWorkbenchPanel' },
      })
      ctx.service({
        id: 'visual-cards-skill',
        async start() {
          await ctx.host.skills.ensureSkill(loadManagedSkillAsset({
            pluginId: id, skillId: 'visual-cards', relativeDir: 'visual/skill', missingErrorCode: 'visual_skill_missing',
          }))
        },
        async stop() {},
      })
    },
  }
}
