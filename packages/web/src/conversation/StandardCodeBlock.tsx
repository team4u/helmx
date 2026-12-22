/** Host standard code block (language tag, change link, fold, wrap toggle, enlarge dialog, download, copy, syntax highlight). */
import { useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Badge, CopyButton, HelmxIcon, IconButton, ModalDialog, PaneToolbar } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { pinElementViewportTop } from '../lib/dom-scroll.js'
import { useOptionalConversationSummary, useOptionalGroupedUi, useOptionalPlugins, useOptionalStoreActions } from '../lib/store-context.js'
import { resolveCodeBlockChangeLink, resolveCodeBlockFoldState, suggestCodeDownloadFilename } from './code-block-model.js'
import { previewIntent, type PreviewModifiers } from '../lib/preview-model.js'
import { useWorkspaceFileOpener, workspaceFileRequestKey } from './preview-blob-hooks.js'
import { SyntaxCode, type CodeLineRange } from './SyntaxCode.js'
import { useTurnTouchedFiles } from './turn-touched-files-context.js'
import { findWorkspaceChangesWorkbenchTab } from './workbench-model.js'

export interface StandardCodeBlockProps {
  language: string; code: string; flush?: boolean; showLineNumbers?: boolean
  highlightLines?: CodeLineRange; conversationId?: number; disableAutoFold?: boolean
  /** Omit the snippet header for standalone readers whose outer toolbar already owns copy/download/wrap. */
  hideHeader?: boolean
  wrap?: boolean
}

