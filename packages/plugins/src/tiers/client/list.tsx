/** Tiers and templates rosters for `builtin:tiers` (Fast Refresh compliant). */
import type { ReactNode } from 'react'
import type { HostModelsSlice } from '@helmx/protocol/browser'
import {
  Badge, Button, EmptyState, HelmxIcon, IconButton, List, ListRow, ScreenSection, Stack, StatusLight,
  formatTime, type LocalizedText, type StatusLightTone, useModelDisplay,
} from '@helmx/ui'
import { resolveDefaultChainThinkingLevel, usePluginLocale, usePluginTranslator } from '@helmx/plugin-client'
import type { StarterTierPreset, TierAvailabilityStatus, TierItemView, TierTemplateView } from './models.ts'
import { TIERS_COPY as C, tiersSuggestedLevelBadge } from './copy.ts'

const STATUS_META: Readonly<Record<TierAvailabilityStatus, { tone: StatusLightTone; copy: LocalizedText }>> = {
  available: { tone: 'done', copy: C.statusAvailable },
  disabled: { tone: 'blocked', copy: C.statusDisabled },
  unavailable: { tone: 'aborted', copy: C.statusUnavailable },
}

const TierIdTitle = ({ id }: { id: string }): ReactNode => <span className="mono"><span className="tiers-prefix">tier/</span>{id}</span>

export interface TiersRosterProps {
  items: ReadonlyArray<TierItemView>; hasItems: boolean; hostModels: HostModelsSlice | undefined
  starterPresets: ReadonlyArray<StarterTierPreset>; selectedStarterId: string | undefined; editingId: string | undefined
  busy: boolean; pendingKey: string | undefined
  onCreate: (preset?: StarterTierPreset) => void; onEdit: (tierId: string) => void
  onRequestDelete: (item: TierItemView) => void; onResetQuery: () => void
}

export function TiersRoster({
  items, hasItems, hostModels, starterPresets, selectedStarterId, editingId,
  busy, pendingKey, onCreate, onEdit, onRequestDelete, onResetQuery,
}: TiersRosterProps): ReactNode {
  const displayModel = useModelDisplay()
  const locale = usePluginLocale()
  const t = usePluginTranslator()

  if (!hasItems) {
    return (
      <>
        <EmptyState
          className="tiers-empty" icon="layers" title={t(C.emptyTitle)} hint={t(C.emptyHint)} hintSubtle
          action={<Button variant="primary" size="sm" icon="plus" disabled={busy} onClick={() => onCreate()}>{t(C.addRow)}</Button>}
        />
        <ScreenSection title={t(C.starterSectionTitle)}>
          <List label={t(C.starterSectionTitle)}>
            {starterPresets.map((preset) => (
              <ListRow
                key={preset.id} data-starter-tier={preset.id} selected={selectedStarterId === preset.id}
                leading={<HelmxIcon name="sparkles" size={12} className="tiers-starter-icon shrink-0" />}
                title={<TierIdTitle id={preset.id} />}
                meta={preset.suggestedThinkingLevel ? <Badge tone="neutral">{tiersSuggestedLevelBadge(preset.suggestedThinkingLevel, locale)}</Badge> : undefined}
                description={preset.description}
                trailing={
                  <Button variant="inline" size="xs" className="tiers-starter-cta font-medium" onClick={() => onCreate(preset)}>
                    <span>{t(C.starterCardCta)}</span><HelmxIcon name="arrow-right" size={12} />
                  </Button>
                }
                onSelect={() => onCreate(preset)}
              />
            ))}
          </List>
        </ScreenSection>
      </>
    )
  }

  if (items.length === 0) {
    return (
      <EmptyState
        className="tiers-empty" icon="search" title={t(C.filterEmptyTitle)}
        action={<Button variant="secondary" size="sm" icon="rotate-ccw" onClick={onResetQuery}>{t(C.resetFilters)}</Button>}
      />
    )
  }

  return (
    <List label={t(C.tabTiers)}>
      {items.map((item) => {
        const statusMeta = STATUS_META[item.status]
        const statusLabel = t(statusMeta.copy)
        const model = displayModel(item.spec.model)
        const primaryLevel = resolveDefaultChainThinkingLevel(hostModels, item.spec.model, item.spec.thinkingLevel, 'tier')
        return (
          <ListRow
            key={item.id} data-tier-id={item.id} selected={editingId === item.id}
            tone={item.status !== 'available' ? 'warn' : 'default'}
            title={<TierIdTitle id={item.id} />}
            meta={
              <>
                <span className="tiers-model-endpoint min-w-0" title={model.title}>
                  <code className="tiers-model-name truncate">{model.name}</code>
                  {primaryLevel !== '' && primaryLevel !== 'off' && <span className="tiers-model-level nowrap shrink-0">· {primaryLevel}</span>}
                </span>
                {item.status !== 'available' && <Badge tone="warn">{statusLabel}</Badge>}
              </>
            }
            description={item.spec.description || undefined}
            status={<StatusLight tone={statusMeta.tone} label={statusLabel} />}
            actions={
              <IconButton
                icon="trash-2" size="xs" variant="ghost" className="tiers-row-delete-btn" label={t(C.deleteTier)}
                disabled={busy} pending={pendingKey === `remove:${item.id}`} onClick={() => onRequestDelete(item)}
              />
            }
            onSelect={() => onEdit(item.id)}
          />
        )
      })}
    </List>
  )
}

