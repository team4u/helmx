import { useEffect, useMemo, useReducer, useState } from 'react'
import { asRecord, parseStrictArray, readEnumValue, readNonEmptyString, usePluginContext, usePluginDoc, usePluginTranslator } from '@helmx/plugin-client'
import type { WorkflowNotifyPolicy, WorkflowRunsSignalDocState } from '../../contracts-types.js'
import { TRIGGERS_COPY as C } from './copy.ts'

const WORKFLOW_PLUGIN_ID = 'builtin:workflow'
export const WORKFLOW_RUN_PAGE_SIZE = 20

export const workflowRunTarget = (id: string) => `screen:${WORKFLOW_PLUGIN_ID}/library?tab=runs&run=${encodeURIComponent(id)}`

export function useWorkflowRunsSignal() {
  return usePluginDoc<WorkflowRunsSignalDocState>('runs-signal', WORKFLOW_PLUGIN_ID)
}

type WorkflowQueryAction = 'preset_list' | 'runs' | 'list'
const QUERY_ERROR = { preset_list: C.presetsError, runs: C.runsError, list: C.payloadCheckError }

export function useWorkflowQuery<T>(
  action: WorkflowQueryAction, input: object | undefined, revision: string | number | undefined, parse: (raw: unknown) => T | undefined,
) {
  const { callAction } = usePluginContext()
  const t = usePluginTranslator()
  const body = input === undefined ? undefined : JSON.stringify(input)
  const [attempt, retry] = useReducer(n => n + 1, 0)
  const key = useMemo(() => ({ action, body, callAction, parse }), [action, body, callAction, parse])
  const request = useMemo(() => ({ key }), [key, revision, attempt])
  const [result, setResult] = useState<{ request: typeof request; data?: T; error?: string }>()

  useEffect(() => {
    if (body === undefined) return
    let active = true
    const read = async () => {
      try {
        const data = parse(await callAction(action, JSON.parse(body), { pluginId: WORKFLOW_PLUGIN_ID }))
        if (active) setResult(data === undefined ? { request, error: 'invalid_response' } : { request, data })
      } catch (error) {
        const code = asRecord(error)?.['code']
        if (active) setResult({ request, error: typeof code === 'string' ? code : 'request_failed' })
      }
    }
    void read()
    return () => { active = false }
  }, [action, body, callAction, parse, request])

  const code = result?.request === request ? result.error : undefined
  const unavailable = code === 'plugin_disabled' || code === 'unknown_plugin' || code === 'unknown_action'
  return {
    data: result?.request.key === key ? result.data : undefined,
    loading: body !== undefined && result?.request !== request,
    error: code ? t(unavailable ? C.workflowUnavailable : QUERY_ERROR[action]) : undefined,
    retry,
  }
}

const NOTIFY_POLICIES = new Set<WorkflowNotifyPolicy>(['always', 'auto', 'never'])

export function parseTriggerPresets(raw: unknown) {
  return parseStrictArray(asRecord(raw)?.['presets'], item => {
    const preset = asRecord(item)
    if (!preset) return undefined
    const id = readNonEmptyString(preset, 'id')
    const name = readNonEmptyString(preset, 'name')
    const workflowName = readNonEmptyString(preset, 'workflowName')
    if (!id || !name || !workflowName) return undefined
    const health = asRecord(preset['health'])?.['status']
    const notify = readEnumValue(preset['notify'], NOTIFY_POLICIES)
    if (preset['notify'] !== undefined && notify === undefined) return undefined
    return {
      id, name, workflowName, notify,
      cwd: readNonEmptyString(preset, 'cwd'),
      nodeId: readNonEmptyString(preset, 'nodeId') ?? 'local',
      confirms: preset['confirmBeforeRun'] === true,
      unavailable: health === 'missing_workflow' || health === 'metadata_error' || health === 'invalid_args',
    }
  })
}

export type TriggerPreset = NonNullable<ReturnType<typeof parseTriggerPresets>>[number]
export const workflowPresetLabel = (preset: TriggerPreset) => `${preset.name} · ${preset.workflowName}`

export function parsePayloadWorkflows(raw: unknown) {
  return parseStrictArray(asRecord(raw)?.['workflows'], item => {
    const workflow = asRecord(item)
    if (!workflow) return undefined
    const name = readNonEmptyString(workflow, 'name')
    if (!name) return undefined
    const properties = asRecord(asRecord(workflow['inputSchema'])?.['properties'])
    return { name, acceptsWebhook: properties !== undefined && Object.hasOwn(properties, 'webhook') }
  })
}

const WORKFLOW_STATUSES = ['running', 'completed', 'failed', 'aborted'] as const
type WorkflowStatus = typeof WORKFLOW_STATUSES[number]

export function parseTriggerWorkflowRuns(raw: unknown) {
  const result = asRecord(raw)
  const runs = parseStrictArray(result?.['runs'], item => {
    const run = asRecord(item)
    if (!run) return undefined
    const id = readNonEmptyString(run, 'id')
    const status = WORKFLOW_STATUSES.find(value => value === run['status'])
    const createdAt = run['createdAt']
    if (!id || !status || typeof createdAt !== 'number' || !Number.isFinite(createdAt)) return undefined
    return {
      id, status, createdAt,
      name: readNonEmptyString(run, 'presetName') ?? readNonEmptyString(run, 'savedName') ?? readNonEmptyString(run, 'name') ?? id,
      error: readNonEmptyString(run, 'error'),
    }
  })
  const total = result?.['total']
  const hasMore = result?.['hasMore']
  return runs && typeof total === 'number' && Number.isSafeInteger(total) && total >= 0 && typeof hasMore === 'boolean'
    ? { runs, total, hasMore }
    : undefined
}

export const WORKFLOW_STATUS_COPY = {
  running: C.statusWorking, completed: C.statusDone, failed: C.statusError, aborted: C.statusAborted,
} satisfies Record<WorkflowStatus, unknown>
