/**
 * Ready content of the standby body: profile picker with hint, zero-model call to action,
 * starter prompts, and the shortcut hints (including the focus-return discipline the picker
 * and its fallback rely on).
 */
import { useCallback, type RefObject } from 'react'
import type { Profile } from '@helmx/protocol/browser'
import { Button, HelmxIcon, Kbd, Stack } from '@helmx/ui'
import { type HelmxShortcutEventDetail } from '@helmx/plugin-client'
import { useWebLocale } from '../../i18n/use-web-locale.js'
import { useHelmxExternalStore, useStoreActions } from '../../lib/store-context.js'
import { useIsMobileViewport } from '../../lib/use-media-query.js'
import { shouldOpenCenterInRightSplit } from '../../lib/types.js'
import { formatModShiftShortcut, formatModShortcut } from '../../shell/shortcuts-model.js'
import { focusComposerInput } from '../composer-controller.js'
import { COMPOSER_SHORTCUTS } from '../keybindings-model.js'
import { StandbyProfilePicker } from '../StandbyProfilePicker.js'
import {
  isCoarseTouchViewport,
  type StandbyModelReadiness,
  type StandbyProfileOption,
} from '../standby-model.js'
import {
  presetOfTemplate,
  selectEmptyPinnedStarters,
  templateActionIcon,
  type PromptTemplateModelPreset,
} from '../prompt-templates-model.js'
import { parsePromptTemplate } from '../template-slots-model.js'

const HELMX_SHORTCUT_EVENT = 'helmx:shortcut' as const

export interface StandbyIntroProps {
  panel: 'primary' | 'split'
  profileId: string
  label: string
  isSplit?: boolean
  profile: Profile
  modelReadiness: StandbyModelReadiness
  canSwitchProfile: boolean
  currentRemoteNodeId: string | null
  standbyProfileOptions: ReadonlyArray<StandbyProfileOption>
  sending: boolean
  textareaRef: RefObject<HTMLTextAreaElement | null>
  onSwitchProfile: (nextProfileId: string, closePicker?: () => void) => void
  onApplyStarter: (
    prompt: string,
    preset?: PromptTemplateModelPreset,
    options?: { autoSend?: boolean },
  ) => void
}

