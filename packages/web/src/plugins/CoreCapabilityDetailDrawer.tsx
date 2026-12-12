import React, { useMemo } from 'react'
import {
  Badge,
  Button,
  Card,
  CopyButton,
  DetailDrawer,
  EmptyState,
  HelperText,
  KvGrid,
  MonoId,
  SelectCard,
  Stack,
} from '@helmx/ui'
import { SectionTitle, StatusCallout } from '../centers/CenterPrimitives.js'
import { useOptionalWebLocale } from '../centers/center-hooks.js'
import { CodeBlockView } from '../conversation/MarkdownView.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { formatCoreCliCommand, formatCoreSchemaJson, type CoreCapabilityOwner } from './core-capability-model.js'

export interface CoreCapabilityCardProps {
  owner: CoreCapabilityOwner
  selected: boolean
  onSelect: () => void
}

export function CoreCapabilityCard({ owner, selected, onSelect }: CoreCapabilityCardProps): React.JSX.Element {
  const { t } = useOptionalWebLocale()
  return (
    <SelectCard
      className="plugin-card core-capability-card"
      selected={selected}
      onSelect={onSelect}
      data-core-owner={owner.id}
      title={<span title={owner.name}>{owner.name}</span>}
      badges={
        <Badge tone="accent" icon="shield" title={t('plugins.core.readOnlyHint')}>
          {t('plugins.core.badge')}
        </Badge>
      }
      subtitle={<span className="mono break-word" title={owner.id}>{owner.id}</span>}
      description={<span title={owner.description}>{owner.description}</span>}
      footer={
        <Stack direction="horizontal" gap="xs" align="center" wrap>
          {owner.actions.length > 0 && (
            <Badge
              tone="neutral"
              mono
              icon="zap"
              title={t('plugins.core.actionsTitle', { count: owner.actions.length })}
            >
              {t('plugins.core.actionsPill', { count: owner.actions.length })}
            </Badge>
          )}
          {owner.skills.length > 0 && (
            <Badge
              tone="neutral"
              mono
              icon="sparkles"
              title={t('plugins.core.skillsTitle', { count: owner.skills.length })}
            >
              {t('plugins.core.skillsPill', { count: owner.skills.length })}
            </Badge>
          )}
        </Stack>
      }
    />
  )
}

export interface CoreCapabilityDetailDrawerProps {
  owner: CoreCapabilityOwner | null
  open: boolean
  selectedActionId?: string
  onClose: () => void
  onSelectAction?: (actionId: string | undefined) => void
  onOpenSkill?: (skillId: string) => void
  inline?: boolean
}

