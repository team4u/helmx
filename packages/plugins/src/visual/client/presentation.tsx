import type { ToolViewProps } from '@helmx/protocol/browser'
import { PresentedCard } from '@helmx/plugin-client'
import { VisualCodeBlock } from './index.tsx'

export function CardAnswer(call: ToolViewProps) {
  return <PresentedCard call={call} languages={['visual', 'svg']} render={VisualCodeBlock} />
}
