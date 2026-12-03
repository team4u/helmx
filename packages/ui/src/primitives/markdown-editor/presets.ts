/**
 * Pure preset descriptors, token builder bridge, and `{{` trigger detector for
 * `<TemplateSlotInserter />` (zero React / DOM dependencies).
 */
import {
  formatTemplateSlotToken,
  type LocalizedText,
  type TemplateSlotFormat,
  type TemplateSlotKind,
} from '@helmx/protocol/browser'
import { MARKDOWN_EDITOR_COPY } from './copy.js'

export type TemplateSlotPresetId =
  | 'required'
  | 'default'
  | 'enum'
  | 'optional'
  | 'directory'
  | 'file'
  | 'model'
  | 'node'
  | 'profile'

export interface TemplateSlotPresetDescriptor {
  readonly id: TemplateSlotPresetId
  readonly label: LocalizedText
  readonly kind: TemplateSlotKind
  readonly format?: TemplateSlotFormat
  readonly sampleName: string
  readonly sampleDefault?: string
  readonly sampleOptions?: ReadonlyArray<string>
  readonly syntaxHint: string
}

export const TEMPLATE_SLOT_PRESETS: ReadonlyArray<TemplateSlotPresetDescriptor> = [
  {
    id: 'required',
    label: MARKDOWN_EDITOR_COPY.presetRequired,
    kind: 'required',
    sampleName: 'input',
    syntaxHint: '{{input}}',
  },
  {
    id: 'default',
    label: MARKDOWN_EDITOR_COPY.presetDefault,
    kind: 'default',
    sampleName: 'value',
    sampleDefault: 'default',
    syntaxHint: '{{value=default}}',
  },
  {
    id: 'enum',
    label: MARKDOWN_EDITOR_COPY.presetEnum,
    kind: 'enum',
    sampleName: 'option',
    sampleOptions: ['a', 'b'],
    syntaxHint: '{{option:a|b}}',
  },
  {
    id: 'optional',
    label: MARKDOWN_EDITOR_COPY.presetOptional,
    kind: 'optional',
    sampleName: 'notes',
    syntaxHint: '{{notes?}}',
  },
  {
    id: 'directory',
    label: MARKDOWN_EDITOR_COPY.presetDirectory,
    kind: 'required',
    format: 'directory',
    sampleName: 'dir',
    syntaxHint: '{{dir@directory}}',
  },
  {
    id: 'file',
    label: MARKDOWN_EDITOR_COPY.presetFile,
    kind: 'required',
    format: 'file',
    sampleName: 'file',
    syntaxHint: '{{file@file}}',
  },
  {
    id: 'model',
    label: MARKDOWN_EDITOR_COPY.presetModel,
    kind: 'required',
    format: 'model',
    sampleName: 'model',
    syntaxHint: '{{model@model}}',
  },
  {
    id: 'node',
    label: MARKDOWN_EDITOR_COPY.presetNode,
    kind: 'required',
    format: 'node',
    sampleName: 'node',
    syntaxHint: '{{node@node}}',
  },
  {
    id: 'profile',
    label: MARKDOWN_EDITOR_COPY.presetProfile,
    kind: 'required',
    format: 'profile',
    sampleName: 'profile',
    syntaxHint: '{{profile@profile}}',
  },
] as const

export function findTemplateSlotPreset(id: string): TemplateSlotPresetDescriptor {
  return TEMPLATE_SLOT_PRESETS.find((item) => item.id === id) ?? TEMPLATE_SLOT_PRESETS[0]!
}

/** Build the quick-pick canonical token for a preset (`{{input}}`, `{{dir@directory}}`, etc.). */
export function buildPresetQuickToken(preset: TemplateSlotPresetDescriptor): string {
  return (
    formatTemplateSlotToken({
      name: preset.sampleName,
      kind: preset.kind,
      ...(preset.format !== undefined ? { format: preset.format } : {}),
      ...(preset.sampleDefault !== undefined ? { defaultValue: preset.sampleDefault } : {}),
      ...(preset.sampleOptions !== undefined ? { options: preset.sampleOptions } : {}),
    }) ?? preset.syntaxHint
  )
}

/** Build a validated canonical `{{...}}` token from interactive builder form inputs. */
export function buildCustomSlotToken(params: {
  presetId: TemplateSlotPresetId
  name: string
  defaultValue: string
  enumOptionsText: string
}): string | null {
  const preset = findTemplateSlotPreset(params.presetId)
  const trimmedName = params.name.trim()
  if (trimmedName === '') return null

  if (preset.kind === 'enum') {
    const parts = params.enumOptionsText.split('|')
    return formatTemplateSlotToken({
      name: trimmedName,
      kind: 'enum',
      options: parts,
    })
  }

  if (preset.kind === 'default') {
    return formatTemplateSlotToken({
      name: trimmedName,
      kind: 'default',
      ...(preset.format !== undefined ? { format: preset.format } : {}),
      defaultValue: params.defaultValue,
    })
  }

  return formatTemplateSlotToken({
    name: trimmedName,
    kind: preset.kind,
    ...(preset.format !== undefined ? { format: preset.format } : {}),
  })
}

/**
 * Returns `true` when `textBeforeCursor` ends with a standalone unclosed `{{` opener
 * (ignoring GitHub Actions `${{`, Mustache triple braces `{{{`, and an opener whose
 * matching `}}` or `}` already appears ahead on the same line after the cursor).
 */
export function hasTrailingDoubleBraceTrigger(
  textBeforeCursor: string,
  textAfterCursor = '',
): boolean {
  if (!textBeforeCursor.endsWith('{{')) return false
  const prefixIdx = textBeforeCursor.length - 3
  if (prefixIdx >= 0) {
    const prev = textBeforeCursor[prefixIdx]
    if (prev === '$' || prev === '{') return false
  }
  if (textAfterCursor !== '') {
    const newlineIdx = textAfterCursor.search(/[\r\n]/)
    const lineAfter = newlineIdx === -1 ? textAfterCursor : textAfterCursor.slice(0, newlineIdx)
    if (lineAfter.startsWith('}')) return false
    const nextCloseIdx = lineAfter.indexOf('}}')
    if (nextCloseIdx !== -1) {
      const nextOpenIdx = lineAfter.indexOf('{{')
      if (nextOpenIdx === -1 || nextCloseIdx < nextOpenIdx) {
        return false
      }
    }
  }
  return true
}
