import React, { useState } from 'react'
import { PROFILE_STARTERS_MAX_ITEMS, hasTemplateSlots } from '@helmx/protocol/browser'
import { Badge, Button, Card, Checkbox, ErrorText, HelperText, HelmxIcon, IconButton, Input, MarkdownEditor } from '@helmx/ui'
import { ModelPickerControl, useHostModels } from '@helmx/plugin-client'
import { resolveDefaultChainThinkingLevel } from '@helmx/plugin-client/pure'
import { useModelPickerControlAdapter } from '../../conversation/model-picker-adapter.js'
import { formatTemplateModelBadge } from '../../conversation/prompt-templates-model.js'
import { parsePromptTemplate } from '../../conversation/template-slots-model.js'
import { useWebLocale } from '../../i18n/use-web-locale.js'
import { startersAtLimit, validateStarterDraft, type StarterDraft } from '../profile-center-model.js'
import type { StarterFormItem } from './profile-form-model.js'

export interface ProfileStartersCardProps {
  starters: StarterFormItem[]
  disabled: boolean
  /** 整体替换 starters（增删改均由本组件算好下一份数组）。 */
  onStartersChange: (next: StarterFormItem[]) => void
  /** 追加一行空 starter（key 由表单 Hook 的递增序号分配）。 */
  onAdd: () => void
}

