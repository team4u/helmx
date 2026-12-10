/**
 * Shared skill file reader view (toolbar + scrollable Markdown/code content).
 *
 * Consumed by both `SkillDetailDrawer` and `SkillPreviewModal`.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import type * as React from 'react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { resolveLocalizedText, type SkillSummary } from '@helmx/protocol/browser'
import {
  Badge,
  Button,
  Callout,
  copyToClipboard,
  EmptyState,
  HelmxIcon,
  LoadingState,
  SegmentedControl,
  Select,
  type SelectOption,
} from '@helmx/ui'
import { extractMarkdownFrontmatter } from '../conversation/markdown-frontmatter-model.js'
import { MarkdownFrontmatterCard } from '../conversation/MarkdownFrontmatterCard.js'
import { CodeBlockView, MarkdownView } from '../conversation/MarkdownView.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { skillsApi } from './skill-center-model.js'
import {
  buildSkillFileList,
  isSkillMarkdownFile,
  shouldUseGroupedSkillFilePicker,
  skillFileLanguage,
} from './skill-reader-model.js'
import { SkillFilePicker } from './SkillFilePicker.js'

/** Reading mode for Markdown files: rich rendering or monospace source. */
type SkillViewMode = 'rich' | 'source'

export interface SkillReaderViewProps {
  skill: SkillSummary | null
  open: boolean
  inline?: boolean
  initialContent?: string
  readSkill?: (id: string, path?: string) => Promise<{ text: string }>
  catalogLoading?: boolean
  catalogError?: string | null
}

