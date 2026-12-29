import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'vitest'
import ts from 'typescript'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { HelmxIcon } from '@helmx/ui'
import {
  collectClassTokensInDir,
  collectDefinedCssClasses,
  listCssFiles,
  listSourceFiles,
  parseTsSource,
  scanCssVarClosure,
  stripCssComments,
} from '@helmx/test-kit/style-boundary'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_PACKAGES_DIR = join(__dirname, '../..')
const STYLES_DIR = join(__dirname, '../src/styles')
const UI_SRC_DIR = join(__dirname, '../../ui/src')
const SDK_SRC_DIR = join(__dirname, '../../plugin-client/src')

const isPluginClientFile = (file: string) => file.split(sep).join('/').includes('/client/')

const PLUGIN_PRIVATE_CLASS_PREFIXES = ['workflow-', 'subagent-', 'execution-', 'wf-', 'tg-', 'magpie-', 'tiers-', 'plan-'] as const

const SDK_SEMANTIC_CLASS_ALLOWLIST: Readonly<Record<string, string>> = {
  'composer-model-refresh-btn': 'ModelPicker refresh button semantic anchor; visuals carried by btn family',
  'composer-model-level-chip': 'ModelPicker level chip semantic anchor; visuals carried by segmented-control-btn',
  'is-empty': 'TemplateSlotComposer empty inline slot semantic state marker',
  'template-slot-edit-btn': 'TemplateSlotComposer edit-as-text action semantic anchor; visuals carried by Button',
  'template-slot-clear-btn': 'TemplateSlotComposer clear action semantic anchor; visuals carried by IconButton',
}

const RUNTIME_CSS_VAR_ALLOWLIST: Readonly<Record<string, string>> = {
  '--text': 'Visual card documents copy --fg into their private --text token via themeCss()',
  '--palette-vvh': 'OmniboxModal.tsx sets --palette-vvh dynamically from visualViewport.height',
  '--dialog-layer-z': '@helmx/ui Dialog/AlertDialog sets --dialog-layer-z inline for nested overlays',
  '--helmx-split-ratio': 'App.tsx sets --helmx-split-ratio inline for desktop resizable split panes',
  '--radix-popper-transform-origin': 'Radix Popper runtime CSS custom property for enter origin',
  '--radix-popper-available-height': 'Radix Popper size middleware sets available height inline',
  '--radix-popover-trigger-width': 'Radix Popover runtime CSS custom property for trigger width',
  '--radix-popover-content-available-width': 'Radix Popover runtime CSS custom property for available width',
  '--radix-popover-content-available-height': 'Radix Popover runtime CSS custom property for available height',
  '--radix-select-trigger-width': 'Radix Select runtime CSS custom property',
  '--radix-select-content-available-width': 'Radix Select runtime CSS custom property',
  '--radix-select-content-available-height': 'Radix Select runtime CSS custom property',
  '--radix-dropdown-menu-content-available-height': 'Radix DropdownMenu runtime CSS custom property',
}

test('样式边界：宿主与 @helmx/ui 分片零插件私有类名选择器', () => {
  const shards = [...listCssFiles(UI_SRC_DIR), ...listCssFiles(STYLES_DIR)].map((file) => ({ name: file.slice(REPO_PACKAGES_DIR.length + 1), css: readFileSync(file, 'utf8') }))
  assert.ok(shards.length > 0)
  for (const { name, css } of shards) {
    for (const prefix of PLUGIN_PRIVATE_CLASS_PREFIXES) {
      assert.ok(!css.includes(`.${prefix}`), `样式分片 ${name} 不得选择插件私有类名 .${prefix}*`)
    }
  }
})

test('样式边界：@helmx/plugin-client 字面 className 词元 ⊆ (@helmx/ui ∪ 宿主 CSS) ∪ 显式语义类登记', () => {
  const definedClasses = collectDefinedCssClasses([...listCssFiles(UI_SRC_DIR), ...listCssFiles(STYLES_DIR)])
  assert.ok(definedClasses.size > 500)

  const { tokens, origins } = collectClassTokensInDir(ts, SDK_SRC_DIR)
  assert.ok(tokens.size >= 40)
  for (const expected of ['composer-model-popover', 'helmx-model-picker-field', 'helmx-model-picker-trigger', 'helmx-model-picker-sm', 'popover-item-active', 'segmented-control-btn', 'tool-call-details', 'trace-expanded-body']) {
    assert.ok(tokens.has(expected), `missing .${expected}`)
  }

  const violations = [...tokens].sort().filter((t) => !definedClasses.has(t) && !(t in SDK_SEMANTIC_CLASS_ALLOWLIST))
    .map((t) => `.${t} <- ${[...(origins.get(t) ?? [])].join(', ')}`)
  assert.deepEqual(violations, [])

  for (const [name, reason] of Object.entries(SDK_SEMANTIC_CLASS_ALLOWLIST)) {
    assert.ok(reason.trim().length > 0 && tokens.has(name) && !definedClasses.has(name), `allowlist drift: .${name}`)
  }
})

