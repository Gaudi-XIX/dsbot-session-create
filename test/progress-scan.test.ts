// 进度扫描的接线测试（src/core.ts 的 runProgressScan / armFromOutbox 第三条件 / reconcileOnce 尾钩）。
// 手法照 test/notify.test.ts 的假定时器 + 假控制器：注入 now 与 setTimer，把「每 30 分钟」变成确定的一步。
// 每个用例自带 progressConfigPath / progressStatePath（不共用目录下的同一份状态账），避免用例之间互相污染。
import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { TEST_TIMEOUT_MS, uniqueTmpRoot } from './helpers/tmp-root'

setDefaultTimeout(TEST_TIMEOUT_MS)

import { appendDispatch, createDispatchNotifier, type DispatchRecord, type HostCtx } from '../src/core'
import { cacheStats, clearCacheSlots, resetCacheStats } from '../src/file-cache'
import { writeFile } from 'node:fs/promises'
import { enqueueEntry, readOutbox, receiptIdOf, writeOutbox } from '../src/outbox'
import { readProgressState } from '../src/progress-inquiry'

const TMP_ROOT = uniqueTmpRoot('progress-scan')
afterAll(() => {
  rmSync(TMP_ROOT, { recursive: true, force: true })
})

const MINUTE = 60_000
/** 默认节拍 30 分钟 = 1800000 ms（`src/config.ts` 的 DEFAULT_PROGRESS_CONFIG.scanMinutes）。 */
const SCAN_INTERVAL_MS = 30 * MINUTE

type Timer = { ms: number; fn: () => void | Promise<void>; cancelled: boolean }

type Scenario = {
  /** 被派会话在宿主那里报的状态（缺省 'idle'）。 */
  status?: unknown
  /** 按会话 id 指定状态（造「在跑但不出活」）。 */
  statuses?: Record<string, unknown>
  /** 这些会话在宿主那里解析不出来。 */
  gone?: string[]
  /** 宿主回的 session.seq：缺省 1；`undefined` 造「拿不到 seq」。 */
  seq?: number
  /** 宿主拒收提示词。 */
  promptThrows?: boolean
}

function harness(name: string, scenario: Scenario = {}) {
  const ledgerPath = join(TMP_ROOT, `scan-${name}.jsonl`)
  const outboxPath = join(TMP_ROOT, `scan-${name}.outbox.json`)
  const progressStatePath = join(TMP_ROOT, `scan-${name}.state.json`)
  const progressConfigPath = join(TMP_ROOT, `scan-${name}.config.json`)
  const botStatePath = join(TMP_ROOT, `scan-${name}.bot-state.json`)
  const timers: Timer[] = []
  const prompts: Record<string, unknown>[] = []
  const logs: string[] = []
  let clock = 2_000_000

  const controller = {
    async resolveAgent(sessionId: string) {
      if (scenario.gone?.includes(sessionId) === true) return { error: { message: 'no such Session' } }
      const status =
        sessionId === 'chief-1'
          ? 'running'
          : scenario.statuses !== undefined && sessionId in scenario.statuses
            ? scenario.statuses[sessionId]
            : 'status' in scenario
              ? scenario.status
              : 'idle'
      const seq = 'seq' in scenario ? scenario.seq : 1
      return { agent: { session: { id: sessionId, ...(seq === undefined ? {} : { seq }) }, status } }
    },
    async prompt(options: Record<string, unknown>) {
      if (scenario.promptThrows === true) throw new Error('the host refused the prompt')
      prompts.push(options)
      return true
    },
  }

  const notifier = createDispatchNotifier({
    ledger: ledgerPath,
    outboxPath,
    botStatePath,
    progressConfigPath,
    progressStatePath,
    controllerOf: () => controller as unknown as HostCtx['sessionController'],
    now: () => clock,
    setTimer: (fn, ms) => {
      const timer: Timer = { ms, fn, cancelled: false }
      timers.push(timer)
      return timer
    },
    clearTimer: handle => {
      ;(handle as Timer).cancelled = true
    },
    log: line => {
      logs.push(line)
    },
  })

  return {
    notifier,
    ledgerPath,
    outboxPath,
    botStatePath,
    progressStatePath,
    progressConfigPath,
    timers,
    prompts,
    logs,
    tick: (ms: number) => {
      clock += ms
    },
    clock: () => clock,
  }
}

