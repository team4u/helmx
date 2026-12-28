import { captureMarkdownViewport, collectMarkdownBlocks, parseMarkdownViewport, restoreMarkdownViewport, type MarkdownViewport } from '@helmx/plugin-client'
import type * as React from 'react'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { formatSkillOrigin, type SkillFilePresentation, type SkillSummary } from '@helmx/protocol/browser'
import {
  Badge, Button, CopyButton, EmptyState, HelmxIcon, IconButton, LoadingState, PaneToolbar,
  Popover, PopoverContent, PopoverHeader, PopoverItem, PopoverTrigger,
  SearchBox, Select, Stack, useIsomorphicLayoutEffect, useListKeyboardNav, useReadingPosition, type BadgeTone,
} from '@helmx/ui'
import { CenterTabSwitch, StatusCallout } from '../centers/CenterPrimitives.js'
import { MarkdownNoticeContext } from '../conversation/markdown-notice-context.js'
import { CodeBlockView, MarkdownView } from '../conversation/MarkdownView.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useResourceRead } from '../ui/use-resource-read.js'
import type { HelmxStoreActions } from '../lib/helmx-store.js'
import type { ResolvedTarget } from '../lib/types.js'
import { getSkillSourceBadge, resolveSkillOwnerTarget, skillsApi } from './skill-center-model.js'
import {
  SKILL_MAIN_FILENAME, buildSkillFileGroups, buildSkillFileList, isSkillMarkdownFile,
  shouldUseGroupedSkillFilePicker, skillFileGroupItemMeta, skillFileIconName, skillFileLanguage, type SkillFileEntry,
} from './skill-reader-model.js'
import type { SkillScope } from './skill-scope-model.js'

export interface SkillSourceBadgeViewProps { skill: SkillSummary | null }
export function SkillSourceBadgeView({ skill }: SkillSourceBadgeViewProps): React.JSX.Element | null {
  const { t } = useWebLocale()
  if (!skill) return null
  const badge = getSkillSourceBadge(skill, t)
  const tone: BadgeTone = badge.variant === 'agents' || badge.variant === 'node' || badge.variant === 'core' ? 'accent' : 'neutral'
  return <Badge tone={tone} mono={badge.variant === 'plugin'} title={t('skills.card.sourceTitle', { label: badge.label })}>{badge.label}</Badge>
}

export interface SkillProvenanceProps {
  skill: SkillSummary | null; scope?: SkillScope; onOpenOwner?: (target: Extract<ResolvedTarget, { kind: 'plugins' }>) => void
  className?: string; lineClassName?: string
}
export function SkillProvenance({ skill, scope, onOpenOwner, className, lineClassName }: SkillProvenanceProps): React.JSX.Element | null {
  const { t } = useWebLocale()
  if (!skill) return null
  const ownerTarget = skill.source === 'agents' || skill.source === 'node' ? null : resolveSkillOwnerTarget(skill.managedByPlugin)
  const showShared = skill.origin === undefined && skill.source === 'agents'
  const showNode = skill.origin === undefined && skill.source === 'node' && scope !== undefined
  const nodeSource = skill.sourceRoot ?? scope?.cwd
  const showOwner = ownerTarget !== null && Boolean(skill.managedByPlugin)
  if (!skill.origin && !skill.shadowed?.length && !showShared && !showNode && !showOwner) return null
  const content = (
    <>
      {skill.origin && <div className={`${lineClassName ?? ''} break-word`}>{t('skills.drawer.resolvedSource', { source: formatSkillOrigin(skill.origin) })}</div>}
      {skill.shadowed?.map((origin, index) => <div key={index} className={`${lineClassName ?? ''} break-word`}>{t('skills.drawer.shadowedSource', { source: formatSkillOrigin(origin) })}</div>)}
      {showShared && <div className={lineClassName}>{t('skills.drawer.machineSharedRoot')}</div>}
      {showNode && scope && (
        <div className={lineClassName ? `${lineClassName} break-word` : 'break-word'} title={nodeSource ? `${scope.nodeId} ${nodeSource}` : scope.nodeId}>
          {nodeSource ? t('skills.drawer.nodeRootSource', { node: scope.nodeId, root: nodeSource }) : t('skills.drawer.nodeSource', { node: scope.nodeId })}
        </div>
      )}
      {showOwner && ownerTarget && skill.managedByPlugin && (
        <Stack direction="horizontal" gap="xs" align="center" wrap className={lineClassName}>
          <span>{t('skills.drawer.managedByOwner', { owner: skill.managedByPlugin })}</span>
          {onOpenOwner && <Button variant="ghost" size="xs" icon="arrow-up-right" onClick={() => onOpenOwner(ownerTarget)}>{t(ownerTarget.tab === 'core' ? 'skills.drawer.openCoreOwner' : 'skills.drawer.openPluginOwner')}</Button>}
        </Stack>
      )}
    </>
  )
  return className ? <div className={className}>{content}</div> : content
}

