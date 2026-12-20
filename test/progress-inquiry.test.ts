// 进度问询的纯规则层（src/progress-inquiry.ts）与阈值加载（src/config.ts 的 loadProgressConfig）单测。
// 全部注入假 now 与假盘/假写盘：这一层不许碰真实盘上的台账，也不许依赖任何宿主对象。
import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { TEST_TIMEOUT_MS, uniqueTmpRoot } from './helpers/tmp-root'

setDefaultTimeout(TEST_TIMEOUT_MS)

import { DEFAULT_PROGRESS_CONFIG, loadProgressConfig, validateProgressConfig } from '../src/config'
import {
  PROGRESS_MAX_SESSIONS,
  emptyProgressState,
  hasTerminal,
  idleSinceOf,
  judgeSession,
  planScan,
  pruneProgressState,
  readProgressState,
  tierCap,
  tierThresholds,
  writeProgressState,
  type ProgressReceipt,
  type ProgressRecord,
  type ProgressScanConfig,
  type ProgressState,
  type SessionProbe,
} from '../src/progress-inquiry'

const TMP_ROOT = uniqueTmpRoot('progress-inquiry')
afterAll(() => {
  rmSync(TMP_ROOT, { recursive: true, force: true })
})

const MINUTE = 60_000

function config(overrides: Partial<ProgressScanConfig> = {}): ProgressScanConfig {
  return { ...DEFAULT_PROGRESS_CONFIG, ...overrides }
}

function record(sessionId: string, overrides: Partial<ProgressRecord> = {}): ProgressRecord {
  return { sessionId, title: `任务 ${sessionId}`, dispatchedAt: 1_000_000, dispatcherSessionId: 'chief-1', ...overrides }
}

function rows(count: number, overrides: Partial<ProgressRecord> = {}): ProgressRecord[] {
  return Array.from({ length: count }, (_, index) => record(`sess-${index + 1}`, overrides))
}

/** 让一条候选落在「刚观测过、还没到任何阈值」的安静态，把用例聚焦到被断言的判定上。 */
function quietProbes(input: ProgressRecord[], seq = 1): Record<string, SessionProbe> {
  const probes: Record<string, SessionProbe> = {}
  for (const row of input) probes[row.sessionId] = { ok: true, status: 'idle', seq }
  return probes
}

function stateWith(
  sessions: Record<string, ProgressState['sessions'][string]>,
  batches: Record<string, ProgressState['batches'][string]> = {},
): ProgressState {
  return { ...emptyProgressState(), sessions, batches }
}

describe('tierThresholds：N/2^k 档位', () => {
  test('N=32 → 16/8/4/2/1', () => {
    expect(tierThresholds(32)).toEqual([16, 8, 4, 2, 1])
  })

  test('N=3 → 只剩 floor(3/2)=1（floor(3/4)=0 即止）', () => {
    expect(tierThresholds(3)).toEqual([1])
  })

  test('N=1 → 没有档位', () => {
    expect(tierThresholds(1)).toEqual([])
  })

  test('N=0 与负值 → 没有档位（防御）', () => {
    expect(tierThresholds(0)).toEqual([])
    expect(tierThresholds(-5)).toEqual([])
  })
})

describe('tierCap：汇总条数上限 ceil(log2 N)', () => {
  test('N=32 → 5', () => {
    expect(tierCap(32)).toBe(5)
  })

  test('N=1 → 0（单条派单不发汇总）', () => {
    expect(tierCap(1)).toBe(0)
  })

  test('N=100 → 7', () => {
    expect(tierCap(100)).toBe(7)
  })

  test('N=2 → 1、N=3 → 2', () => {
    expect(tierCap(2)).toBe(1)
    expect(tierCap(3)).toBe(2)
  })
})

