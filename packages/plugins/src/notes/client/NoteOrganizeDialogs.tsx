/**
 * Compact `<ModalDialog size="sm">` and `<ConfirmDialog danger>` organization dialogs
 * for `builtin:notes`. Fast Refresh compliant: exports only React components and TS types.
 */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import {
  Button, Callout, Checkbox, ConfirmDialog, EditorActions, Field, HelmxIcon, Input, ModalDialog, SearchBox, Stack,
  isImeComposingEvent, resolveLocalizedText, useIsomorphicLayoutEffect,
} from '@helmx/ui'
import type { HelmxLocale, LocalizedText } from '@helmx/protocol/browser'
import { NOTES_COPY, NOTES_EDITOR_COPY, TITLE_ERR_COPY, notesActionFailed, notesConfirmDeleteFolderBody, notesFolderKeptAfterMoveFailed } from './copy.ts'
import {
  getParentFolder, isAlreadyExistsError, normalizeFolderParam, validateClientFolderPath,
  type ClientFolderValidationError, type CreateFolderResult,
} from './models.ts'
import { validateClientNoteTitle } from './note-title.ts'

export type FolderDialogMode =
  | { kind: 'create'; parentFolder: string }
  | { kind: 'rename'; folderPath: string }

interface OrganizeDialogProps {
  locale: HelmxLocale
  inline?: boolean
  onClose: () => void
}

export interface FolderNameDialogProps extends OrganizeDialogProps {
  mode: FolderDialogMode
  onCreateFolder: (folderPath: string) => Promise<unknown>
  onRenameFolder: (oldPath: string, newPath: string) => Promise<unknown>
}

export interface RenameNoteDialogProps extends OrganizeDialogProps {
  target: { path: string; title: string }
  onRenameNote: (path: string, title: string) => Promise<unknown>
}

export interface MoveNoteDialogProps extends OrganizeDialogProps {
  target: { path: string; title: string }
  folders: readonly string[]
  onCreateFolder: (folderPath: string) => Promise<CreateFolderResult>
  onMoveNote: (path: string, destFolder: string) => Promise<unknown>
  onDetachedFailure?: (message: string, createdFolder?: string) => void
}

export interface PendingDeleteFolder {
  path: string
  noteCount: number
  otherFileCount: number
}

export interface DeleteFolderDialogProps extends OrganizeDialogProps {
  target: PendingDeleteFolder | null
  pending: boolean
  onConfirm: (path: string, options: { recursive: boolean; deleteOrphanAssets: boolean }) => void
}

const FOLDER_ERR_COPY: Record<ClientFolderValidationError, (typeof NOTES_COPY)[keyof typeof NOTES_COPY]> = {
  empty: NOTES_COPY.folderNamePlaceholder,
  illegal_chars: NOTES_COPY.folderIllegalCharsError,
  reserved_dot: NOTES_COPY.folderReservedDotError,
  reserved_name: NOTES_COPY.folderReservedNameError,
  too_long: NOTES_COPY.folderTooLongError,
}

function useOrganizeForm({ locale, inline, onClose }: OrganizeDialogProps, dirty: boolean, saveLabel: LocalizedText, save: (() => Promise<void>) | null) {
  const t = (entry: LocalizedText) => resolveLocalizedText(entry, locale)
  const [discard, setDiscard] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const inFlight = useRef(false)
  const canSubmit = dirty && !!save && !discard && !submitting
  const requestClose = () => {
    if (inFlight.current) return
    if (dirty) setDiscard(true)
    else onClose()
  }
  const submit = async () => {
    if (!canSubmit || inFlight.current) return
    inFlight.current = true
    setSubmitting(true)
    try { await save() } finally {
      inFlight.current = false
      setSubmitting(false)
    }
  }
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Enter' || event.ctrlKey || event.metaKey || isImeComposingEvent(event)) return
    event.preventDefault()
    void submit()
  }
  return {
    submitting, onKeyDown,
    modalProps: {
      inline, dirty, closeDisabled: submitting, onClose: requestClose, onSubmit: submit,
      footer: <EditorActions onCancel={requestClose} cancelLabel={t(NOTES_COPY.cancel)} onSave={submit}
        saveLabel={t(saveLabel)} saveDisabled={!canSubmit} saving={submitting} />,
    },
    discardDialog: <ConfirmDialog open={discard} onOpenChange={setDiscard} inline={inline} danger
      title={t(NOTES_COPY.discardChangesTitle)} confirmText={t(NOTES_COPY.discardChangesConfirm)}
      cancelText={t(NOTES_COPY.keepEditing)} onConfirm={onClose} />,
  }
}

