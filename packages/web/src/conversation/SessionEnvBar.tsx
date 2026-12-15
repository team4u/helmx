import { useEffect, useRef, useState } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { Button, ErrorText } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { conversationsApi } from '../lib/api.js'
import { isImeComposing } from '../lib/ime.js'
import { useNodes, useStoreActions } from '../lib/store-context.js'
import { ComposerEnvFields } from './ComposerEnvFields.js'
import { ENV_BLOCKER_CLEAR, envDraftError, envDraftOnNodeChange, type EnvDraft, type SessionEnvBlocker } from './composer-model.js'

export function SessionEnvBar({
  conversation, sendBlocked, onBlockerChange,
}: {
  conversation: ConversationSummary; sendBlocked: boolean; onBlockerChange: (blocker: SessionEnvBlocker) => void
}) {
  const nodes = useNodes()
  const { pushNotice } = useStoreActions()
  const { t } = useWebLocale()
  const currentNodeId = conversation.nodeId || 'local'
  const [draft, setDraft] = useState<EnvDraft>(() => ({ nodeId: currentNodeId, cwd: conversation.cwd }))
  const [confirmed, setConfirmed] = useState<EnvDraft>(() => ({ nodeId: currentNodeId, cwd: conversation.cwd }))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const lastCoordsRef = useRef<EnvDraft>({ nodeId: currentNodeId, cwd: conversation.cwd })

  const draftNode = nodes.find((n) => n.id === draft.nodeId)
  const unchanged = draft.nodeId === confirmed.nodeId && draft.cwd === confirmed.cwd
  const validationError = envDraftError(draft, t)
  const dirty = !unchanged
  const blocked = saving || dirty
  const blocker: SessionEnvBlocker = blocked ? { blocked: true, reason: saving ? t('composer.env.blockerSaving') : t('composer.env.saveOrCancelFirst') } : ENV_BLOCKER_CLEAR

  useEffect(() => { onBlockerChange(blocker) }, [blocker.blocked, blocker.reason, onBlockerChange])
  useEffect(() => {
    if (lastCoordsRef.current.nodeId === currentNodeId && lastCoordsRef.current.cwd === conversation.cwd) return
    const next = { nodeId: currentNodeId, cwd: conversation.cwd }
    lastCoordsRef.current = next
    setConfirmed(next)
    if (!dirty) setDraft(next)
  }, [currentNodeId, conversation.cwd, dirty])

  const save = async (): Promise<void> => {
    if (saving || sendBlocked || unchanged) return
    const err = envDraftError(draft, t)
    if (err !== null) { setError(err); return }
    setSaving(true); setError(null)
    try {
      const saved = await conversationsApi.patch(conversation.id, { nodeId: draft.nodeId, cwd: draft.cwd.trim() })
      const next: EnvDraft = { nodeId: saved.nodeId || 'local', cwd: saved.cwd }
      setConfirmed(next); setDraft(next)
      pushNotice({ type: 'notification', level: 'info', title: t('composer.env.savedTitle'), body: `#${conversation.id} -> ${next.nodeId}:${next.cwd}`, target: { kind: 'conversation', conversationId: conversation.id } })
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      setError(msg)
      pushNotice({ type: 'notification', level: 'error', title: t('composer.env.saveFailed'), body: msg, target: { kind: 'conversation', conversationId: conversation.id } })
    } finally { setSaving(false) }
  }

  const cancel = (): void => { if (!saving) { setDraft(confirmed); setError(null) } }

  return (
    <div className="composer-env-bar" data-dirty={dirty ? 'true' : undefined}>
      <ComposerEnvFields
        nodeId={draft.nodeId} cwd={draft.cwd} disabled={saving || sendBlocked}
        nodeAriaLabel={t('composer.env.nodeAria')} cwdAriaLabel={t('composer.env.cwdAria')}
        cwdPlaceholder={draft.nodeId === currentNodeId ? t('composer.env.cwdPlaceholderSameNode') : t('composer.env.cwdPlaceholder')}
        cwdInvalid={error !== null}
        onNodeChange={(nextNodeId) => { setError(null); setDraft((p) => envDraftOnNodeChange(p, nextNodeId)) }}
        onCwdChange={(nextCwd) => { setError(null); setDraft((p) => ({ ...p, cwd: nextCwd })) }}
        onCwdKeyDown={(e) => {
          if (isImeComposing(e)) return
          if (e.key === 'Enter') { e.preventDefault(); void save() }
          else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancel() }
        }}
      />
      {blocked ? (
        <span className="composer-env-actions">
          <Button variant="primary" size="sm" icon="check" pending={saving} disabled={validationError !== null} onClick={() => void save()}>{t('common.save')}</Button>
          <Button size="sm" disabled={saving} onClick={cancel}>{t('common.cancel')}</Button>
        </span>
      ) : null}
      {error !== null ? <ErrorText live className="composer-env-error" title={error}>{error}</ErrorText>
        : draftNode !== undefined && !draftNode.online && draft.nodeId !== 'local' ? <span className="composer-env-warn">{t('composer.env.nodeOfflineAfterSave')}</span> : null}
      <span className="composer-env-hint">{t('composer.env.lockedHint')}</span>
    </div>
  )
}