/** 一条本插件派出去的台账行；默认派给 chief-1。 */
async function seed(ledgerPath: string, overrides: Partial<DispatchRecord> = {}): Promise<DispatchRecord> {
  const record: DispatchRecord = {
    sessionId: 'sess-1',
    title: '投标跟进',
    placement: 'workspace ws-1 (投标)',
    dispatchedAt: 2_000_000,
    promptHead: '接着做投标第三章',
    dispatcherSessionId: 'chief-1',
    ...overrides,
  }
  await appendDispatch(ledgerPath, record)
  return record
}

function textOf(prompt: Record<string, unknown> | undefined): string {
  if (prompt === undefined) throw new Error('no prompt was sent')
  return (prompt.content as { type: string; text: string }[])[0].text
}

function toSession(prompts: Record<string, unknown>[], sessionId: string): Record<string, unknown>[] {
  return prompts.filter(prompt => prompt.sessionId === sessionId)
}

describe('arming：三条件全空才摘，scanMinutes 决定间隔', () => {
  test('台账一单不欠、回执账空 → 一次都不 arm（setTimer 调用 0 次），扫描也不留状态账', async () => {
    const h = harness('arming-empty')
    await h.notifier.reconcile()
    expect(h.timers).toHaveLength(0)
    expect(h.prompts).toHaveLength(0)
    expect(existsSync(h.progressStatePath)).toBe(false)
  })

  test('台账上有未收口派单 → arm 的间隔就是扫描节拍 1800000 ms', async () => {
    const h = harness('arming-candidate')
    await seed(h.ledgerPath)
    await h.notifier.reconcile()
    expect(h.timers).toHaveLength(1)
    expect(h.timers[0].ms).toBe(SCAN_INTERVAL_MS)
  })

  test('候选存在但全部不可判定（宿主解析不出来）→ 仍然 arm（不许把「读不出」当「没有候选」）', async () => {
    const h = harness('arming-undecidable', { gone: ['sess-1'] })
    await seed(h.ledgerPath)
    await h.notifier.reconcile()
    expect(h.prompts).toHaveLength(0)
    expect(h.logs.some(line => line.includes('undecidable'))).toBe(true)
    expect(h.timers).toHaveLength(1)
    expect(h.timers[0].ms).toBe(SCAN_INTERVAL_MS)
  })

  test('回执投出（写 notifiedAt）后不再为进度扫描留定时器', async () => {
    const h = harness('arming-settled')
    await seed(h.ledgerPath)
    // 一单在账上还欠着回执：既有回执通道照旧 arm，间隔是退避首档而不是扫描节拍。
    await writeOutbox(
      h.outboxPath,
      enqueueEntry([], {
        receiptId: receiptIdOf('sess-1', 10),
        sessionId: 'sess-1',
        headSeq: 10,
        dispatcherSessionId: 'chief-1',
        mark: '[DISPATCH DONE]',
        endTime: 2_000_000,
        status: 'pending',
        attempts: 0,
        createdAt: 2_000_000,
      }),
    )
    await seed(h.ledgerPath, { sessionId: 'sess-2', notifiedAt: 1_500_000, dispatchedAt: 1_000_000 })
    await h.notifier.reconcile()
    // 回执退避（秒级）优先于扫描节拍（30 分钟）：第三类债不许把既有重试往后拖。
    expect(h.timers).toHaveLength(1)
    expect(h.timers[0].ms).toBeLessThan(SCAN_INTERVAL_MS)
    // 收口账上的那条回执后，三类债全空 ⇒ 摘掉定时器。
    await writeOutbox(
      h.outboxPath,
      enqueueEntry([], {
        receiptId: receiptIdOf('sess-1', 10),
        sessionId: 'sess-1',
        headSeq: 10,
        dispatcherSessionId: 'chief-1',
        mark: '[DISPATCH DONE]',
        endTime: 2_000_000,
        status: 'delivered',
        attempts: 0,
        createdAt: 2_000_000,
        closedAt: 2_000_000,
        deliveredAt: 2_000_000,
      }),
    )
    await seed(h.ledgerPath, { sessionId: 'sess-1', notifiedAt: 2_000_000 })
    await h.notifier.reconcile()
    expect(h.timers.every(timer => timer.cancelled)).toBe(true)
  })
})