test('样式边界：@helmx/ui、Web 宿主、SDK 与内置插件客户端内全部 var(--token) 必须已定义或登记', () => {
  const webSrcDir = join(__dirname, '../src')
  const pluginsSrcDir = join(__dirname, '../../plugins/src')
  const uiCss = listCssFiles(UI_SRC_DIR), webCss = listCssFiles(webSrcDir), pluginCss = listCssFiles(pluginsSrcDir).filter(isPluginClientFile)
  assert.ok(uiCss.length > 0 && webCss.length > 0 && pluginCss.length > 0)

  const { defined: definedTokens, referenced, violations } = scanCssVarClosure({
    cssFiles: [...uiCss, ...webCss, ...pluginCss],
    sourceFiles: [
      ...listSourceFiles(UI_SRC_DIR),
      ...listSourceFiles(webSrcDir),
      ...listSourceFiles(SDK_SRC_DIR),
      ...listSourceFiles(pluginsSrcDir).filter(isPluginClientFile),
    ],
    baseDir: REPO_PACKAGES_DIR,
    allowlist: RUNTIME_CSS_VAR_ALLOWLIST,
  })
  assert.ok(definedTokens.size > 50)
  assert.deepEqual(violations, [])

  for (const [name, reason] of Object.entries(RUNTIME_CSS_VAR_ALLOWLIST)) {
    assert.ok(reason.trim().length > 0 && referenced.has(name), `runtime var allowlist drift: ${name}`)
  }
})

test('Web、共享组件与内置插件的静态图标名都能渲染对应图标', () => {
  const names = new Map<string, string>()
  const dirs = [UI_SRC_DIR, SDK_SRC_DIR, join(__dirname, '../src'), join(REPO_PACKAGES_DIR, 'plugins/src')]
  for (const file of dirs.flatMap(dir => listSourceFiles(dir))) {
    const source = readFileSync(file, 'utf8')
    if (!source.includes('icon') && !source.includes('Icon')) continue
    const sf = parseTsSource(ts, file, source)
    const check = (value: ts.Node): void => {
      if (ts.isConditionalExpression(value)) { check(value.whenTrue); check(value.whenFalse) }
      if (ts.isStringLiteralLike(value) && value.text) names.set(value.text, file)
    }
    const visit = (node: ts.Node): void => {
      if (ts.isJsxAttribute(node) && node.initializer) {
        const key = node.name.getText(sf)
        if (key === 'icon' || key === 'prefixIcon' || (key === 'name' && node.parent.parent.tagName.getText(sf) === 'HelmxIcon')) {
          const value = ts.isJsxExpression(node.initializer) ? node.initializer.expression : node.initializer
          if (value) check(value)
        }
      } else if (ts.isPropertyAssignment(node) && node.name.getText(sf) === 'icon') check(node.initializer)
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }
  const render = (name: string) => renderToStaticMarkup(createElement(HelmxIcon, { name }))
  const fallback = render('circle')
  assert.ok(names.size > 0, 'Expected static icon references')
  for (const [name, file] of names) if (name !== 'circle') assert.notEqual(render(name), fallback, `${file}: ${name}`)
})

test('输入区浮层契约：ComposerPopover 仅经 CompletionPopoverShell 构建，零裸 Popover 壳与历史独立样式', () => {
  const file = join(__dirname, '../src/conversation/ComposerPopover.tsx')
  const sf = parseTsSource(ts, file, readFileSync(file, 'utf8'))
  const uiImports = new Set<string>()
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier) || stmt.moduleSpecifier.text !== '@helmx/ui') continue
    const bindings = stmt.importClause?.namedBindings
    if (bindings && ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) uiImports.add((el.propertyName ?? el.name).text)
    }
  }
  assert.ok(uiImports.has('CompletionPopoverShell'), 'ComposerPopover.tsx must use CompletionPopoverShell')
  for (const forbidden of ['Popover', 'PopoverRoot', 'PopoverTrigger', 'PopoverAnchor', 'PopoverContent']) {
    assert.ok(!uiImports.has(forbidden), `ComposerPopover.tsx must not hand-roll raw @helmx/ui ${forbidden}`)
  }
  const widgetsCss = stripCssComments(readFileSync(join(STYLES_DIR, 'composer-widgets.css'), 'utf8'))
  assert.ok(!widgetsCss.includes('.composer-history-popover'), 'composer-widgets.css must not define parallel .composer-history-popover shell styles')
})
