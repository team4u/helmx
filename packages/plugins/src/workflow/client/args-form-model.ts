/**
 * Thin workflow adapter over the shared JSON Schema form engine in
 * `@helmx/plugin-client` (zero React/DOM dependencies; Fast Refresh compliant).
 */
import { DEFAULT_HELMX_LOCALE, type HelmxLocale } from '@helmx/ui'
import {
  SCHEMA_FORM_ENUM_UNSET_VALUE,
  allowsUnsetChoice,
  buildSchemaFormInitialState,
  extractSchemaFormFields,
  hydrateSchemaFormValuesFromJson,
  serializeSchemaFormValuesToJson,
  toSchemaFieldSpec,
  validateAndBuildSchemaFormPayload,
  type ExtractedSchemaForm,
  type HydrateSchemaFormErrorReason,
  type HydrateSchemaFormResult,
  type SchemaFieldDraftValue,
  type SchemaFormEnumOption,
  type SchemaFormFieldKind,
  type SchemaFormFieldSpec,
} from '@helmx/plugin-client'

export type ArgsFormFieldKind = SchemaFormFieldKind
export type ArgsFormValue = SchemaFieldDraftValue
export type ArgsFormEnumOption = SchemaFormEnumOption
export type ArgsFormFieldSpec = SchemaFormFieldSpec
export type { ExtractedSchemaForm }

export const ENUM_UNSET_VALUE = SCHEMA_FORM_ENUM_UNSET_VALUE

export { allowsUnsetChoice, extractSchemaFormFields, toSchemaFieldSpec }

export function buildInitialFormState(fields: ReadonlyArray<ArgsFormFieldSpec>): {
  values: Record<string, ArgsFormValue>
  touched: Record<string, boolean>
} {
  return buildSchemaFormInitialState(fields)
}

export type CompileFormArgsResult =
  | { ok: true; args: Record<string, unknown> }
  | { ok: false; fieldErrors: Record<string, string>; summary: string }

/** Compile form control values into an `args` object matching schema types. */
export function compileFormValuesToArgs(
  fields: ReadonlyArray<ArgsFormFieldSpec>,
  values: Readonly<Record<string, ArgsFormValue>>,
  touched: Readonly<Record<string, boolean>>,
  locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
): CompileFormArgsResult {
  const result = validateAndBuildSchemaFormPayload(fields, values, locale, { touched })
  if (!result.ok) return result
  return { ok: true, args: result.payload }
}

/** Serialize current form values into JSON string when switching Form -> JSON mode. */
export function serializeFormValuesToJson(
  fields: ReadonlyArray<ArgsFormFieldSpec>,
  values: Readonly<Record<string, ArgsFormValue>>,
  touched: Readonly<Record<string, boolean>>,
): string {
  return serializeSchemaFormValuesToJson(fields, values, touched)
}

export type HydrateFormErrorReason = HydrateSchemaFormErrorReason
export type HydrateFormArgsResult = HydrateSchemaFormResult

/** Hydrate form values losslessly from a JSON draft string when switching JSON -> Form mode. */
export function hydrateFormValuesFromJson(
  fields: ReadonlyArray<ArgsFormFieldSpec>,
  jsonText: string,
): HydrateFormArgsResult {
  return hydrateSchemaFormValuesFromJson(fields, jsonText)
}
