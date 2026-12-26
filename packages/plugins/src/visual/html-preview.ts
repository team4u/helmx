import { defaultTreeAdapter, parse, type DefaultTreeAdapterTypes as Tree } from 'parse5'
import { limits, VisualError } from './policy.js'

export interface HtmlDemo { language: 'html-preview'; title: string; code: string }

function child(parent: Tree.ParentNode | undefined, name: string) {
  return parent?.childNodes.find((node): node is Tree.Element => defaultTreeAdapter.isElementNode(node) && node.tagName === name)
}

// Check the document envelope without executing or rewriting the source. HtmlSandbox owns isolation.
export function inspectHtmlPreview(code: string): HtmlDemo | VisualError {
  if (code.length > limits.bytes || new TextEncoder().encode(code).length > limits.bytes) {
    return new VisualError('size', 'html-preview',
      `Keep demos within ${limits.bytes / 1024} KiB UTF-8. Link a .html Artifact for larger pages or a ZIP with index.html for linked pages.`)
  }
  const root = child(parse(code, { sourceCodeLocationInfo: true }), 'html')
  const end = root?.sourceCodeLocation?.endTag
  const body = child(root, 'body')
  if (!root?.sourceCodeLocation?.startTag || !end || code.slice(end.endOffset).trim() ||
    !body?.childNodes.some(node => 'tagName' in node || ('value' in node && node.value.trim()))) {
    return new VisualError('syntax', 'html-preview',
      'Send one complete <html>…</html> document with body content, inline styles and inline scripts. External requests are blocked.')
  }
  const title = child(child(root, 'head'), 'title')?.childNodes.find(node => 'value' in node)?.value ?? ''
  return { language: 'html-preview', title: title.trim().replace(/\s+/g, ' ').slice(0, 64), code }
}
