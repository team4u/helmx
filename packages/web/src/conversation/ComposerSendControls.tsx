import type { WhenBusy } from '@helmx/protocol/browser'
import { Button, DropdownMenuItem, HelmxIcon, IconButton, Kbd, SplitButton, Tooltip } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useHideKeyboardHints } from '../lib/use-media-query.js'
import { formatModShortcut } from '../shell/shortcuts-model.js'
import type { SessionEnvBlocker } from './composer-model.js'

export interface ComposerSendControlsProps {
  working: boolean; queueOnly?: boolean; editingEntryId: number | null; sending: boolean; uploading: number; commandRunning?: boolean
  modelSendBlocker?: string
  envBlocker: SessionEnvBlocker; text: string; hasAttachments?: boolean; hasReferences?: boolean
  send: (busyMode?: WhenBusy, strict?: boolean) => Promise<void>; abortTurn: () => Promise<void>
}

export function ComposerSendControls({
  working, queueOnly, editingEntryId, sending, uploading, commandRunning = false, envBlocker, text,
  hasAttachments = false, hasReferences = false, modelSendBlocker, send, abortTurn,
}: ComposerSendControlsProps) {
  const { t } = useWebLocale()
  const hideHints = useHideKeyboardHints()
  const inFlight = sending || uploading > 0 || commandRunning
  const hasContent = text.trim() !== '' || hasAttachments || hasReferences
  const modEnter = formatModShortcut('Enter')

  const stopButton = (
    <Tooltip content={t(hideHints ? 'composer.sendControls.stopExecution' : 'composer.sendControls.stopExecutionTitle')} side="top">
      <IconButton variant="danger" size="md" pill className="btn-send composer-abort-button" icon={<HelmxIcon name="square" size={14} />} onClick={() => void abortTurn()} aria-label={t('composer.sendControls.stopExecution')} />
    </Tooltip>
  )

  return (
    <span className="composer-toolbar-right">
      {!working ? (
        <IconButton
          variant="primary" size="md" pill pending={inFlight} disabled={envBlocker.blocked || !hasContent || modelSendBlocker !== undefined}
          className="btn-send" icon={<HelmxIcon name="arrow-up" size={18} />} onClick={() => void send()}
          title={modelSendBlocker ?? (editingEntryId !== null
            ? t(hideHints ? 'composer.sendControls.updateHint' : 'composer.sendControls.updateTitle')
            : envBlocker.blocked ? (envBlocker.reason ?? t('composer.env.saveOrCancelFirst')) : t(hideHints ? 'composer.sendControls.send' : 'composer.sendControls.sendTitle'))}
          aria-label={editingEntryId !== null ? t('composer.sendControls.updateShort') : uploading > 0 ? t('composer.sendControls.uploading', { count: uploading }) : commandRunning ? t('composer.command.runningAria') : t('composer.sendControls.send')}
        />
      ) : !hasContent || editingEntryId !== null ? (
        stopButton
      ) : (
        <div className="composer-busy-actions">
          {stopButton}
          {modelSendBlocker !== undefined ? (
            <IconButton
              variant="primary" size="md" pill className="btn-send" icon={<HelmxIcon name="arrow-up" size={18} />}
              disabled title={modelSendBlocker} aria-label={modelSendBlocker}
            />
          ) : queueOnly ? (
            <Button variant="primary" size="md" pill icon="clock" pending={inFlight} disabled={envBlocker.blocked}
              title={t('composer.sendControls.queueHint')} onClick={() => void send('followUp')}>
              {t('composer.sendControls.queueSend')}
            </Button>
          ) : <SplitButton
            variant="contrast" size="md" pill icon="corner-down-right"
            label={<span className="composer-action-label">{t('composer.sendControls.steer')}</span>}
            mainLabel={uploading > 0 ? t('composer.sendControls.uploading', { count: uploading }) : t('composer.sendControls.steer')}
            mainTitle={t(hideHints ? 'composer.sendControls.steerHint' : 'composer.sendControls.steerHintEnter')}
            triggerLabel={t('composer.sendControls.chooseStrategy')} triggerTitle={t('composer.sendControls.chooseStrategyTitle')}
            pending={inFlight} disabled={inFlight || envBlocker.blocked} onAction={() => void send('steer')}
            className="composer-split-send" mainClassName="composer-split-main composer-steer-action" triggerClassName="composer-split-trigger" menuClassName="composer-busy-dropdown-content"
          >
            <DropdownMenuItem icon="corner-down-right" description={t('composer.sendControls.steerHint')} shortcut={hideHints ? undefined : <Kbd size="sm" desktopOnly>Enter</Kbd>} onSelect={() => void send('steer')}>
              {t('composer.sendControls.steer')}
            </DropdownMenuItem>
            <DropdownMenuItem
              className="composer-queue-button" icon="clock" description={t('composer.sendControls.queueHint')}
              shortcut={hideHints ? undefined : <Kbd size="sm" desktopOnly>{modEnter}</Kbd>} onSelect={() => void send('followUp')}
              title={hideHints ? t('composer.sendControls.queueHint') : t('composer.sendControls.queueHintKbd', { modEnter })}
              aria-label={t('composer.sendControls.queueSend')}
            >
              {t('composer.sendControls.queueSend')}
            </DropdownMenuItem>
          </SplitButton>}
        </div>
      )}
    </span>
  )
}
