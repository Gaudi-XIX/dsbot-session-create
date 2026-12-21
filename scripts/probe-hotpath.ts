/**
 * 热路径读数探针（2026-12-22-fix-session-create-hotpath-cache）。
 *
 * 造 100 会话 / 115 行台账（≈98 KB）与 ≈57 KB 回执账，跑 3 轮 ×（1000 次 readLedger +
 * 1000 次 readOutbox），再跑 1 次真实的 reconcile pass，输出：
 *   wall_ms / cpu_ms / heap_used_delta / readLedger_calls / readOutbox_calls / reads
 * `reads` 取缓存层计数（缓存层落地后可用；未落地时打印 unavailable(baseline)）。
 *
 * 只写 .tmp/，不碰 $DSH_HOME 与仓内源码。
 */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { appendDispatch, createDispatchNotifier, readLedger, type DispatchRecord, type HostCtx } from '../src/core'
import { readOutbox, type ReceiptEntry } from '../src/outbox'

const TMP = join(process.cwd(), '.tmp', 'probe-hotpath')
const LEDGER = join(TMP, 'ledger.jsonl')
const OUTBOX = join(TMP, 'outbox.json')
const PROGRESS_STATE = join(TMP, 'progress-state.json')
const PROGRESS_CONFIG = join(TMP, 'progress-config.json')
const BOT_STATE = join(TMP, 'bot-state.json')

const READ_LEDGER_CALLS = 1000
const READ_OUTBOX_CALLS = 1000
const ROUNDS = 3
/** 真实运行现场的台账体量：98,751 B / 115 行（报告 §7）。 */
const LEDGER_TARGET_BYTES = 98_000
/** 真实运行现场的回执账体量：57,568 B / 1,703 行（报告 §7）。 */
const OUTBOX_TARGET_BYTES = 57_500

function makeRecord(i: number, dispatchedAt: number): DispatchRecord {
  const sessionId = `sess-${String(i).padStart(4, '0')}`
  return {
    sessionId,
    title: `派单-${i}-用于热路径探针的固定长度标题填充以贴近真实体量`,
    placement: `workspace ws-${i % 7} (项目-${i % 7})`,
    dispatchedAt,
    promptHead: `请完成第 ${i} 号任务：这是一段固定长度的提示词摘要，用来把单行体积拉到接近真实派单记录。补充上下文：${'y'.repeat(460)}`,
    dispatcherSessionId: `chief-${i % 5}`,
    ...(i % 3 === 0 ? { dispatcherBotId: `bot-${i % 5}` } : {}),
  }
}

function makeOutboxEntry(i: number): ReceiptEntry {
  const sessionId = `sess-${String(i % 120).padStart(4, '0')}`
  const closed = i % 3 !== 0
  return {
    receiptId: `${sessionId}@${1_700_000_000_000 + i}`,
    sessionId,
    headSeq: 100 + i,
    dispatcherSessionId: `chief-${i % 5}`,
    mark: i % 4 === 0 ? '' : '[DISPATCH DONE]',
    endTime: 1_700_000_000_000 + i,
    status: closed ? (i % 5 === 0 ? 'abandoned' : 'delivered') : 'pending',
    attempts: i % 6,
    createdAt: 1_700_000_000_000 + i,
    ...(closed ? { closedAt: 1_700_000_000_000 + i + 1000, ...(i % 5 === 0 ? {} : { deliveredAt: 1_700_000_000_000 + i + 500 }) } : {}),
  }
}

async function buildLedger(): Promise<void> {
  const base = 1_700_000_000_000
  const lines: string[] = []
  for (let i = 0; i < 100; i++) lines.push(JSON.stringify(makeRecord(i, base + i * 1000)))
  // 前 15 个会话各补一条「读到这里」的行：共 115 行、去重后 100 会话。
  for (let i = 0; i < 15; i++) {
    lines.push(JSON.stringify({ ...makeRecord(i, base + i * 1000), lastReadSeq: 41 + i, lastReadAt: base + 500_000 + i }))
  }
  await writeFile(LEDGER, lines.join('\n') + '\n', 'utf8')
}

/** 按目标字节数造账：多一条就多一段 JSON，逼近真实文件的体量。 */
async function buildOutbox(): Promise<void> {
  const entries: ReceiptEntry[] = []
  let bytes = 4
  for (let i = 0; bytes < OUTBOX_TARGET_BYTES; i++) {
    entries.push(makeOutboxEntry(i))
    bytes = Buffer.byteLength(JSON.stringify(entries, null, 2)) + 1
  }
  await writeFile(OUTBOX, JSON.stringify(entries, null, 2) + '\n', 'utf8')
}

async function buildBotState(): Promise<void> {
  const bots: Record<string, unknown> = {}
  for (let i = 0; i < 5; i++) bots[`bot-${i}`] = { id: `bot-${i}`, name: `bot-${i}`, sessionId: `chief-${i}`, segments: [] }
  await writeFile(BOT_STATE, JSON.stringify({ bots }, null, 2) + '\n', 'utf8')
}

async function sizeOf(path: string): Promise<{ bytes: number; lines: number }> {
  const raw = await readFile(path, 'utf8')
  return { bytes: Buffer.byteLength(raw), lines: raw.split('\n').length - 1 }
}

