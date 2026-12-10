import React, { useEffect, useRef, useState } from 'react'
import { PROFILE_DETAIL_SECTION_SLOT } from '@helmx/protocol/browser'
import { Badge, Callout, DetailDrawer, MonoId } from '@helmx/ui'
import { PluginSlot } from '@helmx/plugin-client'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { ResourceEditorDialogs } from '../ui/ResourceEditorDialogs.js'
import { ResourceEditorFooter } from '../ui/ResourceEditorFooter.js'
import { useResourceEditor } from '../ui/use-resource-editor.js'
import { isSystemProfile, profileIdValid, profilesApi, type Profile } from './profile-center-model.js'
import { ProfileActivityCard } from './profile-detail/ProfileActivityCard.js'
import { ProfileBasicFieldsCard } from './profile-detail/ProfileBasicFieldsCard.js'
import { ProfileSkillsCard } from './profile-detail/ProfileSkillsCard.js'
import { ProfileStartersCard } from './profile-detail/ProfileStartersCard.js'
import { ProfileSystemPromptCard } from './profile-detail/ProfileSystemPromptCard.js'
import {
  createInitialForm,
  isProfileFormDirty,
  mergeHydratedDetailPreservingEdits,
  newStarterItem,
  saveProfileForm,
  settleProfileForm,
  validateProfileForm,
  type ProfileFormState,
} from './profile-detail/profile-form-model.js'

export interface ProfileDetailDrawerProps {
  profile: Profile | null
  isNew?: boolean
  open: boolean
  onClose: () => void
  inline?: boolean
  onSaved?: (saved: Profile) => void
  onDeleted?: (id: string) => void
}

/**
 * 智能体角色详情与配置抽屉（520px-560px 宽度）：
 * - 基于 Radix Dialog 原语实现平滑右侧滑出；
 * - 覆盖角色 ID、名称、描述、默认模型、默认节点、工作目录、系统提示词、插件扩展子插槽与技能白名单
 *   （候选技能超过 PROFILE_SKILL_SEARCH_THRESHOLD 时提供按名称 / ID / 描述搜索，焦点在搜索框时 Esc 先清空搜索再关抽屉）；
 * - 表单初值 / 异步详情回填 / 脏检查 / 保存 / 删除 / 二次确认由 `useResourceEditor` 统一托管，
 *   角色域规则见 ./profile-detail/profile-form-model.ts，各分区卡片见 ./profile-detail/；
 * - 严格遵循零 Emoji 铁律与 Fast Refresh 规范。
 */
