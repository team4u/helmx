import { useEffect, useMemo, useState } from 'react'
import { PROFILE_RESOURCE_PICKER_SLOT, RESOURCE_MAX_ITEMS, resourceNameKey, suggestResourceNames, isAbsoluteTargetPath, type ContextReference, type ResourcePointer } from '@helmx/protocol/browser'
import { Button, Callout, ConfirmDialog, Field, Input, ModalDialog, SegmentedControl, Select, Stack, useKeepAliveCleanup } from '@helmx/ui'
import { nodeIssue } from '../conversation-context.js'
import { useHostNodes, usePlugins } from '../conversation-hooks.js'
import { usePluginLocale } from '../i18n.js'
import { PluginSlot } from '../plugin-slot.js'
import { DirectoryInput } from './DirectoryInput.js'
import { usePluginClientHost } from '../host-port.js'
import { buildNodeSelectOptions, resolveSchemaFieldCopy } from './schema-field-model.js'

type Named = { id: string; name: string }
type ReferenceChoice = { reference: ContextReference }
const newId = () => crypto.getRandomValues(new Uint32Array(4)).join('-')

/** The picker can contribute additional selection types without adding them to profile resources. */
export interface ResourceEditorDialogProps<R extends Named = never, C extends object = never> {
  resources: readonly (ResourcePointer | NoInfer<R>)[]
  item?: ResourcePointer | NoInfer<R>
  picker?: { target: string; label: string; unavailable: string }
  extra?: {
    is: (item: ResourcePointer | R) => item is R
    choice: (item: R) => C
    describe: (choice: C) => { label: string; hint: string; key: string }
    resource: (choice: C, fields: Named) => R
    pickerProps: (others: C[]) => Record<string, unknown>
  }
  allowWorkspace?: boolean | 'only'
  onDirtyChange?: (dirty: boolean) => void
  pending?: boolean
  readOnly?: boolean
  error?: string | null
  removeDescription?: string
  closeWatcher?: boolean
  submitLabel?: string
  onClose: () => void
  onChange: (resources: (ResourcePointer | R)[]) => void
}

