/**
 * Global prompt templates (`TemplateService`, `/api/templates*`, `core:templates.*`)
 * and extended `ProfileStarterPrompt` (`pinToEmpty`, `model`, `thinkingLevel`, 20-item cap) tests.
 */
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  GLOBAL_TEMPLATES_MAX_ITEMS,
  HelmxError,
  PROFILE_STARTERS_MAX_ITEMS,
  type HelmxEvent,
} from '@helmx/protocol'
import { handleApi } from '../src/http/routes.js'
import { assembleHelmxEvent } from '../src/runtime/event-validation.js'
import { KernelRuntime } from '../src/runtime/index.js'
import { ProfileService, TemplateService } from '../src/services/index.js'
import {
  createManagedGuardedProfile,
  replaceManagedGuardedProfile,
} from '../src/services/profile-service.js'
import { cleanupDir, makeFauxModels, makeTempDir } from './helpers.js'

async function apiCall(
  kernel: KernelRuntime,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; code?: string; body: any }> {
  try {
    const response = await handleApi(
      new Request(`http://hub${path}`, {
        method,
        ...(body === undefined
          ? {}
          : {
              body: JSON.stringify(body),
              headers: { 'content-type': 'application/json' },
            }),
      }),
      kernel as never,
    )
    const parsed = (await response.json().catch(() => undefined)) as any
    return { status: response.status, code: parsed?.error?.code, body: parsed }
  } catch (error) {
    if (error instanceof HelmxError) {
      return {
        status: error.status,
        code: error.code,
        body: { error: { code: error.code, message: error.message, details: error.details } },
      }
    }
    throw error
  }
}

