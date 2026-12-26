import React, { useEffect, useRef, useState } from 'react'
import { PluginSlot } from '@helmx/plugin-client'
import { SKILL_BADGE_SLOT, type SkillBadgeSlotProps, type SkillCenterScope, type SkillFilePresentation, type SkillSummary } from '@helmx/protocol/browser'
import { Badge, Button, copyToClipboard, SelectCard, Stack, type BadgeTone } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { summarizeSkillReferences } from './skill-reader-model.js'
import { getSkillSourceBadge } from './skill-center-model.js'

export interface SkillCardProps {
  skill: SkillSummary; selected?: boolean; onSelect: () => void
  centerScope?: SkillCenterScope; filePresentation?: ReadonlyMap<string, SkillFilePresentation>
}

export function SkillCard({ skill, selected = false, onSelect, centerScope, filePresentation }: SkillCardProps): React.JSX.Element {
  const { t } = useWebLocale()
  const sourceBadge = getSkillSourceBadge(skill, t)
  const refSummary = summarizeSkillReferences(skill.references, filePresentation)
  const description = skill.description || t('common.noDescription')
  const slashCommand = `/skill:${skill.id}`
  const [copied, setCopied] = useState(false)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => { if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current) }, [])

  const handleCopyCommand = async (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation()
    if (!(await copyToClipboard(slashCommand))) return
    setCopied(true)
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
    copyTimerRef.current = setTimeout(() => { setCopied(false); copyTimerRef.current = null }, 1500)
  }

  const badgeTone: BadgeTone = sourceBadge.variant === 'agents' || sourceBadge.variant === 'core' ? 'accent' : 'neutral'
  const sourceTitleLabel = sourceBadge.variant === 'core' && skill.managedByPlugin ? `${sourceBadge.label} (${skill.managedByPlugin})` : sourceBadge.label

  return (
    <SelectCard
      className="skill-card" selected={selected} onSelect={onSelect} data-skill-id={skill.id}
      title={<span title={skill.name || skill.id}>{skill.name || skill.id}</span>}
      badges={<Badge tone={badgeTone} mono={sourceBadge.variant === 'plugin'} title={t('skills.card.sourceTitle', { label: sourceTitleLabel })}>{sourceBadge.label}</Badge>}
      subtitle={<span className="mono break-word" title={skill.id}>{skill.id}</span>}
      description={<span title={description}>{description}</span>}
      footer={
        <>
          <Button variant="secondary" size="xs" icon={copied ? 'check' : 'copy'} className="mono min-w-0"
            title={t('skills.card.copyCommandTitle', { command: slashCommand })} aria-label={t('skills.card.copyCommandTitle', { command: slashCommand })}
            onClick={(e) => void handleCopyCommand(e)}>
            {copied ? t('common.copied') : slashCommand}
          </Button>
          {refSummary.referenceCount > 0 && (
            <Badge tone="neutral" icon="file-text" className="tabular-nums shrink-0" title={t('skills.card.referenceFiles', { count: refSummary.referenceCount })}>
              <span aria-label={t('skills.card.referenceFiles', { count: refSummary.referenceCount })}>{refSummary.referenceCount}</span>
            </Badge>
          )}
        </>
      }
    >
      {(centerScope || refSummary.workflowCount > 0) && (
        <Stack direction="horizontal" gap="xs" align="center" wrap className="skill-card-meta">
          {centerScope && <PluginSlot ownerPluginId="builtin:skill" name={SKILL_BADGE_SLOT} inline
            slotProps={{ scope: centerScope, skill, placement: 'card' } satisfies SkillBadgeSlotProps} />}
          {refSummary.workflowCount > 0 && (
            <Badge tone="neutral" icon="workflow" className="tabular-nums" title={t('skills.card.workflowFiles', { count: refSummary.workflowCount })}>
              <span aria-label={t('skills.card.workflowFiles', { count: refSummary.workflowCount })}>{t('skills.card.workflowBadge', { count: refSummary.workflowCount })}</span>
            </Badge>
          )}
        </Stack>
      )}
    </SelectCard>
  )
}
