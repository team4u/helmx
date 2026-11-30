import { Component, type ReactNode } from 'react'
import type { LocaleTranslator } from '@helmx/protocol/browser'
import { HelmxIcon } from '../icons.js'
import { useUiTranslator } from '../ui-locale-context.js'
import { uiCopy } from '../ui-copy.js'

export interface ViewBoundaryProps {
  children: ReactNode
  label?: string
}

/** A render failure stays inside its extension view and can be retried. */
class RenderBoundary extends Component<ViewBoundaryProps & { translate: LocaleTranslator }, { hasError: boolean; message: string }> {
  state: { hasError: boolean; message: string } = { hasError: false, message: '' }
  static getDerivedStateFromError(error: unknown) {
    return {
      hasError: true,
      message: error instanceof Error ? error.message : String(error),
    }
  }
  render() {
    if (!this.state.hasError) return this.props.children
    const t = this.props.translate
    const label = this.props.label ?? t(uiCopy.view)
    const detail = this.state.message.trim() === '' ? t(uiCopy.unknownRenderError) : this.state.message
    return <div className="callout callout-error" role="alert">
      <HelmxIcon name="alert-triangle" />
      <div>
        <strong>{t({ en: `${label} failed to render`, 'zh-CN': `${label}渲染失败` })}</strong>
        <p className="selectable">{detail}</p>
        <button className="btn btn-sm" onClick={() => this.setState({ hasError: false, message: '' })}>{t(uiCopy.renderAgain)}</button>
      </div>
    </div>
  }
}

/** Keep the error state intact when the shared UI locale changes. */
export function ViewBoundary(props: ViewBoundaryProps): ReactNode {
  const translate = useUiTranslator()
  return <RenderBoundary {...props} translate={translate} />
}
