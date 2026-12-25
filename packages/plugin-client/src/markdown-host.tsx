/**
 * MarkdownView / CodeBlockView: SDK delegation components for host Markdown capabilities.
 */
import { CodeBlockBoundary, CodeBlockFailure, CodeBlockPending, CodeBlockSurface } from './ui/CodeBlockCard.js'
import type { ReactNode } from 'react'
import { usePluginClientHost, type CodeBlockViewProps, type MarkdownViewProps } from './host-port.js'

export type { CodeBlockViewProps, MarkdownViewProps }

export function MarkdownView(props: MarkdownViewProps): ReactNode {
  const { view: HostView } = usePluginClientHost().markdown
  return (
    <HostView
      text={props.text} conversationId={props.conversationId} streaming={props.streaming} interrupted={props.interrupted}
      breaks={props.breaks} workspaceBaseDir={props.workspaceBaseDir} className={props.className}
      sourcePositions={props.sourcePositions} blockAccessory={props.blockAccessory} isInlineNavigationLink={props.isInlineNavigationLink}
      onLinkClick={props.onLinkClick} resolveImage={props.resolveImage}
    />
  )
}

export function CodeBlockView(props: CodeBlockViewProps): ReactNode {
  const { codeBlock: HostCodeBlock } = usePluginClientHost().markdown
  return <HostCodeBlock code={props.code} language={props.language} />
}

CodeBlockView.Surface = CodeBlockSurface
CodeBlockView.Pending = CodeBlockPending
CodeBlockView.Failure = CodeBlockFailure
CodeBlockView.Boundary = CodeBlockBoundary
