import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { GLOBAL_TEMPLATES_MAX_ITEMS, HelmxError, PROFILE_STARTERS_MAX_ITEMS, type HelmxEvent } from '@helmx/protocol'
import { assembleHelmxEvent } from '../src/runtime/event-validation.js'
import { ProfileService, TemplateService } from '@helmx/platform'
import { useTempDir } from './helpers.js'
import { apiCall } from './helpers/http-api.js'
import { openTestRuntime } from './helpers/runtime-fixture.js'

describe('TemplateService & extended ProfileStarterPrompt', () => {
  it('TemplateService CRUD, atomic reload, validation, 50-item cap, disabled-model preflight, and templates.changed', async (t) => {
    const dir = useTempDir(t, 'helmx-templates-svc-')
    const events: HelmxEvent[] = []
    let blockedModel: string | undefined
    const assertModelEnabled = (providerId: string, modelId: string) => {
      if (blockedModel === `${providerId}/${modelId}`) throw new HelmxError('model_disabled', `Model ${blockedModel} is disabled`, 400)
    }
    const svc = new TemplateService(dir, { publish: (type, payload) => { events.push(assembleHelmxEvent(type, payload, (s) => s)) } })

    assert.deepEqual(await svc.list(), [])
    const saved1 = await svc.save(
      'code-review',
      { label: '  深度评审  ', prompt: '审查目录 {{目录@directory}}，参考 {{模型@model=tier/reviewer}}', model: 'faux/faux-1', thinkingLevel: 'high', modelScope: 'session' },
      { assertModelEnabled },
    )
    assert.deepEqual(saved1, { id: 'code-review', label: '深度评审', prompt: '审查目录 {{目录@directory}}，参考 {{模型@model=tier/reviewer}}', model: 'faux/faux-1', thinkingLevel: 'high', modelScope: 'session' })
    assert.equal(events[0]?.type, 'templates.changed')
    assert.deepEqual(await new TemplateService(dir).list(), [saved1])

    const saved2 = await svc.save('daily-digest', { label: '每日摘要', prompt: '总结今天的工作进展', autoSend: true })
    assert.equal(saved2.autoSend, true)
    const updated1 = await svc.save('code-review', { label: '代码评审 v2', prompt: '检查 {{文件@file}}', autoSend: false })
    assert.deepEqual((await svc.list()).map((i) => i.id), ['code-review', 'daily-digest'])
    assert.deepEqual(updated1, { id: 'code-review', label: '代码评审 v2', prompt: '检查 {{文件@file}}' })

    for (const [id, input, pattern] of [
      ['Bad_ID', { label: 'x', prompt: 'y' }, /validation_error|template id/],
      ['t-bad', { label: '   ', prompt: 'y' }, /label/],
      ['t-bad', { label: 'x', prompt: '   ' }, /prompt/],
      ['t-bad', { label: 'x', prompt: '查 {{topic}}', autoSend: true }, /autoSend cannot be enabled when prompt contains template slots/],
      ['t-bad', { label: 'x', prompt: 'y', model: 'bad-model' }, /model/],
      ['t-bad', { label: 'x', prompt: 'y', thinkingLevel: 'invalid-level' }, /thinkingLevel/],
      ['t-bad', { label: 'x', prompt: 'y', model: 'faux/faux-1', modelScope: 'forever' }, /modelScope/],
      ['t-bad', { label: 'x', prompt: 'y', modelScope: 'session' }, /modelScope requires model or thinkingLevel/],
      ['t-bad', { label: 'x', prompt: 'y', extra: 1 }, /unknown field 'extra'/],
    ] as Array<[string, Record<string, unknown>, RegExp]>) {
      await assert.rejects(() => svc.save(id, input as never), pattern)
    }

    blockedModel = 'faux/disabled'
    await assert.rejects(() => svc.save('t-disabled', { label: 'x', prompt: 'y', model: 'faux/disabled' }, { assertModelEnabled }), (e: unknown) => e instanceof HelmxError && e.code === 'model_disabled')
    blockedModel = undefined

    await assert.rejects(() => svc.delete('does-not-exist'), (e: unknown) => e instanceof HelmxError && e.status === 404 && e.code === 'not_found')
    await svc.delete('daily-digest')
    assert.deepEqual((await svc.list()).map((i) => i.id), ['code-review'])
    assert.equal(events.at(-1)?.type, 'templates.changed')

    for (let i = 1; i < GLOBAL_TEMPLATES_MAX_ITEMS; i++) await svc.save(`tpl-${i}`, { label: `T${i}`, prompt: `P${i}` })
    assert.equal((await svc.list()).length, GLOBAL_TEMPLATES_MAX_ITEMS)
    await assert.rejects(() => svc.save('tpl-overflow', { label: 'Overflow', prompt: 'P' }), new RegExp(`at most ${GLOBAL_TEMPLATES_MAX_ITEMS}`))
    assert.equal((await svc.save('tpl-1', { label: 'T1-updated', prompt: 'P1-updated' })).label, 'T1-updated')
  })

  it('ProfileService persists extended starters and enforces 20-item cap + validation + disabled model guard', async (t) => {
    const profiles = new ProfileService(useTempDir(t, 'helmx-profile-starters-ext-'))
    const hooks = {
      assertModelEnabled: (p: string, m: string) => {
        if (`${p}/${m}` === 'faux/disabled') throw new HelmxError('model_disabled', 'Model is disabled', 400)
      },
    }
    const starters20 = Array.from({ length: PROFILE_STARTERS_MAX_ITEMS }, (_, i) => ({
      label: `模板 ${i + 1}`, prompt: `执行任务 ${i + 1}`,
      ...(i === 0 ? { pinToEmpty: false, autoSend: true, model: 'faux/faux-1', thinkingLevel: 'high', modelScope: 'session' as const } : {}),
    }))
    const created = await profiles.createProfile({ id: 'coder', name: 'Coder', starters: starters20 }, hooks)
    assert.equal(created.starters?.length, PROFILE_STARTERS_MAX_ITEMS)
    assert.deepEqual(created.starters?.[0], { label: '模板 1', prompt: '执行任务 1', pinToEmpty: false, autoSend: true, model: 'faux/faux-1', thinkingLevel: 'high', modelScope: 'session' })
    assert.deepEqual((await profiles.get('coder'))?.starters?.[0], created.starters?.[0])

    await assert.rejects(
      () => profiles.createProfile({ id: 'too-many', starters: Array.from({ length: PROFILE_STARTERS_MAX_ITEMS + 1 }, (_, i) => ({ label: `s${i}`, prompt: 'p' })) }, hooks),
      new RegExp(`at most ${PROFILE_STARTERS_MAX_ITEMS}`),
    )
    await assert.rejects(() => profiles.replaceProfile('coder', { id: 'coder', starters: [{ label: 'x', prompt: 'y', pinToEmpty: 'no' as never }] }, hooks), /pinToEmpty/)
    await assert.rejects(() => profiles.replaceProfile('coder', { id: 'coder', starters: [{ label: 'x', prompt: 'y', model: 'faux/disabled' }] }, hooks), (e: unknown) => e instanceof HelmxError && e.code === 'model_disabled')
    await assert.rejects(() => profiles.replaceProfile('coder', { id: 'coder', starters: [{ label: 'x', prompt: 'y', model: 'faux/faux-1', modelScope: 'invalid' as never }] }, hooks), /modelScope is invalid/)
    await assert.rejects(() => profiles.replaceProfile('coder', { id: 'coder', starters: [{ label: 'x', prompt: 'y', modelScope: 'session' }] }, hooks), /modelScope requires model or thinkingLevel/)
  })

  it('HTTP /api/templates* and core:templates.* actions enforce four-end parity across human/helmx/child conversations', async (t) => {
    const kernel = await openTestRuntime(t, { prefix: 'helmx-templates-runtime-' })

    assert.deepEqual((await apiCall(kernel, 'GET', '/api/templates')).body, [])
    const putRes = await apiCall(kernel, 'PUT', '/api/templates/review-pr', {
      label: 'PR 评审', prompt: '审查目录 {{目录@directory}}', model: 'faux/faux-1', thinkingLevel: 'medium', modelScope: 'session',
    })
    assert.equal(putRes.status, 200)
    assert.deepEqual(putRes.body, { id: 'review-pr', label: 'PR 评审', prompt: '审查目录 {{目录@directory}}', model: 'faux/faux-1', thinkingLevel: 'medium', modelScope: 'session' })
    assert.equal((await apiCall(kernel, 'GET', '/api/templates')).body.length, 1)

    const humanConv = await kernel.conversations.createConversation({ profileId: 'assistant', title: 'Human Top', ownedBy: 'human' })
    const autoConv = await kernel.conversations.createConversation({ profileId: 'assistant', title: 'Automated', ownedBy: 'helmx' })
    const childHumanConv = await kernel.conversations.createConversation({ profileId: 'assistant', title: 'Child Human', ownedBy: 'human', parentConversationId: humanConv.id })

    const listFromAuto = await apiCall(kernel, 'POST', '/api/actions/core%3Atemplates/list', { input: {}, conversationId: autoConv.id })
    assert.equal(listFromAuto.status, 200)
    assert.equal(listFromAuto.body.length, 1)

    for (const [idx, callerConvId] of [autoConv.id, childHumanConv.id, humanConv.id].entries()) {
      const tplId = `quick-note-${idx}`
      const okSave = await apiCall(kernel, 'POST', '/api/actions/core%3Atemplates/save', { input: { id: tplId, label: `笔记 ${idx}`, prompt: '记录 {{内容}}' }, conversationId: callerConvId })
      assert.equal(okSave.status, 200)
      assert.equal(okSave.body.id, tplId)
      const okDel = await apiCall(kernel, 'POST', '/api/actions/core%3Atemplates/delete', { input: { id: tplId }, conversationId: callerConvId })
      assert.equal(okDel.status, 200)
      assert.deepEqual(okDel.body, { ok: true })
    }

    const missingDel = await apiCall(kernel, 'DELETE', '/api/templates/non-existent')
    assert.equal(missingDel.status, 404)
    assert.equal(missingDel.code, 'not_found')
    const delRes = await apiCall(kernel, 'DELETE', '/api/templates/review-pr')
    assert.equal(delRes.status, 200)
    assert.deepEqual(delRes.body, { ok: true })
  })
})
