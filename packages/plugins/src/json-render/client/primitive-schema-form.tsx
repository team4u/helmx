/**
 * Declarative `SchemaForm` primitive for builtin:json-render (Fast Refresh compliant).
 * Renders JSON Schema (`type: 'object'`) via `@helmx/plugin-client` `<SchemaForm />` and dispatches actions.
 */
import { useId, useMemo, type FormEvent, type KeyboardEvent, type ReactNode } from 'react'
import { Button, Callout, Card } from '@helmx/ui'
import {
  SchemaForm,
  buildSchemaFormInitialState,
  extractSchemaFormFields,
  validateAndBuildSchemaFormPayload,
  type SchemaFieldDraftValue,
} from '@helmx/plugin-client'
import {
  JSON_RENDER_INPUT_SUBMIT,
  JSON_RENDER_INPUT_SUBMITTED,
  JSON_RENDER_INPUT_SUBMITTING,
  JSON_RENDER_SCHEMA_FORM_ERROR_TITLE,
  JSON_RENDER_SCHEMA_FORM_INVALID_SCHEMA,
  JSON_RENDER_SCHEMA_FORM_NO_FIELDS,
} from './copy.ts'
import { asPlainObject, evalIn, str, tr, type SpecRenderContext } from './primitive-context.ts'
import type { NormalizedSpecNode } from './spec-normalize.ts'
import { useRemoteSyncedState } from './use-remote-synced-state.ts'

interface SchemaFormDraftState {
  seedKey: string
  values: Record<string, SchemaFieldDraftValue>
  touched: Record<string, boolean>
  fieldErrors: Record<string, string>
  summaryError?: string
}

const sameSeed = (a: SchemaFormDraftState, b: SchemaFormDraftState): boolean => a.seedKey === b.seedKey

export function SchemaFormImpl({ node, ctx }: { node: NormalizedSpecNode; ctx: SpecRenderContext }): ReactNode {
  const schemaProp = node.props['schema']
  const rawSchema = typeof schemaProp === 'string' ? evalIn<unknown>(schemaProp, ctx.scope) : schemaProp
  const schemaRecord = asPlainObject(rawSchema)
  const extracted = useMemo(() => extractSchemaFormFields(rawSchema), [rawSchema])

  const title = str(evalIn(node.props['title'], ctx.scope))
  const description = str(evalIn(node.props['description'], ctx.scope))
  const submitLabel = str(evalIn(node.props['submitLabel'], ctx.scope))
  const browseNodeId = str(evalIn(node.props['browseNodeId'], ctx.scope)).trim() || ctx.browseNodeId
  const rawInitialValues = evalIn<unknown>(node.props['initialValues'], ctx.scope)

  const remoteDraft = useMemo<SchemaFormDraftState>(() => {
    if (!extracted.supported) return { seedKey: '', values: {}, touched: {}, fieldErrors: {} }
    const initial = buildSchemaFormInitialState(extracted.fields, rawInitialValues)
    const seedKey = JSON.stringify({
      fields: extracted.fields.map((f) => [f.key, f.kind, f.required, f.hasDefault, f.defaultValue, f.options, f.minimum, f.maximum, f.minItems, f.maxItems]),
      values: initial.values,
      touched: initial.touched,
    })
    return { seedKey, values: initial.values, touched: initial.touched, fieldErrors: {} }
  }, [extracted, rawInitialValues])

  const [draft, setDraft] = useRemoteSyncedState(remoteDraft, sameSeed)
  const pendingKey = useId()
  const pending = ctx.isPending(pendingKey)
  const succeeded = ctx.isSucceeded?.(pendingKey) === true
  const hasAction = node.props['action'] !== undefined

  if (!extracted.supported) {
    const reason = tr(
      ctx,
      schemaRecord !== null && schemaRecord['type'] === 'object'
        ? JSON_RENDER_SCHEMA_FORM_NO_FIELDS
        : JSON_RENDER_SCHEMA_FORM_INVALID_SCHEMA,
    )
    return (
      <Callout tone="err" title={title || tr(ctx, JSON_RENDER_SCHEMA_FORM_ERROR_TITLE)}>
        <span>{reason}</span>
      </Callout>
    )
  }

  const handleFieldChange = (key: string, nextValue: SchemaFieldDraftValue): void => {
    setDraft((prev) => {
      let nextErrors = prev.fieldErrors
      if (Object.hasOwn(prev.fieldErrors, key)) {
        nextErrors = { ...prev.fieldErrors }
        delete nextErrors[key]
      }
      return {
        ...prev,
        values: { ...prev.values, [key]: nextValue },
        touched: { ...prev.touched, [key]: true },
        fieldErrors: nextErrors,
        summaryError: undefined,
      }
    })
  }

  const submitForm = (): void => {
    if (pending || !hasAction) return
    const result = validateAndBuildSchemaFormPayload(extracted.fields, draft.values, ctx.locale, { touched: draft.touched })
    if (!result.ok) {
      setDraft((prev) => ({ ...prev, fieldErrors: result.fieldErrors, summaryError: result.summary }))
      return
    }
    setDraft((prev) =>
      Object.keys(prev.fieldErrors).length === 0 && prev.summaryError === undefined
        ? prev
        : { ...prev, fieldErrors: {}, summaryError: undefined },
    )
    ctx.runAction(node.props['action'], { ...ctx.scope, $form: result.payload, $value: result.payload }, pendingKey)
  }

  const handleSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    submitForm()
  }

  const handleFormKeyDown = (event: KeyboardEvent<HTMLFormElement>): void => {
    if (event.defaultPrevented) return
    if (event.nativeEvent?.isComposing || event.keyCode === 229 || event.nativeEvent?.keyCode === 229) return
    if (event.key !== 'Enter' || event.altKey || event.shiftKey) return
    if (event.metaKey === event.ctrlKey) return
    event.preventDefault()
    submitForm()
  }

  const buttonText = pending
    ? tr(ctx, JSON_RENDER_INPUT_SUBMITTING)
    : succeeded
      ? tr(ctx, JSON_RENDER_INPUT_SUBMITTED)
      : submitLabel || tr(ctx, JSON_RENDER_INPUT_SUBMIT)

  const formBody = (
    <form className="flex-col gap-3" onSubmit={handleSubmit} onKeyDown={handleFormKeyDown} noValidate>
      <SchemaForm
        fields={extracted.fields}
        values={draft.values}
        onFieldChange={handleFieldChange}
        fieldErrors={draft.fieldErrors}
        disabled={pending}
        size="sm"
        browseNodeId={browseNodeId}
        locale={ctx.locale}
        onNotice={ctx.notify}
      />
      {draft.summaryError !== undefined ? <Callout tone="err">{draft.summaryError}</Callout> : null}
      <div className="jr-schema-form-actions flex-row-md">
        <Button type="submit" variant="primary" size="sm" pending={pending} disabled={!hasAction} icon={succeeded ? 'check' : undefined}>
          {buttonText}
        </Button>
      </div>
    </form>
  )

  return title !== '' || description !== '' ? (
    <Card title={title || undefined} subtitle={description || undefined}>{formBody}</Card>
  ) : (
    formBody
  )
}