async function run(): Promise<void> {
  await rm(TMP, { recursive: true, force: true })
  await mkdir(TMP, { recursive: true })
  await buildLedger()
  await buildOutbox()
  await buildBotState()
  await writeFile(PROGRESS_STATE, JSON.stringify({ version: 1, sessions: {} }, null, 2) + '\n', 'utf8')
  await writeFile(
    PROGRESS_CONFIG,
    JSON.stringify({ scanMinutes: 30, idleMinutes: 30, hardMaxMinutes: 120, maxInquiries: 2, inquiryCooldownMinutes: 60, stallNoOutputMinutes: 60 }, null, 2) + '\n',
    'utf8',
  )
  const { bytes: ledgerBytes, lines: ledgerLines } = await sizeOf(LEDGER)
  const { bytes: outboxBytes, lines: outboxLines } = await sizeOf(OUTBOX)

  // 缓存层落地前没有这个模块：基线按 unavailable(baseline) 报。
  let cacheStats: (() => unknown) | undefined
  let resetCacheStats: (() => void) | undefined
  try {
    const mod = await import('../src/file-cache')
    cacheStats = (mod as { cacheStats?: () => unknown }).cacheStats
    resetCacheStats = (mod as { resetCacheStats?: () => void }).resetCacheStats
  } catch {
    /* baseline: no cache layer yet */
  }

  // 预热：让第一轮的冷启动（模块态、页缓存）不混进读数。
  await readLedger(LEDGER)
  await readOutbox(OUTBOX)
  await readLedger(LEDGER)
  await readOutbox(OUTBOX)

  const rounds: { wall: number; cpu: number; heap: number }[] = []
  const roundStats: unknown[] = []
  for (let round = 0; round < ROUNDS; round++) {
    resetCacheStats?.()
    global.gc?.()
    const heapBefore = process.memoryUsage().heapUsed
    const cpuBefore = process.cpuUsage()
    const t0 = performance.now()
    for (let i = 0; i < READ_LEDGER_CALLS; i++) await readLedger(LEDGER)
    for (let i = 0; i < READ_OUTBOX_CALLS; i++) await readOutbox(OUTBOX)
    const wall = performance.now() - t0
    const cpu = process.cpuUsage(cpuBefore)
    rounds.push({ wall, cpu: (cpu.user + cpu.system) / 1000, heap: process.memoryUsage().heapUsed - heapBefore })
    roundStats.push(cacheStats ? cacheStats() : 'unavailable(baseline)')
  }
  const median = (values: number[]): number => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]
  const wallMs = median(rounds.map(item => item.wall))
  const cpuMs = median(rounds.map(item => item.cpu))
  const heapDelta = median(rounds.map(item => item.heap))

  // 一次真实 reconcile pass：走 createDispatchNotifier 的无 pending 分支（回执账 + 台账 + 进度扫描）。
  const logs: string[] = []
  resetCacheStats?.()
  const reconcileStart = performance.now()
  const notifier = createDispatchNotifier({
    ledger: LEDGER,
    outboxPath: OUTBOX,
    botStatePath: BOT_STATE,
    progressConfigPath: PROGRESS_CONFIG,
    progressStatePath: PROGRESS_STATE,
    controllerOf: () => ({
      async resolveAgent(sessionId: string) {
        return { agent: { session: { id: sessionId, seq: 1 }, status: 'idle' } }
      },
      async prompt() { return true },
    }) as unknown as HostCtx['sessionController'],
    now: () => 1_700_100_000_000,
    setTimer: () => 0 as unknown as ReturnType<typeof setTimeout>,
    clearTimer: () => {},
    log: line => { logs.push(line) },
  })
  await notifier.reconcile()
  notifier.stop()
  const reconcileMs = performance.now() - reconcileStart
  const reconcileReads = cacheStats ? JSON.stringify(cacheStats()) : 'unavailable(baseline)'

  // 读次数取第一轮（2000 次调用）的计数：真正的 readFile 次数，缓存命中不增。
  const reads = JSON.stringify(roundStats[0])

  console.log(`ledger_bytes=${ledgerBytes}`)
  console.log(`ledger_lines=${ledgerLines}`)
  console.log(`outbox_bytes=${outboxBytes}`)
  console.log(`outbox_lines=${outboxLines}`)
  console.log(`readLedger_calls=${READ_LEDGER_CALLS}`)
  console.log(`readOutbox_calls=${READ_OUTBOX_CALLS}`)
  console.log(`wall_ms=${wallMs.toFixed(3)}`)
  console.log(`cpu_ms=${cpuMs.toFixed(3)}`)
  console.log(`heap_used_delta=${heapDelta}`)
  console.log(`reads=${reads}`)
  console.log(`reconcile_pass_ms=${reconcileMs.toFixed(3)}`)
  console.log(`reconcile_reads=${reconcileReads}`)
  console.log(`reconcile_logs=${logs.length}`)
  console.log(`probe_tmp=${TMP}`)
}

/** 跑完就清掉自己的临时目录：全量测试有一条「.tmp 零残留」断言，探针不能给它留垃圾。 */
async function main(): Promise<void> {
  try {
    await run()
  } finally {
    await rm(TMP, { recursive: true, force: true })
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
