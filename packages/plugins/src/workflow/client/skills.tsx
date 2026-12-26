import type { SkillBadgeSlotProps, SkillCatalogSlotProps, SkillFilePresentation, SkillSummary } from '@helmx/protocol/browser'
import { usePluginLocale } from '@helmx/plugin-client'
import { Badge, useIsomorphicLayoutEffect } from '@helmx/ui'

const group: SkillFilePresentation = { group: 'workflows/', groupIcon: 'workflow', icon: 'workflow', order: 20 }
const scripts = (skill: SkillSummary) => skill.references.filter(ref => ref.trim().replaceAll('\\', '/').replace(/^\.\//, '').startsWith(group.group))

export function WorkflowSkillFiles({ registerFiles, skills }: SkillCatalogSlotProps) {
  useIsomorphicLayoutEffect(() => {
    const files = new Map<string, Map<string, SkillFilePresentation>>()
    for (const skill of skills) {
      const paths = scripts(skill)
      if (paths.length) files.set(skill.id, new Map(paths.map(path => [path, group])))
    }
    return registerFiles(files)
  }, [registerFiles, skills])
  return null
}

export function WorkflowSkillBadge({ skill, placement }: SkillBadgeSlotProps) {
  const zh = usePluginLocale() === 'zh-CN'
  if (placement !== 'card') return null
  const count = scripts(skill).length
  if (!count) return null
  const title = zh ? `${count} 个工作流脚本` : `${count} workflow scripts`
  return <Badge tone="neutral" icon="workflow" className="tabular-nums" title={title}>
    <span aria-label={title}>{zh ? `${count} 工作流` : `${count} workflows`}</span>
  </Badge>
}
