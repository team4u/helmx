/**
 * 宿主普通代码块（语言标签 + 变更关联 + 折叠 + 换行切换 + 下载 + 复制 + 语法高亮）：
 * 供 Markdown 扩展无命中回退与独立 `CodeBlockView` 共用。
 */
import { useId, useMemo, useState, type ReactNode } from 'react'
import { CopyButton, HelmxIcon, IconButton } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import {
  useOptionalConversationSummary,
  useOptionalGroupedUi,
  useOptionalPlugins,
  useOptionalStoreActions,
} from '../lib/store-context.js'
import {
  resolveCodeBlockChangeLink,
  resolveCodeBlockFoldState,
  suggestCodeDownloadFilename,
} from './code-block-model.js'
import { useWorkspaceFileOpener, workspaceFileRequestKey } from './preview-modal/workspace-file-opener.js'
import { SyntaxCode, type CodeLineRange } from './SyntaxCode.js'
import { useTurnTouchedFiles } from './turn-touched-files-context.js'
import { findWorkspaceChangesWorkbenchTab } from './workbench-model.js'

export interface StandardCodeBlockProps {
  language: string
  code: string
  flush?: boolean
  showLineNumbers?: boolean
  highlightLines?: CodeLineRange
  conversationId?: number
  disableAutoFold?: boolean
}