describe('inquiry：空闲且无终态才探询，冷却与上限照配置', () => {
  test('首扫只记观测点；满 30 分钟才投第一条探询；60 分钟冷却内不重投；满 2 次后不再投', async () => {
    const h = harness('inquiry-basic')
    await seed(h.ledgerPath, { dispatchedAt: 1_000_000 })
    // 首扫（now 距 dispatchedAt 只有 16 分钟）：首次观测即把观测点钉在 now，不判空闲。
    await h.notifier.reconcile()
    expect(h.prompts).toHaveLength(0)
    expect(readProgressState(h.progressStatePath).sessions['sess-1'].lastSeqChangeAt).toBe(h.clock())

    // 满 30 分钟：投第一条给被派会话本身。
    h.tick(31 * MINUTE)
    await h.notifier.reconcile()
    expect(h.prompts).toHaveLength(1)
    expect(h.prompts[0].sessionId).toBe('sess-1')
    expect(h.prompts[0].mode).toBe('queue')
    expect(textOf(h.prompts[0])).toContain('进度问询')
    expect(textOf(h.prompts[0])).toContain('第 1/2 次')
    expect(readProgressState(h.progressStatePath).sessions['sess-1'].inquiryCount).toBe(1)

    // 距上次探询只有 31 分钟（冷却 60 分钟）：不再投。
    h.tick(31 * MINUTE)
    await h.notifier.reconcile()
    expect(h.prompts).toHaveLength(1)

    // 满 60 分钟：投第二条。
    h.tick(31 * MINUTE)
    await h.notifier.reconcile()
    expect(h.prompts).toHaveLength(2)
    expect(textOf(h.prompts[1])).toContain('第 2/2 次')

    // 已经 2 次：再空闲也不再投。
    h.tick(120 * MINUTE)
    await h.notifier.reconcile()
    expect(h.prompts).toHaveLength(2)
  })

  test('宿主拒收探询 → 不抛、只记一行日志，扫描照常收尾', async () => {
    const h = harness('inquiry-throws', { promptThrows: true })
    await seed(h.ledgerPath, { dispatchedAt: 1_000_000 })
    await h.notifier.reconcile()
    h.tick(31 * MINUTE)
    await h.notifier.reconcile()
    expect(h.prompts).toHaveLength(0)
    expect(h.logs.some(line => line.includes('did not go through'))).toBe(true)
    // 记戳仍然落盘：同一条不会每 30 分钟重投一次。
    expect(readProgressState(h.progressStatePath).sessions['sess-1'].inquiryCount).toBe(1)
  })
})

describe('stall：在跑但 seq 不动只标记派单方，不插话', () => {
  test('在跑且 seq 未变满 60 分钟 → 只投派单方一条；同轮重复扫描不再投', async () => {
    const h = harness('stall-basic', { statuses: { 'sess-1': 'running' } })
    await seed(h.ledgerPath)
    await h.notifier.reconcile()
    expect(h.prompts).toHaveLength(0)

    h.tick(61 * MINUTE)
    await h.notifier.reconcile()
    expect(h.prompts).toHaveLength(1)
    expect(h.prompts[0].sessionId).toBe('chief-1')
    expect(toSession(h.prompts, 'sess-1')).toHaveLength(0)
    expect(textOf(h.prompts[0])).toContain('疑似卡住')
    expect(readProgressState(h.progressStatePath).sessions['sess-1'].stuckNotifiedAt).toBe(h.clock())

    // 幂等：再扫一轮（seq 仍未变）不重投。
    h.tick(31 * MINUTE)
    await h.notifier.reconcile()
    expect(h.prompts).toHaveLength(1)
  })

  test('seq 缺失 → 不判停滞、零投递', async () => {
    const h = harness('stall-seq-missing', { statuses: { 'sess-1': 'running' }, seq: undefined })
    await seed(h.ledgerPath)
    await h.notifier.reconcile()
    for (let round = 0; round < 3; round += 1) {
      h.tick(61 * MINUTE)
      await h.notifier.reconcile()
    }
    expect(h.prompts).toHaveLength(0)
  })

  test('宿主解析报错 → 不可判定、零投递', async () => {
    const h = harness('stall-resolve-error', { gone: ['sess-1'] })
    await seed(h.ledgerPath)
    await h.notifier.reconcile()
    h.tick(61 * MINUTE)
    await h.notifier.reconcile()
    expect(h.prompts).toHaveLength(0)
    expect(h.logs.some(line => line.includes('undecidable'))).toBe(true)
  })
})