export function FolderNameDialog(props: FolderNameDialogProps): ReactNode {
  const { mode } = props
  const key = mode.kind === 'create' ? `create:${mode.parentFolder}` : `rename:${mode.folderPath}`
  return <NameDialog key={key} {...props} />
}

export function RenameNoteDialog(props: RenameNoteDialogProps): ReactNode {
  return <NameDialog key={props.target.path} {...props} />
}

function NameDialog(props: FolderNameDialogProps | RenameNoteDialogProps) {
  const { locale, onClose } = props
  const t = (entry: LocalizedText) => resolveLocalizedText(entry, locale)
  const note = 'target' in props
  const mode = note ? undefined : props.mode
  const creating = mode?.kind === 'create'
  const prefix = creating && mode.parentFolder ? `${mode.parentFolder}/` : undefined
  const initial = note ? props.target.title : mode?.kind === 'rename' ? mode.folderPath : ''
  const [draft, setDraft] = useState(initial)
  const [error, setError] = useState<string>()
  const normalize = (value: string) => note ? value.replace(/[\r\n]+/g, ' ').trim() : normalizeFolderParam(value)
  const value = normalize(draft)
  const dirty = value !== normalize(initial)
  const save = async () => {
    setError(undefined)
    try {
      if (note) {
        const validation = validateClientNoteTitle(value)
        if (validation) return setError(t(TITLE_ERR_COPY[validation]))
        await props.onRenameNote(props.target.path, value)
      } else {
        const path = prefix ? prefix + value : value
        const validation = validateClientFolderPath(path)
        if (validation) return setError(t(FOLDER_ERR_COPY[validation]))
        if (mode?.kind === 'rename') {
          if (path.startsWith(`${mode.folderPath}/`)) return setError(t(NOTES_COPY.folderDescendantCycleError))
          await props.onRenameFolder(mode.folderPath, path)
        } else await props.onCreateFolder(path)
      }
      onClose()
    } catch (err) {
      const duplicate = note ? NOTES_EDITOR_COPY.titleAlreadyExistsError : NOTES_COPY.folderAlreadyExistsError
      setError(isAlreadyExistsError(err) ? t(duplicate) : notesActionFailed(err, locale))
    }
  }
  const form = useOrganizeForm(props, dirty, creating ? NOTES_COPY.create : NOTES_COPY.save, value ? save : null)
  const label = note ? NOTES_EDITOR_COPY.titleLabel : prefix ? NOTES_COPY.folderNameLabel : NOTES_COPY.folderPathLabel
  const placeholder = note ? NOTES_EDITOR_COPY.titlePlaceholder : prefix ? NOTES_COPY.folderNamePlaceholder : NOTES_COPY.folderPathPlaceholder
  return (
    <ModalDialog open size="sm" initialFocus="first-field" {...form.modalProps}
      title={t(note ? NOTES_COPY.renameNoteTitle : creating ? NOTES_COPY.createFolderTitle : NOTES_COPY.renameFolderTitle)}
      description={note ? props.target.path : undefined}
    >
      <Field label={t(label)} error={error && <span role="alert">{error}</span>} required>
        <Input
          size="md" mono={!note} prefix={prefix} value={draft} disabled={form.submitting} placeholder={t(placeholder)}
          onFocus={note && !dirty ? event => event.currentTarget.select() : undefined} onKeyDown={form.onKeyDown}
          onChange={(ev) => { setDraft(ev.target.value); setError(undefined) }}
        />
      </Field>
      {form.discardDialog}
    </ModalDialog>
  )
}