function triggerCodeDownload(filename: string, code: string): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return
  const url = URL.createObjectURL(new Blob([code], { type: 'text/plain;charset=utf-8' }))
  const a = Object.assign(document.createElement('a'), { href: url, download: filename, rel: 'noopener' })
  a.style.display = 'none'
  document.body.appendChild(a); a.click(); a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function StandardCodeBlock({
  language, code, flush = false, showLineNumbers, highlightLines, conversationId, disableAutoFold = false,
  hideHeader = false, wrap: controlledWrap,
}: StandardCodeBlockProps): ReactNode {
  const { t } = useWebLocale()
  const storeActions = useOptionalStoreActions()
  const groupedUi = useOptionalGroupedUi()
  const plugins = useOptionalPlugins()
  const conversation = useOptionalConversationSummary(conversationId)
  const { openFile, openingKey } = useWorkspaceFileOpener()
  const touchedFiles = useTurnTouchedFiles()
  const bodyId = useId()
  const headerRef = useRef<HTMLDivElement>(null)
  const enlargeRef = useRef<HTMLButtonElement>(null)
  const [internalWrapped, setInternalWrapped] = useState(false)
  const [zoomOpen, setZoomOpen] = useState(false)
  const wrapped = controlledWrap ?? internalWrapped

  const suppressAutoFold = hideHeader || disableAutoFold || highlightLines !== undefined
  const foldInfo = useMemo(() => resolveCodeBlockFoldState(code, { disableAutoFold: suppressAutoFold }), [code, suppressAutoFold])
  const [foldMode, setFoldMode] = useState<'preview' | 'expanded'>(() => (foldInfo.defaultCollapsed ? 'preview' : 'expanded'))
  // 切换折叠会整体换掉正文节点，原生 overflow-anchor 的锚点随之消失、不会补偿：在滚动展开的长代码块里点头部折叠，
  // 视口会停在原本位于代码块下方的内容上。记下点击时头部的视口位置，DOM 更新后同步钉回去，让头部留在用户点它的地方。
  const pinnedHeaderTopRef = useRef<number | null>(null)
  const changeFoldMode = (next: 'preview' | 'expanded'): void => {
    pinnedHeaderTopRef.current = headerRef.current?.getBoundingClientRect().top ?? null
    setFoldMode(next)
  }
  useLayoutEffect(() => {
    const targetTop = pinnedHeaderTopRef.current
    if (targetTop === null) return
    pinnedHeaderTopRef.current = null
    if (headerRef.current !== null) pinElementViewportTop(headerRef.current, targetTop)
  }, [foldMode])
  const changeLink = useMemo(() => (conversationId !== undefined ? resolveCodeBlockChangeLink(code, language, touchedFiles) : null), [conversationId, code, language, touchedFiles])
  const downloadFilename = useMemo(() => suggestCodeDownloadFilename(code, language), [code, language])
  const changesTabId = useMemo(
    () => findWorkspaceChangesWorkbenchTab({ groupedUi, plugins, conversation, targetConversationId: conversationId }),
    [groupedUi, plugins, conversation, conversationId],
  )

  const wrapLabel = wrapped ? t('conv.codeblock.disableWrap') : t('conv.codeblock.enableWrap')
  // 折叠只有「预览 / 展开」两态：头部按钮在两态间来回切，折叠后始终保留前几行预览，不会收成零行。
  const isFolded = foldMode === 'preview' && foldInfo.offerCollapse
  const foldLabel = isFolded ? t('conv.codeblock.expand') : t('conv.codeblock.collapse')
  const enlargeLabel = t('conv.codeblock.enlarge')
  const languageLabel = language === '' ? 'text' : language
  const isOpeningChange = changeLink !== null && conversationId !== undefined && openingKey === workspaceFileRequestKey({ conversationId, path: changeLink.path })

  const openChangedFile = (event: PreviewModifiers): void => {
    if (changeLink === null || conversationId === undefined) return
    const touched = changeLink.touchedFile
    const intent = previewIntent(event)
    if (touched?.artifactId !== undefined && storeActions !== null) { storeActions.openArtifactPreview({ artifactId: touched.artifactId, conversationId, ...intent }); return }
    void openFile({ conversationId, path: changeLink.path, ...(touched?.startLine !== undefined ? { startLine: touched.startLine } : {}), ...intent })
  }

  return (
    <div className={flush ? 'code-block-wrap code-block-wrap-flush' : 'code-block-wrap'} data-fold-mode={foldMode} data-headless={hideHeader ? 'true' : undefined}>
      {hideHeader ? null : (
      <div ref={headerRef} className="code-block-header">
        <div className="code-block-header-info">
          <span className="code-block-lang">{language === '' ? 'text' : language}</span>
          {foldInfo.offerCollapse ? <span className="code-block-line-meta mono tabular-nums">{t('common.linesCount', { count: foldInfo.lineCount })}</span> : null}
          {changeLink !== null && conversationId !== undefined ? (
            <>
              <button type="button" className="code-block-change-link" aria-busy={isOpeningChange || undefined} title={t('conv.codeblock.openChangedFile', { path: changeLink.path })} onClick={openChangedFile}>
                <HelmxIcon name={isOpeningChange ? 'loader' : 'file-text'} size={11} className={isOpeningChange ? 'spin' : undefined} />
                <span className="code-block-change-path mono">{changeLink.displayPath}</span>
                {changeLink.touchedFile?.addedLines ? <span className="code-block-change-add mono tabular-nums">+{changeLink.touchedFile.addedLines}</span> : null}
                {changeLink.touchedFile?.removedLines ? <span className="code-block-change-del mono tabular-nums">−{changeLink.touchedFile.removedLines}</span> : null}
              </button>
              {changesTabId !== undefined && storeActions !== null ? (
                <IconButton
                  variant="ghost" size="xs" icon="file-diff" className="code-block-changes-btn"
                  label={t('conv.codeblock.viewChanges', { path: changeLink.path })}
                  title={t('conv.codeblock.viewChanges', { path: changeLink.path })}
                  onClick={() => storeActions.openRightWorkbench({ tab: changesTabId, conversationId, params: { scope: 'working', file: changeLink.path } })}
                />
              ) : null}
            </>
          ) : null}
        </div>
        <div className="code-block-header-actions">
          {foldInfo.offerCollapse ? (
            <IconButton variant="ghost" size="xs" icon={isFolded ? 'chevron-down' : 'chevron-up'} className="code-block-collapse-btn" aria-expanded={!isFolded} aria-controls={bodyId} label={foldLabel} title={foldLabel} onClick={() => changeFoldMode(isFolded ? 'expanded' : 'preview')} />
          ) : null}
          <IconButton variant="ghost" size="xs" icon="wrap-text" className="code-block-wrap-btn" aria-pressed={wrapped} label={wrapLabel} title={wrapLabel} onClick={() => setInternalWrapped((v) => !v)} />
          <IconButton ref={enlargeRef} variant="ghost" size="xs" icon="maximize-2" className="code-block-enlarge-btn" aria-haspopup="dialog" label={enlargeLabel} onClick={() => setZoomOpen(true)} />
          <IconButton variant="ghost" size="xs" icon="download" className="code-block-download-btn" label={t('conv.codeblock.download')} title={t('conv.codeblock.downloadAs', { name: downloadFilename })} onClick={() => triggerCodeDownload(downloadFilename, code)} />
          <CopyButton text={code} className="btn btn-ghost btn-icon-xs" />
        </div>
      </div>
      )}
      <div id={bodyId} className="code-block-body">
        {isFolded ? (
          <div className="code-block-preview-fold">
            <SyntaxCode code={foldInfo.previewCode} language={language} showLineNumbers={showLineNumbers} wrap={wrapped} />
            <button type="button" className="code-block-expand-bar" onClick={() => changeFoldMode('expanded')}>
              <HelmxIcon name="chevron-down" size={12} />
              <span>{t('conv.codeblock.expandAllLines', { count: foldInfo.lineCount })}</span>
            </button>
          </div>
        ) : (
          <SyntaxCode code={code} language={language} showLineNumbers={showLineNumbers} highlightLines={highlightLines} wrap={wrapped} />
        )}
      </div>
      {zoomOpen ? (
        <ModalDialog
          open
          dockable allowDock={false} allowMinimize={false} fullscreenOnMobile
          flushBody
          size="lg"
          icon="file-code"
          className="code-block-zoom"
          aria-label={t('conv.codeblock.enlargedAria', { language: languageLabel })}
          title={<span className="code-block-zoom-title mono">{languageLabel}</span>}
          titleExtra={foldInfo.offerCollapse ? <Badge tone="neutral" mono>{t('common.linesCount', { count: foldInfo.lineCount })}</Badge> : undefined}
          onClose={() => setZoomOpen(false)}
          onCloseAutoFocus={(event) => {
            const trigger = enlargeRef.current
            if (!trigger?.isConnected) return
            event.preventDefault()
            trigger.focus({ preventScroll: true })
          }}
          toolbar={(
            <PaneToolbar
              surface="transparent"
              border="none"
              label={t('conv.codeblock.enlargedAria', { language: languageLabel })}
              start={<IconButton variant="ghost" size="sm" icon="wrap-text" aria-pressed={wrapped} label={wrapLabel} onClick={() => setInternalWrapped((v) => !v)} />}
              actions={(
                <>
                  <IconButton variant="ghost" size="sm" icon="download" label={t('conv.codeblock.download')} title={t('conv.codeblock.downloadAs', { name: downloadFilename })} onClick={() => triggerCodeDownload(downloadFilename, code)} />
                  <CopyButton text={code} label={t('common.copy')} responsiveLabel />
                </>
              )}
            />
          )}
        >
          <div className="code-block-zoom-body" role="region" tabIndex={0} aria-label={t('conv.codeblock.enlargedAria', { language: languageLabel })}>
            <SyntaxCode code={code} language={language} showLineNumbers={showLineNumbers} highlightLines={highlightLines} wrap={wrapped} />
          </div>
        </ModalDialog>
      ) : null}
    </div>
  )
}
