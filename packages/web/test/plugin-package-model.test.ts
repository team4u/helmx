/**
 * 插件包管理纯函数模型测试 (plugin-package-model)：
 * 来源识别、受管来源展示、doctor 检查与提取、HTTP 错误诊断与双语更新摘要。
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { PluginDoctorReport, PluginPackageSource, PluginSummary, PluginUpdateResult } from '@helmx/protocol'
import {
  buildDoctorCheckItems,
  detectPluginSourceKind,
  extractDoctorReport,
  formatBatchUpdateSummary,
  formatInstalledAt,
  formatUpdateResultDetail,
  isGitSource,
  isInstallSourceSubmittable,
  isLocalSource,
  isNpmSource,
  listManagedPlugins,
  pluginPackageErrorText,
  pluginSourceBadgeLabel,
  pluginSourceDisplayText,
  pluginToggleErrorText,
} from '../src/plugins/plugin-package-model.js'
import { ApiClientError } from '../src/lib/api.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { makePlugin } from './helpers/fixtures.js'

const enT = createWebTranslator('en')
const zhT = createWebTranslator('zh-CN')
const npmSource: PluginPackageSource = { kind: 'npm', raw: 'npm:pkg@1.0.0', spec: 'pkg@1.0.0' }
const gitSource: PluginPackageSource = { kind: 'git', raw: 'git:https://github.com/u/r.git@dev', repo: 'https://github.com/u/r.git', ref: 'dev' }
const localSource: PluginPackageSource = { kind: 'local', raw: '/abs/path', path: '/abs/path' }

test('启停与包管理的在途任务冲突保留处置说明、错误码和内核任务诊断', () => {
  const message = 'Plugin ext-sync still has 2 live task(s) (sync-notes, export-report); refusing disable/unregister'
  const error = new ApiClientError('plugin_has_live_tasks', message, 409, { activeTasks: ['sync-notes', 'export-report'] })
  const detail = `plugin_has_live_tasks: ${message}`
  const english = `The plugin has live tasks. Wait for them to finish or abort them, then retry. ${detail}`
  const chinese = `插件存在在途任务。请等待任务结束或中止后再试。${detail}`
  assert.equal(pluginToggleErrorText(error, enT), english)
  assert.equal(pluginToggleErrorText(error, zhT), chinese)
  assert.equal(pluginPackageErrorText(error, 'Uninstall', enT), `Uninstall failed: ${english}`)
  assert.equal(pluginPackageErrorText(error, '卸载', zhT), `卸载失败：${chinese}`)
})

test('来源识别、徽章文案与时间格式化（en / zh-CN）', () => {
  const enCases: Array<[string, { kind: string; label: string }]> = [
    ['npm:@scope/pkg@1.0.0', { kind: 'npm', label: 'npm package' }],
    ['npm:helmx-plugin-foo@^1.2.0', { kind: 'npm', label: 'npm package' }],
    ['  npm:plain-pkg  ', { kind: 'npm', label: 'npm package' }],
    ['git:https://github.com/user/repo.git@dev', { kind: 'git', label: 'Git repository' }],
    ['https://github.com/user/helmx-plugin-foo.git', { kind: 'git', label: 'Git repository' }],
    ['https://github.com/user/repo', { kind: 'git', label: 'Git repository' }],
    ['https://github.com/user/repo.git#v2.1.0', { kind: 'git', label: 'Git repository' }],
    ['/root/plugins/foo', { kind: 'local', label: 'Local path' }],
    ['C:\\plugins\\foo', { kind: 'local', label: 'Local path' }],
    ['./relative/plugin', { kind: 'local', label: 'Local path' }],
    ['../sibling/plugin', { kind: 'local', label: 'Local path' }],
    ['', { kind: 'unknown', label: '' }],
    ['not-a-source', { kind: 'unknown', label: 'Unrecognized' }],
  ]
  for (const [raw, expected] of enCases) assert.deepEqual(detectPluginSourceKind(raw, enT), expected)

  assert.deepEqual(detectPluginSourceKind('npm:pkg@1.0.0', zhT), { kind: 'npm', label: 'npm 包' })
  assert.deepEqual(detectPluginSourceKind('git:user/repo', zhT), { kind: 'git', label: 'Git 仓库' })
  assert.deepEqual(detectPluginSourceKind('/abs/path', zhT), { kind: 'local', label: '本地路径' })
  assert.deepEqual(detectPluginSourceKind('bad', zhT), { kind: 'unknown', label: '无法识别' })

  assert.deepEqual([isNpmSource('npm:pkg'), isNpmSource('npm:'), isNpmSource('npmx:pkg')], [true, false, false])
  assert.deepEqual([isGitSource('git:user/repo@main'), isGitSource('git:user/repo'), isGitSource('https://example.com/just-a-page')], [true, true, true])
  assert.equal(isLocalSource('plugins/foo'), false)
  assert.deepEqual(
    ['npm:pkg@1.0.0', 'git:https://x.git@main', '/abs/path', 'garbage', ''].map(isInstallSourceSubmittable),
    [true, true, true, false, false],
  )

  assert.equal(pluginSourceBadgeLabel(npmSource, enT), 'npm')
  assert.equal(pluginSourceBadgeLabel(gitSource, enT), 'git')
  assert.equal(pluginSourceBadgeLabel(localSource, enT), 'Local')
  assert.equal(pluginSourceBadgeLabel(localSource, zhT), '本地')
  assert.equal(pluginSourceDisplayText(npmSource), 'npm:pkg@1.0.0')
  assert.equal(pluginSourceDisplayText(gitSource), 'git:https://github.com/u/r.git@dev')

  for (const bad of [0, Number.NaN, -5]) assert.equal(formatInstalledAt(bad), '')
  assert.match(formatInstalledAt(Date.UTC(2026, 0, 15, 8, 30, 0)), /2026/)
})

test('doctor 条目化、extractDoctorReport 严格形状校验、错误文案与更新摘要', () => {
  const report: PluginDoctorReport = {
    dir: '/plugins/foo', requestedId: 'foo', ok: false,
    checks: [
      { id: 'manifest', label: '清单检查' },
      { id: 'backend', label: '后端加载', error: { code: 'entry_missing', message: 'dist/index.js 不存在' } },
      { id: 'register', label: '真实注册', error: { code: 'define_invalid', message: 'definePlugin 返回形状不合法' } },
    ],
  }
  const items = buildDoctorCheckItems(report)
  assert.deepEqual(items.map((i) => [i.id, i.ok, i.errorText]), [
    ['manifest', true, ''],
    ['backend', false, 'entry_missing: dist/index.js 不存在'],
    ['register', false, 'define_invalid: definePlugin 返回形状不合法'],
  ])

  const err422 = new ApiClientError('plugin_package_doctor_failed', '预检失败', 422, {
    source: { kind: 'local', raw: '/plugins/foo', path: '/plugins/foo' },
    staging: '/data/plugins/.staging/xxx',
    report: { dir: '/data/plugins/.staging/xxx', ok: false, checks: report.checks.slice(0, 2) },
  })
  const extracted = extractDoctorReport(err422)
  assert.ok(extracted && !extracted.ok && extracted.checks.length === 2 && extracted.checks[1]?.error?.code === 'entry_missing')

  const valid = { dir: '/p', ok: true, checks: [{ id: 'manifest', label: '清单检查' }] }
  for (const invalid of [
    new ApiClientError('x', 'x', 422, { doctor: valid }),
    { doctor: valid },
    { details: { doctor: valid } },
    new ApiClientError('x', 'x', 422, { report: { ok: false } }),
    new ApiClientError('x', 'x', 422, { report: { dir: '/p', ok: 'yes', checks: [] } }),
    new ApiClientError('x', 'x', 422, { report: { dir: '/p', ok: true, checks: 'nope' } }),
    new ApiClientError('x', 'x', 422, { report: { dir: '/p', ok: false, checks: [{ id: 'm', label: '清单', error: { code: 1, message: 'x' } }] } }),
    new ApiClientError('x', 'x', 422, { report: [1, 2] }),
    new Error('plain'), null, undefined,
  ]) {
    assert.equal(extractDoctorReport(invalid), null)
  }

  // 错误诊断文案
  assert.match(pluginPackageErrorText(new Error('boom'), 'Update', enT), /Update failed: boom/)
  assert.match(pluginPackageErrorText('strange', 'Install', enT), /Install failed/)
  assert.equal(pluginPackageErrorText(new Error('boom'), '更新', zhT), '更新失败：boom')
  assert.equal(pluginPackageErrorText('raw', '安装', zhT), '安装失败')

  // 受管筛选与双语更新摘要
  const managedSummary: PluginSummary = makePlugin({
    id: 'ext-1', name: 'Ext 1', version: '1.0.0',
    managed: { source: npmSource, installId: 'inst-1', installedVersion: '1.0.0', installedAt: 1000 },
  })
  assert.deepEqual(listManagedPlugins([makePlugin({ id: 'builtin:mentions', name: 'Mentions' }), managedSummary]).map((p) => p.id), ['ext-1'])

  const changed: PluginUpdateResult = {
    record: { id: 'inst-1', pluginId: 'ext-1', source: npmSource, installPath: '/p', version: '2.0.0', installedAt: 1, updatedAt: 2 },
    summary: managedSummary, changed: true, previousVersion: '1.0.0',
  }
  const unchanged: PluginUpdateResult = { ...changed, changed: false }
  assert.equal(formatUpdateResultDetail(changed, enT), 'Updated to 2.0.0 (was 1.0.0)')
  assert.equal(formatUpdateResultDetail(changed, zhT), '已更新到 2.0.0（此前 1.0.0）')
  assert.equal(formatUpdateResultDetail(unchanged, enT), 'Source unchanged at 2.0.0')
  assert.equal(formatUpdateResultDetail(unchanged, zhT), '源未变化，当前仍为 2.0.0')
  assert.equal(formatBatchUpdateSummary({ updated: 2, unchanged: 1, failed: 1 }, enT), '2 updated, 1 unchanged, 1 failed')
  assert.equal(formatBatchUpdateSummary({ updated: 2, unchanged: 1, failed: 1 }, zhT), '已更新 2 个、1 个无变化、1 个失败')
  assert.equal(formatBatchUpdateSummary({ updated: 0, unchanged: 0, failed: 0 }, zhT), '0 个无变化')
})
