import { useState, type ReactNode } from 'react'
import { Button, Callout, EmptyState, List, ListRow, LoadingState, ScreenSection, Stack, StatusLight, formatTime } from '@helmx/ui'
import { usePluginContext, usePluginTranslator } from '@helmx/plugin-client'
import { TRIGGERS_COPY as C } from './copy.ts'
import type { TriggerDetailSelection } from './models.ts'
import { parseTriggerWorkflowRuns, useWorkflowQuery, useWorkflowRunsSignal, WORKFLOW_RUN_PAGE_SIZE, WORKFLOW_STATUS_COPY, workflowRunTarget } from './workflow-data.ts'

export function TriggerWorkflowRuns({ source }: { source: TriggerDetailSelection }): ReactNode {
  const ctx = usePluginContext()
  const t = usePluginTranslator()
  const signal = useWorkflowRunsSignal()
  const [page, setPage] = useState(0)
  const offset = page * WORKFLOW_RUN_PAGE_SIZE
  const query = useWorkflowQuery('runs', {
    triggerKind: source.kind, triggerId: source.id, limit: WORKFLOW_RUN_PAGE_SIZE, offset,
  }, signal?.rev, parseTriggerWorkflowRuns)
  const { data } = query
  const open = (id: string) => ctx.openScreen(workflowRunTarget(id))

  return (
    <ScreenSection title={data ? `${t(C.runsSection)} (${data.total})` : t(C.runsSection)}>
      {query.error ? (
        <Callout tone="err">
          <span role="alert">{query.error}</span>
          <Button size="xs" variant="inline" onClick={query.retry}>{t(C.retry)}</Button>
        </Callout>
      ) : !data ? <LoadingState label={t(C.runsLoading)} /> : (
        <>
          {data.runs.length === 0 ? <EmptyState compact title={t(C.runsEmpty)} /> : (
            <List density="compact" label={t(C.runsSection)}>
              {data.runs.map((run) => {
                const blocked = run.status === 'running' && signal?.activityItems?.some(item => item.id === run.id && item.statusTone === 'blocked')
                const status = t(blocked ? C.statusBlocked : WORKFLOW_STATUS_COPY[run.status])
                return (
                  <ListRow key={run.id} data-workflow-run-id={run.id}
                    tone={run.status === 'failed' ? 'danger' : blocked ? 'warn' : 'default'}
                    title={run.name} aria-label={`${t(C.openWorkflowRun)} ${run.id}`}
                    meta={<><span className="tabular-nums">{formatTime(run.createdAt) || '—'}</span><span>{status}</span></>}
                    description={run.error ? <span className="tg-row-err truncate" title={run.error}>{run.error}</span> : undefined}
                    status={<StatusLight status={blocked ? 'blocked' : run.status} label={status} />}
                    onSelect={() => open(run.id)} />
                )
              })}
            </List>
          )}
          {(page > 0 || data.hasMore) && (
            <Stack direction="horizontal" gap="sm" wrap>
              <Button size="sm" disabled={page === 0} onClick={() => setPage(page - 1)}>{t(C.previousPage)}</Button>
              <Button size="sm" disabled={!data.hasMore} onClick={() => setPage(page + 1)}>{t(C.nextPage)}</Button>
            </Stack>
          )}
        </>
      )}
    </ScreenSection>
  )
}
