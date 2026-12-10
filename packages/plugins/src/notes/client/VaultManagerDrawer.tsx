/**
 * Right-side `<DetailDrawer>` (`520~560px`) for linking external local or remote
 * folder vaults (`mode="link"`) and managing mounted vaults (`mode="manage"`).
 * Fast Refresh compliant: exports only React components and TS types.
 */
import { useEffect, useMemo, useState, type KeyboardEvent, type ReactNode } from 'react'
import {
  Badge,
  Button,
  Callout,
  ConfirmDialog,
  DetailDrawer,
  Field,
  IconButton,
  Input,
  List,
  ListRow,
  Select,
  Stack,
  Switch,
  type SelectOption,
} from '@helmx/ui'
import { DirectoryInput, useHostNodes, usePluginTranslator } from '@helmx/plugin-client'
import type { HelmxLocale } from '@helmx/protocol/browser'
import { formatVaultMetaPath, type NotesVaultInfo } from './models.ts'
import { NOTES_COPY, notesActionFailed, notesVaultUnlinkConfirmBody } from './copy.ts'
import { isImeComposingEvent } from './shortcuts.ts'

export type VaultDrawerMode = 'link' | 'manage' | null

export interface VaultManagerDrawerProps {
  mode: VaultDrawerMode
  locale: HelmxLocale
  vaults: readonly NotesVaultInfo[]
  activeVaultId: string
  inline?: boolean
  onClose: () => void
  onSwitchMode: (mode: Exclude<VaultDrawerMode, null>) => void
  onSelectVault: (vaultId: string) => void
  onAddVault: (input: {
    nodeId?: string
    path: string
    label?: string
    autoCommit?: boolean
  }) => Promise<NotesVaultInfo>
  onRenameVault: (id: string, label: string) => Promise<NotesVaultInfo>
  onToggleAutoCommit?: (id: string, autoCommit: boolean) => Promise<NotesVaultInfo>
  onRemoveVault: (id: string) => Promise<void>
}

interface LinkFormState {
  nodeId: string
  path: string
  label: string
  autoCommit: boolean
  submitting: boolean
  error: string | undefined
}

const INITIAL_LINK_FORM: LinkFormState = {
  nodeId: 'local',
  path: '',
  label: '',
  autoCommit: false,
  submitting: false,
  error: undefined,
}

