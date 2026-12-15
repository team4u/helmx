/**
 * 产物预览语法高亮语言推导测试：文件名后缀优先、mimeType 兜底、未知返回空串。
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { detectLanguage, languageFromFilename, languageFromMime } from '../src/conversation/code-language.js'

test('languageFromFilename / languageFromMime / detectLanguage', () => {
  for (const [name, expected] of [
    ['index.ts', 'typescript'], ['App.TSX', 'typescript'], ['main.mjs', 'javascript'], ['config.cjs', 'javascript'],
    ['data.json', 'json'], ['run.py', 'python'], ['deploy.sh', 'bash'], ['style.css', 'css'], ['theme.scss', 'scss'],
    ['page.html', 'xml'], ['feed.xml', 'xml'], ['query.sql', 'sql'], ['ci.yaml', 'yaml'], ['ci.YML', 'yaml'],
    ['pyproject.toml', 'ini'], ['README.md', 'markdown'], ['notes.markdown', 'markdown'], ['lib.rs', 'rust'],
    ['main.go', 'go'], ['changes.diff', 'diff'], ['x.patch', 'diff'], ['Makefile', 'makefile'], ['CMakeLists.txt', 'cmake'],
    ['schema.graphql', 'graphql'], ['main.dart', 'dart'], ['router.ex', 'elixir'], ['build.gradle', 'groovy'],
    ['flake.nix', 'nix'], ['Main.scala', 'scala'],
    ['binary', ''], ['archive.tar', ''], ['.dotfile', ''], ['trailing.', ''], [undefined, ''],
  ] as const) assert.equal(languageFromFilename(name), expected)

  for (const [mime, expected] of [
    ['text/markdown; charset=utf-8', 'markdown'], ['application/json', 'json'], ['Application/JSON', 'json'],
    ['application/javascript', 'javascript'], ['application/x-sh', 'bash'], ['application/x-yaml', 'yaml'],
    ['text/css', 'css'], ['text/html', 'xml'], ['application/xml', 'xml'], ['text/x-diff', 'diff'],
    ['text/plain', ''], ['', ''], [undefined, ''],
  ] as const) assert.equal(languageFromMime(mime), expected)

  for (const [name, mime, expected] of [
    ['script.ts', 'text/plain', 'typescript'], ['blob', 'application/json', 'json'],
    [undefined, 'application/json', 'json'], ['archive.bin', 'application/octet-stream', ''], [undefined, undefined, ''],
  ] as const) assert.equal(detectLanguage(name, mime), expected)
})