describe('summary-merge：跨档合并一条、冷却不消费、cap 封顶', () => {
  const now = 10_000_000

  function baselineState(overrides: Partial<ProgressState['batches'][string]> = {}): ProgressState {
    return stateWith({}, {
      'chief-1': { baselineN: 32, maxN: 32, baselineAt: 0, tiersSent: [], summaryCount: 0, ...overrides },
    })
  }

  test('R 从 32 掉到 2：一次跨 k=1..4，只产一条汇总，tiersSent 记满四档', () => {
    const input = rows(2)
    const plan = planScan({
      now,
      config: config({ idleMinutes: 600 }),
      state: baselineState(),
      rows: input,
      receipts: [],
      probes: quietProbes(input),
      dispatchers: { 'chief-1': 'chief-session' },
    })
    expect(plan.sends).toHaveLength(1)
    expect(plan.sends[0].kind).toBe('summary')
    expect(plan.sends[0].to).toBe('chief-session')
    expect(plan.sends[0].text).toContain('剩余 2/32 单')
    expect(plan.sends[0].text).toContain('1,2,3,4')
    expect(plan.nextState.batches['chief-1'].tiersSent).toEqual([1, 2, 3, 4])
    expect(plan.nextState.batches['chief-1'].summaryCount).toBe(1)
    expect(plan.nextState.batches['chief-1'].lastSummaryAt).toBe(now)
  })

  test('冷却期内（10 分钟前刚发过）不再产，tiersSent 不变（不消费档位）', () => {
    const input = rows(1)
    const plan = planScan({
      now,
      config: config({ idleMinutes: 600 }),
      state: baselineState({ tiersSent: [1, 2, 3, 4], summaryCount: 1, lastSummaryAt: now - 10 * MINUTE }),
      rows: input,
      receipts: [],
      probes: quietProbes(input),
      dispatchers: { 'chief-1': 'chief-session' },
    })
    expect(plan.sends).toHaveLength(0)
    expect(plan.nextState.batches['chief-1'].tiersSent).toEqual([1, 2, 3, 4])
    expect(plan.nextState.batches['chief-1'].summaryCount).toBe(1)
  })

  test('summaryCount 已到 cap（maxN=4 → cap=2）后不再产', () => {
    const input = rows(1)
    const plan = planScan({
      now,
      config: config({ idleMinutes: 600 }),
      state: baselineState({ baselineN: 4, maxN: 4, tiersSent: [1], summaryCount: 2 }),
      rows: input,
      receipts: [],
      probes: quietProbes(input),
      dispatchers: { 'chief-1': 'chief-session' },
    })
    expect(plan.sends).toHaveLength(0)
    expect(plan.nextState.batches['chief-1'].tiersSent).toEqual([1])
  })

  test('R 涨回基线之上 → 重基线：baselineN/maxN 抬升、tiersSent 清零、summaryCount 保留', () => {
    const input = rows(8)
    const plan = planScan({
      now,
      config: config({ idleMinutes: 600 }),
      state: baselineState({ baselineN: 4, maxN: 4, tiersSent: [1, 2], summaryCount: 1 }),
      rows: input,
      receipts: [],
      probes: quietProbes(input),
      dispatchers: { 'chief-1': 'chief-session' },
    })
    expect(plan.sends).toHaveLength(0)
    const batch = plan.nextState.batches['chief-1']
    expect(batch.baselineN).toBe(8)
    expect(batch.maxN).toBe(8)
    expect(batch.tiersSent).toEqual([])
    expect(batch.summaryCount).toBe(1)
  })

  test('summaryEnabled=false → 一发不发，档位也不消费', () => {
    const input = rows(2)
    const plan = planScan({
      now,
      config: config({ idleMinutes: 600, summaryEnabled: false }),
      state: baselineState(),
      rows: input,
      receipts: [],
      probes: quietProbes(input),
      dispatchers: { 'chief-1': 'chief-session' },
    })
    expect(plan.sends).toHaveLength(0)
    expect(plan.nextState.batches['chief-1'].tiersSent).toEqual([])
  })

  test('解析不到派单方（dispatchers 里批键映射到空串）→ 不发、不消费档位', () => {
    const input = rows(2)
    const plan = planScan({
      now,
      config: config({ idleMinutes: 600 }),
      state: baselineState(),
      rows: input,
      receipts: [],
      probes: quietProbes(input),
      dispatchers: { 'chief-1': '' },
    })
    expect(plan.sends).toHaveLength(0)
    expect(plan.nextState.batches['chief-1'].tiersSent).toEqual([])
  })
})

