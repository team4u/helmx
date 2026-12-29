import { useState } from 'react'
import type { DraftScope } from '@helmx/protocol/browser'
import { PluginQueryState, usePluginDocState, usePluginQuery } from '@helmx/plugin-client'
import { Button, ModalDialog } from '@helmx/ui'
import type { MessagePage } from '../message-contracts.ts'
import { useText } from './model.ts'
import { MessageHistory } from './history.tsx'
import type { Directory } from './topic-model.ts'

export function RecentResults({ scope, directoryDoc, route }: {
  scope: DraftScope; directoryDoc: string; route?: { item?: string; open: (item: string) => void; close: () => void }
}) {
  const t = useText()
  const [open, setOpen] = useState(false)
  const directory = usePluginDocState<Directory>(directoryDoc, scope.pluginId)
  const changes = usePluginDocState<{ revision: number }>('revision')
  const revision = `${directory.data?.revision}/${changes.data?.revision}`
  const ready = directory.status === 'ready' && changes.status === 'ready'
  const query = usePluginQuery<MessagePage>('messages', { scope, range: 'project', intent: 'result', limit: 0 }, { enabled: ready, revision })
  if (!ready || query.error) return <PluginQueryState query={directory.status !== 'ready' ? directory : changes.status !== 'ready' ? changes : query} />
  const visible = route ? !!route.item : open
  const close = route ? route.close : () => setOpen(false)
  const title = t('Recent results', '最近结果')
  return <>
    {!!query.data?.total && <Button variant="ghost" size="sm" onClick={() => route ? route.open('all') : setOpen(true)}>{title} {query.data.total}</Button>}
    {visible && <ModalDialog open allowFullscreen title={title} onClose={close}>
      <MessageHistory key={scope.id} results scope={scope} revision={revision} close={close} />
    </ModalDialog>}
  </>
}