export interface TierTemplatesRosterProps {
  templates: ReadonlyArray<TierTemplateView>; activeTemplate: string | undefined; hasItems: boolean
  busy: boolean; pendingKey: string | undefined
  onApply: (template: TierTemplateView) => void; onRequestDelete: (template: TierTemplateView) => void; onSaveTemplate: () => void
}

export function TierTemplatesRoster({
  templates, activeTemplate, hasItems, busy, pendingKey, onApply, onRequestDelete, onSaveTemplate,
}: TierTemplatesRosterProps): ReactNode {
  const t = usePluginTranslator()

  const displayModel = useModelDisplay()
  if (templates.length === 0) {
    return (
      <EmptyState
        className="tiers-empty" icon="layers" title={t(C.templateEmptyTitle)} hint={t(C.templateEmpty)} hintSubtle
        action={hasItems ? <Button variant="primary" size="sm" icon="layers" disabled={busy} onClick={onSaveTemplate}>{t(C.saveAsTemplate)}</Button> : undefined}
      />
    )
  }

  return (
    <List label={t(C.tabTemplates)}>
      {templates.map((tpl) => (
        <ListRow
          key={tpl.id} interactive={false} data-template-id={tpl.id} title={tpl.name}
          meta={<><span className="mono text-muted tiers-template-id">{tpl.id}</span>{activeTemplate === tpl.id && <Badge tone="ok">{t(C.templateActiveBadge)}</Badge>}</>}
          description={tpl.description || undefined}
          trailing={
            <Stack direction="horizontal" align="center" gap="xs">
              <span className="mono text-muted tiers-template-updated">{tpl.updatedAt > 0 ? formatTime(tpl.updatedAt) : '—'}</span>
              <Button variant="secondary" size="xs" disabled={busy} pending={pendingKey === `apply-tpl:${tpl.id}`} onClick={() => onApply(tpl)}>{t(C.templateApply)}</Button>
              <Button variant="ghost" size="xs" disabled={busy} pending={pendingKey === `delete-tpl:${tpl.id}`} onClick={() => onRequestDelete(tpl)}>{t(C.templateDelete)}</Button>
            </Stack>
          }
        >
          <div className="tiers-template-tiers flex-row flex-wrap min-w-0">
            {Object.entries(tpl.tiers).map(([tid, spec]) => {
              const model = displayModel(spec.model)
              return (
                <span key={tid} className="tiers-template-chip mono truncate" title={model.title}>
                  tier/{tid} → {model.name}{spec.thinkingLevel ? ` · ${spec.thinkingLevel}` : ''}
                </span>
              )
            })}
          </div>
        </ListRow>
      ))}
    </List>
  )
}
