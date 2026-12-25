/** Markdown code block plugin dispatcher (falls back to StandardCodeBlock). */
import type { ReactNode } from 'react'
import type { MarkdownCodeBlockProps } from '@helmx/protocol/browser'
import { Button, CopyButton, HelmxIcon, LoadingState } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { isPluginSummaryActive } from '../lib/live-state.js'
import { usePluginsUi } from '../lib/store-context.js'
import { PluginClientLoader } from '../ui/PluginClientLoader.js'
import { matchMarkdownCodeBlock } from './codeblock-registry-model.js'
import { StandardCodeBlock } from './StandardCodeBlock.js'
import { SyntaxCode } from './SyntaxCode.js'

export interface CodeBlockRendererProps {
  language: string; code: string; conversationId?: number
  chrome?: 'standalone' | 'embedded'; readOnlyPreview?: boolean; disableAutoFold?: boolean
  /** 围栏尚未闭合且仍在生成：交给扩展渲染器做无交互的渐进占位；无命中时宿主普通代码块自然忽略。 */
  streaming?: boolean
  /** 围栏从未闭合且输出已停止：与 streaming 严格互斥（宿主保证 streaming 优先）。 */
  interrupted?: boolean
}

function CodeBlockError({ language, code, message, onRetry, chrome }: {
  language: string; code: string; message: string; onRetry: () => void; chrome?: 'standalone' | 'embedded'
}): ReactNode {
  const { t } = useWebLocale()
  const body = (
    <>
      <div className="callout callout-error" role="alert">
        <HelmxIcon name="alert-triangle" size={13} />
        <div>
          <strong>{t('conv.codeblock.renderFailed')}</strong>
          <p className="selectable">{message}</p>
          <Button size="sm" onClick={onRetry}>{t('common.retryLoading')}</Button>
        </div>
      </div>
      <details>
        <summary>{t('common.sourceCode')}</summary>
        <pre tabIndex={0} className="code-block-pre code-block-pre-flush selectable"><code>{code}</code></pre>
      </details>
    </>
  )
  return chrome === 'embedded' ? body : (
    <div className="code-block-wrap">
      <div className="code-block-header"><span>{language}</span><CopyButton text={code} /></div>
      {body}
    </div>
  )
}

export function CodeBlockRenderer({ language, code, conversationId, chrome, readOnlyPreview, disableAutoFold, streaming, interrupted }: CodeBlockRendererProps): ReactNode {
  const { t } = useWebLocale()
  const { uiContributions, plugins } = usePluginsUi()
  const match = matchMarkdownCodeBlock(uiContributions, language)

  if (match === null || match.spec.client === undefined) {
    return chrome === 'embedded'
      ? <SyntaxCode code={code} language={language} />
      : <StandardCodeBlock language={language} code={code} conversationId={conversationId} disableAutoFold={disableAutoFold === true || readOnlyPreview === true} />
  }
  const plugin = plugins.find((p) => p.id === match.pluginId)
  const expectedHash = plugin !== undefined && isPluginSummaryActive(plugin) ? plugin.clientHashes?.[match.spec.client.module] : undefined
  return (
    <PluginClientLoader<MarkdownCodeBlockProps>
      pluginId={match.pluginId}
      clientRef={match.spec.client}
      expectedHash={expectedHash}
      conversationId={conversationId}
      label={t('conv.codeblock.viewBoundary', { language })}
      loading={() => {
        const indicator = <LoadingState label={t('conv.codeblock.loadingRenderer', { language })} iconSize={13} className="callout code-block-loading" />
        return chrome === 'embedded' ? indicator : <div className="code-block-wrap"><div className="code-block-header"><span>{language}</span></div>{indicator}</div>
      }}
      error={(message, retry) => <CodeBlockError language={language} code={code} message={message} onRetry={retry} chrome={chrome} />}
      ready={(Component) => (
        <Component
          language={language} code={code} conversationId={conversationId} chrome={chrome} readOnlyPreview={readOnlyPreview}
          streaming={streaming === true ? true : undefined}
          interrupted={streaming !== true && interrupted === true ? true : undefined}
        />
      )}
    />
  )
}
