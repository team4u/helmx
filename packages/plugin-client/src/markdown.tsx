/**
 * Plain Markdown text rendering primitive shared by plugins (react-markdown + GFM).
 */
import { useMemo, type MouseEvent } from 'react'
import Markdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'

export interface MarkdownTextProps {
  text: string
  /** Render Markdown images as text without creating media elements or preload hints. */
  disableMedia?: boolean
  onLinkClick?: (href: string, event: MouseEvent<HTMLAnchorElement>) => void
}

export function MarkdownText({ text, disableMedia, onLinkClick }: MarkdownTextProps): React.JSX.Element {
  const components = useMemo<Components>(() => {
    return {
      img: disableMedia ? ({ alt, title }) => alt || title || null : 'img',
      a({ href, onClick, children, className, node: _node, ...rest }) {
        const isProseLink = !!href && !('data-footnote-ref' in rest) && !('data-footnote-backref' in rest)
        return (
          <a
            {...rest}
            href={href || undefined}
            className={isProseLink ? ['helmx-prose-link', className].filter(Boolean).join(' ') : className}
            onClick={onLinkClick === undefined ? onClick : (event) => {
              onClick?.(event)
              if (!event.defaultPrevented && typeof href === 'string') onLinkClick(href, event)
            }}
          >
            {children}
          </a>
        )
      },
    }
  }, [disableMedia, onLinkClick])

  return <Markdown remarkPlugins={[remarkGfm]} components={components}>{text}</Markdown>
}
