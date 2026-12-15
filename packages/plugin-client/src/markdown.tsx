/**
 * Plain Markdown text rendering primitive shared by plugins (react-markdown + GFM).
 */
import { useMemo, type MouseEvent } from 'react'
import Markdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'

export interface MarkdownTextProps {
  text: string
  onLinkClick?: (href: string, event: MouseEvent<HTMLAnchorElement>) => void
}

export function MarkdownText({ text, onLinkClick }: MarkdownTextProps): React.JSX.Element {
  const components = useMemo<Components | undefined>(() => {
    if (onLinkClick === undefined) return undefined
    return {
      a({ href, onClick, children, ...rest }) {
        return (
          <a
            {...rest}
            href={href}
            onClick={(event) => {
              onClick?.(event)
              if (!event.defaultPrevented && typeof href === 'string') onLinkClick(href, event)
            }}
          >
            {children}
          </a>
        )
      },
    }
  }, [onLinkClick])

  return <Markdown remarkPlugins={[remarkGfm]} components={components}>{text}</Markdown>
}
