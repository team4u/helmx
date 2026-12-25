import { useMemo, useState, type ReactNode } from 'react'
import { CodeBlockView } from '@helmx/plugin-client'
import { inspectProgram } from '../../program.js'
import { CardShell } from '../card-shell.tsx'
import { pickPinnableParams, type CardParams, type PinnedCardEntry } from './pinned-model.ts'
import { ParamsEditorDialog } from './ParamsEditorDialog.tsx'
import '../styles.css'

export function PinnedCardDetail({ entry, onBack, onSaveParams }: {
  entry: PinnedCardEntry
  onBack: () => void
  onSaveParams: (params: CardParams) => boolean
}): ReactNode {
  const [revision, setRevision] = useState(0)
  const [editing, setEditing] = useState<CardParams>()
  const { ok, bindKeys, title } = useMemo(() => inspectProgram(entry.code), [entry.code])
  const initialState = useMemo(() => pickPinnableParams(entry.params, bindKeys), [entry.params, bindKeys])
  const save = (params: CardParams): boolean => {
    if (!onSaveParams(params)) return false
    // Reinitialize the runtime only, keeping the fullscreen window and shell in place.
    setRevision((prev) => prev + 1)
    return true
  }
  return (
    <div className="openui-detail" data-entry-id={entry.id}>
      <CodeBlockView.Boundary language="ui" code={entry.code} conversationId={entry.conversationId}>
        <CardShell cardId={entry.id} title={entry.title} valid={ok} bindKeys={bindKeys}
          code={entry.code} conversationId={entry.conversationId} embedded
          workbench={{ customTitle: entry.title === title ? undefined : entry.title, revision, initialState, onBack, onEditParams: setEditing }} />
      </CodeBlockView.Boundary>
      {editing && <ParamsEditorDialog initialParams={editing} onClose={() => setEditing(undefined)} onSave={save} />}
    </div>
  )
}