function triggerCodeDownload(filename: string, code: string): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return
  }
  const blob = new Blob([code], { type: 'text/plain;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.rel = 'noopener'
  anchor.style.display = 'none'
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function StandardCodeBlock({
  language,
  code,
  flush = false,
  showLineNumbers,
  highlightLines,
  conversationId,
  disableAutoFold = false,
}: StandardCodeBlockProps): ReactNode {
  const { t } = useWebLocale()
  const storeActions = useOptionalStoreActions()
  const groupedUi = useOptionalGroupedUi()
  const plugins = useOptionalPlugins()
  const conversation = useOptionalConversationSummary(conversationId)
  const { openFile, openingKey } = useWorkspaceFileOpener()
  const touchedFiles = useTurnTouchedFiles()
  const bodyId = useId()
  const [wrapped, setWrapped] = useState(false)

  const suppressAutoFold = disableAutoFold || highlightLines !== undefined
  const foldInfo = useMemo(
    () => resolveCodeBlockFoldState(code, { disableAutoFold: suppressAutoFold }),
    [code, suppressAutoFold],
  )
  const [foldMode, setFoldMode] = useState<'preview' | 'expanded' | 'collapsed'>(() =>
    foldInfo.defaultCollapsed ? 'preview' : 'expanded',
  )

  const changeLink = useMemo(
    () =>
      conversationId !== undefined
        ? resolveCodeBlockChangeLink(code, language, touchedFiles)
        : null,
    [conversationId, code, language, touchedFiles],
  )
  const downloadFilename = useMemo(
    () => suggestCodeDownloadFilename(code, language),
    [code, language],
  )

  const wrapLabel = wrapped ? t('conv.codeblock.disableWrap') : t('conv.codeblock.enableWrap')
  const isCollapsed = foldMode === 'collapsed'
  const isPreviewFolded = foldMode === 'preview' && foldInfo.lineCount > foldInfo.previewCode.split('\n').length
  const collapseLabel = isCollapsed ? t('conv.codeblock.expand') : t('conv.codeblock.collapse')

  const changesTabId = useMemo(
    () => findWorkspaceChangesWorkbenchTab({ groupedUi, plugins, conversation, targetConversationId: conversationId }),
    [groupedUi, plugins, conversation, conversationId],
  )

  const openChangedFile = (): void => {
    if (changeLink === null || conversationId === undefined) return
    const touched = changeLink.touchedFile
    if (touched?.artifactId !== undefined && storeActions !== null) {
      storeActions.openArtifactPreview({ artifactId: touched.artifactId, conversationId })
      return
    }
    void openFile({
      conversationId,
      path: changeLink.path,
      ...(touched?.startLine !== undefined ? { startLine: touched.startLine } : {}),
    })
  }

  const openChangesWorkbench = (): void => {
    if (changeLink === null || conversationId === undefined || changesTabId === undefined || storeActions === null) {
      return
    }
    storeActions.openRightWorkbench({
      tab: changesTabId,
      conversationId,
      params: { scope: 'working', file: changeLink.path },
    })
  }

  const isOpeningChange =
    changeLink !== null &&
    conversationId !== undefined &&
    openingKey === workspaceFileRequestKey({ conversationId, path: changeLink.path })

  return (
    <div
      className={flush ? 'code-block-wrap code-block-wrap-flush' : 'code-block-wrap'}
      data-fold-mode={foldMode}
    >
      <div className="code-block-header">
        <div className="code-block-header-info">
          <span className="code-block-lang">{language === '' ? 'text' : language}</span>
          {foldInfo.offerCollapse ? (
            <span className="code-block-line-meta mono tabular-nums">
              {t('conv.codeblock.linesCount', { count: foldInfo.lineCount })}
            </span>
          ) : null}
          {changeLink !== null && conversationId !== undefined ? (
            <>
              <button
                type="button"
                className="code-block-change-link"
                aria-busy={isOpeningChange || undefined}
                title={t('conv.codeblock.openChangedFile', { path: changeLink.path })}
                onClick={openChangedFile}
              >
                <HelmxIcon
                  name={isOpeningChange ? 'loader' : 'file-text'}
                  size={11}
                  className={isOpeningChange ? 'spin' : undefined}
                />
                <span className="code-block-change-path mono">{changeLink.displayPath}</span>
                {changeLink.touchedFile?.addedLines !== undefined && changeLink.touchedFile.addedLines > 0 ? (
                  <span className="code-block-change-add mono tabular-nums">
                    +{changeLink.touchedFile.addedLines}
                  </span>
                ) : null}
                {changeLink.touchedFile?.removedLines !== undefined && changeLink.touchedFile.removedLines > 0 ? (
                  <span className="code-block-change-del mono tabular-nums">
                    −{changeLink.touchedFile.removedLines}
                  </span>
                ) : null}
              </button>
              {changesTabId !== undefined && storeActions !== null ? (
                <IconButton
                  variant="ghost"
                  size="xs"
                  icon="file-diff"
                  className="code-block-changes-btn"
                  label={t('conv.codeblock.viewChanges', { path: changeLink.path })}
                  title={t('conv.codeblock.viewChanges', { path: changeLink.path })}
                  onClick={openChangesWorkbench}
                />
              ) : null}
            </>
          ) : null}
        </div>
        <div className="code-block-header-actions">
          {foldInfo.offerCollapse ? (
            <IconButton
              variant="ghost"
              size="xs"
              icon={isCollapsed ? 'chevron-down' : 'chevron-up'}
              className="code-block-collapse-btn"
              aria-expanded={!isCollapsed}
              aria-controls={bodyId}
              label={collapseLabel}
              title={collapseLabel}
              onClick={() => setFoldMode((prev) => (prev === 'collapsed' ? 'expanded' : 'collapsed'))}
            />
          ) : null}
          <IconButton
            variant="ghost"
            size="xs"
            icon="wrap-text"
            className="code-block-wrap-btn"
            aria-pressed={wrapped}
            label={wrapLabel}
            title={wrapLabel}
            onClick={() => setWrapped((v) => !v)}
          />
          <IconButton
            variant="ghost"
            size="xs"
            icon="download"
            className="code-block-download-btn"
            label={t('conv.codeblock.download')}
            title={t('conv.codeblock.downloadAs', { name: downloadFilename })}
            onClick={() => triggerCodeDownload(downloadFilename, code)}
          />
          <CopyButton text={code} />
        </div>
      </div>
      <div id={bodyId} className="code-block-body">
        {isCollapsed ? (
          <button
            type="button"
            className="code-block-expand-bar code-block-expand-bar--collapsed"
            onClick={() => setFoldMode('expanded')}
          >
            <HelmxIcon name="chevron-down" size={12} />
            <span>{t('conv.codeblock.collapsedSummary', { count: foldInfo.lineCount })}</span>
          </button>
        ) : isPreviewFolded ? (
          <div className="code-block-preview-fold">
            <SyntaxCode
              code={foldInfo.previewCode}
              language={language}
              showLineNumbers={showLineNumbers}
              wrap={wrapped}
            />
            <button
              type="button"
              className="code-block-expand-bar"
              onClick={() => setFoldMode('expanded')}
            >
              <HelmxIcon name="chevron-down" size={12} />
              <span>{t('conv.codeblock.expandAllLines', { count: foldInfo.lineCount })}</span>
            </button>
          </div>
        ) : (
          <SyntaxCode
            code={code}
            language={language}
            showLineNumbers={showLineNumbers}
            highlightLines={highlightLines}
            wrap={wrapped}
          />
        )}
      </div>
    </div>
  )
}
