import { useRef, useState } from 'react'
import { CardLayoutPreview, usePluginTranslator } from '@helmx/plugin-client'
import { Button, Callout, useHorizontalOverflow } from '@helmx/ui'
import type { DrawingLayout } from '../layout.js'
import type { CardSource, CleanCard } from '../sanitize.js'
import { Frame } from './Frame.tsx'
import './drawing.css'

interface DrawingProps { card: CleanCard; layout: DrawingLayout }

export function Drawing({ card, layout, onFailure }: DrawingProps & { onFailure: () => void }) {
  const t = usePluginTranslator()
  const [fit, setFit] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const { minWidth } = layout
  const overflow = useHorizontalOverflow(ref, { enabled: !!minWidth, layoutKey: Number(fit) })
  const pan = overflow.left || overflow.right
  const scroll = t({ en: 'Scroll horizontally to read the diagram', 'zh-CN': '横向滑动查看图解' })
  return <div className="visual-drawing">
    <div className="visual-scroll" ref={ref} role={pan ? 'region' : undefined} tabIndex={pan ? 0 : undefined} aria-label={pan ? scroll : undefined}>
      <div style={{ minWidth: fit ? undefined : minWidth }}>
        <Frame card={card} onFailure={onFailure} />
      </div>
    </div>
    {(fit || pan) && <div className="visual-fit">
      {pan && <span>{scroll}</span>}
      <Button variant="inline" size="xs" onClick={() => setFit(!fit)}>{fit ? t({ en: 'Larger labels', 'zh-CN': '放大文字' }) : t({ en: 'Fit diagram', 'zh-CN': '查看全图' })}</Button>
    </div>}
    {layout.warnings.some(w => w.code === 'bar_ratio') && <Callout tone="warn">
      {t({ en: 'Bar lengths may differ from their labels. Check the layout for details.', 'zh-CN': '条形长度与标注比例可能不符，请在“检查布局”中核对。' })}
    </Callout>}
  </div>
}

export function DrawingPreview({ card, layout, source, onClose }: DrawingProps & {
  source: CardSource & { conversationId?: number }; onClose: () => void
}) {
  // At this width real metrics supersede static estimates made for the narrow breakpoint.
  const warnings = layout.warnings.filter(w => w.code === 'bar_ratio').map(w => `L${w.line ?? 1} · ${w.message}`)
  return <CardLayoutPreview isolated onClose={onClose} warnings={warnings} source={source}>
    {(onMeasure, onFailure) => <Frame card={card} onFailure={onFailure} onMeasure={onMeasure} />}
  </CardLayoutPreview>
}