describe('verdict：空闲无终态 / 在跑无新事件 / 不可判定', () => {
  const now = 5_000_000

  test('idleSince 取 max(dispatchedAt, lastSeqChangeAt ?? dispatchedAt)', () => {
    const session = { firstSeenAt: 0, lastSeqChangeAt: 4_000_000 }
    expect(idleSinceOf(record('sess-1', { dispatchedAt: 1_000_000 }), session)).toBe(4_000_000)
    expect(idleSinceOf(record('sess-2', { dispatchedAt: 4_500_000 }), session)).toBe(4_500_000)
    expect(idleSinceOf(record('sess-3', { dispatchedAt: 1_000_000 }), undefined)).toBe(1_000_000)
  })

  test('空闲满 30 分钟且无终态 → inquiry（第 1 次）', () => {
    const verdict = judgeSession({
      now,
      config: config(),
      record: record('sess-1'),
      probe: { ok: true, status: 'idle', seq: 1 },
      session: { firstSeenAt: 0, lastSeqChangeAt: now - 31 * MINUTE },
      receipts: [],
    })
    expect(verdict).toEqual({ kind: 'inquiry', idleMinutes: 31, attempt: 1 })
  })

  test('空闲未满 30 分钟 → quiet(idle-not-due)', () => {
    const verdict = judgeSession({
      now,
      config: config(),
      record: record('sess-1'),
      probe: { ok: true, status: 'idle', seq: 1 },
      session: { firstSeenAt: 0, lastSeqChangeAt: now - 10 * MINUTE },
      receipts: [],
    })
    expect(verdict).toEqual({ kind: 'quiet', reason: 'idle-not-due' })
  })

  test('空闲但 60 分钟冷却未过 → quiet(inquiry-cooldown)', () => {
    const verdict = judgeSession({
      now,
      config: config(),
      record: record('sess-1'),
      probe: { ok: true, status: 'idle', seq: 1 },
      session: { firstSeenAt: 0, lastSeqChangeAt: now - 120 * MINUTE, inquiryCount: 1, lastInquiryAt: now - 10 * MINUTE },
      receipts: [],
    })
    expect(verdict).toEqual({ kind: 'quiet', reason: 'inquiry-cooldown' })
  })

  test('空闲但已达 inquiryMaxPerSession（2 次）→ quiet(inquiry-capped)', () => {
    const verdict = judgeSession({
      now,
      config: config(),
      record: record('sess-1'),
      probe: { ok: true, status: 'idle', seq: 1 },
      session: { firstSeenAt: 0, lastSeqChangeAt: now - 300 * MINUTE, inquiryCount: 2, lastInquiryAt: now - 300 * MINUTE },
      receipts: [],
    })
    expect(verdict).toEqual({ kind: 'quiet', reason: 'inquiry-capped' })
  })

  test('在跑且 seq 未变满 60 分钟 → stalled', () => {
    const verdict = judgeSession({
      now,
      config: config(),
      record: record('sess-1'),
      probe: { ok: true, status: 'running', seq: 7 },
      session: { firstSeenAt: 0, lastSeq: 7, lastSeqChangeAt: now - 61 * MINUTE },
      receipts: [],
    })
    expect(verdict).toEqual({ kind: 'stalled', stillMinutes: 61, seq: 7 })
  })

  test('在跑但 seq 变了（有新事件）→ quiet(no-seq-baseline)', () => {
    const verdict = judgeSession({
      now,
      config: config(),
      record: record('sess-1'),
      probe: { ok: true, status: 'running', seq: 8 },
      session: { firstSeenAt: 0, lastSeq: 7, lastSeqChangeAt: now - 120 * MINUTE },
      receipts: [],
    })
    expect(verdict).toEqual({ kind: 'quiet', reason: 'no-seq-baseline' })
  })

  test('在跑但宿主不给 seq → quiet(no-seq-baseline)，不误判停滞', () => {
    const verdict = judgeSession({
      now,
      config: config(),
      record: record('sess-1'),
      probe: { ok: true, status: 'running' },
      session: { firstSeenAt: 0, lastSeqChangeAt: now - 120 * MINUTE },
      receipts: [],
    })
    expect(verdict).toEqual({ kind: 'quiet', reason: 'no-seq-baseline' })
  })

  test('在跑但还没满 60 分钟 → quiet(stall-not-due)', () => {
    const verdict = judgeSession({
      now,
      config: config(),
      record: record('sess-1'),
      probe: { ok: true, status: 'running', seq: 7 },
      session: { firstSeenAt: 0, lastSeq: 7, lastSeqChangeAt: now - 30 * MINUTE },
      receipts: [],
    })
    expect(verdict).toEqual({ kind: 'quiet', reason: 'stall-not-due' })
  })

  test('已报过一次且 seq 仍未变 → quiet(stall-reported)', () => {
    const verdict = judgeSession({
      now,
      config: config(),
      record: record('sess-1'),
      probe: { ok: true, status: 'running', seq: 7 },
      session: { firstSeenAt: 0, lastSeq: 7, lastSeqChangeAt: now - 120 * MINUTE, stuckNotifiedAt: now - 30 * MINUTE },
      receipts: [],
    })
    expect(verdict).toEqual({ kind: 'quiet', reason: 'stall-reported' })
  })

  test('宿主解析不出会话（error）→ undecidable', () => {
    const verdict = judgeSession({
      now,
      config: config(),
      record: record('sess-1'),
      probe: { ok: false, reason: 'no such Session' },
      session: undefined,
      receipts: [],
    })
    expect(verdict).toEqual({ kind: 'undecidable', reason: 'no such Session' })
  })

  test('宿主给了会话但没给 status → undecidable', () => {
    const verdict = judgeSession({
      now,
      config: config(),
      record: record('sess-1'),
      probe: { ok: true, seq: 1 },
      session: undefined,
      receipts: [],
    })
    expect(verdict.kind).toBe('undecidable')
  })
})

