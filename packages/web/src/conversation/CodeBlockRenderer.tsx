/**
 * Markdown 代码块扩展分派器（宿主机制，零业务特判）：
 * - 有插件注册命中当前语言（priority 裁决）→ 经 PluginClientLoader 动态加载其 client
 *   组件渲染（loading / 加载失败 / 渲染异常由统一生命周期分派，代码块只定制自身外观：
 *   失败横幅 + 可复制源码，绝不静默空白）；
 * - 无命中（含插件停用后贡献消失）→ 回退宿主普通代码块；
 * - 不 import 任何具体语言实现（JSON / Mermaid 均为插件）。
 */
import type { ReactNode } from 'react'
import type { MarkdownCodeBlockProps } from '@helmx/protocol/browser'
import { Button, CopyButton, HelmxIcon, LoadingState } from '@helmx/ui'
import { isPluginSummaryActive } from '../lib/live-state.js'
import { usePluginsUi } from '../lib/store-context.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { PluginClientLoader } from '../ui/PluginClientLoader.js'
import { matchMarkdownCodeBlock } from './codeblock-registry-model.js'
import { StandardCodeBlock } from './StandardCodeBlock.js'
import { SyntaxCode } from './SyntaxCode.js'

export interface CodeBlockRendererProps {
  language: string
  code: string
  conversationId?: number
  chrome?: 'standalone' | 'embedded'
  readOnlyPreview?: boolean
  disableAutoFold?: boolean
}

function CodeBlockError({
  language,
  code,
  message,
  onRetry,
  chrome,
}: {
  language: string
  code: string
  message: string
  onRetry: () => void
  chrome?: 'standalone' | 'embedded'
}): ReactNode {
  const { t } = useWebLocale()
  const body = (
    <>
      <div className="callout callout-error" role="alert">
        <HelmxIcon name="alert-triangle" size={13} />
        <div>
          <strong>{t('conv.codeblock.renderFailed')}</strong>
          <p className="selectable">{message}</p>
          <Button size="sm" onClick={onRetry}>{t('conv.codeblock.retryLoading')}</Button>
        </div>
      </div>
      <pre tabIndex={0} className="code-block-pre code-block-pre-flush selectable">
        <code>{code}</code>
      </pre>
    </>
  )
  if (chrome === 'embedded') {
    return body
  }
  return (
    <div className="code-block-wrap">
      <div className="code-block-header">
        <span>{language}</span>
        <CopyButton text={code} />
      </div>
      {body}
    </div>
  )
}

export function CodeBlockRenderer({
  language,
  code,
  conversationId,
  chrome,
  readOnlyPreview,
  disableAutoFold,
}: CodeBlockRendererProps): ReactNode {
  const { t } = useWebLocale()
  const { uiContributions, plugins } = usePluginsUi()
  const match = matchMarkdownCodeBlock(uiContributions, language)

  if (match === null || match.spec.client === undefined) {
    if (chrome === 'embedded') {
      return <SyntaxCode code={code} language={language} />
    }
    return (
      <StandardCodeBlock
        language={language}
        code={code}
        conversationId={conversationId}
        disableAutoFold={disableAutoFold === true || readOnlyPreview === true}
      />
    )
  }
  const plugin = plugins.find((p) => p.id === match.pluginId)
  const expectedHash =
    plugin !== undefined && isPluginSummaryActive(plugin)
      ? plugin.clientHashes?.[match.spec.client.module]
      : undefined
  return (
    <PluginClientLoader<MarkdownCodeBlockProps>
      pluginId={match.pluginId}
      clientRef={match.spec.client}
      expectedHash={expectedHash}
      conversationId={conversationId}
      label={t('conv.codeblock.viewBoundary', { language })}
      loading={() => {
        const indicator = (
          <LoadingState label={t('conv.codeblock.loadingRenderer', { language })} iconSize={13} className="callout code-block-loading" />
        )
        if (chrome === 'embedded') {
          return indicator
        }
        return (
          <div className="code-block-wrap">
            <div className="code-block-header">
              <span>{language}</span>
            </div>
            {indicator}
          </div>
        )
      }}
      error={(message, retry) => (
        <CodeBlockError
          language={language}
          code={code}
          message={message}
          onRetry={retry}
          chrome={chrome}
        />
      )}
      ready={(Component) => (
        <Component
          language={language}
          code={code}
          conversationId={conversationId}
          chrome={chrome}
          readOnlyPreview={readOnlyPreview}
        />
      )}
    />
  )
}