export function ProfileDetailDrawer({
  profile,
  isNew = false,
  open,
  onClose,
  inline = false,
  onSaved,
  onDeleted,
}: ProfileDetailDrawerProps): React.JSX.Element {
  const { t } = useWebLocale()
  const isSystem = Boolean(profile && isSystemProfile(profile))
  const editor = useResourceEditor<Profile, ProfileFormState>({
    item: profile,
    isNew,
    open,
    scopeKey: profile?.id ?? '',
    onClose,
    toDraft: (item) => createInitialForm(item, isNew),
    // 列表摘要可能缺完整 SYSTEM.md：拉取全文详情后仅回填用户未触碰的字段
    // （MEMORY.md 由 builtin:memory 插件子插槽自治拉取，不经宿主 Profile 表单）。
    load: {
      fetch: (item) => profilesApi.get(item.id),
      merge: mergeHydratedDetailPreservingEdits,
    },
    isDirty: isProfileFormDirty,
    validate: (draft) => validateProfileForm(draft, isNew, t),
    save: (draft) => saveProfileForm(draft, isNew),
    settle: settleProfileForm,
    remove: isSystem ? undefined : (item) => profilesApi.delete(item.id),
    onSaved,
    onDeleted: (item) => onDeleted?.(item.id),
  })
  const { draft: form, setDraft: setForm, patch } = editor
  const [skillQuery, setSkillQuery] = useState('')
  const skillSearchInputRef = useRef<HTMLInputElement | null>(null)
  const profileId = profile?.id

  // 与表单作用域同步的交互态：打开 / 切角色时清空技能搜索词。
  useEffect(() => {
    if (open) setSkillQuery('')
  }, [open, profileId, isNew])

  // 分层 Esc（焦点限定：仅焦点在技能搜索框时介入，其余位置沿用原关闭链）。
  // Radix DismissableLayer 在 document 捕获阶段处理 Escape，React 合成事件拦不住，
  // 只能经 DetailDrawer 的 onEscapeKeyDown 钩子拦截。
  const handleDrawerEscapeKeyDown = (event: KeyboardEvent) => {
    if (skillSearchInputRef.current === null || document.activeElement !== skillSearchInputRef.current) {
      return
    }
    // IME 组合中 Esc 属于输入法（确认/取消候选），不关抽屉
    if (event.isComposing || event.keyCode === 229) {
      event.preventDefault()
      return
    }
    if (skillQuery !== '') {
      event.preventDefault()
      setSkillQuery('')
    }
  }

  // 技能勾选切换
  const handleToggleSkill = (skillId: string, checked: boolean) => {
    setForm((prev) => {
      const set = new Set(prev.selectedSkillIds)
      if (checked) {
        set.add(skillId)
      } else {
        set.delete(skillId)
      }
      return { ...prev, selectedSkillIds: Array.from(set) }
    })
  }

  const titleText = isNew
    ? t('profiles.drawer.newTitle')
    : form.name || form.id || profile?.name || profile?.id || t('profiles.drawer.titleFallback')
  const saveDisabled = isNew && !profileIdValid(form.id.trim())
  const submitProfile = () => {
    if (!editor.busy && !saveDisabled) void editor.save()
  }

  return (
    <DetailDrawer
      open={open}
      inline={inline}
      onClose={editor.requestClose}
      onEscapeKeyDown={handleDrawerEscapeKeyDown}
      onSubmit={submitProfile}
      title={titleText}
      titleClassName="break-word"
      titleExtra={
        isSystem ? (
          <Badge tone="warn" icon="lock" title={t('profiles.drawer.systemPillTitle')}>
            {t('profiles.card.systemPill')}
          </Badge>
        ) : undefined
      }
      meta={!isNew && form.id ? <MonoId value={form.id} /> : undefined}
      metaClassName="text-subtle break-word"
      aria-label={titleText}
      closeLabel={t('common.close')}
      initialFocus={isSystem ? 'container' : 'first-field'}
      footer={
        <ResourceEditorFooter
          editor={editor}
          saveDisabled={saveDisabled}
          deleteLabel={t('profiles.drawer.delete')}
          saveLabel={t('profiles.drawer.save')}
        />
      }
      aux={
        <ResourceEditorDialogs
          editor={editor}
          inline={inline}
          deleteTitle={t('profiles.drawer.delete')}
          deleteDescription={t('profiles.drawer.deleteConfirm.body', { name: form.name || form.id })}
        />
      }
    >
      {editor.error !== null && (
        <Callout tone="err">
          <span className="callout-text" role="alert">{editor.error}</span>
        </Callout>
      )}

      <ProfileBasicFieldsCard
        form={form}
        isNew={isNew}
        inline={inline}
        disabled={editor.busy}
        resetKey={isNew ? '__new__' : (profileId ?? '')}
        onChange={patch}
      />

      {!isNew && form.id.trim() !== '' ? (
        <ProfileActivityCard profileId={form.id.trim()} />
      ) : null}

      <ProfileSystemPromptCard
        system={form.system}
        disabled={editor.busy}
        onSystemChange={(text) => patch({ system: text, systemEdited: true })}
        onSave={submitProfile}
      />

      {/* Plugin extension slots (e.g. builtin:memory long-term memory section) */}
      <PluginSlot
        ownerPluginId="builtin:profile"
        name={PROFILE_DETAIL_SECTION_SLOT}
        slotProps={{
          profileId: form.id.trim(),
          isNew,
          disabled: editor.busy,
        }}
      />

      <ProfileStartersCard
        starters={form.starters}
        disabled={editor.busy}
        onStartersChange={(next) => patch({ starters: next })}
        onAdd={() => setForm((prev) => ({ ...prev, starters: [...prev.starters, newStarterItem()] }))}
      />

      <ProfileSkillsCard
        useAllSkills={form.useAllSkills}
        selectedSkillIds={form.selectedSkillIds}
        skillQuery={skillQuery}
        skillSearchInputRef={skillSearchInputRef}
        onUseAllSkillsChange={(val) => {
          // 切回「全部可用技能」时清空关键词，避免再次关闭白名单时列表被旧关键词过滤
          if (val) setSkillQuery('')
          patch({ useAllSkills: val })
        }}
        onSkillQueryChange={setSkillQuery}
        onToggleSkill={handleToggleSkill}
      />
    </DetailDrawer>
  )
}
