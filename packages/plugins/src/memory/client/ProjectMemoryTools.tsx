import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Button, Callout, DiffView, EmptyState, ErrorText, HelperText, List, ListRow, ModalDialog,
  SearchBox, Stack, buildTextDiffHunks, isImeComposingEvent,
} from '@helmx/ui'
import { usePluginAction, usePluginLocale, usePluginTranslator } from '@helmx/plugin-client'
import { MEMORY_COPY as C, formatDreamTime } from './copy.ts'
import { CORE_TARGET_VALUE, MAX_TOPICS_PER_PROFILE, readSearchHits, type DreamChange, type SearchHit } from './models.ts'

export function ProjectMemorySearch({ projectId, disabled, onSelect }: {
  projectId: string; disabled: boolean; onSelect: (target: string) => void
}): ReactNode {
  const t = usePluginTranslator()
  const input = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<SearchHit[] | null>()
  const search = usePluginAction()
  useEffect(() => { input.current?.focus({ preventScroll: true }) }, [])
  const submit = () => {
    if (!query.trim() || disabled || search.pending) return
    setHits(undefined)
    void search.run('search', { projectId, query: query.trim(), limit: MAX_TOPICS_PER_PROFILE + 1 }, {
      onSuccess: (page) => setHits(readSearchHits(page, projectId)),
    })
  }
  return (
    <Stack gap="xs">
      <Stack direction="horizontal" align="center" gap="xs">
        <SearchBox size="sm" className="flex-1 min-w-0" inputRef={input} value={query} ariaLabel={t(C.search)}
          disabled={search.pending} placeholder={t(C.searchSaved)} clearOnEscape
          onChange={(value) => { setQuery(value); setHits(undefined); search.clearError() }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !isImeComposingEvent(event)) { event.preventDefault(); event.stopPropagation(); submit() }
          }} />
        <Button size="sm" disabled={disabled || !query.trim()} pending={search.pending} onClick={submit}>{t(C.searchSubmit)}</Button>
      </Stack>
      {hits === null && <ErrorText live>{t(C.memoryMalformed)}</ErrorText>}
      {search.error && <ErrorText live>{search.error}</ErrorText>}
      {hits && (hits.length === 0 ? <EmptyState compact title={t(C.noMatches)} /> : (
        <List density="compact" label={t(C.search)} className="memory-search-results">
          {hits.map(({ target, matches }) => (
            <ListRow key={target} title={target === CORE_TARGET_VALUE ? t(C.targetCore) : `memory/${target}.md`}
              description={matches[0]?.preview} disabled={disabled} onSelect={() => onSelect(target)} />
          ))}
        </List>
      ))}
    </Stack>
  )
}

// Bound both long lines and the number of rows even when the viewer is fully expanded.
const excerpt = (text: string) => text.slice(0, 32_000).split('\n', 600).join('\n')

export function DreamChanges({ change }: { change: DreamChange }): ReactNode {
  const t = usePluginTranslator()
  const locale = usePluginLocale()
  const [open, setOpen] = useState(false)
  const title = t(C.dreamChanges)
  const time = formatDreamTime(change.at, locale)
  const diff = useMemo(() => {
    if (!open) return null
    const { before, after } = change
    if (before === after) return { changed: false, partial: change.truncated, hunks: [] }
    let left = excerpt(before)
    let right = excerpt(after)
    const partial = change.truncated || left !== before || right !== after
    // A long unchanged preamble should not consume the entire preview.
    if (partial && left === right) {
      let start = left.length
      while (start < before.length && before[start] === after[start]) start++
      start = Math.max(0, start - 120)
      left = excerpt(before.slice(start))
      right = excerpt(after.slice(start))
    }
    return { ...buildTextDiffHunks(left, right, { contextLines: 2 }), partial }
  }, [open, change])
  return (
    <Stack direction="horizontal" align="center" gap="sm" wrap>
      <Button size="sm" variant="inline" aria-haspopup="dialog" onClick={() => setOpen(true)}>{title}</Button>
      <HelperText className="tabular-nums">{time}</HelperText>
      {diff && (
        <ModalDialog open allowFullscreen mobilePreview size="lg" title={title} meta={time} onClose={() => setOpen(false)}>
          {diff.partial && <Callout tone="warn">{t(C.dreamPartial)}</Callout>}
          {diff.changed ? <DiffView hunks={diff.hunks} wrapLines showLineNumbers={!diff.partial} showHunkHeaders={!diff.partial} foldThresholdRows={80} ariaLabel={title} />
            : !diff.partial && <EmptyState compact title={t(C.dreamNoChanges)} />}
        </ModalDialog>
      )}
    </Stack>
  )
}