export function SkillReaderView({
  skill,
  open,
  inline = false,
  initialContent,
  readSkill,
  catalogLoading = false,
  catalogError = null,
}: SkillReaderViewProps): React.JSX.Element {
  const { locale, t } = useWebLocale()
  const [loading, setLoading] = useState(false)
  const [content, setContent] = useState<string>(() => initialContent ?? '')
  const [error, setError] = useState<string | null>(null)
  const [activePath, setActivePath] = useState<string>('')
  const [viewMode, setViewMode] = useState<SkillViewMode>('rich')
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'failed'>('idle')
  const loadGenerationRef = useRef(0)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
    }
  }, [])

  const handleCopyContent = async (): Promise<void> => {
    const ok = await copyToClipboard(content)
    if (!mountedRef.current) return
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
    setCopyStatus(ok ? 'copied' : 'failed')
    copyTimerRef.current = setTimeout(() => {
      if (mountedRef.current) setCopyStatus('idle')
    }, ok ? 1500 : 2000)
  }

  const copyButtonLabel =
    copyStatus === 'copied'
      ? t('skills.card.copied')
      : copyStatus === 'failed'
        ? resolveLocalizedText({ en: 'Copy failed', 'zh-CN': '复制失败' }, locale)
        : t('skills.drawer.copy')

  const files = useMemo(() => buildSkillFileList(skill?.references, t), [skill?.references, t])
  const activeIndex = Math.max(
    0,
    files.findIndex((f) => f.path === activePath),
  )
  const activeFile = files[activeIndex]
  const activeDisplayPath = activeFile?.displayPath ?? 'SKILL.md'
  const isMarkdown = isSkillMarkdownFile(activePath)
  const richText = isMarkdown && viewMode === 'rich'

  // Switching skills resets to the root SKILL.md and rich-text mode
  useEffect(() => {
    setActivePath('')
    setViewMode('rich')
  }, [skill?.id])

  // Async load of the skill file content with strict race protection
  useEffect(() => {
    if (!skill || !open) {
      if (initialContent === undefined) {
        setContent('')
      }
      setError(null)
      setLoading(false)
      return
    }

    const gen = ++loadGenerationRef.current
    setLoading(true)
    setError(null)

    const reader = readSkill ?? skillsApi.read
    reader(skill.id, activePath || undefined)
      .then((res) => {
        if (loadGenerationRef.current === gen) {
          setContent(res.text ?? '')
          setLoading(false)
        }
      })
      .catch((err) => {
        if (loadGenerationRef.current === gen) {
          setError(err instanceof Error ? err.message : String(err))
          setLoading(false)
        }
      })
  }, [skill?.id, activePath, open, readSkill, initialContent])

  if (catalogLoading) {
    return (
      <LoadingState
        className="skill-reader-placeholder"
        iconSize={13}
        label={t('skills.drawer.readingContent')}
      />
    )
  }

  if (catalogError !== null && catalogError !== '') {
    return (
      <Callout tone="err">
        <span className="callout-text" role="alert">
          {catalogError}
        </span>
      </Callout>
    )
  }

  if (!skill) {
    return <EmptyState compact title={t('skills.drawer.noSkillSelected')} />
  }

  const useGroupedPicker = shouldUseGroupedSkillFilePicker(files)
  const fileOptions: Array<SelectOption<string>> = useGroupedPicker
    ? []
    : files.map((f) => ({
        value: f.path,
        label: f.fileName,
        meta: f.meta,
      }))

  const frontmatter = richText && content !== '' ? extractMarkdownFrontmatter(content) : null
  const richBodyText = frontmatter !== null ? frontmatter.body : content
  const sourceLanguage = skillFileLanguage(activePath)
  const lineCount = content === '' ? 0 : content.split('\n').length

  return (
    <div className="skill-reader flex-1 flex-col gap-2">
      <div className="skill-reader-toolbar flex-between flex-wrap shrink-0" role="group" aria-label={t('skills.drawer.toolbarLabel')}>
        <div className="skill-reader-file flex-1 flex-row">
          {files.length > 1 ? (
            useGroupedPicker ? (
              <SkillFilePicker
                skillId={skill.id}
                files={files}
                activePath={activePath}
                activeFile={activeFile}
                inline={inline}
                onSelectPath={setActivePath}
              />
            ) : (
              <Select
                className="skill-file-select w-full"
                size="sm"
                inline={inline}
                value={activePath}
                options={fileOptions}
                onChange={(ev) => setActivePath(ev.target.value)}
                aria-label={t('skills.drawer.chooseFile')}
                prefixIcon="file-text"
              />
            )
          ) : (
            <span className="skill-reader-file-label mono" title={activeDisplayPath}>
              <HelmxIcon name={isMarkdown ? 'file-text' : 'file-code'} size={13} />
              <span>{activeDisplayPath}</span>
            </span>
          )}
        </div>

        <div className="skill-reader-toolbar-meta flex-row-md shrink-0">
          {loading && (
            <LoadingState className="skill-reader-loading" label={t('common.loading')} />
          )}
          {isMarkdown && (
            <SegmentedControl
              size="sm"
              className="skill-reader-mode"
              aria-label={t('skills.drawer.readingMode')}
              value={viewMode}
              onValueChange={(nextValue) => setViewMode(nextValue === 'source' ? 'source' : 'rich')}
              items={[
                {
                  value: 'rich',
                  icon: <HelmxIcon name="eye" size={12} />,
                  label: <span>{t('skills.drawer.richMode')}</span>,
                  title: t('skills.drawer.richTitle'),
                },
                {
                  value: 'source',
                  icon: <HelmxIcon name="code" size={12} />,
                  label: <span>{t('skills.drawer.sourceMode')}</span>,
                  title: t('skills.drawer.sourceTitle'),
                },
              ]}
            />
          )}
          <Badge
            tone="neutral"
            className="tabular-nums skill-reader-index"
            title={t('skills.drawer.fileIndexTitle', { index: activeIndex + 1, total: files.length })}
          >
            {`${activeIndex + 1}/${files.length}`}
          </Badge>
          <span
            className="skill-reader-lines text-xs tabular-nums"
            title={t('skills.drawer.linesTitle', { file: activeDisplayPath })}
          >
            {lineCount > 0 ? t('skills.drawer.linesCount', { count: lineCount }) : '--'}
          </span>
          <Button
            variant="ghost"
            size="sm"
            icon={copyStatus === 'copied' ? 'check' : copyStatus === 'failed' ? 'alert-circle' : 'copy'}
            className="skill-reader-copy"
            title={copyButtonLabel}
            aria-label={copyButtonLabel}
            onClick={(e) => {
              e.stopPropagation()
              void handleCopyContent()
            }}
          >
            <span>{copyButtonLabel}</span>
          </Button>
        </div>
      </div>

      {/* Single scrollable reader: metadata table and body share one content flow */}
      <div
        className="skill-reader-scroll flex-1 flex-col gap-2"
        tabIndex={0}
        role="region"
        aria-label={activeDisplayPath}
      >
        <div className="skill-reader-body flex-col" data-mode={richText ? 'rich' : 'source'}>
          {error ? (
            <Callout tone="err">
              <span className="callout-text" role="alert">
                {t('skills.drawer.readFailed', { error })}
              </span>
            </Callout>
          ) : loading && content === '' ? (
            <LoadingState
              className="skill-reader-placeholder"
              iconSize={13}
              label={t('skills.drawer.readingContent')}
            />
          ) : content === '' ? (
            <EmptyState
              compact
              icon="file-text"
              className="skill-reader-placeholder"
              title={t('skills.drawer.fileEmpty')}
            />
          ) : richText ? (
            <div className="skill-reader-doc selectable">
              {frontmatter !== null && frontmatter.fields.length > 0 ? (
                <MarkdownFrontmatterCard
                  fields={frontmatter.fields}
                  title={t('skills.reader.metadataHeading')}
                  variant="elevated"
                />
              ) : null}
              {richBodyText !== '' || frontmatter === null ? (
                <MarkdownView text={richBodyText} />
              ) : null}
            </div>
          ) : (
            <div className="skill-reader-code flex-col">
              <CodeBlockView code={content} language={sourceLanguage} />
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
