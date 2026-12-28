import React, { useEffect, useMemo, useRef, useState } from 'react'
import { PROFILE_DETAIL_SECTION_SLOT } from '@helmx/protocol/browser'
import { DirectoryInput, PluginSlot, useHostModels } from '@helmx/plugin-client'
import {
  Badge, Button, Card, Checkbox, ModalDialog, EmptyState, Field, HelperText,
  Input, MonoId, SearchBox, Select, Stack, Switch, useModelDisplay,
} from '@helmx/ui'
import { CenterModelPicker, CollapsibleSettingsGroup, OverrideChainStrip, StatusCallout } from '../centers/CenterPrimitives.js'
import { useEscClearInput, useOptionalModelDefaults } from '../centers/center-hooks.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { summarizeSingleLine } from '../lib/format.js'
import { useNodes, useProfilesSlice, useSkills } from '../lib/store-context.js'
import { useModelOverrideCounts } from '../models/use-model-override-counts.js'
import { filterSkills } from '../skills/skill-center-model.js'
import { ResourceEditorDialogs } from '../ui/ResourceEditorDialogs.js'
import { ResourceEditorFooter } from '../ui/ResourceEditorFooter.js'
import { useResourceEditor } from '../ui/use-resource-editor.js'
import { PROFILE_SKILL_SEARCH_THRESHOLD, isSystemProfile, profileIdValid, profilesApi, type Profile } from './profile-center-model.js'
import {
  buildProfileNodeSelectOptions, buildProfileOverrideSummary, createInitialForm,
  isProfileFormDirty, matchProfileDialogSections, mergeHydratedDetailPreservingEdits,
  newStarterItem, saveProfileForm, settleProfileForm, validateProfileFieldHints,
  validateProfileForm, type ProfileFormState,
} from './profile-detail/profile-form-model.js'
import { ProfileResourcesCard } from './profile-detail/ProfileResourcesCard.js'
import { ProfileStartersCard } from './profile-detail/ProfileStartersCard.js'
import { ProfileSystemPromptCard } from './profile-detail/ProfileSystemPromptCard.js'

export interface ProfileDetailDialogProps {
  profile: Profile | null; isNew?: boolean; open: boolean; onClose: () => void
  inline?: boolean; onSaved?: (saved: Profile) => void; onDeleted?: (id: string) => void
}