describe('settled-suppress：已收口的会话永不再探询', () => {
  const now = 10_000_000

  test('notifiedAt 在场 → 已有终态', () => {
    expect(hasTerminal(record('sess-1', { notifiedAt: 2_000_000 }), [], undefined)).toBe(true)
  })

  test('回执账已收口（delivered）→ 早有终态', () => {
    const receipts: ProgressReceipt[] = [{ sessionId: 'sess-1', kind: 'receipt', status: 'delivered' }]
    expect(hasTerminal(record('sess-1'), receipts, undefined)).toBe(true)
  })

  test('放弃收口（abandoned）且没有 notifiedAt → 仍算已收口（格 B 不能只看 notifiedAt）', () => {
    const receipts: ProgressReceipt[] = [{ sessionId: 'sess-1', status: 'abandoned' }]
    expect(hasTerminal(record('sess-1'), receipts, undefined)).toBe(true)
  })

  test('deadline 账收口不算回执终态（坐标只认 kind=receipt）', () => {
    const receipts: ProgressReceipt[] = [{ sessionId: 'sess-1', kind: 'deadline', status: 'delivered' }]
    expect(hasTerminal(record('sess-1'), receipts, undefined)).toBe(false)
  })

  test('回执账被 24 小时修剪后，settledAt 仍把这一单挡在候选之外', () => {
    const input = rows(1)
    const first = planScan({
      now,
      config: config({ idleMinutes: 600 }),
      state: emptyProgressState(),
      rows: input,
      receipts: [{ sessionId: 'sess-1', kind: 'receipt', status: 'abandoned' }],
      probes: quietProbes(input),
      dispatchers: { 'chief-1': 'chief-session' },
    })
    expect(first.nextState.sessions['sess-1'].settledAt).toBe(now)
    // 下一轮：回执账已被修剪（空账），台账行照旧没有 notifiedAt。
    const second = planScan({
      now: now + 60 * MINUTE,
      config: config({ idleMinutes: 0 }),
      state: first.nextState,
      rows: input,
      receipts: [],
      probes: quietProbes(input),
      dispatchers: { 'chief-1': 'chief-session' },
    })
    expect(second.sends).toHaveLength(0)
    expect(second.candidates).toBe(0)
    expect(second.settled).toBe(1)
  })
})

