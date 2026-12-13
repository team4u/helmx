/**
 * Turn failure diagnosis & recovery card:
 * - Preserves authoritative `lastError` verbatim (`role="alert"`) and appends
 *   actionable diagnosis guidance & non-destructive recovery actions
 *   (Check models & credentials, Inspect node, Compact context, Switch model);
 * - Never auto-retries side-effectful turns; guards Retry, Ignore, and Compact
 *   against concurrent duplicate clicks.
 */
import { useRef, useState } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { Button, Callout, CopyButton, Stack } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { conversationsApi } from '../lib/api.js'
import { errorText } from '../lib/error-text.js'
import { useHelmxExternalStore } from '../lib/store-context.js'
import type { HelmxShortcutDetail } from '../shell/shortcuts-model.js'
import type { EditRequestTarget } from './timeline-model.js'
import { diagnoseTurnError } from './turn-error-recovery-model.js'

export interface TurnErrorNoticeProps {
  conversation: ConversationSummary
  editTarget: EditRequestTarget | undefined
  onRequestEdit: (target: EditRequestTarget) => void
  onContinueTurn: () => Promise<void>
  onClearTurnError: () => Promise<void>
}

export function TurnErrorNotice({
  conversation,
  editTarget,
  onRequestEdit,
  onContinueTurn,
  onClearTurnError,
}: TurnErrorNoticeProps) {
  const { t } = useWebLocale()
  const store = useHelmxExternalStore()
  const [retrying, setRetrying] = useState(false)
  const [ignoring, setIgnoring] = useState(false)
  const [compacting, setCompacting] = useState(false)
  const inFlightRef = useRef(false)
  const rootRef = useRef<HTMLDivElement | null>(null)

  const diagnosis = diagnoseTurnError(conversation)
  const anyBusy = retrying || ignoring || compacting

  const runGuarded = (setFlag: (next: boolean) => void, fn: () => Promise<void>): void => {
    if (inFlightRef.current) return
    inFlightRef.current = true
    setFlag(true)
    void fn().finally(() => {
      inFlightRef.current = false
      setFlag(false)
    })
  }

  const handleCompactContext = async (): Promise<void> => {
    try {
      await conversationsApi.compact(conversation.id, undefined, {
        expectedStateSeq: conversation.stateChangeSeq,
      })
      store?.pushNotice({
        type: 'notification',
        level: 'info',
        title: t('conv.turnFailed.compactSubmitted'),
        target: { kind: 'conversation', conversationId: conversation.id },
      })
    } catch (err) {
      store?.pushNotice({
        type: 'notification',
        level: 'error',
        title: t('conv.turnFailed.compactFailedTitle'),
        body: errorText(err),
        target: { kind: 'conversation', conversationId: conversation.id },
      })
    }
  }

  const handleSwitchModel = (): void => {
    if (typeof window === 'undefined') return
    const panel = rootRef.current?.closest('[data-helmx-panel="split"]') ? 'split' : 'primary'
    const detail: HelmxShortcutDetail = { action: 'toggle-model-picker', panel }
    window.dispatchEvent(new CustomEvent<HelmxShortcutDetail>('helmx:shortcut', { detail }))
  }

  const suggested = diagnosis.suggestedAction
  let suggestedButton: React.ReactNode = null
  if (suggested?.kind === 'open_models' && store !== null) {
    suggestedButton = (
      <Button
        variant="ghost"
        size="xs"
        icon="sliders"
        disabled={anyBusy}
        onClick={() => store.actions.openTarget({ kind: 'models' })}
      >
        {t('conv.turnFailed.actionCheckModels')}
      </Button>
    )
  } else if (suggested?.kind === 'inspect_node' && store !== null) {
    suggestedButton = (
      <Button
        variant="ghost"
        size="xs"
        icon="server"
        disabled={anyBusy}
        onClick={() => store.actions.openTarget({ kind: 'nodes', nodeId: suggested.nodeId })}
      >
        {t('conv.turnFailed.actionInspectNode')}
      </Button>
    )
  } else if (suggested?.kind === 'compact_context') {
    suggestedButton = (
      <Button
        variant="ghost"
        size="xs"
        icon="archive"
        pending={compacting}
        disabled={retrying || ignoring}
        onClick={() => runGuarded(setCompacting, handleCompactContext)}
      >
        {t('conv.turnFailed.actionCompact')}
      </Button>
    )
  } else if (suggested?.kind === 'switch_model') {
    suggestedButton = (
      <Button
        variant="ghost"
        size="xs"
        icon="sparkles"
        disabled={anyBusy}
        onClick={handleSwitchModel}
      >
        {t('conv.turnFailed.actionSwitchModel')}
      </Button>
    )
  }

  return (
    <div ref={rootRef} className="turn-error-notice-wrap">
      <Callout tone="err" title={t('conv.turnFailed.label')}>
        <Stack direction="vertical" gap="sm">
          <div className="selectable break-word" role="alert">
            {diagnosis.rawError ?? t('conv.turnFailed.fallback')}
          </div>
          {diagnosis.hintKey !== undefined ? (
            <div className="turn-error-hint">{t(diagnosis.hintKey, diagnosis.hintParams)}</div>
          ) : null}
          <Stack direction="horizontal" gap="sm" wrap>
            <Button
              variant="secondary"
              size="xs"
              icon="rotate-cw"
              pending={retrying}
              disabled={ignoring || compacting}
              title={t('conv.turnFailed.retryTitle')}
              aria-label={t('conv.turnFailed.retryTitle')}
              onClick={() => runGuarded(setRetrying, onContinueTurn)}
            >
              {t('conv.turnFailed.retryNow')}
            </Button>
            {suggestedButton}
            {editTarget !== undefined ? (
              <Button
                variant="ghost"
                size="xs"
                title={t('conv.turnFailed.editLatest')}
                aria-label={t('conv.turnFailed.editLatest')}
                disabled={anyBusy}
                onClick={() => onRequestEdit(editTarget)}
              >
                {t('conv.human.editAndResend')}
              </Button>
            ) : null}
            <Button
              variant="ghost"
              size="xs"
              pending={ignoring}
              disabled={retrying || compacting}
              title={t('conv.turnFailed.ignoreTitle')}
              onClick={() => runGuarded(setIgnoring, onClearTurnError)}
            >
              {t('conv.turnFailed.ignore')}
            </Button>
            {diagnosis.rawError !== undefined ? (
              <CopyButton
                text={diagnosis.rawError}
                className="btn btn-ghost btn-xs"
                title={t('conv.turnFailed.copyError')}
              />
            ) : null}
          </Stack>
        </Stack>
      </Callout>
    </div>
  )
}
