import { useSyncExternalStore } from 'react'
import type { WhenBusy } from '@helmx/protocol/browser'
import {
  DropdownMenuItem,
  HelmxIcon,
  IconButton,
  Kbd,
  SplitButton,
  Tooltip,
} from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { SPLIT_NARROW_MAX_WIDTH } from '../lib/types.js'
import { useIsMobileViewport, useMaxWidthMediaQuery } from '../lib/use-media-query.js'
import { formatModShortcut } from '../shell/shortcuts-model.js'
import type { SessionEnvBlocker } from './composer-model.js'

// ---------------------------------------------------------------------------
// Send / stop controls (extracted from Composer.tsx): unified across desktop
// and mobile. Idle/editing renders the circular send button; busy with empty
// input renders the circular stop button; busy with input renders an always-
// visible circular stop button alongside the split [Steer | v] capsule whose
// dropdown offers Steer and Queue send (keyboard shortcut hints are omitted on
// narrow <= 860px viewports and coarse-pointer touch devices).
// ---------------------------------------------------------------------------

const TOUCH_MEDIA_QUERIES = ['(pointer: coarse)', '(hover: none) and (pointer: coarse)'] as const

function subscribeTouchMedia(listener: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {}
  const lists = TOUCH_MEDIA_QUERIES.map((q) => window.matchMedia(q))
  for (const mql of lists) {
    if (typeof mql?.addEventListener === 'function') mql.addEventListener('change', listener)
  }
  return () => {
    for (const mql of lists) {
      if (typeof mql?.removeEventListener === 'function') mql.removeEventListener('change', listener)
    }
  }
}

function getTouchMediaSnapshot(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return TOUCH_MEDIA_QUERIES.some((q) => window.matchMedia(q)?.matches === true)
}

function getServerFalse(): boolean {
  return false
}

export interface ComposerSendControlsProps {
  working: boolean
  editingEntryId: number | null
  sending: boolean
  uploading: number
  commandRunning?: boolean
  envBlocker: SessionEnvBlocker
  text: string
  hasAttachments?: boolean
  hasReferences?: boolean
  hideKeyboardHints?: boolean
  send: (busyMode?: WhenBusy, strict?: boolean) => Promise<void>
  abortTurn: () => Promise<void>
}

export function ComposerSendControls({
  working,
  editingEntryId,
  sending,
  uploading,
  commandRunning = false,
  envBlocker,
  text,
  hasAttachments = false,
  hasReferences = false,
  hideKeyboardHints: hideKeyboardHintsProp,
  send,
  abortTurn,
}: ComposerSendControlsProps) {
  const { t } = useWebLocale()
  const isCompactMobile = useIsMobileViewport()
  const isNarrowShell = useMaxWidthMediaQuery(SPLIT_NARROW_MAX_WIDTH)
  const isTouchDevice = useSyncExternalStore(subscribeTouchMedia, getTouchMediaSnapshot, getServerFalse)
  const hideKeyboardHints = hideKeyboardHintsProp ?? (isCompactMobile || isNarrowShell || isTouchDevice)

  const inFlight = sending || uploading > 0 || commandRunning
  const busyDisabled = inFlight || envBlocker.blocked
  const hasContent = text.trim() !== '' || hasAttachments || hasReferences
  const modEnterShortcut = formatModShortcut('Enter')
  const stopTitle = t(hideKeyboardHints ? 'composer.sendControls.stopExecution' : 'composer.sendControls.stopExecutionTitle')

  const stopButton = (
    <Tooltip content={stopTitle} side="top">
      <IconButton
        variant="danger"
        size="md"
        pill
        className="btn-send composer-abort-button"
        icon={<HelmxIcon name="square" size={14} />}
        onClick={() => void abortTurn()}
        aria-label={t('composer.sendControls.stopExecution')}
      />
    </Tooltip>
  )

  return (
    <span className="composer-toolbar-right">
      {!working || editingEntryId !== null ? (
        <IconButton
          variant="primary"
          size="md"
          pill
          pending={inFlight}
          disabled={envBlocker.blocked || !hasContent}
          className="btn-send"
          icon={<HelmxIcon name="arrow-up" size={18} />}
          onClick={() => void send()}
          title={editingEntryId !== null
            ? working
              ? t(hideKeyboardHints ? 'composer.sendControls.updateWorkingHint' : 'composer.sendControls.updateWorkingTitle')
              : t(hideKeyboardHints ? 'composer.sendControls.updateHint' : 'composer.sendControls.updateTitle')
            : envBlocker.blocked
              ? envBlocker.reason ?? t('composer.env.saveOrCancelFirst')
              : t(hideKeyboardHints ? 'composer.sendControls.send' : 'composer.sendControls.sendTitle')}
          aria-label={
            editingEntryId !== null
              ? t('composer.sendControls.updateShort')
              : uploading > 0
                ? t('composer.sendControls.uploading', { count: uploading })
                : commandRunning
                  ? t('composer.command.runningAria')
                  : t('composer.sendControls.send')
          }
        />
      ) : !hasContent ? (
        stopButton
      ) : (
        <div className="composer-busy-actions">
          {stopButton}
          <SplitButton
            variant="contrast"
            size="md"
            pill
            icon="corner-down-right"
            label={<span className="composer-action-label">{t('composer.sendControls.steerShort')}</span>}
            mainLabel={
              uploading > 0
                ? t('composer.sendControls.uploading', { count: uploading })
                : t('composer.sendControls.steer')
            }
            mainTitle={t(hideKeyboardHints ? 'composer.sendControls.steerHint' : 'composer.sendControls.steerHintEnter')}
            triggerLabel={t('composer.sendControls.chooseStrategy')}
            triggerTitle={t('composer.sendControls.chooseStrategyTitle')}
            pending={inFlight}
            disabled={busyDisabled}
            onAction={() => void send('steer')}
            className="composer-split-send"
            mainClassName="composer-split-main composer-steer-action"
            triggerClassName="composer-split-trigger"
            menuClassName="composer-busy-dropdown-content"
          >
            <DropdownMenuItem
              icon="corner-down-right"
              description={t('composer.sendControls.steerHint')}
              shortcut={hideKeyboardHints ? undefined : <Kbd size="sm" desktopOnly>Enter</Kbd>}
              onSelect={() => void send('steer')}
            >
              {t('composer.sendControls.steer')}
            </DropdownMenuItem>
            <DropdownMenuItem
              className="composer-queue-button"
              icon="clock"
              description={t('composer.sendControls.queueHint')}
              shortcut={hideKeyboardHints ? undefined : <Kbd size="sm" desktopOnly>{modEnterShortcut}</Kbd>}
              onSelect={() => void send('followUp')}
              title={hideKeyboardHints ? t('composer.sendControls.queueHint') : t('composer.sendControls.queueHintKbd', { modEnter: modEnterShortcut })}
              aria-label={t('composer.sendControls.queueSend')}
            >
              {t('composer.sendControls.queueSend')}
            </DropdownMenuItem>
          </SplitButton>
        </div>
      )}
    </span>
  )
}
