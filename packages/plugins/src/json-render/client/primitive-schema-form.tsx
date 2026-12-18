/** Declarative `SchemaForm` primitive for builtin:json-render (Fast Refresh compliant). */
import { useId, useMemo, type FormEvent, type KeyboardEvent, type ReactNode } from 'react'
import { Button, Callout, Card } from '@helmx/ui'
import {
  SchemaForm, buildSchemaFormInitialState, extractSchemaFormFields, validateAndBuildSchemaFormPayload,
  type SchemaFormDraftValue, type SchemaFormValues,
} from '@helmx/plugin-client'
import { inspectSchemaFieldTree, SPEC_LIMITS } from '../spec-contract.js'
import { JR_COPY } from './copy.ts'
import { asPlainObject, evalIn, evalProp, isComposingKey, propStr, tr, useRemoteSyncedState, type SpecRenderContext } from './primitive-context.ts'
import { InlineActionError, readOnlyTitle } from './control-feedback.tsx'
import type { NormalizedSpecNode } from './spec-normalize.ts'

interface SchemaFormDraftState {
  seedKey: string
  values: SchemaFormValues
  touched: Record<string, boolean>
  fieldErrors: Record<string, string>
  summaryError?: string
  invalidSeed?: boolean
}

const sameSeed = (a: SchemaFormDraftState, b: SchemaFormDraftState): boolean => a.seedKey === b.seedKey