export function MoveNoteDialog(props: MoveNoteDialogProps): ReactNode {
  const { target, folders, locale, onClose, onCreateFolder, onMoveNote, onDetachedFailure } = props
  const currentFolder = getParentFolder(target.path)
  const [search, setSearch] = useState('')
  const [selectedFolder, setSelectedFolder] = useState(currentFolder)
  const [creatingFolder, setCreatingFolder] = useState(false)
  const [newFolderDraft, setNewFolderDraft] = useState('')
  const [keptFolders, setKeptFolders] = useState<string[]>([])
  const [error, setError] = useState<string>()
  const attached = useRef(false)
  useIsomorphicLayoutEffect(() => {
    attached.current = true
    return () => { attached.current = false }
  }, [])

  const t = (entry: LocalizedText) => resolveLocalizedText(entry, locale)
  const sortedFolders = useMemo(() => [...new Set([...folders, ...keptFolders].filter((f) => f !== ''))].sort((a, b) => a.localeCompare(b)), [folders, keptFolders])
  const normalizedQuery = search.trim().toLowerCase()
  const filteredFolders = useMemo(
    () => (normalizedQuery === '' ? sortedFolders : sortedFolders.filter((f) => f.toLowerCase().includes(normalizedQuery))),
    [sortedFolders, normalizedQuery],
  )
  const showRootOption = normalizedQuery === '' || t(NOTES_COPY.vaultRootFolder).toLowerCase().includes(normalizedQuery)

  const destination = creatingFolder ? normalizeFolderParam(newFolderDraft) : selectedFolder
  const dirty = destination !== currentFolder && (!creatingFolder || destination !== '')
  const move = async () => {
    let destFolder = destination
    if (creatingFolder) {
      const validation = validateClientFolderPath(destFolder)
      if (validation !== null) return setError(t(FOLDER_ERR_COPY[validation]))
    }
    setError(undefined)
    let createdFolder: string | undefined
    try {
      if (creatingFolder && !sortedFolders.includes(destFolder)) {
        try {
          const result = await onCreateFolder(destFolder)
          createdFolder = result?.path || destFolder
          destFolder = createdFolder
        } catch (err) { if (!isAlreadyExistsError(err)) throw err }
      }
      await onMoveNote(target.path, destFolder)
      onClose()
    } catch (err) {
      const message = isAlreadyExistsError(err)
        ? resolveLocalizedText(NOTES_EDITOR_COPY.titleAlreadyExistsError, locale)
        : notesActionFailed(err, locale)
      if (!attached.current) {
        onDetachedFailure?.(message, createdFolder)
        return
      }
      if (createdFolder !== undefined) {
        const folder = createdFolder
        setKeptFolders((current) => [...current, folder])
        setSelectedFolder(folder)
        setCreatingFolder(false)
      }
      setError(message)
    }
  }
  const form = useOrganizeForm(props, dirty, NOTES_COPY.move, move)

  const renderFolderOption = (folderPath: string, label: string, mono: boolean): ReactNode => {
    const isSelected = !creatingFolder && selectedFolder === folderPath
    return (
      <button
        key={folderPath || '__root__'} type="button" role="option" aria-selected={isSelected} disabled={form.submitting}
        className={`notes-move-folder-option flex-row min-w-0${isSelected ? ' is-selected' : ''}`}
        onClick={() => { setCreatingFolder(false); setSelectedFolder(folderPath); setError(undefined) }}
      >
        <HelmxIcon name="folder" size={13} />
        <span className={`flex-1 truncate${mono ? ' mono' : ''}`}>{label}</span>
        {currentFolder === folderPath ? <span className="notes-move-current-tag text-muted">{t(NOTES_COPY.currentFolderBadge)}</span> : null}
      </button>
    )
  }

  return (
    <ModalDialog open size="sm" initialFocus="first-field" {...form.modalProps}
      title={t(NOTES_COPY.moveNoteTitle)} description={target.title}
    >
      <Stack gap="sm">
        {keptFolders.map((folder) => (
          <Callout key={folder} tone="warn"><span role="status">{notesFolderKeptAfterMoveFailed(folder, locale)}</span></Callout>
        ))}
        <SearchBox
          surface="subtle" size="sm" value={search} onChange={setSearch} disabled={form.submitting}
          placeholder={t(NOTES_COPY.searchFoldersPlaceholder)} ariaLabel={t(NOTES_COPY.searchFoldersPlaceholder)}
        />
        <div className="notes-move-folder-list flex-col" role="listbox" aria-label={t(NOTES_COPY.folderPathLabel)}>
          {showRootOption ? renderFolderOption('', t(NOTES_COPY.vaultRootFolder), false) : null}
          {filteredFolders.map((folderPath) => renderFolderOption(folderPath, folderPath, true))}
          {!showRootOption && filteredFolders.length === 0 ? (
            <div className="notes-move-folder-empty text-muted">{t(NOTES_COPY.noMatchingFolders)}</div>
          ) : null}
        </div>
        {creatingFolder ? (
          <Field label={t(NOTES_COPY.newFolder)} error={error && <span role="alert">{error}</span>} required>
            <Input
              size="sm" mono value={newFolderDraft} disabled={form.submitting} placeholder={t(NOTES_COPY.folderPathPlaceholder)}
              onChange={(ev) => { setNewFolderDraft(ev.target.value); setError(undefined) }} onKeyDown={form.onKeyDown}
            />
          </Field>
        ) : (
          <>
            <Button
              variant="inline" size="sm" icon="plus" disabled={form.submitting}
              onClick={() => { setCreatingFolder(true); setNewFolderDraft(search.trim()); setError(undefined) }}
            >
              {t(NOTES_COPY.newFolder)}
            </Button>
            {error !== undefined ? <div className="notes-move-error text-err" role="alert">{error}</div> : null}
          </>
        )}
      </Stack>
      {form.discardDialog}
    </ModalDialog>
  )
}