export function VaultManagerDrawer({
  mode,
  locale,
  vaults,
  activeVaultId,
  inline,
  onClose,
  onSwitchMode,
  onSelectVault,
  onAddVault,
  onRenameVault,
  onToggleAutoCommit,
  onRemoveVault,
}: VaultManagerDrawerProps): ReactNode {
  const t = usePluginTranslator()
  const hostNodes = useHostNodes()
  const [linkForm, setLinkForm] = useState<LinkFormState>(INITIAL_LINK_FORM)
  const [renaming, setRenaming] = useState<{ id: string; draft: string; busy: boolean } | null>(null)
  const [togglingIds, setTogglingIds] = useState<ReadonlySet<string>>(() => new Set())
  const [manageError, setManageError] = useState<string | undefined>(undefined)
  const [pendingUnlink, setPendingUnlink] = useState<NotesVaultInfo | null>(null)
  const [unlinkingBusy, setUnlinkingBusy] = useState(false)

  const nodeOptions = useMemo<SelectOption<string>[]>(() => {
    const out: SelectOption<string>[] = [
      { value: 'local', label: t(NOTES_COPY.linkVaultNodeLocal), icon: 'folder' },
    ]
    const seen = new Set<string>(['local'])
    if (Array.isArray(hostNodes)) {
      for (const node of hostNodes) {
        if (node.id === 'local' || seen.has(node.id)) continue
        seen.add(node.id)
        const host = typeof node.hostname === 'string' ? node.hostname.trim() : ''
        const baseLabel = host !== '' && host !== node.id ? `${node.id} (${host})` : node.id
        const offlineTag = t(NOTES_COPY.linkVaultNodeOfflineTag)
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

  useEffect(() => {
    if (mode === 'link') {
      setLinkForm(INITIAL_LINK_FORM)
    } else if (mode === 'manage') {
      setRenaming(null)
      setManageError(undefined)
      setPendingUnlink(null)
    }
  }, [mode])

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
        ...(linkForm.autoCommit ? { autoCommit: true } : {}),
      })
      onClose()
    } catch (err) {
      setLinkForm((prev) => ({ ...prev, error: notesActionFailed(err, locale) }))
    } finally {
      setLinkForm((prev) => ({ ...prev, submitting: false }))
    }
  }

  const handleLinkKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (isImeComposingEvent(event)) return
    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key === 'Enter') {
      event.preventDefault()
      void submitLink()
    }
  }

  const submitRename = async (vaultId: string): Promise<void> => {
    if (renaming === null || renaming.id !== vaultId || renaming.busy) return
    const trimmed = renaming.draft.trim()
    if (trimmed === '') return
    setRenaming((prev) => (prev !== null ? { ...prev, busy: true } : null))
    setManageError(undefined)
    try {
      await onRenameVault(vaultId, trimmed)
      setRenaming(null)
    } catch (err) {
      setManageError(notesActionFailed(err, locale))
      setRenaming((prev) => (prev !== null ? { ...prev, busy: false } : null))
    }
  }

  const handleToggleAutoCommit = async (vaultId: string, nextAutoCommit: boolean): Promise<void> => {
    if (onToggleAutoCommit === undefined || togglingIds.has(vaultId)) return
    setTogglingIds((prev) => new Set(prev).add(vaultId))
    setManageError(undefined)
    try {
      await onToggleAutoCommit(vaultId, nextAutoCommit)
    } catch (err) {
      setManageError(notesActionFailed(err, locale))
    } finally {
      setTogglingIds((prev) => {
        const next = new Set(prev)
        next.delete(vaultId)
        return next
      })
    }
  }

  const confirmUnlink = async (): Promise<void> => {
    if (pendingUnlink === null || unlinkingBusy) return
    const target = pendingUnlink
    setUnlinkingBusy(true)
    setManageError(undefined)
    try {
      await onRemoveVault(target.id)
    } catch (err) {
      setManageError(notesActionFailed(err, locale))
    } finally {
      setPendingUnlink(null)
      setUnlinkingBusy(false)
    }
  }

  if (mode === 'link') {
    return (
      <DetailDrawer
        open
        onClose={onClose}
        inline={inline}
        title={t(NOTES_COPY.linkVaultDrawerTitle)}
        initialFocus="first-field"
        footer={
          <>
            <div className="flex-1" />
            <Button variant="ghost" size="sm" onClick={onClose} disabled={linkForm.submitting}>
              {t(NOTES_COPY.cancel)}
            </Button>
            <Button
              variant="primary"
              size="sm"
              icon="plus"
              pending={linkForm.submitting}
              disabled={linkForm.submitting || linkForm.path.trim() === ''}
              onClick={() => void submitLink()}
            >
              {t(NOTES_COPY.linkVaultSubmit)}
            </Button>
          </>
        }
      >
        <Stack gap="md" onKeyDown={handleLinkKeyDown}>
          {linkForm.error !== undefined ? (
            <Callout tone="err">
              <div className="break-word">{linkForm.error}</div>
            </Callout>
          ) : null}

          <Field label={t(NOTES_COPY.linkVaultNodeLabel)}>
            <Select
              size="md"
              value={linkForm.nodeId}
              options={nodeOptions}
              aria-label={t(NOTES_COPY.linkVaultNodeLabel)}
              inline={inline}
              disabled={linkForm.submitting}
              onChange={(event) => {
                const nextNodeId = event.target.value || 'local'
                if (nextNodeId !== linkForm.nodeId) {
                  setLinkForm((prev) => ({ ...prev, nodeId: nextNodeId, path: '', error: undefined }))
                }
              }}
            />
          </Field>

          <Field label={t(NOTES_COPY.linkVaultPathLabel)} hint={t(NOTES_COPY.linkVaultPathHint)} required>
            <DirectoryInput
              mode="directory"
              nodeId={linkForm.nodeId}
              resetKey={linkForm.nodeId}
              size="md"
              value={linkForm.path}
              onChange={(path) => setLinkForm((prev) => ({ ...prev, path }))}
              placeholder={t(NOTES_COPY.linkVaultPathPlaceholder)}
              inline={inline}
              disabled={linkForm.submitting}
              locale={locale}
            />
          </Field>

          <Field label={t(NOTES_COPY.linkVaultNameLabel)}>
            <Input
              size="md"
              value={linkForm.label}
              onChange={(event) => setLinkForm((prev) => ({ ...prev, label: event.target.value }))}
              placeholder={t(NOTES_COPY.linkVaultNamePlaceholder)}
              disabled={linkForm.submitting}
              maxLength={80}
            />
          </Field>

          <Field label={t(NOTES_COPY.vaultAutoCommitLabel)} hint={t(NOTES_COPY.vaultAutoCommitHint)} htmlFor={false}>
            <Switch
              checked={linkForm.autoCommit}
              onChange={(autoCommit) => setLinkForm((prev) => ({ ...prev, autoCommit }))}
              disabled={linkForm.submitting}
              aria-label={t(NOTES_COPY.vaultAutoCommitLabel)}
            />
          </Field>
        </Stack>
      </DetailDrawer>
    )
  }

  return (
    <DetailDrawer
      open={mode === 'manage'}
      onClose={onClose}
      inline={inline}
      title={t(NOTES_COPY.manageVaultsDrawerTitle)}
      onEscapeKeyDown={(event) => {
        if (renaming !== null) {
          event.preventDefault()
          setRenaming(null)
        }
      }}
      footer={
        <>
          <div className="flex-1" />
          <Button variant="secondary" size="sm" onClick={onClose}>
            {t(NOTES_COPY.done)}
          </Button>
          <Button variant="primary" size="sm" icon="plus" onClick={() => onSwitchMode('link')}>
            {t(NOTES_COPY.manageVaultsAddButton)}
          </Button>
        </>
      }
      aux={
        <ConfirmDialog
          open={pendingUnlink !== null}
          onOpenChange={(open) => {
            if (!open && !unlinkingBusy) setPendingUnlink(null)
          }}
          title={t(NOTES_COPY.vaultUnlinkConfirmTitle)}
          description={
            pendingUnlink !== null ? notesVaultUnlinkConfirmBody(pendingUnlink.label, pendingUnlink.path, locale) : ''
          }
          confirmText={t(NOTES_COPY.vaultUnlinkConfirmButton)}
          cancelText={t(NOTES_COPY.cancel)}
          danger
          pending={unlinkingBusy}
          inline={inline}
          onConfirm={() => void confirmUnlink()}
          onCancel={() => setPendingUnlink(null)}
        />
      }
    >
      <Stack gap="md">
        {manageError !== undefined ? (
          <Callout tone="err">
            <div className="break-word">{manageError}</div>
          </Callout>
        ) : null}

        <List>
          {vaults.map((vault) => {
            const displayLabel = vault.isDefault ? t(NOTES_COPY.defaultVaultLabel) : vault.label
            const isActive = vault.id === activeVaultId
            const isRenaming = renaming?.id === vault.id
            const metaPath = formatVaultMetaPath(vault)
            const showAutoCommitControl = !vault.isDefault && !isRenaming && onToggleAutoCommit !== undefined

            return (
              <ListRow
                key={vault.id}
                title={
                  isRenaming ? (
                    <div className="notes-vault-rename-row flex-row w-full min-w-0">
                      <Input
                        size="sm"
                        value={renaming.draft}
                        onChange={(event) =>
                          setRenaming((prev) => (prev !== null ? { ...prev, draft: event.target.value } : null))
                        }
                        placeholder={t(NOTES_COPY.vaultRenamePlaceholder)}
                        aria-label={t(NOTES_COPY.vaultRenamePlaceholder)}
                        disabled={renaming.busy}
                        maxLength={80}
                        onKeyDown={(event) => {
                          if (isImeComposingEvent(event)) return
                          if (event.key === 'Enter') {
                            event.preventDefault()
                            void submitRename(vault.id)
                          } else if (event.key === 'Escape') {
                            event.preventDefault()
                            setRenaming(null)
                          }
                        }}
                      />
                      <Button
                        variant="primary"
                        size="xs"
                        pending={renaming.busy}
                        disabled={renaming.busy || renaming.draft.trim() === ''}
                        onClick={() => void submitRename(vault.id)}
                      >
                        {t(NOTES_COPY.save)}
                      </Button>
                      <Button variant="ghost" size="xs" disabled={renaming.busy} onClick={() => setRenaming(null)}>
                        {t(NOTES_COPY.cancel)}
                      </Button>
                    </div>
                  ) : (
                    <span className="notes-vault-row-title flex-wrap">
                      <span>{displayLabel}</span>
                      {vault.isDefault ? <Badge tone="neutral">{t(NOTES_COPY.vaultBadgeDefault)}</Badge> : null}
                      {vault.online === false ? (
                        <Badge tone="warn">{t(NOTES_COPY.vaultBadgeOffline)}</Badge>
                      ) : !vault.exists ? (
                        <Badge tone="warn">{t(NOTES_COPY.vaultBadgeMissing)}</Badge>
                      ) : null}
                    </span>
                  )
                }
                meta={
                  metaPath !== undefined || showAutoCommitControl ? (
                    <div className="notes-vault-row-meta flex-col min-w-0">
                      {metaPath !== undefined ? <span className="mono break-word">{metaPath}</span> : null}
                      {showAutoCommitControl ? (
                        <div className="notes-vault-autocommit-row flex-row flex-wrap gap-2">
                          <Switch
                            checked={vault.autoCommit === true}
                            disabled={togglingIds.has(vault.id)}
                            onChange={(checked) => void handleToggleAutoCommit(vault.id, checked)}
                            label={t(NOTES_COPY.vaultAutoCommitLabel)}
                          />
                          <span className="notes-vault-autocommit-hint text-muted">
                            {t(NOTES_COPY.vaultAutoCommitHint)}
                          </span>
                        </div>
                      ) : null}
                    </div>
                  ) : undefined
                }
                trailing={
                  !isRenaming ? (
                    <div className="notes-vault-row-actions shrink-0">
                      {!isActive ? (
                        <Button
                          variant="secondary"
                          size="xs"
                          onClick={() => {
                            onSelectVault(vault.id)
                            onClose()
                          }}
                        >
                          {t(NOTES_COPY.vaultOpenAction)}
                        </Button>
                      ) : null}
                      {!vault.isDefault ? (
                        <>
                          <IconButton
                            variant="ghost"
                            size="xs"
                            icon="edit"
                            label={t(NOTES_COPY.vaultRenameAction)}
                            onClick={() => {
                              setRenaming({ id: vault.id, draft: vault.label, busy: false })
                              setManageError(undefined)
                            }}
                          />
                          <IconButton
                            variant="ghost"
                            size="xs"
                            icon="trash-2"
                            label={t(NOTES_COPY.vaultUnlinkAction)}
                            onClick={() => setPendingUnlink(vault)}
                          />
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
    </DetailDrawer>
  )
}