export function SchemaFormImpl({ node, ctx }: { node: NormalizedSpecNode; ctx: SpecRenderContext }): ReactNode {
  const schemaProp = node.props['schema']
  const rawSchema = typeof schemaProp === 'string' ? evalIn<unknown>(schemaProp, ctx.scope) : schemaProp
  const schemaRecord = asPlainObject(rawSchema)
  const schemaIssue = useMemo(() => schemaRecord ? inspectSchemaFieldTree(schemaRecord) : undefined, [schemaRecord])
  const extracted = useMemo(() => schemaIssue ? { supported: false, fields: [], issue: 'unsupported_field_tree' }
    : extractSchemaFormFields(rawSchema, { locale: ctx.locale, maxFields: SPEC_LIMITS.maxSchemaFields, maxDepth: SPEC_LIMITS.maxSchemaDepth }), [rawSchema, schemaIssue, ctx.locale])

  const title = propStr(node, ctx, 'title')
  const description = propStr(node, ctx, 'description')
  const submitLabel = propStr(node, ctx, 'submitLabel')
  const browseNodeId = propStr(node, ctx, 'browseNodeId').trim() || ctx.browseNodeId
  const rawInitialValues = evalProp(node, ctx, 'initialValues')

  const remoteDraft = useMemo<SchemaFormDraftState>(() => {
    if (!extracted.supported) return { seedKey: '', values: {}, touched: {}, fieldErrors: {} }
    const initial = buildSchemaFormInitialState(extracted.fields, rawInitialValues, SPEC_LIMITS.maxSchemaFields)
    const seedKey = JSON.stringify({
      fields: extracted.fields,
      values: initial.values,
      touched: initial.touched,
      invalidFields: initial.invalidFields,
    })
    return { seedKey, values: initial.values, touched: initial.touched, fieldErrors: {}, invalidSeed: initial.invalidFields.length > 0 }
  }, [extracted, rawInitialValues])

  const [draft, setDraft] = useRemoteSyncedState(remoteDraft, sameSeed)
  const pendingKey = useId()
  const pending = ctx.isPending(pendingKey)
  const succeeded = ctx.isSucceeded?.(pendingKey) === true
  const hasAction = node.props['action'] !== undefined
  const readOnly = ctx.readOnly === true
  const actionError = ctx.actionError?.(pendingKey)
  // `bind` stores the validated payload object under a safe top-level key (never for secret-bearing schemas).
  const bindRaw = evalProp(node, ctx, 'bind')
  const bindKey = typeof bindRaw === 'string' && /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(bindRaw) && !['__proto__', 'constructor', 'prototype'].includes(bindRaw) ? bindRaw : undefined

  if (!extracted.supported || draft.invalidSeed) {
    const reason = tr(ctx, draft.invalidSeed ? JR_COPY.schemaFormInvalidSeed : extracted.issue ? JR_COPY.schemaFormUnsupported : schemaRecord?.['type'] === 'object' ? JR_COPY.schemaFormNoFields : JR_COPY.schemaFormInvalid)
    return <Callout tone="err" title={title || tr(ctx, JR_COPY.schemaFormErrorTitle)}><span>{reason}</span></Callout>
  }

  const handleFieldChange = (key: string, nextValue: SchemaFormDraftValue | undefined): void => {
    setDraft((prev) => {
      const prefix = `/${key.replaceAll('~', '~0').replaceAll('/', '~1')}`
      const fieldErrors = Object.fromEntries(Object.entries(prev.fieldErrors).filter(([path]) => path !== key && path !== prefix && !path.startsWith(`${prefix}/`)))
      const values = { ...prev.values }
      if (nextValue === undefined) delete values[key]
      else values[key] = nextValue
      return { ...prev, values, touched: { ...prev.touched, [key]: true }, fieldErrors, summaryError: undefined }
    })
  }

  const submitForm = (): void => {
    if (pending || readOnly || !hasAction) return
    const result = validateAndBuildSchemaFormPayload(extracted.fields, draft.values, ctx.locale, { touched: draft.touched, maxRows: SPEC_LIMITS.maxSchemaFields })
    if (!result.ok) { setDraft((prev) => ({ ...prev, fieldErrors: result.fieldErrors, summaryError: result.summary })); return }
    setDraft((prev) => Object.keys(prev.fieldErrors).length === 0 && prev.summaryError === undefined ? prev : { ...prev, fieldErrors: {}, summaryError: undefined })
    ctx.clearActionError?.(pendingKey)
    if (bindKey !== undefined && ctx.setState !== undefined) ctx.setState(bindKey, result.payload)
    const scope = { ...ctx.scope, $form: result.payload, $value: result.payload }
    if (ctx.runActionAsync !== undefined) {
      void ctx.runActionAsync(node.props['action'], scope, pendingKey)
      return
    }
    ctx.runAction(node.props['action'], scope, pendingKey)
  }

  const handleFormKeyDown = (e: KeyboardEvent<HTMLFormElement>): void => {
    if (!e.defaultPrevented && !isComposingKey(e) && e.key === 'Enter' && !e.altKey && !e.shiftKey && e.metaKey !== e.ctrlKey) {
      e.preventDefault(); submitForm()
    }
  }

  const formBody = (
    <form className="flex-col gap-3" onSubmit={(e: FormEvent<HTMLFormElement>) => { e.preventDefault(); submitForm() }} onKeyDown={handleFormKeyDown} noValidate>
      <SchemaForm
        fields={extracted.fields} values={draft.values} touched={draft.touched} onFieldChange={handleFieldChange} fieldErrors={draft.fieldErrors}
        disabled={pending || readOnly} maxRows={SPEC_LIMITS.maxSchemaFields} size="sm" browseNodeId={browseNodeId} locale={ctx.locale} onNotice={ctx.notify}
      />
      {draft.summaryError !== undefined ? <Callout tone="err">{draft.summaryError}</Callout> : null}
      {actionError !== undefined && <InlineActionError message={actionError} ctx={ctx} pending={pending} onRetry={ctx.retryAction ? () => ctx.retryAction?.(pendingKey) : undefined} />}
      <div className="jr-schema-form-actions flex-row-md">
        {readOnly && <span className="jr-metric-label flex-1">{readOnlyTitle(ctx)}</span>}
        <Button type="submit" variant="primary" size="sm" pending={pending} disabled={!hasAction || readOnly} icon={succeeded ? 'check' : undefined}>
          {pending ? tr(ctx, JR_COPY.inputSubmitting) : succeeded ? tr(ctx, JR_COPY.inputSubmitted) : submitLabel || tr(ctx, JR_COPY.inputSubmit)}
        </Button>
      </div>
    </form>
  )

  return title || description ? <Card title={title || undefined} subtitle={description || undefined}>{formBody}</Card> : formBody
}