export function DeleteFolderDialog({
  target, locale, inline, pending, onClose, onConfirm,
}: DeleteFolderDialogProps): ReactNode {
  const [deleteOrphanAssets, setDeleteOrphanAssets] = useState(true)
  useEffect(() => { if (target !== null) setDeleteOrphanAssets(target.noteCount > 0) }, [target])
  const t = (entry: (typeof NOTES_COPY)[keyof typeof NOTES_COPY]): string => resolveLocalizedText(entry, locale)

  return (
    <ConfirmDialog
      open={target !== null}
      onOpenChange={(open) => { if (!open && !pending) onClose() }}
      title={t(NOTES_COPY.confirmDeleteFolderTitle)}
      description={target !== null ? notesConfirmDeleteFolderBody(target.path, target.noteCount, target.otherFileCount, locale) : ''}
      confirmText={t(NOTES_COPY.delete)} cancelText={t(NOTES_COPY.cancel)} danger pending={pending} inline={inline}
      onConfirm={() => {
        if (target !== null) onConfirm(target.path, { recursive: true, deleteOrphanAssets: target.noteCount > 0 && deleteOrphanAssets })
      }}
      onCancel={onClose}
    >
      {target !== null && target.noteCount > 0 ? (
        <div className="notes-delete-assets-box flex-col gap-2">
          <Checkbox
            checked={deleteOrphanAssets} onChange={setDeleteOrphanAssets} disabled={pending}
            label={t(NOTES_COPY.deleteFolderOrphanAssetsLabel)}
          />
        </div>
      ) : null}
    </ConfirmDialog>
  )
}
