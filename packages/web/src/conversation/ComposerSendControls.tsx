import type { WhenBusy } from '@helmx/protocol/browser'
import {
  Button,
  DropdownMenuItem,
  HelmxIcon,
  IconButton,
  Kbd,
  SplitButton,
  Tooltip,
} from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { formatModShortcut } from '../shell/shortcuts-model.js'
import type { SessionEnvBlocker } from './composer-model.js'

// ---------------------------------------------------------------------------
// Send / stop controls (extracted from Composer.tsx): unified across desktop
// and mobile with zero viewport forks. Idle/editing renders the circular send
// button; busy with empty input renders the circular stop button; busy with
// input renders an always-visible circular stop button alongside the split
// [Steer | v] capsule whose dropdown offers Steer (Enter) and Queue send
// (Cmd/Ctrl+Enter).
// ---------------------------------------------------------------------------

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
  send,
  abortTurn,
}: ComposerSendControlsProps) {
  const { t } = useWebLocale()
  const inFlight = sending || uploading > 0 || commandRunning
  const busyDisabled = inFlight || envBlocker.blocked
  const hasContent = text.trim() !== '' || hasAttachments || hasReferences
  const modEnterShortcut = formatModShortcut('Enter')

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
              ? t('composer.sendControls.updateWorkingTitle')
              : t('composer.sendControls.updateTitle')
            : envBlocker.blocked
              ? envBlocker.reason ?? t('composer.env.saveOrCancelFirst')
              : t('composer.sendControls.sendTitle')}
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
        <Tooltip content={t('composer.sendControls.stopExecutionTitle')} side="top">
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
      ) : (
        <div className="composer-busy-actions">
          <Tooltip content={t('composer.sendControls.stopExecutionTitle')} side="top">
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
          <Button
            variant="secondary"
            size="md"
            pill
            icon="clock"
            disabled={busyDisabled}
            className="composer-busy-queue-btn"
            title={t('composer.sendControls.queueHintKbd', { modEnter: modEnterShortcut })}
            aria-label={t('composer.sendControls.queueSend')}
            onClick={() => void send('followUp')}
          >
            {t('composer.sendControls.queueShort')}
          </Button>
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
            mainTitle={t('composer.sendControls.steerHintEnter')}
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
              shortcut={<Kbd size="sm" desktopOnly>Enter</Kbd>}
              onSelect={() => void send('steer')}
            >
              {t('composer.sendControls.steer')}
            </DropdownMenuItem>
            <DropdownMenuItem
              className="composer-queue-button"
              icon="clock"
              description={t('composer.sendControls.queueHint')}
              shortcut={<Kbd size="sm" desktopOnly>{modEnterShortcut}</Kbd>}
              onSelect={() => void send('followUp')}
              title={t('composer.sendControls.queueHintKbd', { modEnter: modEnterShortcut })}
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