function SkillFilePicker({ skillId, files, activePath, activeFile, inline = false, onSelectPath }: {
  skillId: string; files: readonly SkillFileEntry[]; activePath: string; activeFile: SkillFileEntry | undefined
  inline?: boolean; onSelectPath: (path: string) => void
}): React.JSX.Element {
  const { t } = useWebLocale()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const listId = useId()
  useEffect(() => { setOpen(false); setQuery('') }, [skillId])

  const grouped = useMemo(() => buildSkillFileGroups(files, query), [files, query])
  const trimmedQuery = query.trim()
  const flatIndexByPath = new Map(grouped.flatItems.map((item, idx) => [item.path, idx] as const))
  const initialIndex = grouped.flatItems.length === 0 ? -1 : trimmedQuery !== '' ? 0 : (flatIndexByPath.get(activePath) ?? 0)
  const handleSelectEntry = (path: string) => { onSelectPath(path); setOpen(false); setQuery('') }
  const nav = useListKeyboardNav({
    count: grouped.flatItems.length, initialIndex, loop: true, enabled: open,
    onSelect: (idx) => { const picked = grouped.flatItems[idx]; if (picked) handleSelectEntry(picked.path) },
  })
  useEffect(() => { if (open) nav.setActiveIndex(initialIndex) }, [open, trimmedQuery, initialIndex, nav.setActiveIndex])

  return (
    <Popover open={open} onOpenChange={(next) => { setOpen(next); if (!next) setQuery('') }}>
      <PopoverTrigger asChild>
        <Button variant="secondary" size="sm" className="skill-file-picker-trigger w-full" aria-label={t('skills.drawer.chooseFile')} aria-haspopup="dialog" aria-expanded={open} title={activeFile?.displayPath ?? SKILL_MAIN_FILENAME}>
          <HelmxIcon name={activeFile?.presentation?.icon ?? skillFileIconName(activePath)} size={13} className="skill-file-picker-trigger-icon shrink-0" />
          <span className="skill-file-picker-trigger-label flex-1 truncate text-sm mono">{activeFile?.fileName ?? SKILL_MAIN_FILENAME}</span>
          <HelmxIcon name="chevron-down" size={13} className="skill-file-picker-trigger-chevron shrink-0" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        portalled={!inline} align="start" side="bottom" sideOffset={6} className="skill-file-picker-popover flex-col gap-1"
        onKeyDown={(e) => { if (!((e.key === 'Home' || e.key === 'End') && typeof document !== 'undefined' && document.activeElement === searchInputRef.current)) nav.onKeyDown(e) }}
        onOpenAutoFocus={(e) => { e.preventDefault(); searchInputRef.current?.focus({ preventScroll: true }) }}
        onEscapeKeyDown={(e) => e.stopPropagation()}
      >
        <div className="skill-file-picker-search shrink-0">
          <SearchBox size="sm" surface="subtle" clearOnEscape={false} inputRef={searchInputRef} value={query} onChange={setQuery} onCleared={() => searchInputRef.current?.focus({ preventScroll: true })} placeholder={t('skills.reader.searchFilesPlaceholder')} ariaLabel={t('skills.reader.searchFilesLabel')} clearLabel={t('common.clearSearch')} inputRole="combobox" ariaAutocomplete="list" ariaControls={listId} ariaExpanded={open} ariaActiveDescendant={nav.activeIndex >= 0 ? `${listId}-opt-${nav.activeIndex}` : undefined} />
        </div>
        <PopoverHeader divider title={t('skills.reader.filesHeader')} trailing={<span className="skill-file-picker-count text-xs tabular-nums">{trimmedQuery !== '' ? `${grouped.flatItems.length}/${files.length}` : String(files.length)}</span>} />
        <div id={listId} role="listbox" aria-label={t('skills.drawer.chooseFile')} className="skill-file-picker-list flex-col gap-1">
          {grouped.groups.length === 0 ? <EmptyState compact icon="search" title={t('skills.reader.noMatchingFiles')} /> : grouped.groups.map((group) => (
            <div key={group.key} role="group" aria-label={group.label} className="skill-file-picker-group flex-col" data-group-key={group.key}>
              <div className="skill-file-picker-group-header flex-row text-xs font-medium">
                <HelmxIcon name={group.icon} size={12} className="skill-file-picker-group-icon shrink-0" />
                <span className="skill-file-picker-group-label flex-1 truncate mono" title={group.label}>{group.label}</span>
                <span className="skill-file-picker-group-count shrink-0 tabular-nums">{group.items.length}</span>
              </div>
              {group.items.map((item) => {
                const flatIndex = flatIndexByPath.get(item.path) ?? -1
                const selected = item.path === activePath
                return (
                  <PopoverItem key={item.path || '__main__'} id={flatIndex >= 0 ? `${listId}-opt-${flatIndex}` : undefined} ref={flatIndex >= 0 ? nav.getItemRef(flatIndex) : undefined}
                    role="option" aria-selected={selected} active={flatIndex === nav.activeIndex} selected={selected} data-file-path={item.path}
                    className="skill-file-picker-item" icon={item.presentation?.icon ?? skillFileIconName(item.path)} meta={skillFileGroupItemMeta(item, group.key) || undefined}
                    trailing={selected ? <HelmxIcon name="check" size={13} className="skill-file-picker-check" /> : undefined}
                    title={item.displayPath} onMouseEnter={(e) => { if (flatIndex >= 0) nav.hoverIndex(flatIndex, e) }} onClick={() => handleSelectEntry(item.path)}>
                    <span className="skill-file-picker-item-name truncate text-sm mono">{item.fileName}</span>
                  </PopoverItem>
                )
              })}
            </div>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  )
}

export interface SkillReaderViewProps {
  filePresentation?: ReadonlyMap<string, SkillFilePresentation>
  skill: SkillSummary | null; open: boolean; inline?: boolean; initialContent?: string; nodeScope?: SkillScope
  readSkill?: (id: string, path?: string) => Promise<{ text: string }>; catalogLoading?: boolean; catalogError?: string | null
}

export function SkillReaderView({ skill, filePresentation, open, inline = false, initialContent, nodeScope, readSkill, catalogLoading = false, catalogError = null }: SkillReaderViewProps): React.JSX.Element {
  const { t } = useWebLocale()
  const scrollRef = useRef<HTMLDivElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const skillKey = JSON.stringify([skill?.id, nodeScope?.nodeId, nodeScope?.cwd, nodeScope?.conversationId, skill?.origin ?? skill?.sourceRoot])
  const [selected, setSelected] = useState({ skillKey, path: '' })
  const activePath = selected.skillKey === skillKey ? selected.path : ''
  const setActivePath = (path: string) => setSelected({ skillKey, path })
  const [linkNotice, setLinkNotice] = useState<Parameters<HelmxStoreActions['pushNotice']>[0] | null>(null)
  useEffect(() => { setLinkNotice(null) }, [open, skillKey, activePath])

  const files = useMemo(() => buildSkillFileList(skill?.references, t, filePresentation), [skill?.references, t, filePresentation])
  const activeIndex = Math.max(0, files.findIndex((f) => f.path === activePath))
  const activeFile = files[activeIndex]
  const activeDisplayPath = activeFile?.displayPath ?? SKILL_MAIN_FILENAME
  const isMarkdown = isSkillMarkdownFile(activePath)
  const fileKey = `${skillKey}/${activePath}`
  const [display, setDisplay] = useState({ key: fileKey, source: !isMarkdown, wrapped: false })
  if (display.key !== fileKey) setDisplay({ key: fileKey, source: !isMarkdown, wrapped: false })
  const { source, wrapped: codeWrapped } = display
  const richText = isMarkdown && !source
  const load = useCallback(async () => {
    const result = await (readSkill ?? skillsApi.read)(skill!.id, activePath || undefined)
    return result.text ?? ''
  }, [skill?.id, activePath, readSkill])
  const { data, loading, error } = useResourceRead(open && skill ? fileKey : null, load, { keepOnError: true, initialLoading: false })
  const content = data ?? (activePath === '' ? initialContent ?? '' : '')
  const ready = open && data !== null && !loading && !error

  useIsomorphicLayoutEffect(() => { if (scrollRef.current) scrollRef.current.scrollTop = 0 }, [fileKey])
  const getBlocks = () => collectMarkdownBlocks(bodyRef.current, { source: !richText, revision: content })
  const capture = (el: HTMLElement) => ({ ...captureMarkdownViewport(el, getBlocks()), source, wrapped: codeWrapped })
  const reading = useReadingPosition<MarkdownViewport & { source: boolean; wrapped: boolean; matchSourceLine?: boolean }>({
    scopeKey: `skill:${fileKey}`, scroller: scrollRef, active: open && !catalogLoading && !catalogError, ready,
    maintain: { content: bodyRef, revision: content },
    parse(raw) {
      const viewport = parseMarkdownViewport(raw)
      if (!viewport) return
      const value = raw as { source?: unknown; wrapped?: unknown }
      if (typeof value.source === 'boolean' && typeof value.wrapped === 'boolean') return { ...viewport, source: value.source, wrapped: value.wrapped }
    },
    capture: (el) => el.scrollTop <= 4 && source === !isMarkdown && !codeWrapped ? null : capture(el),
    restore: (el, snapshot, reason) => {
      if (reason === 'open' && (snapshot.source !== source || snapshot.wrapped !== codeWrapped)) {
        setDisplay({ key: fileKey, source: snapshot.source, wrapped: snapshot.wrapped })
        return false
      }
      restoreMarkdownViewport(el, getBlocks(), snapshot, 0, { sourceLine: snapshot.matchSourceLine, preserveEnd: reason === 'layout' })
    },
  })
  const changeDisplay = (source: boolean, wrapped: boolean) => {
    const el = scrollRef.current
    if (el && ready) reading.restoreTo({ ...capture(el), source, wrapped, matchSourceLine: true }, true)
    setDisplay({ key: fileKey, source, wrapped })
  }

  if (catalogLoading) return <LoadingState className="skill-reader-placeholder" iconSize={13} label={t('skills.drawer.readingContent')} />
  if (catalogError) return <StatusCallout tone="err">{catalogError}</StatusCallout>
  if (!skill) return <EmptyState compact title={t('skills.drawer.noSkillSelected')} />

  const lineCount = content === '' ? 0 : content.split('\n').length
  const showCodeWrapToggle = !richText && !error && content !== ''
  const wrapToggleLabel = codeWrapped ? t('conv.codeblock.disableWrap') : t('conv.codeblock.enableWrap')
  const fileControl = files.length > 1
    ? (shouldUseGroupedSkillFilePicker(files)
      ? <SkillFilePicker skillId={skill.id} files={files} activePath={activePath} activeFile={activeFile} inline={inline} onSelectPath={setActivePath} />
      : <Select className="skill-file-select w-full" size="sm" inline={inline} value={activePath} options={files.map((f) => ({ value: f.path, label: f.fileName, meta: f.meta }))} onChange={(ev) => setActivePath(ev.target.value)} aria-label={t('skills.drawer.chooseFile')} prefixIcon="file-text" />)
    : <span className="skill-reader-file-label mono" title={activeDisplayPath}><HelmxIcon name={isMarkdown ? 'file-text' : 'file-code'} size={13} /><span>{activeDisplayPath}</span></span>

  return (
    <div className="skill-reader flex-1 flex-col gap-2">
      <PaneToolbar
        border="all" className="skill-reader-toolbar" aria-label={t('skills.drawer.toolbarLabel')}
        start={<div className="skill-reader-file flex-1 flex-row">{fileControl}</div>}
        meta={
          <>
            {loading && <LoadingState className="skill-reader-loading" label={t('common.loading')} />}
            <Badge tone="neutral" className="tabular-nums skill-reader-index" title={t('skills.drawer.fileIndexTitle', { index: activeIndex + 1, total: files.length })}>{`${activeIndex + 1}/${files.length}`}</Badge>
            <span className="skill-reader-lines text-xs tabular-nums" title={t('skills.drawer.linesTitle', { file: activeDisplayPath })}>{lineCount > 0 ? t('common.linesCount', { count: lineCount }) : '--'}</span>
          </>
        }
        actions={
          <>
            {isMarkdown && (
              <CenterTabSwitch className="skill-reader-mode" iconSize={12} ariaLabel={t('skills.drawer.readingMode')} value={richText ? 'rich' : 'source'} onChange={(next) => changeDisplay(next === 'source', codeWrapped)}
                items={[{ value: 'rich', icon: 'eye', label: t('common.richText'), title: t('skills.drawer.richTitle') }, { value: 'source', icon: 'code', label: t('common.sourceCode'), title: t('skills.drawer.sourceTitle') }]} />
            )}
            {showCodeWrapToggle && (
              <IconButton
                variant="ghost"
                size="sm"
                icon="wrap-text"
                className="skill-reader-wrap-toggle"
                aria-pressed={codeWrapped}
                label={wrapToggleLabel}
                title={wrapToggleLabel}
                onClick={() => changeDisplay(source, !codeWrapped)}
              />
            )}
            <CopyButton text={content} label={t('common.copy')} responsiveLabel className="btn btn-ghost btn-sm skill-reader-copy" />
          </>
        }
      />
      {linkNotice && <StatusCallout tone="err" breakWord>{linkNotice.title}{linkNotice.body ? ` ${linkNotice.body}` : ''}</StatusCallout>}
      <div ref={scrollRef} className="skill-reader-scroll flex-1 flex-col gap-2" data-activity-scroll="manual" tabIndex={0} role="region" aria-label={activeDisplayPath}>
        <div ref={bodyRef} className="skill-reader-body flex-col" data-mode={richText ? 'rich' : 'source'}>
          {error ? <StatusCallout tone="err">{t('skills.drawer.readFailed', { error })}</StatusCallout>
            : loading && content === '' ? <LoadingState className="skill-reader-placeholder" iconSize={13} label={t('skills.drawer.readingContent')} />
            : content === '' ? <EmptyState compact icon="file-text" className="skill-reader-placeholder" title={t('skills.drawer.fileEmpty')} />
            : richText ? <div className="skill-reader-doc selectable"><MarkdownNoticeContext.Provider value={setLinkNotice}><MarkdownView text={content} sourcePositions frontmatterTitle={t('skills.reader.metadataHeading')} frontmatterVariant="elevated" /></MarkdownNoticeContext.Provider></div>
            : <div className="skill-reader-code flex-col"><CodeBlockView code={content} showLineNumbers language={skillFileLanguage(activePath)} hideHeader wrap={codeWrapped} /></div>}
        </div>
      </div>
    </div>
  )
}