describe('no-send：没有候选就一条不发、不留状态账', () => {
  test('台账为空 → 该次扫描 prompt 0 次、状态账文件不存在', async () => {
    const h = harness('no-send-empty')
    await h.notifier.reconcile()
    expect(h.prompts).toHaveLength(0)
    expect(existsSync(h.progressStatePath)).toBe(false)
    expect(h.logs.some(line => line.includes('progress scan: 0 candidate(s)'))).toBe(true)
  })

  test('已收口（回执账 delivered）的单不进候选：零投递，且被打上 settledAt', async () => {
    const h = harness('no-send-settled')
    await seed(h.ledgerPath, { dispatchedAt: 1_000_000 })
    await writeOutbox(
      h.outboxPath,
      enqueueEntry([], {
        receiptId: receiptIdOf('sess-1', 10),
        sessionId: 'sess-1',
        headSeq: 10,
        dispatcherSessionId: 'chief-1',
        mark: '[DISPATCH DONE]',
        endTime: 2_000_000,
        status: 'abandoned',
        attempts: 0,
        createdAt: 2_000_000,
        closedAt: 2_000_000,
      }),
    )
    await h.notifier.reconcile()
    h.tick(61 * MINUTE)
    await h.notifier.reconcile()
    expect(h.prompts).toHaveLength(0)
    expect(readProgressState(h.progressStatePath).sessions['sess-1'].settledAt).toBe(2_000_000)
    const entries = await readOutbox(h.outboxPath)
    expect(entries).toHaveLength(1)
  })
})

describe('pass 内读路径收口：一份账只读一次', () => {
  test('一次扫描里有 3 个不同派单方，bot-state 槽的真实读只有 1 次（AC6.1）', async () => {
    const h = harness('pass-bot-state')
    await writeFile(
      h.botStatePath,
      JSON.stringify({
        bots: {
          'bot-1': { id: 'bot-1', name: '一号', sessionId: 'chief-1', segments: [] },
          'bot-2': { id: 'bot-2', name: '二号', sessionId: 'chief-2', segments: [] },
          'bot-3': { id: 'bot-3', name: '三号', sessionId: 'chief-3', segments: [] },
        },
      }, null, 2) + '\n',
      'utf8',
    )
    for (const [index, chief] of ['chief-1', 'chief-2', 'chief-3'].entries()) {
      await seed(h.ledgerPath, { sessionId: `sess-${index + 1}`, dispatchedAt: 2_000_000 + index, dispatcherSessionId: chief })
    }
    clearCacheSlots()
    resetCacheStats()
    await h.notifier.reconcile()
    // 3 个派单方各解析一次，但真正的 bot/state.json 读只有一次：
    // 扫描前读一次、传进 resolveDispatcherTarget，后面两批直接复用那份状态（连缓存都不碰）。
    expect(cacheStats().slots['bot-state']?.reads ?? 0).toBe(1)
  })

  test('无 pending 时一次 reconcile：回执账真实读 ≤1、台账真实读 ≤1（AC6.2）', async () => {
    const h = harness('pass-single-read')
    await seed(h.ledgerPath)
    // 预热一次，把两份账的槽建起来（冷启动第一次读本来就必须读一次）。
    await h.notifier.reconcile()
    clearCacheSlots()
    resetCacheStats()
    await h.notifier.reconcile()
    // 冷启动（槽被清掉）这一次：回执账一次、台账一次，没有第二次。
    expect(cacheStats().slots.outbox?.reads ?? 0).toBeLessThanOrEqual(1)
    expect(cacheStats().slots.ledger?.reads ?? 0).toBeLessThanOrEqual(1)
    resetCacheStats()
    // 同一棵树再跑一次：文件没变，只剩 stat，真实读 0。
    await h.notifier.reconcile()
    expect(cacheStats().slots.outbox?.reads ?? 0).toBe(0)
    expect(cacheStats().slots.ledger?.reads ?? 0).toBe(0)
  })
})