/** 角色引导模板（上限 PROFILE_STARTERS_MAX_ITEMS）：紧凑折叠行，支持置顶空白页与会话/临时模型预设。 */
export function ProfileStartersCard({ starters, disabled, onStartersChange, onAdd }: ProfileStartersCardProps): React.JSX.Element {
  const { t } = useWebLocale()
  const hostModels = useHostModels()
  const pickerAdapter = useModelPickerControlAdapter()
  const [expandedKeys, setExpandedKeys] = useState<ReadonlySet<string>>(() => new Set())
  const patchStarter = (key: string, patch: Partial<StarterDraft>) => {
    onStartersChange(starters.map((item) => (item.key === key ? { ...item, ...patch } : item)))
  }
  const toggleExpand = (key: string) => {
    setExpandedKeys((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }
  const scopeLabels = {
    session: t('composer.model.defaultModeLabel'),
    nextTurn: t('composer.model.nextTurnModeLabel'),
  }

  return (
    <Card
      variant="subtle"
      title={t('profiles.drawer.starters.title')}
      actions={
        <span className="mono profile-editor-meta">
          {starters.length}/{PROFILE_STARTERS_MAX_ITEMS}
        </span>
      }
    >
      <div className="profile-starters-list flex-col">
        {starters.length === 0 ? (
          <HelperText className="profile-starters-empty">
            {t('profiles.drawer.starters.empty')}
          </HelperText>
        ) : (
          starters.map((starter, index) => {
            const issue = validateStarterDraft(starter, t)
            const isExpanded = issue !== null || expandedKeys.has(starter.key)
            const modelValue = starter.model ?? ''
            const parsed = parsePromptTemplate(starter.prompt)
            const modelBadge = formatTemplateModelBadge(starter, scopeLabels)
            const headerLabel =
              starter.label.trim() !== ''
                ? starter.label.trim()
                : t('profiles.drawer.starters.untitled', { index: index + 1 })
            return (
              <div key={starter.key} className="profile-starter-item flex-col gap-2" data-expanded={isExpanded ? 'true' : 'false'}>
                <div className="profile-starter-header flex-row min-w-0">
                  <button
                    type="button"
                    className="profile-starter-toggle flex-row flex-1"
                    aria-expanded={isExpanded}
                    aria-label={t('profiles.drawer.starters.toggleExpand', { label: headerLabel })}
                    onClick={() => {
                      if (issue === null) toggleExpand(starter.key)
                    }}
                  >
                    <HelmxIcon name={isExpanded ? 'chevron-down' : 'chevron-right'} size={13} />
                    <span className="profile-starter-header-title flex-1 truncate font-medium">{headerLabel}</span>
                    {starter.pinToEmpty !== false ? (
                      <Badge tone="neutral">{t('profiles.drawer.starters.pinnedBadge')}</Badge>
                    ) : null}
                    {!parsed.hasSlots && starter.autoSend === true ? (
                      <Badge tone="neutral">{t('profiles.drawer.starters.autoSendBadge')}</Badge>
                    ) : null}
                    {modelBadge !== undefined ? (
                      <Badge tone="neutral" className="mono">
                        {modelBadge}
                      </Badge>
                    ) : null}
                    {parsed.hasSlots ? (
                      <Badge tone="neutral">
                        {t('profiles.templates.slotsBadge', { count: parsed.slots.length })}
                      </Badge>
                    ) : null}
                  </button>
                  <IconButton
                    icon="trash-2"
                    variant="ghost"
                    size="sm"
                    className="profile-starter-remove shrink-0"
                    label={t('profiles.drawer.starters.deleteAria', { index: index + 1 })}
                    title={t('profiles.drawer.starters.deleteTitle')}
                    disabled={disabled}
                    onClick={() => onStartersChange(starters.filter((item) => item.key !== starter.key))}
                  />
                </div>
                {isExpanded ? (
                  <div className="profile-starter-fields flex-col">
                    <Input
                      className="profile-starter-label"
                      placeholder={t('profiles.drawer.starters.labelPlaceholder')}
                      value={starter.label}
                      invalid={issue !== null}
                      aria-label={t('profiles.drawer.starters.labelAria', { index: index + 1 })}
                      onChange={(e) => patchStarter(starter.key, { label: e.target.value })}
                    />
                    <MarkdownEditor
                      variant="field"
                      promptSafe
                      highlightTemplateSlots
                      enableTemplateSlotInserter
                      minRows={3}
                      className="profile-starter-prompt"
                      placeholder={t('profiles.drawer.starters.promptPlaceholder')}
                      value={starter.prompt}
                      invalid={issue !== null}
                      disabled={disabled}
                      aria-label={t('profiles.drawer.starters.promptAria', { index: index + 1 })}
                      onChange={(prompt) =>
                        patchStarter(starter.key, {
                          prompt,
                          ...(starter.autoSend === true && hasTemplateSlots(prompt) ? { autoSend: undefined } : {}),
                        })
                      }
                    />
                    <div className="profile-starter-options flex-row flex-wrap">
                      <Checkbox
                        checked={starter.pinToEmpty !== false}
                        disabled={disabled}
                        label={t('profiles.drawer.starters.pinToEmpty')}
                        title={t('profiles.drawer.starters.pinToEmptyHint')}
                        onChange={(checked) =>
                          patchStarter(starter.key, { pinToEmpty: checked ? undefined : false })
                        }
                      />
                      <Checkbox
                        checked={!parsed.hasSlots && starter.autoSend === true}
                        disabled={disabled || parsed.hasSlots}
                        label={t('profiles.drawer.starters.autoSend')}
                        title={
                          parsed.hasSlots
                            ? t('profiles.drawer.starters.autoSendDisabledSlots')
                            : t('profiles.drawer.starters.autoSendHint')
                        }
                        onChange={(checked) =>
                          patchStarter(starter.key, { autoSend: checked ? true : undefined })
                        }
                      />
                      <div className="profile-starter-model flex-row">
                        <label
                          className="profile-starter-model-label text-muted nowrap"
                          htmlFor={`starter-model-${starter.key}`}
                        >
                          {t('profiles.drawer.starters.modelLabel')}
                        </label>
                        <ModelPickerControl
                          variant="field"
                          size="sm"
                          buttonId={`starter-model-${starter.key}`}
                          buttonAriaLabel={t('profiles.drawer.starters.modelLabel')}
                          buttonTitle={modelValue || t('profiles.drawer.starters.modelDefault')}
                          placeholderLabel={t('profiles.drawer.starters.modelDefault')}
                          effectiveModel={modelValue}
                          activeThinkingLevel={resolveDefaultChainThinkingLevel(
                            hostModels,
                            modelValue,
                            starter.thinkingLevel,
                          )}
                          presetScopeMode={{
                            scope: starter.modelScope ?? 'nextTurn',
                            onScopeChange: (scope) => patchStarter(starter.key, { modelScope: scope }),
                          }}
                          resetLabel={t('profiles.drawer.starters.modelDefault')}
                          resetTitle={t('profiles.drawer.starters.modelDefault')}
                          enableShortcut={false}
                          disabled={disabled}
                          {...pickerAdapter}
                          onApply={(model, level) =>
                            patchStarter(starter.key, {
                              model,
                              thinkingLevel: level ?? undefined,
                            })
                          }
                          onResetDefault={() =>
                            patchStarter(starter.key, {
                              model: undefined,
                              thinkingLevel: undefined,
                              modelScope: undefined,
                            })
                          }
                        />
                      </div>
                    </div>
                    {issue !== null ? (
                      <ErrorText live className="profile-starter-error text-xs text-err">
                        {issue}
                      </ErrorText>
                    ) : null}
                  </div>
                ) : null}
              </div>
            )
          })
        )}
      </div>
      <div>
        <Button
          variant="ghost"
          size="sm"
          icon="plus"
          className="profile-starter-add"
          disabled={disabled || startersAtLimit(starters)}
          onClick={onAdd}
        >
          {t('profiles.drawer.starters.add')}
        </Button>
      </div>
      <HelperText className="profile-starters-syntax-hint">
        {t('profiles.drawer.starters.syntaxHint')}
      </HelperText>
    </Card>
  )
}
