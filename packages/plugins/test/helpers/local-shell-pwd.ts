import assert from 'node:assert/strict'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import type { KernelRuntime } from '@helmx/kernel'

/** 本机 shell 对 cwd 的 `pwd` 输出（与产品 bash 工具同一 shell 选路：POSIX 即原生路径；Windows Git Bash/MSYS 按挂载表输出 `/tmp/...`、`/c/...`）。 */
export async function localShellPwd(kernel: Pick<KernelRuntime, 'envFabric'>, cwd: string): Promise<string> {
  let stdout = ''
  const result = await kernel.envFabric.envFor('local', cwd).exec(
    'pwd',
    {
      cwd,
      onOutput: (chunk, _context, info) => {
        if (info.stream === 'stdout') stdout += chunk
      },
    },
    BACKGROUND_CONTEXT,
  )
  assert.ok(result.ok, `本机 shell 应可用以取得 cwd 的 pwd 视图：${result.ok ? '' : result.error.message}`)
  assert.equal(result.value.exitCode, 0, `pwd 应以 0 退出（cwd=${cwd}）`)
  assert.notEqual(stdout.trim(), '', `pwd 应输出非空路径（cwd=${cwd}）`)
  return stdout.trim()
}
