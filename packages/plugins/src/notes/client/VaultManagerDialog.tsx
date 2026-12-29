/**
 * Modal dialog for linking external local or remote
 * folder vaults (`mode="link"`) and managing mounted vaults (`mode="manage"`).
 * Fast Refresh compliant: exports only React components and TS types.
 */
import { useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Badge, Button, Callout, ConfirmDialog, EditorActions, ModalDialog, Field, IconButton, Input, List, ListRow,
  Select, Stack, isImeComposingEvent, useIsomorphicLayoutEffect, type SelectOption,
} from '@helmx/ui'
import { DirectoryInput, useHostNodes, usePluginContext, usePluginTranslator } from '@helmx/plugin-client'
import type { HelmxLocale } from '@helmx/protocol/browser'
import { formatVaultMetaPath, type NotesVaultInfo } from './models.ts'
import { NOTES_COPY, notesActionFailed, notesVaultActionFailed, notesVaultRenamedNotice, notesVaultUnlinkedNotice, notesVaultUnlinkConfirmBody } from './copy.ts'

export type VaultDialogMode = 'link' | 'manage' | null

export interface VaultManagerDialogProps {
  mode: VaultDialogMode
  locale: HelmxLocale
  vaults: readonly NotesVaultInfo[]
  activeVaultId: string
  inline?: boolean
  onClose: () => void
  onSwitchMode: (mode: Exclude<VaultDialogMode, null>) => void
  onSelectVault: (vaultId: string) => void
  onAddVault: (input: { nodeId?: string; path: string; label?: string }) => Promise<NotesVaultInfo>
  onRenameVault: (id: string, label: string) => Promise<NotesVaultInfo>
  onRemoveVault: (id: string) => Promise<void>
}

interface LinkFormState {
  nodeId: string
  path: string
  label: string
  submitting: boolean
  error: string | undefined
}

const INITIAL_LINK_FORM: LinkFormState = {
  nodeId: 'local', path: '', label: '', submitting: false, error: undefined,
}

export function VaultManagerDialog(props: VaultManagerDialogProps): ReactNode {
  const { mode } = props
  return mode === null ? null : <VaultManagerWindow key={mode} {...props} mode={mode} />
}