export function ProfileDetailDialog({
  profile, isNew = false, open, onClose, inline = false, onSaved, onDeleted,
}: ProfileDetailDialogProps): React.JSX.Element {
  const { locale, t } = useWebLocale()
  const nodes = useNodes()
  const skills = useSkills() ?? []
  const { profiles } = useProfilesSlice()
  const modelDefaults = useOptionalModelDefaults()
  const displayModel = useModelDisplay()
  const hostModels = useHostModels()
  const isSystem = Boolean(profile && isSystemProfile(profile))
  const existingProfileIds = useMemo(() => profiles.map((p) => p.id), [profiles])

  const [saveFeedback, setSaveFeedback] = useState<{ id: string; message: string } | null>(null)
  useEffect(() => { if (!open) setSaveFeedback(null) }, [open])
  const editor = useResourceEditor<Profile, ProfileFormState>({
    item: profile, isNew, open, scopeKey: profile?.id ?? '', onClose,
    toDraft: (item, baseline) => createInitialForm(item, isNew, baseline),
    load: { fetch: (item) => profilesApi.get(item.id), merge: mergeHydratedDetailPreservingEdits },
    refresh: mergeHydratedDetailPreservingEdits,
    isDirty: isProfileFormDirty,
    validate: (draft) => validateProfileForm(draft, isNew, t) ?? (isNew && existingProfileIds.includes(draft.id.trim()) ? t('profiles.drawer.error.idDuplicate', { id: draft.id.trim() }) : null),
    save: (draft) => saveProfileForm(draft, isNew),
    settle: settleProfileForm,
    remove: isSystem ? undefined : (item) => profilesApi.delete(item.id),
    onSaved: (saved) => { setSaveFeedback({ id: saved.id, message: t('profiles.notice.saved', { name: saved.name || saved.id }) }); onSaved?.(saved) }, onDeleted: (item) => onDeleted?.(item.id),
  })
  const { draft: form, setDraft: setForm, patch } = editor
  const [skillQuery, setSkillQuery] = useState('')
  const [settingsSearchOpen, setSettingsSearchOpen] = useState(false)
  const [settingsQuery, setSettingsQuery] = useState('')
  const skillSearchInputRef = useRef<HTMLInputElement | null>(null)
  const settingsSearchInputRef = useRef<HTMLInputElement | null>(null)
  useEffect(() => { if (open) { setSkillQuery(''); setSettingsSearchOpen(false); setSettingsQuery('') } }, [open, profile?.id, isNew])

  const handleEscapeSkill = useEscClearInput(skillSearchInputRef, skillQuery, () => setSkillQuery(''))
  const handleEscapeSettings = useEscClearInput(settingsSearchInputRef, settingsQuery, () => setSettingsQuery(''))
  const nodeOptions = useMemo(() => buildProfileNodeSelectOptions({ nodes, selectedNodeId: form.nodeId, t }), [nodes, form.nodeId, t])
  const visibleSkills = useMemo(() => filterSkills(skills, { query: skillQuery, categoryTab: 'all' }), [skills, skillQuery])
  const fieldHints = useMemo(() => validateProfileFieldHints({ form, isNew, existingProfileIds, nodes, t }), [form, isNew, existingProfileIds, nodes, t])
  const overrideProfileId = profile?.id
  const { counts: overrideCounts, error: overridesError, retry: retryOverrides } = useModelOverrideCounts(open && !isNew && !!overrideProfileId, overrideProfileId)
  const overrideSummary = useMemo(() => buildProfileOverrideSummary({ form, modelDefaults, catalog: hostModels, displayModel,
    overrideCounts: isNew ? { sessionOverrideCount: 0, tempOverrideCount: 0 } : overrideCounts, t,
  }), [form, modelDefaults, hostModels, displayModel, isNew, overrideCounts, t])
  const isSearchingSettings = settingsQuery.trim() !== ''
  const matchedSections = useMemo(() => matchProfileDialogSections(settingsQuery, t), [settingsQuery, t])
  const titleText = isNew ? t('profiles.drawer.newTitle') : form.name || form.id || profile?.name || profile?.id || t('profiles.drawer.titleFallback')
  const saveDisabled = isNew && (!profileIdValid(form.id.trim()) || Boolean(fieldHints.idError))
  const submitProfile = () => { if (!editor.busy && !saveDisabled) void editor.save() }

  return (
    <>
      <ModalDialog size="lg"
        open={open} inline={inline} closeWatcher={false} onClose={editor.requestClose} onSubmit={submitProfile} title={titleText}
        onEscapeKeyDown={(e) => { handleEscapeSettings(e); if (!e.defaultPrevented) handleEscapeSkill(e) }}
        titleExtra={
          <>
            {isSystem && <Badge tone="warn" icon="lock" title={t('profiles.drawer.systemPillTitle')}>{t('profiles.card.systemPill')}</Badge>}
            <Button variant={settingsSearchOpen ? 'secondary' : 'ghost'} size="xs" icon="search" aria-pressed={settingsSearchOpen}
              onClick={() => setSettingsSearchOpen((prev) => { if (prev) setSettingsQuery(''); else queueMicrotask(() => settingsSearchInputRef.current?.focus()); return !prev })}>
              {t('profiles.drawer.searchSettingsToggle')}
            </Button>
          </>
        }
        meta={!isNew && form.id ? <MonoId value={form.id} /> : undefined}
        aria-label={titleText} closeLabel={t('common.close')} initialFocus={isSystem ? 'container' : 'first-field'}
        footer={<ResourceEditorFooter editor={editor} saveDisabled={saveDisabled} deleteLabel={t('profiles.drawer.delete')} saveLabel={t('profiles.drawer.save')} />}
      >
        {saveFeedback !== null && !editor.busy && !editor.error && saveFeedback.id === (profile?.id ?? form.id.trim()) && (
          <StatusCallout tone="ok" role="status">{saveFeedback.message}</StatusCallout>
        )}
        {editor.error !== null && <StatusCallout tone="err" onRetry={!editor.busy ? () => void editor.save() : undefined} retryLabel={t('profiles.drawer.retrySave')}>{editor.error}</StatusCallout>}

        {settingsSearchOpen && (
          <div className="center-dialog-search">
            <SearchBox size="sm" surface="subtle" inputRef={settingsSearchInputRef} value={settingsQuery} onChange={setSettingsQuery} placeholder={t('profiles.drawer.searchSettingsPlaceholder')} ariaLabel={t('profiles.drawer.searchSettingsAria')} clearLabel={t('common.clearSearch')} />
            {isSearchingSettings && !Object.values(matchedSections).some(Boolean) && (
              <EmptyState compact icon="search" title={t('profiles.drawer.searchSettingsEmpty')} action={<Button size="xs" icon="rotate-ccw" onClick={() => setSettingsQuery('')}>{t('common.resetFilters')}</Button>} />
            )}
          </div>
        )}

        {matchedSections.identity && (
          <Card variant="subtle" className={isSearchingSettings ? 'center-setting-match' : undefined}>
            <Stack direction="vertical" gap="md">
              <Field label={t('profiles.drawer.field.id')} htmlFor="profile-form-id" required={isNew} error={fieldHints.idError} layout="horizontal">
                <Input id="profile-form-id" mono invalid={Boolean(fieldHints.idError)} value={form.id} disabled={!isNew} readOnly={!isNew} placeholder={isNew ? t('profiles.drawer.field.idPlaceholder') : undefined}
                  onChange={isNew ? (e) => patch({ id: e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '') }) : undefined} />
              </Field>
              <Field label={t('profiles.drawer.field.name')} htmlFor="profile-form-name" layout="horizontal">
                <Input id="profile-form-name" placeholder={t('profiles.drawer.field.namePlaceholder')} value={form.name} onChange={(e) => patch({ name: e.target.value })} />
              </Field>
              <Field label={t('profiles.drawer.field.defaultModel')} htmlFor="profile-form-model" hint={t('profiles.drawer.modelHint')} layout="horizontal">
                <CenterModelPicker inlineFeedback buttonId="profile-form-model" ariaLabel={t('profiles.drawer.field.defaultModel')} placeholder={t('profiles.modelOption.followSystemDefault')} model={form.model} thinkingLevel={form.thinkingLevel} disabled={editor.busy}
                  onApply={(model, level) => patch({ model, thinkingLevel: level ?? '' })} onReset={() => patch({ model: '', thinkingLevel: '' })} />
              </Field>
              <OverrideChainStrip title={t('profiles.drawer.overrideTitle')} effectiveLabel={t('profiles.drawer.overrideEffectiveLabel')}
                effectiveValue={overrideSummary.resolvedTierTarget ? `${overrideSummary.effectiveDisplay} -> ${overrideSummary.resolvedTierTarget}` : overrideSummary.effectiveDisplay}
                effectiveSourceBadge={<Badge tone="neutral">{overrideSummary.sourceLabel}</Badge>} layers={overrideSummary.layers} />
              {overridesError && <StatusCallout tone="err" onRetry={retryOverrides} retryLabel={t('common.retry')}>{overridesError}</StatusCallout>}
              <Field label={t('profiles.drawer.field.defaultNode')} htmlFor="profile-form-node" hint={fieldHints.nodeWarning ?? t('profiles.drawer.nodeHint')} layout="horizontal">
                <Select id="profile-form-node" value={form.nodeId} options={nodeOptions} popoverClassName="helmx-select-popover-wide" className="w-full mono" inline={inline} placeholder={t('profiles.drawer.unboundNode')} onChange={(e) => patch({ nodeId: e.target.value })} />
              </Field>
              <Field label={t('common.workingDirectory')} htmlFor="profile-form-cwd" hint={fieldHints.cwdWarning} layout="horizontal">
                <DirectoryInput nodeId={form.nodeId || 'local'} value={form.cwd} disabled={editor.busy} inline={inline} resetKey={isNew ? '__new__' : (profile?.id ?? '')} locale={locale} placeholder={t('profiles.drawer.field.cwdPlaceholder')} browseLabel={t('profiles.drawer.field.browseCwd')} browseAriaLabel={t('common.browseWorkingDirectory')} onChange={(cwd) => patch({ cwd })} />
              </Field>
            </Stack>
          </Card>
        )}

        {matchedSections.resources && <ProfileResourcesCard key={profile?.id ?? ''} resources={form.resources} disabled={editor.busy}
          onChange={resources => patch({ resources })} />}

        {matchedSections.guardrail && (
          <CollapsibleSettingsGroup title={t('profiles.drawer.advancedTitle')} summary={<Badge tone={form.restrictToCwd ? 'accent' : 'neutral'}>{t(form.restrictToCwd ? 'profiles.drawer.guardrailOn' : 'profiles.drawer.guardrailOff')}</Badge>}
            icon="shield" persistKey="profile-advanced-guardrail" defaultOpen={form.restrictToCwd} forceOpen={isSearchingSettings && matchedSections.guardrail} keepMounted className={isSearchingSettings ? 'center-setting-match' : undefined}>
            <Field label={t('profiles.drawer.field.restrictToCwd')} htmlFor="profile-form-restrict-cwd" hint={t('profiles.drawer.field.restrictToCwdHint')} layout="horizontal">
              <Switch id="profile-form-restrict-cwd" checked={form.restrictToCwd} onChange={(restrictToCwd) => patch({ restrictToCwd })} />
            </Field>
          </CollapsibleSettingsGroup>
        )}

        {matchedSections.system && <ProfileSystemPromptCard system={form.system} disabled={editor.busy} onSystemChange={(text) => patch({ system: text, systemEdited: true })} onSave={submitProfile} />}
        <PluginSlot ownerPluginId="builtin:profile" name={PROFILE_DETAIL_SECTION_SLOT} slotProps={{ profileId: form.id.trim(), isNew, disabled: editor.busy }} />
        {matchedSections.starters && <ProfileStartersCard starters={form.starters} disabled={editor.busy} onStartersChange={(starters) => patch({ starters })} onAdd={() => setForm((p) => ({ ...p, starters: [...p.starters, newStarterItem()] }))} />}

        {matchedSections.skills && (
          <Card variant="subtle" className={isSearchingSettings ? 'center-setting-match' : undefined} title={t('profiles.drawer.skills.title')}
            actions={<Switch id="profile-form-skills-switch" checked={form.useAllSkills} onChange={(val) => { if (val) setSkillQuery(''); patch({ useAllSkills: val }) }} label={t('profiles.card.allSkills')} />}>
            {form.useAllSkills ? <HelperText>{t('profiles.drawer.skills.allHint')}</HelperText> : (
              <>
                {skills.length > PROFILE_SKILL_SEARCH_THRESHOLD && (
                  <SearchBox value={skillQuery} onChange={setSkillQuery} inputRef={skillSearchInputRef} placeholder={t('profiles.drawer.skills.searchPlaceholder')} ariaLabel={t('profiles.drawer.skills.searchAria')} clearLabel={t('common.clearSearch')} onCleared={() => skillSearchInputRef.current?.focus()} />
                )}
                <Stack direction="vertical" gap="sm" className="profile-skills-scroll">
                  {skills.length === 0 ? <HelperText>{t('profiles.drawer.skills.empty')}</HelperText>
                    : visibleSkills.length === 0 ? <HelperText>{t('profiles.drawer.skills.noMatches')}</HelperText>
                    : visibleSkills.map((s) => {
                        const desc = summarizeSingleLine(s.description)
                        return (
                          <Checkbox key={s.id} checked={form.selectedSkillIds.includes(s.id)}
                            onChange={(checked) => setForm((prev) => { const set = new Set(prev.selectedSkillIds); if (checked) set.add(s.id); else set.delete(s.id); return { ...prev, selectedSkillIds: Array.from(set) } })}
                            label={<span className="profile-skill-option-label flex-col"><span className="flex-row text-muted"><span>{s.name}</span><span className="mono text-subtle">({s.id})</span></span>{desc && <span className="profile-skill-desc" title={s.description}>{desc}</span>}</span>} />
                        )
                      })}
                </Stack>
              </>
            )}
          </Card>
        )}
      </ModalDialog>
      <ResourceEditorDialogs editor={editor} inline={inline} deleteTitle={t('profiles.drawer.delete')} deleteDescription={t('profiles.drawer.deleteConfirm.body', { name: form.name || form.id })} />
    </>
  )
}
