/**
 * Pure SVG inspection and normalization helpers for `builtin:mermaid` modal preview:
 * - extracts intrinsic diagram dimensions from root `<svg>` `viewBox` (with numeric attribute fallback);
 * - removes Mermaid's inline `max-width: ...px` cap on the root `<svg>` element only so fullscreen
 *   layout-scaled preview can fill the stage cleanly without touching inner `<foreignObject>` styles.
 */

export interface MermaidIntrinsicSize {
  width: number
  height: number
}

const ROOT_SVG_OPEN_TAG = /<svg\b[^>]*>/i
const VIEWBOX_ATTR = /\bviewBox\s*=\s*(["'])\s*[-+0-9.eE]+[\s,]+[-+0-9.eE]+[\s,]+([-+0-9.eE]+)[\s,]+([-+0-9.eE]+)\s*\1/i
const WIDTH_PX_ATTR = /\bwidth\s*=\s*(["'])\s*([0-9]+(?:\.[0-9]+)?)(?:px)?\s*\1/i
const HEIGHT_PX_ATTR = /\bheight\s*=\s*(["'])\s*([0-9]+(?:\.[0-9]+)?)(?:px)?\s*\1/i
const STYLE_ATTR = /\bstyle\s*=\s*(["'])([\s\S]*?)\1/i

function parsePositivePair(rawW: string | undefined, rawH: string | undefined): MermaidIntrinsicSize | null {
  if (rawW === undefined || rawH === undefined) return null
  const width = Number.parseFloat(rawW)
  const height = Number.parseFloat(rawH)
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null
  return { width, height }
}

export function prepareModalMermaidSvg(rawSvg: string): {
  svg: string
  intrinsicSize: MermaidIntrinsicSize | null
} {
  const openTagMatch = ROOT_SVG_OPEN_TAG.exec(rawSvg)
  if (openTagMatch === null) {
    return { svg: rawSvg, intrinsicSize: null }
  }

  const openTag = openTagMatch[0]
  const viewBoxMatch = VIEWBOX_ATTR.exec(openTag)
  const intrinsicSize =
    parsePositivePair(viewBoxMatch?.[2], viewBoxMatch?.[3]) ??
    parsePositivePair(WIDTH_PX_ATTR.exec(openTag)?.[2], HEIGHT_PX_ATTR.exec(openTag)?.[2])

  const normalizedOpenTag = openTag.replace(STYLE_ATTR, (_full, quote: string, styleBody: string) => {
    const cleaned = styleBody
      .split(';')
      .map((decl) => decl.trim())
      .filter((decl) => decl !== '' && !/^max-width\s*:/i.test(decl))
      .join('; ')
    return cleaned === '' ? '' : `style=${quote}${cleaned};${quote}`
  })

  if (normalizedOpenTag === openTag) {
    return { svg: rawSvg, intrinsicSize }
  }

  const svg =
    rawSvg.slice(0, openTagMatch.index) +
    normalizedOpenTag +
    rawSvg.slice(openTagMatch.index + openTag.length)

  return { svg, intrinsicSize }
}
