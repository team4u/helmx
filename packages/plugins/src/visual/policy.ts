export const languages = ['visual', 'svg'] as const
export type Format = typeof languages[number]
export const presentationLanguages = [...languages, 'html-preview'] as const
export interface PresentationSource { language: typeof presentationLanguages[number]; code: string }
export const isVisualLanguage = (value: unknown): value is PresentationSource['language'] => presentationLanguages.some(language => language === value)

export const limits = {
  bytes: 48 * 1024, openingBrackets: 1800, equalsSigns: 3500, nodes: 1200, depth: 24, attributesPerElement: 36, coordinates: 5000, styles: 8,
  coordinateMagnitude: 16_384, cssLength: 16_384, cssDepth: 12, cssNodes: 3500,
  references: 128, expandedCost: 8192, markerDimension: 128,
}

const messages = {
  size: ['Card exceeds the source limit', `Reduce the card to ${limits.bytes / 1024} KiB of UTF-8 or split it into separate cards.`],
  syntax: ['Invalid or incomplete fragment', 'Send just the fragment, close each element and quote attribute values.'],
  element: ['Unsupported element', 'Use static HTML or basic SVG shapes and text. Remove scripts, external resources and filters.'],
  attribute: ['Invalid or unsupported attribute', 'Remove the attribute or use an allowed presentation attribute.'],
  css: ['Invalid or unsupported CSS', 'Use a simple selector and allowed declarations. Remove escapes, external URLs and filters.'],
  svg: ['Invalid SVG', 'Provide one svg root with a numeric viewBox such as "0 0 400 200" and check the geometry.'],
  complexity: ['Card exceeds a complexity limit', 'Simplify paths, reduce nesting or split the drawing into separate cards.'],
} as const
export type Issue = keyof typeof messages

export class VisualError extends Error {
  line?: number
  column?: number

  constructor(readonly issue: Issue, readonly detail = '', readonly hint: string = messages[issue][1], readonly code: string = issue) {
    super([messages[issue][0], detail].filter(Boolean).join(' · '))
  }

  locate(source: string, offset: number): this {
    const lines = source.slice(0, offset).split(/\r\n?|\n/)
    this.line = lines.length
    this.column = lines.at(-1)!.length + 1
    return this
  }
}

export function check(ok: unknown, issue: Issue, detail?: string, hint?: string, code?: string): asserts ok {
  if (!ok) throw new VisualError(issue, detail?.slice(0, 64), hint, code)
}

export const words = (text: string) => new Set(text.trim().split(/\s+/))