function VaultManagerWindow({
  mode, locale, vaults, activeVaultId, inline, onClose, onSwitchMode,
  onSelectVault, onAddVault, onRenameVault, onRemoveVault,
}: VaultManagerDialogProps & { mode: Exclude<VaultDialogMode, null> }): ReactNode {
  const ctx = usePluginContext()
  const t = usePluginTranslator()
  const hostNodes = useHostNodes()
  const [linkForm, setLinkForm] = useState<LinkFormState>(INITIAL_LINK_FORM)
  const [renaming, setRenaming] = useState<{ vault: NotesVaultInfo; draft: string; busy: boolean } | null>(null)
  const [pendingRenames, setPendingRenames] = useState<string[]>([])
  const [discard, setDiscard] = useState<() => void>()
  const [manageFeedback, setManageFeedback] = useState<Record<string, { message: string; tone: 'ok' | 'err' }>>({})
  const manageWindow = useRef<symbol | null>(null)
  const [pendingUnlink, setPendingUnlink] = useState<NotesVaultInfo | null>(null)
  const [unlinkingBusy, setUnlinkingBusy] = useState(false)

  const renameTarget = renaming && vaults.find(v => v.id === renaming.vault.id)
  const stale = renaming && renameTarget?.label !== renaming.vault.label
  const renameDirty = renaming && renaming.draft.trim() !== renaming.vault.label
  const canRename = !!renaming?.draft.trim() && !!renameDirty && !renaming.busy && !stale
  const busy = unlinkingBusy || pendingRenames.length > 0 || linkForm.submitting
  const dirty = mode === 'link' ? linkForm.nodeId !== 'local' || linkForm.path || linkForm.label : renameDirty && !renaming?.busy
  const leave = (next: () => void) => dirty ? setDiscard(() => next) : next()
  const requestClose = () => leave(onClose)
  const cancelRename = () => leave(() => setRenaming(null))
  const discardDialog = <ConfirmDialog open={!!discard} inline={inline} danger onOpenChange={open => { if (!open) setDiscard(undefined) }}
    title={t(NOTES_COPY.discardChangesTitle)} confirmText={t(NOTES_COPY.discardChangesConfirm)} cancelText={t(NOTES_COPY.keepEditing)}
    onConfirm={() => discard?.()} />

  const nodeOptions = useMemo<SelectOption<string>[]>(() => {
    const out: SelectOption<string>[] = [{ value: 'local', label: t(NOTES_COPY.linkVaultNodeLocal), icon: 'folder' }]
    const seen = new Set<string>(['local'])
    if (Array.isArray(hostNodes)) {
      const offlineTag = t(NOTES_COPY.linkVaultNodeOfflineTag)
      for (const node of hostNodes) {
        if (node.id === 'local' || seen.has(node.id)) continue
        seen.add(node.id)
        const host = typeof node.hostname === 'string' ? node.hostname.trim() : ''
        const baseLabel = host !== '' && host !== node.id ? `${node.id} (${host})` : node.id
        out.push({
          value: node.id,
          label: node.online ? baseLabel : `${baseLabel} · ${offlineTag}`,
          icon: 'server',
          ...(node.online ? {} : { meta: offlineTag }),
        })
      }
    }
    return out
  }, [hostNodes, t])

  useIsomorphicLayoutEffect(() => {
    if (mode !== 'manage') return
    manageWindow.current = Symbol()
    setRenaming((current) => current?.busy ? { ...current, busy: false } : current)
    setPendingRenames([])
    setPendingUnlink(null)
    setUnlinkingBusy(false)
    return () => { manageWindow.current = null }
  }, [mode])

  const beginManageAction = (vault: NotesVaultInfo, operation: 'rename' | 'unlink', label: string) => {
    const window = manageWindow.current
    const isCurrent = () => window !== null && manageWindow.current === window
    const key = `${operation}:${vault.id}`
    setManageFeedback((previous) => {
      const next = { ...previous }
      delete next[`${key}:ok`]
      delete next[`${key}:err`]
      return next
    })
    const report = (message: string, tone: 'ok' | 'err') => {
      if (isCurrent()) setManageFeedback((previous) => ({ ...previous, [`${key}:${tone}`]: { message, tone } }))
      else ctx.notify(message, tone === 'ok' ? 'success' : 'error')
    }
    return {
      isCurrent,
      succeed: (message: string) => report(message, 'ok'),
      fail: (err: unknown) => report(notesVaultActionFailed(label, vault.label, err, locale), 'err'),
    }
  }

  const submitLink = async (): Promise<void> => {
    const trimmedPath = linkForm.path.trim()
    if (trimmedPath === '' || linkForm.submitting) return
    setLinkForm((prev) => ({ ...prev, submitting: true, error: undefined }))
    try {
      const trimmedLabel = linkForm.label.trim()
      await onAddVault({
        ...(linkForm.nodeId !== 'local' ? { nodeId: linkForm.nodeId } : {}),
        path: trimmedPath,
        ...(trimmedLabel !== '' ? { label: trimmedLabel } : {}),
      })
      onClose()
    } catch (err) {
      setLinkForm((prev) => ({ ...prev, error: notesActionFailed(err, locale) }))
    } finally {
      setLinkForm((prev) => ({ ...prev, submitting: false }))
    }
  }

  const submitRename = async (vault: NotesVaultInfo): Promise<void> => {
    if (!canRename || !renaming || renaming.vault.id !== vault.id) return
    const trimmed = renaming.draft.trim()
    setPendingRenames(ids => [...ids, vault.id])
    const submitted = { ...renaming, busy: true }
    setRenaming(submitted)
    const action = beginManageAction(vault, 'rename', t(NOTES_COPY.vaultRenameAction))
    try {
      const updated = await onRenameVault(vault.id, trimmed)
      action.succeed(notesVaultRenamedNotice(updated.label, locale))
      if (action.isCurrent()) setRenaming((current) => current === submitted ? null : current)
    } catch (err) {
      action.fail(err)
      if (action.isCurrent()) setRenaming((current) => current === submitted ? { ...submitted, busy: false } : current)
    } finally {
      if (action.isCurrent()) setPendingRenames(ids => ids.filter(id => id !== vault.id))
    }
  }

  const confirmUnlink = async (): Promise<void> => {
    const vault = pendingUnlink
    if (vault === null || unlinkingBusy) return
    setPendingUnlink(null)
    setUnlinkingBusy(true)
    const action = beginManageAction(vault, 'unlink', t(NOTES_COPY.vaultUnlinkAction))
    try {
      await onRemoveVault(vault.id)
      action.succeed(notesVaultUnlinkedNotice(vault.label, locale))
    } catch (err) {
      action.fail(err)
    } finally {
      if (action.isCurrent()) setUnlinkingBusy(false)
    }
  }

  if (mode === 'link') {
    return <>
      <ModalDialog size="md"
        open onClose={requestClose} dirty={!!dirty} closeDisabled={busy} inline={inline} title={t(NOTES_COPY.linkVaultDrawerTitle)} initialFocus="first-field"
        onSubmit={() => void submitLink()}
        footer={
          <EditorActions
            onCancel={requestClose} cancelLabel={t(NOTES_COPY.cancel)}
            onSave={() => void submitLink()} saveLabel={t(NOTES_COPY.linkVaultSubmit)}
            saveDisabled={linkForm.path.trim() === ''} saving={linkForm.submitting}
          />
        }
      >
        <Stack gap="md">
          {linkForm.error !== undefined ? <Callout tone="err"><div className="break-word">{linkForm.error}</div></Callout> : null}
          <Field label={t(NOTES_COPY.linkVaultNodeLabel)}>
            <Select
              size="md" value={linkForm.nodeId} options={nodeOptions} aria-label={t(NOTES_COPY.linkVaultNodeLabel)}
              inline={inline} disabled={linkForm.submitting}
              onChange={(event) => {
                const nextNodeId = event.target.value || 'local'
                if (nextNodeId !== linkForm.nodeId) setLinkForm((prev) => ({ ...prev, nodeId: nextNodeId, path: '', error: undefined }))
              }}
            />
          </Field>
          <Field label={t(NOTES_COPY.linkVaultPathLabel)} hint={t(NOTES_COPY.linkVaultPathHint)} required>
            <DirectoryInput
              mode="directory" nodeId={linkForm.nodeId} resetKey={linkForm.nodeId} size="md"
              value={linkForm.path} onChange={(path) => setLinkForm((prev) => ({ ...prev, path }))}
              placeholder={t(NOTES_COPY.linkVaultPathPlaceholder)} inline={inline} disabled={linkForm.submitting} locale={locale}
            />
          </Field>
          <Field label={t(NOTES_COPY.linkVaultNameLabel)}>
            <Input
              size="md" value={linkForm.label}
              onChange={(event) => setLinkForm((prev) => ({ ...prev, label: event.target.value }))}
              placeholder={t(NOTES_COPY.linkVaultNamePlaceholder)} disabled={linkForm.submitting} maxLength={80}
            />
          </Field>
        </Stack>
      </ModalDialog>
      {discardDialog}
    </>
  }

  return (
    <>
      <ModalDialog size="md"
        open onClose={requestClose} dirty={!!dirty} closeDisabled={busy} inline={inline} title={t(NOTES_COPY.manageVaultsDrawerTitle)}
        onSubmit={canRename && renameTarget ? () => void submitRename(renameTarget) : undefined}
        onEscapeKeyDown={(event) => { if (renaming !== null) { event.preventDefault(); cancelRename() } }}
        footer={
          <>
            <div className="flex-1" />
            <Button variant="secondary" size="sm" disabled={busy} onClick={requestClose}>{t(NOTES_COPY.done)}</Button>
            <Button variant="primary" size="sm" icon="plus" disabled={busy} onClick={() => leave(() => onSwitchMode('link'))}>{t(NOTES_COPY.manageVaultsAddButton)}</Button>
          </>
        }
      >
        <Stack gap="md">
          {Object.entries(manageFeedback).map(([key, { message, tone }]) => (
            <Callout key={key} tone={tone}><div className="break-word" role={tone === 'err' ? 'alert' : 'status'}>{message}</div></Callout>
          ))}
          {stale && !renaming?.busy && <Callout tone="warn"><span role="alert">{t(NOTES_COPY.vaultRenameConflict)}</span></Callout>}
          <List>
            {(renaming && !renameTarget ? [...vaults, renaming.vault] : vaults).map((vault) => {
              const displayLabel = vault.isDefault ? t(NOTES_COPY.defaultVaultLabel) : vault.label
              const isActive = vault.id === activeVaultId
              const isRenaming = renaming?.vault.id === vault.id
              const metaPath = formatVaultMetaPath(vault)
              return (
                <ListRow
                  key={vault.id}
                  title={
                    isRenaming ? (
                      <EditorActions
                        leading={
                          <div className="notes-vault-rename-row">
                            <Input
                              size="sm" value={renaming.draft}
                              onChange={(ev) => setRenaming((prev) => (prev !== null ? { ...prev, draft: ev.target.value } : null))}
                              placeholder={t(NOTES_COPY.vaultRenamePlaceholder)} aria-label={t(NOTES_COPY.vaultRenamePlaceholder)}
                              disabled={renaming.busy} maxLength={80}
                              onKeyDown={(ev) => {
                                if (isImeComposingEvent(ev)) return
                                if (ev.key === 'Enter' && !ev.ctrlKey && !ev.metaKey) { ev.preventDefault(); void submitRename(vault) }
                              }}
                            />
                          </div>
                        }
                        onCancel={cancelRename} cancelLabel={t(NOTES_COPY.cancel)}
                        onSave={() => void submitRename(vault)} saveLabel={t(NOTES_COPY.save)}
                        saveDisabled={!canRename} saving={renaming.busy}
                      />
                    ) : (
                      <span className="notes-vault-row-title flex-wrap">
                        <span>{displayLabel}</span>
                        {vault.isDefault ? <Badge tone="neutral">{t(NOTES_COPY.vaultBadgeDefault)}</Badge> : null}
                        {vault.online === false ? <Badge tone="warn">{t(NOTES_COPY.vaultBadgeOffline)}</Badge>
                          : !vault.exists ? <Badge tone="warn">{t(NOTES_COPY.vaultBadgeMissing)}</Badge> : null}
                      </span>
                    )
                  }
                  meta={
                    metaPath !== undefined ? (
                      <div className="notes-vault-row-meta flex-col min-w-0">
                        <span className="mono break-word">{metaPath}</span>
                      </div>
                    ) : undefined
                  }
                  trailing={
                    !isRenaming ? (
                      <div className="notes-vault-row-actions shrink-0">
                        {!isActive ? (
                          <Button variant="secondary" size="xs" disabled={busy} onClick={() => leave(() => { onSelectVault(vault.id); onClose() })}>
                            {t(NOTES_COPY.vaultOpenAction)}
                          </Button>
                        ) : null}
                        {!vault.isDefault ? (
                          <>
                            <IconButton
                              variant="ghost" size="xs" icon="pencil" label={t(NOTES_COPY.vaultRenameAction)}
                              disabled={unlinkingBusy || pendingRenames.includes(vault.id)}
                              onClick={() => leave(() => setRenaming({ vault, draft: vault.label, busy: false }))}
                            />
                            <IconButton variant="ghost" size="xs" icon="trash-2" label={t(NOTES_COPY.vaultUnlinkAction)} disabled={unlinkingBusy || pendingRenames.includes(vault.id)} onClick={() => setPendingUnlink(vault)} />
                          </>
                        ) : null}
                      </div>
                    ) : null
                  }
                />
              )
            })}
          </List>
        </Stack>
      </ModalDialog>
      {discardDialog}
      <ConfirmDialog
        open={pendingUnlink !== null}
        onOpenChange={(open) => { if (!open && !unlinkingBusy) setPendingUnlink(null) }}
        title={t(NOTES_COPY.vaultUnlinkConfirmTitle)}
        description={pendingUnlink !== null ? notesVaultUnlinkConfirmBody(pendingUnlink.label, pendingUnlink.path, locale) : ''}
        confirmText={t(NOTES_COPY.vaultUnlinkConfirmButton)} cancelText={t(NOTES_COPY.cancel)} danger
        pending={unlinkingBusy} inline={inline}
        onConfirm={() => void confirmUnlink()} onCancel={() => setPendingUnlink(null)}
      />
    </>
  )
}
