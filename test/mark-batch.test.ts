// 「已读/已通知」合并写（2026-12-22 热路径缓存卡）：标记只改内存，600 ms 一拍落盘。
// 这一档钉四件事：延迟可见（flush 前原文没有、flush 后有一行）、同会话多次标记只落一行、
// env 覆盖窗口、以及修剪从「每次追加」挪到节拍上之后语义没变。
import { afterAll, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { TEST_TIMEOUT_MS, uniqueTmpRoot } from './helpers/tmp-root'

setDefaultTimeout(TEST_TIMEOUT_MS)
import {
  DEFAULT_MARK_FLUSH_MS,
  LEDGER_MAX_SESSIONS,
  MARK_FLUSH_ENV,
  MARK_FLUSH_MAX_MS,
  MARK_FLUSH_MIN_MS,
  appendDispatch,
  flushLedgerWrites,
  markFlushMs,
  markNotified,
  markRead,
  readLedger,
  trimLedger,
  type DispatchRecord,
} from '../src/core'
import { clearCacheSlots } from '../src/file-cache'

const TMP_ROOT = uniqueTmpRoot('mark-batch')
const previousFlushEnv = process.env[MARK_FLUSH_ENV]

beforeEach(() => {
  if (previousFlushEnv === undefined) delete process.env[MARK_FLUSH_ENV]
  else process.env[MARK_FLUSH_ENV] = previousFlushEnv
})

afterAll(async () => {
  if (previousFlushEnv === undefined) delete process.env[MARK_FLUSH_ENV]
  else process.env[MARK_FLUSH_ENV] = previousFlushEnv
  await rm(TMP_ROOT, { recursive: true, force: true })
})

async function tempDir(): Promise<string> {
  await mkdir(TMP_ROOT, { recursive: true })
  return mkdtemp(join(TMP_ROOT, 'case-'))
}

function recordOf(sessionId: string, dispatchedAt: number): DispatchRecord {
  return { sessionId, title: sessionId, placement: 'p', dispatchedAt, promptHead: 'x' }
}

async function rawLines(path: string): Promise<string[]> {
  return (await readFile(path, 'utf8')).trim().split('\n')
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<boolean> {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (await predicate()) return true
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  return false
}

describe('合并写窗口', () => {
  test('markRead 立刻读原文不含新行；flushLedgerWrites 之后原文多一行且含 lastReadSeq（AC4.1）', async () => {
    const dir = await tempDir()
    try {
      const ledger = join(dir, 'dispatched-sessions.jsonl')
      await appendDispatch(ledger, recordOf('s1', 1))
      await appendDispatch(ledger, recordOf('s2', 2))
      const before = await rawLines(ledger)

      expect(await markRead(ledger, 's1', 41, 1234)).toBe(true)
      // 还没到节拍：原文一字不动（这就是「延迟可见」）。
      expect(await rawLines(ledger)).toEqual(before)

      await flushLedgerWrites(ledger)
      const after = await rawLines(ledger)
      expect(after.slice(0, before.length)).toEqual(before)
      expect(after).toHaveLength(before.length + 1)
      expect(after.at(-1)).toContain('"lastReadSeq":41')

      const records = await readLedger(ledger)
      expect(records.find(record => record.sessionId === 's1')).toMatchObject({ lastReadSeq: 41, lastReadAt: 1234 })
      expect(records.find(record => record.sessionId === 's2')?.lastReadSeq).toBeUndefined()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('同一会话连续 5 次 markRead + 1 次 flush → 原文只多 1 行（AC4.2）', async () => {
    const dir = await tempDir()
    try {
      const ledger = join(dir, 'dispatched-sessions.jsonl')
      await appendDispatch(ledger, recordOf('s1', 1))
      const before = await rawLines(ledger)
      for (let seq = 1; seq <= 5; seq += 1) expect(await markRead(ledger, 's1', seq, 1000 + seq)).toBe(true)
      await flushLedgerWrites(ledger)
      const after = await rawLines(ledger)
      expect(after).toHaveLength(before.length + 1)
      // 后写覆盖前写：落盘的是最后一次的 seq。
      expect(after.at(-1)).toContain('"lastReadSeq":5')
      expect(after.filter(line => line.includes('"lastReadSeq"'))).toHaveLength(1)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('markNotified 与 markRead 同队列：同一会话的两类标记合并成一行', async () => {
    const dir = await tempDir()
    try {
      const ledger = join(dir, 'dispatched-sessions.jsonl')
      await appendDispatch(ledger, recordOf('s1', 1))
      const before = await rawLines(ledger)
      expect(await markRead(ledger, 's1', 7, 1000)).toBe(true)
      expect(await markNotified(ledger, 's1', 2000)).toBe(true)
      await flushLedgerWrites(ledger)
      const after = await rawLines(ledger)
      expect(after).toHaveLength(before.length + 1)
      expect(after.at(-1)).toContain('"lastReadSeq":7')
      expect(after.at(-1)).toContain('"notifiedAt":2000')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('未登记的会话返回 false，且什么都不排队', async () => {
    const dir = await tempDir()
    try {
      const ledger = join(dir, 'dispatched-sessions.jsonl')
      await appendDispatch(ledger, recordOf('s1', 1))
      const before = await rawLines(ledger)
      expect(await markRead(ledger, 'nope', 1)).toBe(false)
      expect(await markNotified(ledger, 'nope')).toBe(false)
      await flushLedgerWrites(ledger)
      expect(await rawLines(ledger)).toEqual(before)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('窗口大小：env 覆盖与夹取', () => {
  test('markFlushMs：默认 600；abc 回落默认；5 夹到下限；99999 夹到上限（AC4.3 的取值面）', () => {
    expect(markFlushMs({})).toBe(DEFAULT_MARK_FLUSH_MS)
    expect(markFlushMs({ [MARK_FLUSH_ENV]: 'abc' })).toBe(DEFAULT_MARK_FLUSH_MS)
    expect(markFlushMs({ [MARK_FLUSH_ENV]: '5' })).toBe(MARK_FLUSH_MIN_MS)
    expect(markFlushMs({ [MARK_FLUSH_ENV]: '99999' })).toBe(MARK_FLUSH_MAX_MS)
    expect(markFlushMs({ [MARK_FLUSH_ENV]: '250' })).toBe(250)
  })

  test('DSH_SESSION_CREATE_MARK_FLUSH_MS=100 时不用显式 flush，等 200 ms 原文已有新行（AC4.3）', async () => {
    const dir = await tempDir()
    try {
      const ledger = join(dir, 'dispatched-sessions.jsonl')
      // 窗口是进程级 env：必须在第一次挂节拍之前设好（appendDispatch 的冷启动那一拍也会用它）。
      process.env[MARK_FLUSH_ENV] = '100'
      await appendDispatch(ledger, recordOf('s1', 1))
      const before = await rawLines(ledger)
      expect(await markRead(ledger, 's1', 41, 1234)).toBe(true)
      expect(await rawLines(ledger)).toEqual(before)
      await new Promise(resolve => setTimeout(resolve, 200))
      const after = await rawLines(ledger)
      expect(after).toHaveLength(before.length + 1)
      expect(after.at(-1)).toContain('"lastReadSeq":41')
      // 收尾：确保不留挂着的节拍，避免用例之间互相干扰。
      await flushLedgerWrites(ledger)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('修剪时机：append 不重写，节拍内按需修剪', () => {
  test('101 个会话后一次 appendDispatch 不重写原文；随后一次 flush 触发修剪到 100（AC4.4）', async () => {
    const dir = await tempDir()
    try {
      const ledger = join(dir, 'dispatched-sessions.jsonl')
      const seeded = Array.from({ length: LEDGER_MAX_SESSIONS }, (_, index) => JSON.stringify(recordOf('s' + index, 1_000 + index * 10)))
      await writeFile(ledger, seeded.join('\n') + '\n', 'utf8')
      await appendDispatch(ledger, recordOf('s100', 9_000))
      // appendDispatch 不再同步 trim：追加后原文就是 101 行。
      expect(await rawLines(ledger)).toHaveLength(LEDGER_MAX_SESSIONS + 1)
      await flushLedgerWrites(ledger)
      expect(await rawLines(ledger)).toHaveLength(LEDGER_MAX_SESSIONS)
      expect(await readLedger(ledger)).toHaveLength(LEDGER_MAX_SESSIONS)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('队列有待写标记时 trimLedger 先 flush：被剪掉的会话不会被追加回来（AC4.5）', async () => {
    const dir = await tempDir()
    try {
      const ledger = join(dir, 'dispatched-sessions.jsonl')
      const seeded = Array.from({ length: LEDGER_MAX_SESSIONS + 5 }, (_, index) => JSON.stringify(recordOf('s' + String(index).padStart(3, '0'), 1_000 + index * 10)))
      await writeFile(ledger, seeded.join('\n') + '\n', 'utf8')
      // 最旧的那一单标记「读到这里」：它马上要被剪掉，但标记还在队列里。
      expect(await markRead(ledger, 's000', 9, 1234)).toBe(true)
      const outcome = await trimLedger(ledger, { minDeadlineSamples: 0 })
      expect(outcome.outcome).toBe('trimmed')
      const records = await readLedger(ledger)
      expect(records.map(record => record.sessionId)).not.toContain('s000')
      expect(records).toHaveLength(LEDGER_MAX_SESSIONS)
      // 原文里也不许再出现 s000（flush 在重写之前，重写之后没有残留追加）。
      const raw = await readFile(ledger, 'utf8')
      expect(raw).not.toContain('"sessionId":"s000"')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('只 append、从不 markRead 的进程：冷启动第一次 append 挂的那一拍会把超限台账剪回去（LEAD 复核点）', async () => {
    const dir = await tempDir()
    try {
      const ledger = join(dir, 'dispatched-sessions.jsonl')
      // 上一进程留下的 120 会话台账（直接用 writeFile 造，模拟冷启动现场）。
      const seeded = Array.from({ length: 120 }, (_, index) => JSON.stringify(recordOf('old' + index, 1_000 + index * 10)))
      await writeFile(ledger, seeded.join('\n') + '\n', 'utf8')
      // 冷启动第一次 append：主链路不 await 全量读，但会挂一拍异步维护。
      // 那一拍到点（默认 600 ms；这里先把窗口摁到 100 ms 加快）。
      process.env[MARK_FLUSH_ENV] = '100'
      await appendDispatch(ledger, recordOf('fresh-1', 9_000))
      expect(await rawLines(ledger)).toHaveLength(121)
      await appendDispatch(ledger, recordOf('fresh-2', 9_100))
      await new Promise(resolve => setTimeout(resolve, 250))
      const records = await readLedger(ledger)
      expect(records).toHaveLength(LEDGER_MAX_SESSIONS)
      // 最新的两单必须还在（修剪保留最新 100 个会话）。
      expect(records.map(record => record.sessionId)).toContain('fresh-1')
      expect(records.map(record => record.sessionId)).toContain('fresh-2')
      await flushLedgerWrites(ledger)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('失败恢复与同会话重复追加', () => {
  test('appendFile 失败后队列保留，路径恢复后下一拍自动落盘（Minor-1）', async () => {
    const dir = await tempDir()
    const warnings: string[] = []
    const originalWarn = console.warn
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(' '))
    }
    try {
      const nested = join(dir, 'nested')
      await mkdir(nested)
      const ledger = join(nested, 'dispatched-sessions.jsonl')
      process.env[MARK_FLUSH_ENV] = '100'
      await appendDispatch(ledger, recordOf('s1', 1))
      // 先冲掉 appendDispatch 的冷启动节拍，让后面的 markRead 自己挂的那一拍成为唯一节拍。
      await flushLedgerWrites(ledger)
      expect(await markRead(ledger, 's1', 41, 1234)).toBe(true)

      // 制造瞬时写失败：目录被删后那一拍 append 必 ENOENT。
      await rm(nested, { recursive: true, force: true })
      expect(
        await waitFor(() => warnings.some(line => line.includes(ledger) && line.includes('could not be written'))),
      ).toBe(true)
      expect(existsSync(ledger)).toBe(false)

      // 路径恢复后不手动 flush：只靠失败后重挂的节拍自动落盘。
      await mkdir(nested, { recursive: true })
      expect(await waitFor(() => existsSync(ledger))).toBe(true)
      expect(await readFile(ledger, 'utf8')).toContain('"lastReadSeq":41')
      await flushLedgerWrites(ledger)
    } finally {
      console.warn = originalWarn
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('同会话重复 appendDispatch + 待写标记：槽内按 dispatchedAt 重排，落盘以槽内最新记录为准（Minor-2）', async () => {
    const dir = await tempDir()
    try {
      const ledger = join(dir, 'dispatched-sessions.jsonl')
      const seeded = ['s0', 's1', 's2', 's3', 's4'].map((sessionId, index) => JSON.stringify(recordOf(sessionId, 1_000 + index * 10)))
      await writeFile(ledger, seeded.join('\n') + '\n', 'utf8')
      expect(await readLedger(ledger)).toHaveLength(5)

      expect(await markRead(ledger, 's2', 41, 1234)).toBe(true)
      await appendDispatch(ledger, recordOf('s2', 5_000))
      await flushLedgerWrites(ledger)

      const cached = await readLedger(ledger)
      expect(cached.map(record => record.sessionId)).toEqual(['s0', 's1', 's3', 's4', 's2'])
      expect(cached.find(record => record.sessionId === 's2')).toMatchObject({ dispatchedAt: 5_000 })
      // 清槽后按文件原文重算：缓存视图与文件最新记录必须逐条一致。
      clearCacheSlots()
      expect(await readLedger(ledger)).toEqual(cached)
      expect((await rawLines(ledger)).at(-1)).toContain('"dispatchedAt":5000')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('flush 挂起期间新入队的标记不会被成功后清队列误删，下一拍自动落盘（Minor-3）', async () => {
    const dir = await tempDir()
    try {
      const ledger = join(dir, 'dispatched-sessions.jsonl')
      // 8 MB 记录让第一次 appendFile 在事件循环上停留足够久，稳定制造「flush 挂起中」窗口。
      const big = 'x'.repeat(8 * 1024 * 1024)
      const seeded = [
        JSON.stringify({ ...recordOf('s1', 1), promptHead: big }),
        JSON.stringify(recordOf('s2', 2)),
      ]
      await writeFile(ledger, seeded.join('\n') + '\n', 'utf8')
      await readLedger(ledger)
      process.env[MARK_FLUSH_ENV] = '100'
      expect(await markRead(ledger, 's1', 1, 1000)).toBe(true)

      const flushing = flushLedgerWrites(ledger)
      expect(await markRead(ledger, 's2', 2, 2000)).toBe(true)
      await flushing
      const afterFirstFlush = (await stat(ledger)).size

      // 第二条是 flush 挂起期间入队的：成功的清理不得带走它，100 ms 后的下一拍应自动落盘。
      expect(await waitFor(async () => (await stat(ledger)).size > afterFirstFlush)).toBe(true)
      const raw = await readFile(ledger, 'utf8')
      expect(raw).toContain('"lastReadSeq":1')
      expect(raw).toContain('"lastReadSeq":2')
      await flushLedgerWrites(ledger)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
