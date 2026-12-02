import React, { useMemo } from 'react'
import type { HelmxLocale, PluginConfigFieldSchema } from '@helmx/protocol/browser'
import {
  SchemaFieldControl,
  type SchemaFieldControlCopy,
  type SchemaFieldDraftValue,
} from '@helmx/plugin-client'
import type { WebMessageTranslator } from '../../i18n/catalog.js'
import { buildModelPickerControlCopy, useModelPickerControlAdapter } from '../../conversation/model-picker-adapter.js'
import {
  pluginConfigFieldToSchemaSpec,
  secretConfigured,
  type ConfigValue,
} from '../../modals/plugin-config-form-model.js'
import { resolveConfigFieldDescription } from './plugin-config-form-model.js'

export interface PluginConfigFieldControlProps {
  fieldId: string
  fieldTitle: string
  schema: PluginConfigFieldSchema
  value: ConfigValue | undefined
  /** 服务端已存值（secret 字段用于判断是否已配置，仅决定 placeholder）。 */
  savedValue: unknown
  locale: HelmxLocale
  t: WebMessageTranslator
  /** 内联渲染下拉菜单（便于测试与抽屉内断言）。 */
  inline: boolean
  /** 保存进行中：锁定模型选择器。 */
  disabled: boolean
  onChange: (next: ConfigValue) => void
}

/** 按 schema 类型 / format 分派的单字段受控控件，底层复用共享 `<SchemaFieldControl />`。 */
export function PluginConfigFieldControl({
  fieldId,
  fieldTitle,
  schema,
  value,
  savedValue,
  locale,
  t,
  inline,
  disabled,
  onChange,
}: PluginConfigFieldControlProps): React.JSX.Element {
  const { onNotice } = useModelPickerControlAdapter()
  const spec = useMemo(() => pluginConfigFieldToSchemaSpec(schema), [schema])
  const description = resolveConfigFieldDescription(schema, locale)

  const copy = useMemo<SchemaFieldControlCopy>(
    () => ({
      switchOn: t('plugins.config.switchOn'),
      switchOff: t('plugins.config.switchOff'),
      unsetOption: t('plugins.config.unsetOption'),
      modelUnset: t('plugins.config.modelUnset'),
      modelResetTitle: t('plugins.config.resetDefaultTitle'),
      nodeOffline: t('plugins.config.nodeOffline'),
      referenceNotFound: t('plugins.config.referenceNotFound'),
      modelPicker: buildModelPickerControlCopy(t),
    }),
    [t],
  )

  const placeholder =
    schema.secret === true
      ? secretConfigured(savedValue)
        ? t('plugins.config.secretConfiguredPlaceholder')
        : (description ?? '') || t('plugins.config.secretUnconfiguredPlaceholder')
      : spec.kind === 'string-list' || spec.kind === 'text' || spec.kind === 'directory' || spec.kind === 'file'
        ? description
        : undefined

  const handleChange = (next: SchemaFieldDraftValue): void => {
    if (schema.type === 'number') {
      if (schema.enum !== undefined) {
        onChange(Number(next))
        return
      }
      const raw = typeof next === 'string' ? next : String(next)
      const trimmed = raw.trim()
      if (trimmed === '') {
        onChange('')
        return
      }
      const parsed = Number(trimmed)
      onChange(Number.isFinite(parsed) ? parsed : raw)
      return
    }
    onChange(next as ConfigValue)
  }

  return (
    <SchemaFieldControl
      spec={spec}
      value={value}
      onChange={handleChange}
      id={fieldId}
      ariaLabel={fieldTitle}
      placeholder={placeholder}
      size="md"
      disabled={disabled}
      inline={inline}
      browseNodeId="local"
      locale={locale}
      copy={copy}
      onNotice={onNotice}
    />
  )
}