describe('state：状态账读写、空账与坏 JSON', () => {
  function counterIo(initial: string | undefined) {
    const io = {
      writes: [] as string[],
      texts: new Map<string, string>(),
      readText: (path: string) => (io.texts.has(path) ? io.texts.get(path) : initial),
      writeText: (path: string, text: string) => {
        io.writes.push(text)
        io.texts.set(path, text)
      },
    }
    return io
  }

  test('内容未变时不写盘（注入的写盘函数 0 次调用）', () => {
    const io = counterIo(undefined)
    const state = stateWith({ 'sess-1': { firstSeenAt: 1, lastSeq: 3 } })
    expect(writeProgressState('ignored.json', state, { io })).toBe(true)
    expect(io.writes).toHaveLength(1)
    // 同一份内容再写一次：一个字节都不该动盘。
    expect(writeProgressState('ignored.json', state, { io })).toBe(false)
    expect(io.writes).toHaveLength(1)
  })

  test('空账不落盘（凭空造一份空 JSON 只是噪声）', () => {
    const io = counterIo(undefined)
    expect(writeProgressState('ignored.json', emptyProgressState(), { io })).toBe(false)
    expect(io.writes).toHaveLength(0)
  })

  test('坏 JSON → 按空状态处理并留一行 log', () => {
    const dir = join(TMP_ROOT, 'bad-state')
    mkdirSync(dir, { recursive: true })
    const path = join(dir, 'progress-inquiry.json')
    writeFileSync(path, '{ this is not json', 'utf8')
    const logs: string[] = []
    const state = readProgressState(path, { log: line => logs.push(line) })
    expect(state.sessions).toEqual({})
    expect(state.batches).toEqual({})
    expect(logs).toHaveLength(1)
    expect(logs[0]).toContain('not valid JSON')
  })

  test('读回来的形状：坏条目丢弃、其余字段原样保留', () => {
    const dir = join(TMP_ROOT, 'shape')
    mkdirSync(dir, { recursive: true })
    const path = join(dir, 'progress-inquiry.json')
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        sessions: {
          'sess-1': { firstSeenAt: 11, lastSeq: 3, lastSeqChangeAt: 22, inquiryCount: 1, settledAt: 33 },
          'sess-bad': 'not an object',
        },
        batches: { 'chief-1': { baselineN: 4, maxN: 8, baselineAt: 5, tiersSent: [1, 2], summaryCount: 1 } },
      }),
      'utf8',
    )
    const state = readProgressState(path)
    expect(Object.keys(state.sessions)).toEqual(['sess-1'])
    expect(state.sessions['sess-1']).toEqual({ firstSeenAt: 11, lastSeq: 3, lastSeqChangeAt: 22, inquiryCount: 1, settledAt: 33 })
    expect(state.batches['chief-1'].tiersSent).toEqual([1, 2])
  })

  test('修剪：台账行已消失且记过 settledAt 才删，行还在就留着', () => {
    const state = stateWith({
      gone: { firstSeenAt: 1, settledAt: 2 },
      goneNoStamp: { firstSeenAt: 1 },
      live: { firstSeenAt: 1, settledAt: 2 },
    }, { 'chief-1': { baselineN: 1, maxN: 1, baselineAt: 1, tiersSent: [], summaryCount: 0 } })
    const pruned = pruneProgressState(state, { liveSessionIds: ['live'], remainingByBatch: { 'chief-1': 0 } })
    expect(Object.keys(pruned.sessions)).toEqual(['goneNoStamp', 'live'])
    expect(pruned.batches).toEqual({})
  })

  test(`会话表上限 ${PROGRESS_MAX_SESSIONS}：超出按 firstSeenAt 升序丢最旧`, () => {
    const sessions: ProgressState['sessions'] = {}
    for (let index = 0; index < PROGRESS_MAX_SESSIONS + 3; index += 1) {
      sessions[`s-${String(index).padStart(4, '0')}`] = { firstSeenAt: index }
    }
    const live = Object.keys(sessions)
    const pruned = pruneProgressState(stateWith(sessions), { liveSessionIds: live, remainingByBatch: {} })
    expect(Object.keys(pruned.sessions)).toHaveLength(PROGRESS_MAX_SESSIONS)
    expect(pruned.sessions['s-0000']).toBeUndefined()
    expect(pruned.sessions['s-0002']).toBeUndefined()
    expect(pruned.sessions['s-0003']).toBeDefined()
  })
})

