/**
 * 宿主普通代码块（语言标签 + 换行切换 + 复制 + 语法高亮）：
 * 供 Markdown 扩展无命中回退与独立 `CodeBlockView` 共用。
 */
import { useState, type ReactNode } from 'react'
import { CopyButton, IconButton } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { SyntaxCode, type CodeLineRange } from './SyntaxCode.js'

export interface StandardCodeBlockProps {
  language: string
  code: string
  flush?: boolean
  showLineNumbers?: boolean
  highlightLines?: CodeLineRange
}

export function StandardCodeBlock({
  language,
  code,
  flush = false,
  showLineNumbers,
  highlightLines,
}: StandardCodeBlockProps): ReactNode {
  const { t } = useWebLocale()
  const [wrapped, setWrapped] = useState(false)
  const wrapLabel = wrapped ? t('conv.codeblock.disableWrap') : t('conv.codeblock.enableWrap')

  return (
    <div className={flush ? 'code-block-wrap code-block-wrap-flush' : 'code-block-wrap'}>
      <div className="code-block-header">
        <span>{language === '' ? 'text' : language}</span>
        <div className="code-block-header-actions">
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
          <CopyButton text={code} />
        </div>
      </div>
      <SyntaxCode
        code={code}
        language={language}
        showLineNumbers={showLineNumbers}
        highlightLines={highlightLines}
        wrap={wrapped}
      />
    </div>
  )
}