describe('TemplateService & extended ProfileStarterPrompt', { timeout: 60_000 }, () => {
  it('TemplateService CRUD, atomic reload, validation, 50-item cap, disabled-model preflight, and templates.changed event', { timeout: 60_000 }, async (t) => {
    const dir = await makeTempDir('helmx-templates-svc-')
    t.after(() => cleanupDir(dir), { timeout: 60_000 })

    const events: HelmxEvent[] = []
    let blockedModel: string | undefined
    const assertModelEnabled = (providerId: string, modelId: string): void => {
      const full = `${providerId}/${modelId}`
      if (blockedModel !== undefined && full === blockedModel) {
        throw new HelmxError('model_disabled', `Model ${full} is disabled`, 400)
      }
    }
    const svc = new TemplateService(dir, {
      publish: (type, payload) => {
        events.push(assembleHelmxEvent(type, payload, (s) => s))
      },
    })

    assert.deepEqual(await svc.list(), [])

    const saved1 = await svc.save(
      'code-review',
      {
        label: '  深度评审  ',
        prompt: '审查目录 {{目录@directory}}，参考 {{模型@model=tier/reviewer}}',
        model: 'faux/faux-1',
        thinkingLevel: 'high',
        modelScope: 'session',
      },
      { assertModelEnabled },
    )
    assert.deepEqual(saved1, {
      id: 'code-review',
      label: '深度评审',
      prompt: '审查目录 {{目录@directory}}，参考 {{模型@model=tier/reviewer}}',
      model: 'faux/faux-1',
      thinkingLevel: 'high',
      modelScope: 'session',
    })
    assert.equal(events.length, 1)
    assert.equal(events[0]?.type, 'templates.changed')

    // Survives fresh service instance (persisted atomically to <dataDir>/templates.json)
    const reloaded = new TemplateService(dir)
    assert.deepEqual(await reloaded.list(), [saved1])

    // Update in place preserves order and strips omitted optional fields
    const saved2 = await svc.save('daily-digest', {
      label: '每日摘要',
      prompt: '总结今天的工作进展',
    })
    const updated1 = await svc.save('code-review', {
      label: '代码评审 v2',
      prompt: '检查 {{文件@file}}',
    })
    assert.deepEqual(
      (await svc.list()).map((item) => item.id),
      ['code-review', 'daily-digest'],
    )
    assert.deepEqual(updated1, { id: 'code-review', label: '代码评审 v2', prompt: '检查 {{文件@file}}' })
    assert.equal(saved2.id, 'daily-digest')

    // Validation rejections
    await assert.rejects(() => svc.save('Bad_ID', { label: 'x', prompt: 'y' }), /validation_error|template id/)
    await assert.rejects(() => svc.save('t-bad', { label: '   ', prompt: 'y' }), /label/)
    await assert.rejects(() => svc.save('t-bad', { label: 'x', prompt: '   ' }), /prompt/)
    await assert.rejects(() => svc.save('t-bad', { label: 'x', prompt: 'y', model: 'bad-model' }), /model/)
    await assert.rejects(
      () => svc.save('t-bad', { label: 'x', prompt: 'y', thinkingLevel: 'invalid-level' }),
      /thinkingLevel/,
    )
    await assert.rejects(
      () => svc.save('t-bad', { label: 'x', prompt: 'y', model: 'faux/faux-1', modelScope: 'forever' as never }),
      /modelScope/,
    )
    await assert.rejects(
      () => svc.save('t-bad', { label: 'x', prompt: 'y', modelScope: 'session' }),
      /modelScope requires model or thinkingLevel/,
    )
    await assert.rejects(
      () => svc.save('t-bad', { label: 'x', prompt: 'y', extra: 1 } as never),
      /unknown field 'extra'/,
    )

    // Disabled model preflight
    blockedModel = 'faux/disabled'
    await assert.rejects(
      () => svc.save('t-disabled', { label: 'x', prompt: 'y', model: 'faux/disabled' }, { assertModelEnabled }),
      (err: unknown) => err instanceof HelmxError && err.code === 'model_disabled',
    )
    blockedModel = undefined

    // Delete missing returns 404 not_found; delete existing removes item and publishes removed event
    await assert.rejects(
      () => svc.delete('does-not-exist'),
      (err: unknown) => err instanceof HelmxError && err.status === 404 && err.code === 'not_found',
    )
    await svc.delete('daily-digest')
    assert.deepEqual(
      (await svc.list()).map((item) => item.id),
      ['code-review'],
    )
    const lastEvt = events[events.length - 1]
    assert.equal(lastEvt?.type, 'templates.changed')

    // Enforces GLOBAL_TEMPLATES_MAX_ITEMS (50) on new items, still allows updating existing at cap
    for (let i = 1; i < GLOBAL_TEMPLATES_MAX_ITEMS; i += 1) {
      await svc.save(`tpl-${i}`, { label: `T${i}`, prompt: `P${i}` })
    }
    assert.equal((await svc.list()).length, GLOBAL_TEMPLATES_MAX_ITEMS)
    await assert.rejects(
      () => svc.save('tpl-overflow', { label: 'Overflow', prompt: 'P' }),
      new RegExp(`at most ${GLOBAL_TEMPLATES_MAX_ITEMS}`),
    )
    const updatedAtCap = await svc.save('tpl-1', { label: 'T1-updated', prompt: 'P1-updated' })
    assert.equal(updatedAtCap.label, 'T1-updated')
  })

  it('ProfileService persists starter pinToEmpty, model, thinkingLevel and enforces 20-item cap + disabled model guard', { timeout: 60_000 }, async (t) => {
    const dir = await makeTempDir('helmx-profile-starters-ext-')
    t.after(() => cleanupDir(dir), { timeout: 60_000 })

    const profiles = new ProfileService(dir)
    const hooks = {
      assertModelEnabled: (providerId: string, modelId: string) => {
        if (`${providerId}/${modelId}` === 'faux/disabled') {
          throw new HelmxError('model_disabled', 'Model is disabled', 400)
        }
      },
    }

    const starters20 = Array.from({ length: PROFILE_STARTERS_MAX_ITEMS }, (_, i) => ({
      label: `模板 ${i + 1}`,
      prompt: `执行任务 ${i + 1}`,
      ...(i === 0 ? { pinToEmpty: false, model: 'faux/faux-1', thinkingLevel: 'high', modelScope: 'session' as const } : {}),
    }))

    const created = await createManagedGuardedProfile(
      profiles,
      { id: 'coder', name: 'Coder', starters: starters20 },
      hooks,
    )
    assert.equal(created.starters?.length, PROFILE_STARTERS_MAX_ITEMS)
    assert.deepEqual(created.starters?.[0], {
      label: '模板 1',
      prompt: '执行任务 1',
      pinToEmpty: false,
      model: 'faux/faux-1',
      thinkingLevel: 'high',
      modelScope: 'session',
    })

    const loaded = await profiles.get('coder')
    assert.deepEqual(loaded?.starters?.[0], created.starters?.[0])

    // 21 items rejected
    await assert.rejects(
      () =>
        createManagedGuardedProfile(
          profiles,
          {
            id: 'too-many',
            starters: Array.from({ length: PROFILE_STARTERS_MAX_ITEMS + 1 }, (_, i) => ({
              label: `s${i}`,
              prompt: 'p',
            })),
          },
          hooks,
        ),
      new RegExp(`at most ${PROFILE_STARTERS_MAX_ITEMS}`),
    )

    // Invalid field types and disabled starter model rejected
    await assert.rejects(
      () =>
        replaceManagedGuardedProfile(
          profiles,
          'coder',
          { id: 'coder', starters: [{ label: 'x', prompt: 'y', pinToEmpty: 'no' as never }] },
          hooks,
        ),
      /pinToEmpty/,
    )
    await assert.rejects(
      () =>
        replaceManagedGuardedProfile(
          profiles,
          'coder',
          { id: 'coder', starters: [{ label: 'x', prompt: 'y', model: 'faux/disabled' }] },
          hooks,
        ),
      (err: unknown) => err instanceof HelmxError && err.code === 'model_disabled',
    )
    await assert.rejects(
      () =>
        replaceManagedGuardedProfile(
          profiles,
          'coder',
          { id: 'coder', starters: [{ label: 'x', prompt: 'y', model: 'faux/faux-1', modelScope: 'invalid' as never }] },
          hooks,
        ),
      /modelScope is invalid/,
    )
    await assert.rejects(
      () =>
        replaceManagedGuardedProfile(
          profiles,
          'coder',
          { id: 'coder', starters: [{ label: 'x', prompt: 'y', modelScope: 'session' }] },
          hooks,
        ),
      /modelScope requires model or thinkingLevel/,
    )
  })

  it('HTTP /api/templates* and core:templates.* actions enforce four-end parity and host governance scope', { timeout: 60_000 }, async (t) => {
    const dir = await makeTempDir('helmx-templates-runtime-')
    const { models } = makeFauxModels()
    const kernel = await KernelRuntime.open({
      dataDir: join(dir, 'data'),
      cwd: dir,
      model: 'faux/faux-1',
      models,
    })
    // One hook, kernel first: node:test runs after hooks in registration order and skips the rest
    // once one throws; on Windows an open kernel's sqlite/WAL handles make cleanupDir fail (EBUSY/
    // EPERM), which would fail the test after its body passed and leave the kernel open — its
    // ref'ed handles then hang the shard until the suite timeout (no spec summary).
    t.after(async () => {
      try {
        await kernel.close()
      } finally {
        await cleanupDir(dir)
      }
    }, { timeout: 60_000 })

    // HTTP CRUD round-trip
    const initialList = await apiCall(kernel, 'GET', '/api/templates')
    assert.equal(initialList.status, 200)
    assert.deepEqual(initialList.body, [])

    const putRes = await apiCall(kernel, 'PUT', '/api/templates/review-pr', {
      label: 'PR 评审',
      prompt: '审查目录 {{目录@directory}}',
      model: 'faux/faux-1',
      thinkingLevel: 'medium',
      modelScope: 'session',
    })
    assert.equal(putRes.status, 200)
    assert.deepEqual(putRes.body, {
      id: 'review-pr',
      label: 'PR 评审',
      prompt: '审查目录 {{目录@directory}}',
      model: 'faux/faux-1',
      thinkingLevel: 'medium',
      modelScope: 'session',
    })

    const listAfterPut = await apiCall(kernel, 'GET', '/api/templates')
    assert.equal(listAfterPut.status, 200)
    assert.equal(listAfterPut.body.length, 1)

    // core:templates.list is public idempotent read (accessible from both human and automated conversations)
    const humanConv = await kernel.conversations.createConversation({
      profileId: 'assistant',
      title: 'Human Top',
      ownedBy: 'human',
    })
    const autoConv = await kernel.conversations.createConversation({
      profileId: 'assistant',
      title: 'Automated',
      ownedBy: 'helmx',
    })
    const childHumanConv = await kernel.conversations.createConversation({
      profileId: 'assistant',
      title: 'Child Human',
      ownedBy: 'human',
      parentConversationId: humanConv.id,
    })

    const listFromAuto = await apiCall(kernel, 'POST', '/api/actions/core%3Atemplates/list', {
      input: {},
      conversationId: autoConv.id,
    })
    assert.equal(listFromAuto.status, 200)
    assert.equal(listFromAuto.body.length, 1)

    // Governance scope guard: save/delete blocked in ownedBy:'helmx' and child conversations
    for (const blockedConvId of [autoConv.id, childHumanConv.id]) {
      const blockedSave = await apiCall(kernel, 'POST', '/api/actions/core%3Atemplates/save', {
        input: { id: 'blocked', label: 'Blocked', prompt: 'nope' },
        conversationId: blockedConvId,
      })
      assert.equal(blockedSave.status, 403, `core:templates.save must be blocked in conv #${blockedConvId}`)

      const blockedDelete = await apiCall(kernel, 'POST', '/api/actions/core%3Atemplates/delete', {
        input: { id: 'review-pr' },
        conversationId: blockedConvId,
      })
      assert.equal(blockedDelete.status, 403, `core:templates.delete must be blocked in conv #${blockedConvId}`)
    }

    // Allowed in top-level ownedBy:'human' conversation
    const okSave = await apiCall(kernel, 'POST', '/api/actions/core%3Atemplates/save', {
      input: { id: 'quick-note', label: '速记', prompt: '记录 {{内容}}' },
      conversationId: humanConv.id,
    })
    assert.equal(okSave.status, 200)
    assert.equal(okSave.body.id, 'quick-note')

    const okDelete = await apiCall(kernel, 'POST', '/api/actions/core%3Atemplates/delete', {
      input: { id: 'quick-note' },
      conversationId: humanConv.id,
    })
    assert.equal(okDelete.status, 200)
    assert.deepEqual(okDelete.body, { ok: true })

    // HTTP DELETE missing -> 404
    const missingDelete = await apiCall(kernel, 'DELETE', '/api/templates/non-existent')
    assert.equal(missingDelete.status, 404)
    assert.equal(missingDelete.code, 'not_found')

    // HTTP DELETE existing -> 200
    const delRes = await apiCall(kernel, 'DELETE', '/api/templates/review-pr')
    assert.equal(delRes.status, 200)
    assert.deepEqual(delRes.body, { ok: true })
  })
})