describe('config：progress-config.json 的回落与失效', () => {
  const dir = join(TMP_ROOT, 'config')
  mkdirSync(dir, { recursive: true })

  function writeConfig(name: string, body: string): string {
    const path = join(dir, name)
    writeFileSync(path, body, 'utf8')
    return path
  }

  test('缺文件 → 八键全默认（30/30/60/60/2/60/true/5）', () => {
    const loaded = loadProgressConfig(join(dir, 'absent.json'))
    expect(loaded.disabled).toBe(false)
    expect(loaded.config).toEqual({
      scanMinutes: 30,
      idleMinutes: 30,
      stallMinutes: 60,
      inquiryCooldownMinutes: 60,
      inquiryMaxPerSession: 2,
      summaryCooldownMinutes: 60,
      summaryEnabled: true,
      summaryListLimit: 5,
    })
  })

  test('缺两个字段 → 只回落这两个，其余照写', () => {
    const loaded = loadProgressConfig(writeConfig('partial.json', JSON.stringify({ scanMinutes: 5, summaryListLimit: 2 })))
    expect(loaded.disabled).toBe(false)
    expect(loaded.config.scanMinutes).toBe(5)
    expect(loaded.config.summaryListLimit).toBe(2)
    expect(loaded.config.idleMinutes).toBe(30)
    expect(loaded.config.stallMinutes).toBe(60)
  })

  test('未知键 → disabled 且不抛', () => {
    const loaded = loadProgressConfig(writeConfig('unknown.json', JSON.stringify({ scanMinutes: 5, scanMinute: 5 })))
    expect(loaded.disabled).toBe(true)
    expect(loaded.reason).toContain('未知字段 scanMinute')
  })

  test('错类型 → disabled 且不抛', () => {
    expect(loadProgressConfig(writeConfig('wrong-type.json', JSON.stringify({ scanMinutes: '30' }))).disabled).toBe(true)
    expect(loadProgressConfig(writeConfig('wrong-bool.json', JSON.stringify({ summaryEnabled: 1 }))).disabled).toBe(true)
  })

  test('summaryListLimit 越界（21）→ disabled', () => {
    expect(loadProgressConfig(writeConfig('limit.json', JSON.stringify({ summaryListLimit: 21 }))).disabled).toBe(true)
  })

  test('坏 JSON → disabled 且不抛', () => {
    const loaded = loadProgressConfig(writeConfig('broken.json', '{ scanMinutes: 30'))
    expect(loaded.disabled).toBe(true)
    expect(loaded.reason).toContain('不是合法 JSON')
  })

  test('validateProgressConfig：顶层不是对象 → disabled', () => {
    expect(validateProgressConfig([]).disabled).toBe(true)
    expect(validateProgressConfig(null).disabled).toBe(true)
  })
})
