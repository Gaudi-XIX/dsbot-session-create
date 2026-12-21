// 真盘 IO 用例的共享件（2026-12-02）：7 个测试文件原先都把落点钉在仓内 .tmp 下的固定名，
// 同树并发跑测试时两套用例共用同一批文件、互相踩（父卡 reflux R1）。这里给出每次运行唯一的临时根目录。
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll } from 'bun:test'
import { LAUNCH_OPTIONS_ENV } from '../../src/config'

/** 真盘 IO 用例的统一超时上限（毫秒）：bun 默认 5s 在同树并发与负载下会把真盘写盘用例打红。 */
export const TEST_TIMEOUT_MS = 20_000

/** 仓内临时根：沙箱只允许在插件目录下写（写系统临时目录会被拒 EPERM）。 */
const TMP_BASE = join(import.meta.dir, '..', '..', '.tmp')

/** 本次运行专属的临时根目录（.tmp/<tag>-XXXXXX）；调用方须在自己的 afterAll 里删掉它。 */
export function uniqueTmpRoot(tag) {
  mkdirSync(TMP_BASE, { recursive: true })
  const root = mkdtempSync(join(TMP_BASE, tag + '-'))
  // 每个测试文件加载时把启动配置指到自己的根：上一个文件留下的 env 会让配置重建回已删目录，
  // 跑完在 .tmp 留一个 897 B 模板（2026-12-03 实测 core+notify 对跑必现）。
  process.env[LAUNCH_OPTIONS_ENV] = join(root, 'launch-options.json')
  afterAll(() => {
    rmSync(root, { recursive: true, force: true })
    const residue = readdirSync(TMP_BASE)
    if (residue.length > 0) throw new Error('.tmp 零残留断言失败: ' + residue.join(','))
  })
  return root
}