export function CoreCapabilityDetailDrawer({
  owner,
  open,
  selectedActionId,
  onClose,
  onSelectAction,
  onOpenSkill,
  inline = false,
}: CoreCapabilityDetailDrawerProps): React.JSX.Element {
  const { t } = useWebLocale()
  const selectedAction = useMemo(
    () => (owner && selectedActionId ? owner.actions.find((a) => a.id === selectedActionId) ?? null : null),
    [owner, selectedActionId],
  )
  const selectedCliCommand = selectedAction ? formatCoreCliCommand(selectedAction) : null

  return (
    <DetailDrawer
      open={open}
      inline={inline}
      onClose={onClose}
      overlayClassName="plugin-drawer-backdrop"
      className="plugin-drawer-content"
      title={owner?.name ?? t('plugins.core.drawerTitleFallback')}
      titleExtra={
        owner ? (
          <>
            <Badge tone="accent" icon="shield" title={t('plugins.core.readOnlyHint')}>{t('plugins.core.badge')}</Badge>
            <Badge tone="neutral" icon="lock">{t('plugins.core.readOnly')}</Badge>
          </>
        ) : undefined
      }
      meta={owner ? <MonoId value={owner.id} /> : undefined}
      metaClassName="text-subtle break-word"
      belowTitle={owner ? <div className="plugin-drawer-desc">{owner.description}</div> : undefined}
      aria-label={owner ? t('plugins.core.drawerAriaSelected', { name: owner.name }) : t('plugins.core.drawerTitleFallback')}
      closeLabel={t('common.close')}
    >
      {!owner ? (
        <EmptyState compact title={t('plugins.core.noSelection')} />
      ) : (
        <>
          <Card variant="subtle">
            <Stack direction="horizontal" gap="sm" align="center" wrap>
              <Badge tone="ok" icon="check">{t('plugins.core.alwaysActive')}</Badge>
              <span className="text-subtle">{t('plugins.core.readOnlyHint')}</span>
            </Stack>
          </Card>

          <Card
            variant="subtle"
            title={<SectionTitle icon="zap" label={t('plugins.core.actionsSection', { count: owner.actions.length })} />}
          >
            <Stack direction="vertical" gap="sm">
              {selectedActionId && selectedAction === null && (
                <StatusCallout tone="warn" role="alert">
                  {t('plugins.core.actionNotFound', { action: `${owner.id}.${selectedActionId}` })}
                </StatusCallout>
              )}
              {owner.actions.length === 0 ? (
                <HelperText>{t('plugins.drawer.noActions')}</HelperText>
              ) : (
                <Stack direction="vertical" gap="xs">
                  {owner.actions.map((action) => {
                    const isSelected = selectedAction?.id === action.id
                    const cliCommand = formatCoreCliCommand(action)
                    return (
                      <Card
                        key={action.id}
                        variant="subtle"
                        className={isSelected ? 'border-accent' : undefined}
                        data-core-action-item={action.id}
                      >
                        <Stack direction="horizontal" align="center" justify="between" gap="sm" wrap>
                          <Button
                            variant={isSelected ? 'secondary' : 'ghost'}
                            size="xs"
                            icon={isSelected ? 'chevron-down' : 'chevron-right'}
                            aria-pressed={isSelected}
                            onClick={() => onSelectAction?.(isSelected ? undefined : action.id)}
                          >
                            <span className="mono">{action.id}</span>
                          </Button>
                          <Stack direction="horizontal" gap="xs" align="center" wrap>
                            {cliCommand && <Badge tone="neutral" mono>{cliCommand}</Badge>}
                            {action.idempotent && <Badge tone="ok">{t('plugins.core.idempotent')}</Badge>}
                            {action.visibility && action.visibility !== 'public' && (
                              <Badge tone="neutral">{action.visibility}</Badge>
                            )}
                          </Stack>
                        </Stack>
                        {action.description && <div className="text-muted break-word">{action.description}</div>}
                      </Card>
                    )
                  })}
                </Stack>
              )}

              {selectedAction && (
                <Card
                  variant="elevated"
                  data-core-action-detail={selectedAction.id}
                  title={
                    <span className="mono break-word">
                      {t('plugins.core.actionDetailTitle', { id: `${owner.id}.${selectedAction.id}` })}
                    </span>
                  }
                  actions={
                    <Stack direction="horizontal" gap="xs" align="center">
                      <CopyButton text={`${owner.id}.${selectedAction.id}`} label={t('plugins.core.copyActionId')} />
                      {onSelectAction && (
                        <Button variant="ghost" size="xs" onClick={() => onSelectAction(undefined)}>
                          {t('plugins.core.closeActionDetail')}
                        </Button>
                      )}
                    </Stack>
                  }
                >
                  <Stack direction="vertical" gap="sm">
                    {selectedAction.description && (
                      <div className="text-muted break-word selectable">{selectedAction.description}</div>
                    )}
                    <KvGrid
                      items={[
                        {
                          key: t('plugins.core.field.actionId'),
                          value: <MonoId value={`${owner.id}.${selectedAction.id}`} />,
                        },
                        ...(selectedCliCommand
                          ? [{
                              key: t('plugins.core.field.cliCommand'),
                              value: (
                                <Stack direction="horizontal" gap="xs" align="center" wrap>
                                  <MonoId value={selectedCliCommand} />
                                  {selectedAction.cli?.hidden && (
                                    <Badge tone="neutral">{t('plugins.core.cliHidden')}</Badge>
                                  )}
                                </Stack>
                              ),
                            }]
                          : []),
                        {
                          key: t('plugins.core.field.visibility'),
                          value: <Badge tone="neutral" mono>{selectedAction.visibility ?? 'public'}</Badge>,
                        },
                        {
                          key: t('plugins.core.field.idempotency'),
                          value: (
                            <Badge tone={selectedAction.idempotent ? 'ok' : 'neutral'}>
                              {t(selectedAction.idempotent ? 'plugins.core.idempotent' : 'plugins.core.nonIdempotent')}
                            </Badge>
                          ),
                        },
                        {
                          key: t('plugins.core.field.promptExposure'),
                          value: t(
                            selectedAction.exposeToPrompt === false
                              ? 'plugins.core.onDemandOnly'
                              : 'plugins.core.exposed',
                          ),
                        },
                        {
                          key: t('plugins.core.field.toolExposure'),
                          value: selectedAction.exposeAsTool
                            ? (selectedAction.toolName ?? t('plugins.core.exposed'))
                            : t('plugins.core.notExposed'),
                        },
                      ]}
                    />
                    {(
                      [
                        ['inputSchema', t('plugins.core.inputSchema'), selectedAction.inputSchema],
                        ['outputSchema', t('plugins.core.outputSchema'), selectedAction.outputSchema],
                      ] as const
                    ).map(([key, label, schema]) => (
                      <div key={key} className="flex-col-xs">
                        <span className="text-subtle">{label}</span>
                        <CodeBlockView code={formatCoreSchemaJson(schema)} language="json" />
                      </div>
                    ))}
                  </Stack>
                </Card>
              )}
            </Stack>
          </Card>

          <Card
            variant="subtle"
            title={
              <SectionTitle icon="sparkles" label={t('plugins.core.skillsSection', { count: owner.skills.length })} />
            }
          >
            {owner.skills.length === 0 ? (
              <HelperText>{t('plugins.core.noManagedSkills')}</HelperText>
            ) : (
              <Stack direction="vertical" gap="xs">
                {owner.skills.map((skill) => (
                  <Card key={skill.id} variant="subtle" data-core-managed-skill={skill.id}>
                    <Stack direction="horizontal" align="center" justify="between" gap="sm" wrap>
                      <Stack direction="horizontal" gap="xs" align="center" wrap>
                        <strong className="helmx-card-title">{skill.name || skill.id}</strong>
                        <MonoId value={skill.id} />
                        {(skill.references?.length ?? 0) > 0 && (
                          <Badge tone="neutral" icon="file-text" className="tabular-nums">
                            {String(skill.references.length)}
                          </Badge>
                        )}
                      </Stack>
                      {onOpenSkill && (
                        <Button
                          variant="secondary"
                          size="xs"
                          icon="arrow-up-right"
                          data-core-open-skill={skill.id}
                          onClick={() => onOpenSkill(skill.id)}
                        >
                          {t('plugins.core.openSkill')}
                        </Button>
                      )}
                    </Stack>
                    {skill.description && <div className="text-muted break-word">{skill.description}</div>}
                  </Card>
                ))}
              </Stack>
            )}
          </Card>
        </>
      )}
    </DetailDrawer>
  )
}