export function StandbyIntro({
  panel,
  profileId,
  label,
  isSplit,
  profile,
  modelReadiness,
  canSwitchProfile,
  currentRemoteNodeId,
  standbyProfileOptions,
  sending,
  textareaRef,
  onSwitchProfile,
  onApplyStarter,
}: StandbyIntroProps) {
  const externalStore = useHelmxExternalStore()
  const { openTarget } = useStoreActions()
  const { t } = useWebLocale()
  const isMobile = useIsMobileViewport()

  const returnFocusToStandbyTextarea = useCallback(
    (explicit = false): boolean => {
      if (!explicit && (isMobile || isCoarseTouchViewport())) return false
      return focusComposerInput(textareaRef)
    },
    [isMobile, textareaRef],
  )

  const focusStandbyTextareaFallback = useCallback((): void => {
    focusComposerInput(textareaRef)
  }, [textareaRef])

  const openAllShortcuts = useCallback((): void => {
    if (typeof window === 'undefined') return
    window.dispatchEvent(
      new CustomEvent<HelmxShortcutEventDetail>(HELMX_SHORTCUT_EVENT, {
        detail: { action: 'open-shortcuts', panel },
      }),
    )
  }, [panel])

  const pinnedStarters = selectEmptyPinnedStarters(profile.starters)
  const showModelCta = modelReadiness !== 'ready'
  const isNoDefaultModelCta = modelReadiness === 'no-default-model'

  return (
    <>
      <div className="agent-standby-intro">
        <StandbyProfilePicker
          profileId={profileId}
          label={label}
          remoteNodeId={currentRemoteNodeId}
          options={standbyProfileOptions}
          canSwitch={canSwitchProfile}
          panel={panel}
          onSelectProfile={onSwitchProfile}
          onReturnFocus={returnFocusToStandbyTextarea}
          onFallbackFocusComposer={focusStandbyTextareaFallback}
        />
        <span className="agent-standby-intro-hint">{t('composer.standby.introHint')}</span>
      </div>
      {showModelCta ? (
        <div className="callout callout-warn" role="status">
          <HelmxIcon name="alert-triangle" size={14} />
          <Stack gap="xs" className="flex-1">
            <strong>
              {t(isNoDefaultModelCta ? 'composer.standby.noDefaultModelTitle' : 'composer.standby.noModelsTitle')}
            </strong>
            <span className="callout-text">
              {t(isNoDefaultModelCta ? 'composer.standby.noDefaultModelHint' : 'composer.standby.noModelsHint')}
            </span>
            <div>
              <Button
                variant="primary"
                size="xs"
                icon={isNoDefaultModelCta ? 'sliders' : 'key'}
                onClick={() =>
                  openTarget(
                    { kind: 'models' },
                    shouldOpenCenterInRightSplit(isSplit, externalStore?.getRightStage().tabs.length ?? 0)
                      ? { split: true }
                      : undefined,
                  )
                }
              >
                {t(isNoDefaultModelCta ? 'composer.standby.setDefaultModel' : 'composer.standby.configureModels')}
              </Button>
            </div>
          </Stack>
        </div>
      ) : null}
      {pinnedStarters.length > 0 ? (
        <div className="timeline-starters">
          {pinnedStarters.map((starter, index) => {
            const parsed = parsePromptTemplate(starter.prompt)
            const isAutoSend = !parsed.hasSlots && starter.autoSend === true
            return (
              <button
                key={`starter-${index}-${starter.label}`}
                type="button"
                className={`timeline-starter-btn${parsed.hasSlots ? ' timeline-starter-btn-template' : ''}`}
                title={starter.prompt}
                disabled={sending}
                data-template-slots={parsed.hasSlots ? parsed.slots.length : undefined}
                data-template-auto-send={isAutoSend ? 'true' : undefined}
                onClick={() =>
                  onApplyStarter(
                    starter.prompt,
                    presetOfTemplate(starter),
                    isAutoSend ? { autoSend: true } : undefined,
                  )
                }
              >
                <HelmxIcon name={templateActionIcon(parsed.hasSlots, starter.autoSend)} size={11} />
                <span className="timeline-starter-label">{starter.label}</span>
                {parsed.hasSlots ? (
                  <span className="timeline-starter-slot-count mono tabular-nums" aria-hidden="true">
                    {parsed.slots.length}
                  </span>
                ) : null}
              </button>
            )
          })}
        </div>
      ) : null}
      {!showModelCta ? (
        <div className="agent-standby-shortcuts" aria-label={t('composer.standby.shortcutsAria')}>
          {canSwitchProfile ? (
            <span className="agent-standby-shortcut-item">
              <Kbd size="sm" desktopOnly>{formatModShiftShortcut('O')}</Kbd>
              <span>{t('composer.standby.shortcutProfile')}</span>
            </span>
          ) : null}
          <span className="agent-standby-shortcut-item">
            <Kbd size="sm" desktopOnly>{formatModShortcut('K')}</Kbd>
            <span>{t('composer.standby.shortcutSearch')}</span>
          </span>
          <span className="agent-standby-shortcut-item">
            <Kbd size="sm" desktopOnly>{COMPOSER_SHORTCUTS.toggleModelPicker}</Kbd>
            <span>{t('composer.standby.shortcutModel')}</span>
          </span>
          <span className="agent-standby-shortcut-item">
            <Kbd size="sm" desktopOnly>/</Kbd>
            <span>{t('composer.standby.shortcutCommands')}</span>
          </span>
          <Button
            variant="inline"
            className="agent-standby-shortcuts-all"
            onClick={openAllShortcuts}
          >
            <span>{t('composer.standby.shortcutAll')}</span>
            <Kbd size="sm" desktopOnly>{formatModShortcut('/')}</Kbd>
          </Button>
        </div>
      ) : null}
    </>
  )
}
