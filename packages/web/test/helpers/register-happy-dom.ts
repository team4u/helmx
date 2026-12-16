/**
 * 副作用模块：首次静态导入时即幂等注册 happy-dom 宿主。
 * 置于 DOM 测试文件首行导入，确保在 react-dom/client 与 Radix UI 加载前全局 DOM 已就绪，
 * 在 `--test-isolation=none` 任意文件执行顺序下都保持事件委托与浮层行为一致。
 */
import { beforeEach } from 'vitest'
import { resetServerClock } from '../../src/lib/server-clock.js'
import { ensureHappyDom } from './dom-harness.js'

ensureHappyDom()

// 服务端时钟偏置是模块级状态：共享 DOM worker 里，前面文件渲染 SSE 帧时观测到的夹具时间戳
// （`updatedAt: 2` 之类）会把它推到接近本地时间，让后续文件的 `serverNow()` 变成个小数字，
// 依赖它的计时用例随文件顺序偶发失败。每个用例开始前复位，用例只需关心自己的时钟。
beforeEach(() => {
  resetServerClock()
})