export function ResourceEditorDialog<R extends Named = never, C extends object = never>({
  resources, item, extra, picker, allowWorkspace = true, onDirtyChange, pending, readOnly, error, removeDescription, closeWatcher, submitLabel, onClose, onChange,
}: ResourceEditorDialogProps<R, C>) {
  const locale = usePluginLocale()
  const t = (en: string, zh: string) => locale === 'zh-CN' ? zh : en
  const nodes = useHostNodes()
  const host = usePluginClientHost()
  usePlugins()
  const target = picker?.target ?? PROFILE_RESOURCE_PICKER_SLOT
  const provider = host.slots.collectItems(target, undefined)[0]?.pluginId
  const common = (r: ResourcePointer | R): r is ResourcePointer => !extra?.is(r)
  const original = item && common(item) ? item : undefined
  const [kind, setKind] = useState<ResourcePointer['kind']>(original?.kind ?? (item ? 'reference' : allowWorkspace ? 'workspace' : 'file'))
  const [name, setName] = useState(item?.name ?? '')
  const [node, setNode] = useState(original && original.kind !== 'reference' ? original.nodeId : '')
  const [path, setPath] = useState(original?.kind === 'workspace' ? original.cwd : original?.kind === 'file' ? original.path : '')
  const [choices, setChoices] = useState<(ReferenceChoice | C)[]>(() => item && extra?.is(item) ? [extra.choice(item)]
    : original?.kind === 'reference' ? [{ reference: original.reference }] : [])
  const others = useMemo(() => resources.filter(r => r.id !== item?.id), [resources, item])
  const [selectionValid, setSelectionValid] = useState(false)
  const disabledIds = useMemo(() => others.flatMap(r => !extra?.is(r) && 'reference' in r && r.reference.provider === provider
    ? [r.reference.id] : []), [extra, others, provider])
  const pickerProps = useMemo(() => extra?.pickerProps(others.filter(extra.is).map(extra.choice)), [extra, others])
  const [removing, setRemoving] = useState(false)
  const workspace = kind === 'workspace'
  const reference = kind === 'reference'
  const issue = !reference && node ? nodeIssue(nodes, node, t) : undefined
  const choice = choices.length === 1 ? choices[0] : undefined
  const available = RESOURCE_MAX_ITEMS - resources.length
  const remaining = Math.max(0, available - choices.length)
  const overLimit = !item && (reference ? choices.length : 1) > available
  const existing = others.map(r => r.name)
  const describe = (c: ReferenceChoice | C) => 'reference' in c
    ? { label: c.reference.label, hint: c.reference.hint ?? c.reference.id, key: JSON.stringify([c.reference.provider, c.reference.id]) }
    : extra!.describe(c)
  const suggested = reference && !overLimit ? suggestResourceNames(existing, choices.map(c => describe(c).label)) : []
  const display = name.trim() || (reference ? suggested[0] : path.trim().split(/[\\/]/).filter(Boolean).at(-1)?.slice(0, 120))
  const duplicate = display && existing.some(n => resourceNameKey(n) === resourceNameKey(display))
  const originalChoice = item && extra?.is(item) ? extra.choice(item) : original?.kind === 'reference' ? original : undefined
  const selectionChanged = choice && originalChoice && describe(choice).key !== describe(originalChoice).key
  const changed = !item || display !== item.name || (original && original.kind !== 'reference'
    ? node !== original.nodeId || path.trim() !== (original.kind === 'workspace' ? original.cwd : original.path) : selectionChanged)
  const compatible = provider && choices.every(c => !('reference' in c) || c.reference.provider === provider)
  const canPick = compatible && (!original || original.kind !== 'reference' || original.reference.provider === provider)
  const invalidPath = !!path.trim() && (!isAbsoluteTargetPath(path.trim()) || path.split(/[\\/]/).includes('..') || path.trim().length > 2048)
  const valid = !readOnly && !!display && !!changed && !overLimit && !duplicate && (reference
    ? (item ? !!choice : choices.length > 0) && (canPick ? selectionValid : !!item && !selectionChanged)
    : !!node && !issue && !!path.trim() && !invalidPath)
  const submit = () => {
    if (!valid || pending || !display) return
    const items: (ResourcePointer | R)[] = reference
      ? choices.map((c, i) => {
          const fields = { id: item?.id ?? newId(), name: choice ? display : suggested[i]! }
          return 'reference' in c ? { ...fields, kind: 'reference', reference: c.reference } : extra!.resource(c, fields)
        })
      : [workspace ? { id: item?.id ?? newId(), name: display, kind, nodeId: node, cwd: path.trim() }
        : { id: item?.id ?? newId(), name: display, kind, nodeId: node, path: path.trim() }]
    onChange(item ? resources.map(r => r.id === item.id ? items[0]! : r) : [...resources, ...items])
  }
  const dirty = item ? !!changed : !!(name || node || path || choices.length)
  useEffect(() => { onDirtyChange?.(dirty) }, [dirty, onDirtyChange])
  useKeepAliveCleanup(() => onDirtyChange?.(false))
  const [discard, setDiscard] = useState(false)
  const close = () => onDirtyChange && dirty ? setDiscard(true) : onClose()
  const remove = t('Remove resource', '移除资料')
  return <ModalDialog open closeWatcher={closeWatcher} initialFocus="first-field" onClose={close} closeDisabled={pending}
    title={item?.name ?? (allowWorkspace === 'only' ? t('Add working directory', '添加工作目录') : t('Add resource', '添加资料'))} onSubmit={valid ? submit : undefined}
    footer={<>
      {item && !readOnly && <Button variant="danger" size="sm" disabled={pending} onClick={() => setRemoving(true)}>{remove}</Button>}
      <div className="flex-1" />
      <Button size="sm" variant="ghost" onClick={close} disabled={pending}>{t('Cancel', '取消')}</Button>
      <Button size="sm" variant="primary" disabled={!valid} pending={pending} onClick={submit}>{submitLabel ?? t('Save', '保存')}</Button>
    </>}>
    {error && <Callout tone="err">{error}</Callout>}
    <Stack gap="md" inert={pending || readOnly}>
      {!item && allowWorkspace !== 'only' && (allowWorkspace || provider) && <SegmentedControl<ResourcePointer['kind']> value={kind} aria-label={t('Resource type', '资料类型')}
        onValueChange={next => { setKind(next); setName(''); setPath(''); setChoices([]) }} items={[
          ...(allowWorkspace ? [{ value: 'workspace' as const, label: t('Directory', '工作目录') }] : []),
          { value: 'file', label: t('File', '文件') },
          ...(provider ? [{ value: 'reference' as const, label: picker?.label ?? t('Reference', '引用') }] : []),
        ]} />}
      {!reference && <>
        <Field required label={t('Node', '节点')} error={issue}>
          <Select value={node} searchable placeholder={t('Choose a node', '选择节点')} disabled={!nodes}
            options={buildNodeSelectOptions(nodes ?? [], node, resolveSchemaFieldCopy(locale), { allowUnset: false })}
            onChange={e => { setNode(e.target.value); setPath('') }} />
        </Field>
        <Field required label={workspace ? t('Working directory', '工作目录') : t('File path', '文件路径')}
          error={invalidPath ? t('Enter an absolute path of up to 2048 characters without “..”.', '请输入不含「..」且不超过 2048 字符的绝对路径。') : undefined}>
          <DirectoryInput key={node} value={path} onChange={setPath} nodeId={node} mode={workspace ? 'directory' : 'file'} disabled={!node || !!issue} />
        </Field>
      </>}
      {reference && !canPick && <Callout tone="warn">{picker?.unavailable ?? t('Reference picker unavailable.', '引用选择器不可用。')}</Callout>}
      {reference && canPick && <PluginSlot key={provider} ownerPluginId={target.split('/')[0]} name={target} mode="single"
        slotProps={{
          ...pickerProps, multiple: !item, disabledIds, disabledReason: t('Already added', '已添加'), value: choices,
          onValidityChange: setSelectionValid,
          onChange: (next: (ReferenceChoice | C)[]) => { setChoices(next); if (!item) setName('') },
        }} />}
      {reference && !item && <div className="flex-row">
        <span className="text-muted tabular-nums flex-1" role="status">{t(`${choices.length} selected · ${remaining} remaining`, `已选 ${choices.length} 项 · 剩余 ${remaining} 项`)}</span>
        {!!choices.length && <Button size="xs" variant="ghost" onClick={() => { setChoices([]); setName('') }}>{t('Clear selection', '清空选择')}</Button>}
      </div>}
      {overLimit && <Callout tone="warn"><span role="alert">{t(`Limit of ${RESOURCE_MAX_ITEMS} resources. You can add ${available} more.`, `资料最多 ${RESOURCE_MAX_ITEMS} 项，还可添加 ${available} 项。`)}</span></Callout>}
      {(!reference || choice) && <Field label={t('Display name', '显示名称')} hint={choice && describe(choice).hint}
        error={duplicate ? t('This name is already in use.', '该名称已被使用。') : undefined}>
        <Input value={name} maxLength={120} placeholder={display} onChange={e => setName(e.target.value)} />
      </Field>}
    </Stack>
    <ConfirmDialog danger open={discard} onOpenChange={setDiscard} title={t('Discard resource edits?', '放弃资料修改？')}
      description={t('Unsaved changes to this resource will be lost.', '此资料的未保存修改将丢失。')}
      confirmText={t('Discard', '放弃修改')} cancelText={t('Cancel', '取消')} onConfirm={onClose} />
    {item && !readOnly && <ConfirmDialog danger open={removing} onOpenChange={setRemoving} title={remove}
      description={removeDescription ?? t('The source will be kept.', '原始资料会保留。')} confirmText={t('Remove', '移除')} cancelText={t('Cancel', '取消')}
      onConfirm={() => { setRemoving(false); onChange(others) }} />}
  </ModalDialog>
}
