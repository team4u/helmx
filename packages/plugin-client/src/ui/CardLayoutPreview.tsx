import { useEffect, useRef, useState, type ReactNode } from 'react'
import { CopyButton, ModalDialog, SegmentedControl, Stack } from '@helmx/ui'
import { usePluginTranslator } from '../i18n.js'

export interface CardMeasurement {
  width: number
  height: number
  overflow: number
  smallText: number
  collisions: number
}

interface PreviewProps {
  onClose: () => void
  warnings?: readonly string[]
  children: (measure: (reading: CardMeasurement) => void) => ReactNode
  isolated?: boolean
}

function Measurement({ width, warnings, children, isolated }: Omit<PreviewProps, 'onClose'> & { width: number }) {
  const t = usePluginTranslator()
  const host = useRef<HTMLDivElement>(null)
  const [value, setValue] = useState<CardMeasurement>()
  useEffect(() => {
    const node = host.current
    if (!node || isolated) return
    const update = () => {
      const smallText = [...node.querySelectorAll<SVGTextElement>('svg text')].filter(label => {
        const matrix = label.getScreenCTM?.()
        return matrix && label.getBoundingClientRect().width > 0 && Math.hypot(matrix.c, matrix.d) * parseFloat(getComputedStyle(label).fontSize) < 10
      }).length
      setValue({ width, height: node.scrollHeight, overflow: Math.max(0, node.scrollWidth - width), smallText, collisions: 0 })
    }
    update()
    if (typeof ResizeObserver !== 'function') return
    const observer = new ResizeObserver(update)
    observer.observe(node)
    return () => observer.disconnect()
  }, [width, isolated])
  const report = value && [
    `${value.width} × ${value.height} px`,
    t({ en: 'Horizontal overflow', 'zh-CN': '横向溢出' }) + ` ${value.overflow} px`,
    t({ en: 'SVG labels below 10 px', 'zh-CN': '小于 10 px 的 SVG 文字' }) + ` ${value.smallText}`,
    ...(isolated ? [t({ en: 'Possible SVG label overlaps', 'zh-CN': 'SVG 文字疑似重叠' }) + ` ${value.collisions}`] : []),
    ...(warnings ?? []),
  ].join(' · ')
  return <Stack gap="sm">
    <div role="status" className="text-muted tabular-nums">
      {report ?? t({ en: 'Measuring…', 'zh-CN': '正在测量…' })}
      {report && <CopyButton text={report} label={t({ en: 'Copy measurements', 'zh-CN': '复制测量结果' })} responsiveLabel />}
    </div>
    <div style={{ overflow: 'auto', maxHeight: '62dvh', minWidth: 0 }}>
      <div ref={host} style={{ width, marginInline: 'auto' }} inert={!isolated || undefined}>
        {children(setValue)}
      </div>
    </div>
  </Stack>
}

/** A separate, read-only instance so measuring a breakpoint never disturbs an active card. */
export function CardLayoutPreview({ onClose, ...props }: PreviewProps) {
  const t = usePluginTranslator()
  const [width, setWidth] = useState('280')
  const title = t({ en: 'Check layout', 'zh-CN': '检查布局' })
  return <ModalDialog open size="lg" fullscreenOnMobile title={title} onClose={onClose}>
    <Stack gap="md">
      <SegmentedControl size="sm" aria-label={title} value={width} onValueChange={setWidth}
        items={['280', '900'].map(value => ({ value, label: `${value} px` }))} />
      <Measurement key={width} {...props} width={Number(width)} />
    </Stack>
  </ModalDialog>
}
