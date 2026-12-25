import type { ToolViewProps } from '@helmx/protocol/browser'
import { PresentedCard } from '@helmx/plugin-client'
import { OpenUiCodeBlock } from './index.tsx'

export function CardAnswer(call: ToolViewProps) {
  return <PresentedCard call={call} languages={['ui']} render={OpenUiCodeBlock} />
}
