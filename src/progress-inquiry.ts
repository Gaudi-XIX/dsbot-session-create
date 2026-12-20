// 进度问询的纯规则层：状态账读写、档位计算、三类判定与三条文案。
//
// 分工（design.md「Core Design」）：
//   ① 本文件只做判定与记账：全部同步、入参全显式，测试可直接注入假 now 与假盘；
//   ② 「什么时候扫、怎么探会话、怎么发」全在 src/core.ts 的既有闭包里 —— 本文件不碰宿主对象，
//      也不出现任何调度原语（结构断言：tasks.md AC-14）；
//   ③ 不 import 本仓任何模块：src/config.ts 已经单向 import core（`src/config.ts:4`），
//      本模块若反过来 import 谁都会和它一起成环（结构断言：tasks.md AC-8）。
//      因此阈值参数只在这里声明它真正消费的 8 个字段（与 `src/config.ts` 的 ProgressConfig 同形，
//      由 core 的调用点做结构对齐），配置的加载/默认值/校验在 `src/config.ts`。
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/** 状态账文件名。它跟派送台账同目录（目录算法在 `src/core.ts` 的 defaultLedgerPath 那边）。 */
export const PROGRESS_STATE_FILE = 'progress-inquiry.json'
export const PROGRESS_STATE_VERSION = 1
/**
 * 状态账会话表上限：超出按 firstSeenAt 升序丢最旧的（常量，不开放配置）。
 * 取值 500 ≈ 台账上限 `LEDGER_MAX_SESSIONS`（`src/core.ts:1522`，100）的 5 倍：够装下五轮台账轮转的
 * 观测点，又不至于让一份 JSON 状态账随派单量无限长。
 */
export const PROGRESS_MAX_SESSIONS = 500

const MINUTE_MS = 60_000

/** 进度问询真正消费的 8 个阈值，形状与 `src/config.ts` 的 ProgressConfig 一致（见文件头 ③）。 */
export type ProgressScanConfig = {
  scanMinutes: number
  idleMinutes: number
  stallMinutes: number
  inquiryCooldownMinutes: number
  inquiryMaxPerSession: number
  summaryCooldownMinutes: number
  summaryEnabled: boolean
  summaryListLimit: number
}

// ---------------------------------------------------------------------------
// 台账行与回执账条目：只声明判定要用的字段（结构兼容 core 的 DispatchRecord 与 outbox 的 ReceiptEntry）
// ---------------------------------------------------------------------------

export type ProgressRecord = {
  sessionId: string
  title?: string
  dispatchedAt: number
  dispatcherSessionId?: string
  notifiedAt?: number
}

export type ProgressReceipt = {
  sessionId: string
  kind?: 'receipt' | 'deadline'
  status: 'pending' | 'delivered' | 'abandoned'
}

// ---------------------------------------------------------------------------
// 状态账
// ---------------------------------------------------------------------------

export type ProgressSessionState = {
  /** 首次见到这一单的时刻。修剪按它升序丢最旧。 */
  firstSeenAt: number
  /** 上一次观测到的宿主事件序号（`agent.session.seq`）。 */
  lastSeq?: number
  /** `lastSeq` 最后一次变化的时刻。「在跑但不出活」的比较基准。 */
  lastSeqChangeAt?: number
  /** 已经自动探询过几次。 */
  inquiryCount?: number
  lastInquiryAt?: number
  /** 「疑似卡住」已经报给派单方的时刻；有新事件即清掉，下一轮卡住可以再报一次。 */
  stuckNotifiedAt?: number
  /**
   * 观测到「已收口」的时刻。它存在的唯一理由：回执账 24 小时后会修剪掉已收口账
   * （`src/outbox.ts:246`），而放弃收口（`abandonedReason: no-mark` 等）不写 `notifiedAt`
   * （`src/core.ts:2747`）—— 不永久抑制，这些早就结过账的会话会每 24 小时被重新探询一遍。
   */
  settledAt?: number
}

export type ProgressBatchState = {
  /** 基线 N：批内未收口量的上界（重基线规则见 design.md「批、N 与档位」）。 */
  baselineN: number
  /** 见过的最大 N。汇总条数上限按它算，不因重基线回退。 */
  maxN: number
  baselineAt: number
  /** 已发过汇总的档位 k。 */
  tiersSent: number[]
  summaryCount: number
  lastSummaryAt?: number
}

export type ProgressState = {
  version: number
  sessions: Record<string, ProgressSessionState>
  batches: Record<string, ProgressBatchState>
}

export function emptyProgressState(): ProgressState {
  return { version: PROGRESS_STATE_VERSION, sessions: {}, batches: {} }
}

/**
 * 状态账的盘面与时序：读写都能换掉（测试用计数器假盘验证「内容未变不写盘」）。
 * 读：文件不存在返回 undefined；其它失败抛给调用方判（调用方一律 fail-open）。
 */
export type ProgressStateIo = {
  readText: (path: string) => string | undefined
  writeText: (path: string, text: string) => void
}

export const nodeProgressStateIo: ProgressStateIo = {
  readText: (path) => {
    try {
      return readFileSync(path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return undefined
      throw error
    }
  },
  writeText: (path, text) => {
    mkdirSync(dirname(path), { recursive: true })
    const tmp = `${path}.${process.pid}.tmp`
    writeFileSync(tmp, text, 'utf8')
    renameSync(tmp, path)
  },
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** 读出来的形状一律按「能认几个字段认几个」归一：坏条目丢掉，不因为一条坏账把整份状态判无效。 */
function normalizeProgressState(parsed: unknown): ProgressState {
  const state = emptyProgressState()
  if (typeof parsed !== 'object' || parsed === null) return state
  const raw = parsed as { sessions?: unknown; batches?: unknown }
  if (typeof raw.sessions === 'object' && raw.sessions !== null && !Array.isArray(raw.sessions)) {
    for (const [sessionId, value] of Object.entries(raw.sessions as Record<string, unknown>)) {
      if (sessionId === '' || typeof value !== 'object' || value === null || Array.isArray(value)) continue
      const entry = value as Record<string, unknown>
      const firstSeenAt = finiteNumber(entry.firstSeenAt)
      const session: ProgressSessionState = { firstSeenAt: firstSeenAt ?? 0 }
      const lastSeq = finiteNumber(entry.lastSeq)
      if (lastSeq !== undefined) session.lastSeq = lastSeq
      const lastSeqChangeAt = finiteNumber(entry.lastSeqChangeAt)
      if (lastSeqChangeAt !== undefined) session.lastSeqChangeAt = lastSeqChangeAt
      const inquiryCount = finiteNumber(entry.inquiryCount)
      if (inquiryCount !== undefined) session.inquiryCount = inquiryCount
      const lastInquiryAt = finiteNumber(entry.lastInquiryAt)
      if (lastInquiryAt !== undefined) session.lastInquiryAt = lastInquiryAt
      const stuckNotifiedAt = finiteNumber(entry.stuckNotifiedAt)
      if (stuckNotifiedAt !== undefined) session.stuckNotifiedAt = stuckNotifiedAt
      const settledAt = finiteNumber(entry.settledAt)
      if (settledAt !== undefined) session.settledAt = settledAt
      state.sessions[sessionId] = session
    }
  }
  if (typeof raw.batches === 'object' && raw.batches !== null && !Array.isArray(raw.batches)) {
    for (const [key, value] of Object.entries(raw.batches as Record<string, unknown>)) {
      if (key === '' || typeof value !== 'object' || value === null || Array.isArray(value)) continue
      const entry = value as Record<string, unknown>
      const baselineN = finiteNumber(entry.baselineN)
      const maxN = finiteNumber(entry.maxN)
      const baselineAt = finiteNumber(entry.baselineAt)
      if (baselineN === undefined || maxN === undefined || baselineAt === undefined) continue
      const tiersSent = Array.isArray(entry.tiersSent)
        ? entry.tiersSent.map(item => finiteNumber(item)).filter((item): item is number => item !== undefined)
        : []
      const batch: ProgressBatchState = {
        baselineN,
        maxN,
        baselineAt,
        tiersSent,
        summaryCount: finiteNumber(entry.summaryCount) ?? 0,
      }
      const lastSummaryAt = finiteNumber(entry.lastSummaryAt)
      if (lastSummaryAt !== undefined) batch.lastSummaryAt = lastSummaryAt
      state.batches[key] = batch
    }
  }
  return state
}

export function readProgressState(
  path: string,
  options: { io?: ProgressStateIo; log?: (line: string) => void } = {},
): ProgressState {
  const io = options.io ?? nodeProgressStateIo
  let text: string | undefined
  try {
    text = io.readText(path)
  } catch (error) {
    options.log?.(`the progress state file could not be read, so this scan starts from an empty state (${(error as Error).message}).`)
    return emptyProgressState()
  }
  if (text === undefined || text.trim() === '') return emptyProgressState()
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    options.log?.(`the progress state file is not valid JSON, so this scan starts from an empty state (${(error as Error).message}).`)
    return emptyProgressState()
  }
  return normalizeProgressState(parsed)
}

function sortedProgressState(state: ProgressState): ProgressState {
  const sessions: Record<string, ProgressSessionState> = {}
  for (const sessionId of Object.keys(state.sessions).sort()) sessions[sessionId] = state.sessions[sessionId]
  const batches: Record<string, ProgressBatchState> = {}
  for (const key of Object.keys(state.batches).sort()) batches[key] = state.batches[key]
  return { version: state.version, sessions, batches }
}

export function serializeProgressState(state: ProgressState): string {
  return `${JSON.stringify(sortedProgressState(state), null, 2)}\n`
}

/**
 * 状态账落盘：空账不落盘（没有会话也没有批＝这一轮什么都没记，凭空造一份文件只会成为噪声），
 * 内容未变也不落盘（每 30 分钟无条件重写同一份 JSON 是纯磨损）。返回是否真的写了。
 */
export function writeProgressState(
  path: string,
  state: ProgressState,
  options: { io?: ProgressStateIo; log?: (line: string) => void } = {},
): boolean {
  const io = options.io ?? nodeProgressStateIo
  if (Object.keys(state.sessions).length === 0 && Object.keys(state.batches).length === 0) return false
  const text = serializeProgressState(state)
  let current: string | undefined
  try {
    current = io.readText(path)
  } catch {
    current = undefined
  }
  if (current === text) return false
  try {
    io.writeText(path, text)
    return true
  } catch (error) {
    options.log?.(`the progress state file could not be written (${(error as Error).message}).`)
    return false
  }
}

/**
 * 状态账修剪：
 *   ① 会话条目在「台账里已经没有这一行、且已经记过 settledAt」时删（还在台账上的观测点要留着）；
 *   ② 会话表超过 PROGRESS_MAX_SESSIONS 时按 firstSeenAt 升序丢最旧的；
 *   ③ 批条目在未收口量 R == 0 时删（这一批结清了，档位账没有意义）。
 */
export function pruneProgressState(
  state: ProgressState,
  options: { liveSessionIds: string[]; remainingByBatch: Record<string, number> },
): ProgressState {
  const live = new Set(options.liveSessionIds)
  const sessions: Record<string, ProgressSessionState> = {}
  for (const [sessionId, entry] of Object.entries(state.sessions)) {
    if (!live.has(sessionId) && typeof entry.settledAt === 'number') continue
    sessions[sessionId] = entry
  }
  const ids = Object.keys(sessions)
  if (ids.length > PROGRESS_MAX_SESSIONS) {
    const oldest = ids
      .sort((a, b) => (sessions[a].firstSeenAt - sessions[b].firstSeenAt) || a.localeCompare(b))
      .slice(0, ids.length - PROGRESS_MAX_SESSIONS)
    for (const sessionId of oldest) delete sessions[sessionId]
  }
  const batches: Record<string, ProgressBatchState> = {}
  for (const [key, entry] of Object.entries(state.batches)) {
    if ((options.remainingByBatch[key] ?? 0) === 0) continue
    batches[key] = entry
  }
  return { version: state.version, sessions, batches }
}

// ---------------------------------------------------------------------------
// 档位：threshold_k = floor(N / 2**k)，k 取到阈值 >= 1；上限 cap = ceil(log2(maxN))
// ---------------------------------------------------------------------------

export function tierThresholds(n: number): number[] {
  const size = Math.floor(n)
  if (!Number.isFinite(size) || size < 1) return []
  const thresholds: number[] = []
  for (let k = 1; ; k += 1) {
    const threshold = Math.floor(size / 2 ** k)
    if (threshold < 1) return thresholds
    thresholds.push(threshold)
  }
}

export function tierCap(n: number): number {
  const size = Math.floor(n)
  if (!Number.isFinite(size) || size < 1) return 0
  return Math.ceil(Math.log2(size))
}

// ---------------------------------------------------------------------------
// 三类判定
// ---------------------------------------------------------------------------

export type SessionProbe = { ok: true; status?: string; seq?: number } | { ok: false; reason?: string }

export type SessionVerdict =
  | { kind: 'settled' }
  | { kind: 'undecidable'; reason: string }
  | { kind: 'inquiry'; idleMinutes: number; attempt: number }
  | { kind: 'stalled'; stillMinutes: number; seq: number }
  | {
      kind: 'quiet'
      reason: 'idle-not-due' | 'inquiry-capped' | 'inquiry-cooldown' | 'no-seq-baseline' | 'stall-not-due' | 'stall-reported'
    }

/** 回执账里这一单是不是已经有终态（与 `src/core.ts:2843` 的 receiptClosed 同一套坐标，不另立一套）。 */
export function receiptClosedFor(sessionId: string, receipts: ProgressReceipt[]): boolean {
  return receipts.some(
    entry => entry.sessionId === sessionId && (entry.kind ?? 'receipt') === 'receipt' && entry.status !== 'pending',
  )
}

/**
 * 「无终态」三条件同时成立才算候选（design.md「无终态」节）：
 * ① 台账行没有 `notifiedAt`；② 回执账没有该会话的已收口 receipt；③ 状态账没有 `settledAt`。
 */
export function hasTerminal(
  record: ProgressRecord,
  receipts: ProgressReceipt[],
  session: ProgressSessionState | undefined,
): boolean {
  if (typeof record.notifiedAt === 'number' && Number.isFinite(record.notifiedAt)) return true
  if (receiptClosedFor(record.sessionId, receipts)) return true
  return typeof session?.settledAt === 'number'
}

/**
 * 空闲从什么时候算起：取保守下界 `max(dispatchedAt, lastSeqChangeAt ?? dispatchedAt)` ——
 * 宁可晚判一分钟，也不把刚派出去、正在跑的会话误标成「空闲」。
 */
export function idleSinceOf(record: ProgressRecord, session: ProgressSessionState | undefined): number {
  const dispatchedAt = Number.isFinite(record.dispatchedAt) ? record.dispatchedAt : 0
  const changedAt = finiteNumber(session?.lastSeqChangeAt) ?? dispatchedAt
  return Math.max(dispatchedAt, changedAt)
}

export function judgeSession(input: {
  now: number
  config: ProgressScanConfig
  record: ProgressRecord
  probe: SessionProbe
  session: ProgressSessionState | undefined
  receipts: ProgressReceipt[]
}): SessionVerdict {
  const { now, config, record, probe, session, receipts } = input
  if (hasTerminal(record, receipts, session)) return { kind: 'settled' }
  // 宿主要么报状态要么报错：报错时无法区分「在跑」「已销毁」「宿主读不出」，
  // 任何一档判定都会误伤（对死会话发探询＝纯噪音，对在跑的会话插话＝违反用户口径），所以走不可判定。
  if (!probe.ok) return { kind: 'undecidable', reason: probe.reason ?? 'the harness would not resolve this Session' }
  const status = typeof probe.status === 'string' && probe.status !== '' ? probe.status : undefined
  if (status === undefined) return { kind: 'undecidable', reason: 'the harness reports no status for this Session' }
  const idleFor = now - idleSinceOf(record, session)
  if (status === 'idle') {
    if (idleFor < config.idleMinutes * MINUTE_MS) return { kind: 'quiet', reason: 'idle-not-due' }
    const attempt = session?.inquiryCount ?? 0
    if (attempt >= config.inquiryMaxPerSession) return { kind: 'quiet', reason: 'inquiry-capped' }
    const lastInquiryAt = finiteNumber(session?.lastInquiryAt)
    if (lastInquiryAt !== undefined && now - lastInquiryAt < config.inquiryCooldownMinutes * MINUTE_MS) {
      return { kind: 'quiet', reason: 'inquiry-cooldown' }
    }
    return { kind: 'inquiry', idleMinutes: Math.floor(idleFor / MINUTE_MS), attempt: attempt + 1 }
  }
  // 在跑：staleness 只能靠宿主分配的事件序号（seq）判 —— seq 不变即无新事件。
  const seq = finiteNumber(probe.seq)
  if (seq === undefined || session === undefined) return { kind: 'quiet', reason: 'no-seq-baseline' }
  if (session.lastSeq !== seq) return { kind: 'quiet', reason: 'no-seq-baseline' }
  const changedAt = finiteNumber(session.lastSeqChangeAt)
  if (changedAt === undefined) return { kind: 'quiet', reason: 'no-seq-baseline' }
  const stillFor = now - changedAt
  if (stillFor < config.stallMinutes * MINUTE_MS) return { kind: 'quiet', reason: 'stall-not-due' }
  if (typeof session.stuckNotifiedAt === 'number') return { kind: 'quiet', reason: 'stall-reported' }
  return { kind: 'stalled', stillMinutes: Math.floor(stillFor / MINUTE_MS), seq }
}

// ---------------------------------------------------------------------------
// 一次扫描的计划
// ---------------------------------------------------------------------------

/** 批键 = 派单方会话 id；缺失或自派的台账行不进任何批（与 `src/core.ts:1592` 的 trimLedger 同形排除）。 */
export function batchKeyOf(record: ProgressRecord): string {
  const key = typeof record.dispatcherSessionId === 'string' ? record.dispatcherSessionId : ''
  if (key === '' || key === record.sessionId) return ''
  return key
}

export type PlannedSend = {
  /** 收件会话 id：探询发给被派会话本身，卡住标记与汇总发给派单方。 */
  to: string
  kind: 'inquiry' | 'stall' | 'summary'
  text: string
  /**
   * 确定性 requestId：同一次扫描的计划重放时宿主按它去重（状态账写盘失败、进程重启都会导致重放）。
   */
  requestId: string
}

export type ScanPlan = {
  sends: PlannedSend[]
  nextState: ProgressState
  candidates: number
  settled: number
  undecidable: number
}

export type ScanInput = {
  now: number
  config: ProgressScanConfig
  state: ProgressState
  rows: ProgressRecord[]
  receipts: ProgressReceipt[]
  probes: Record<string, SessionProbe>
  /** 批键 → 此刻可投的派单方会话 id；'' 表示解析不到（不发、不计戳）。 */
  dispatchers: Record<string, string>
}

function titleOf(record: ProgressRecord): string {
  const title = typeof record.title === 'string' ? record.title.trim() : ''
  return title === '' ? '(untitled)' : title
}

function cloneProgressState(state: ProgressState): ProgressState {
  return JSON.parse(JSON.stringify(state)) as ProgressState
}

/**
 * 一次扫描的全部决策（纯函数：不读盘、不发消息、不碰宿主）。
 * 顺序：无终态筛候选 → 逐会话判定（只读旧观测点）→ 更新观测点 → 批档位 → 修剪。
 */
export function planScan(input: ScanInput): ScanPlan {
  const { now, config, rows, receipts, probes, dispatchers } = input
  const state = cloneProgressState(input.state)
  const sends: PlannedSend[] = []
  let settled = 0
  let undecidable = 0
  const candidates: ProgressRecord[] = []

  for (const row of rows) {
    const session = state.sessions[row.sessionId]
    if (hasTerminal(row, receipts, session)) {
      settled += 1
      // D-6：格 A（notifiedAt）留在台账行上、随行一起消失，不会单独被修剪；格 B（回执账已收口）
      // 却会被 24 小时修剪抹掉（`src/outbox.ts:246`）。所以只要观测到格 B 为真就打永久戳——
      // 否则「进程启动前就放弃收口」的单，会在修剪后重新变成候选，每 24 小时被探询一遍。
      if (receiptClosedFor(row.sessionId, receipts)) {
        const entry = session ?? { firstSeenAt: now }
        state.sessions[row.sessionId] = entry
        if (typeof entry.settledAt !== 'number') entry.settledAt = now
      }
      continue
    }
    candidates.push(row)
  }

  for (const row of candidates) {
    const existing = state.sessions[row.sessionId]
    const session: ProgressSessionState = existing ?? { firstSeenAt: now }
    state.sessions[row.sessionId] = session
    const probe = probes[row.sessionId] ?? { ok: false, reason: 'this Session was not probed in this scan' }
    const verdict = judgeSession({ now, config, record: row, probe, session, receipts })
    // 观测点更新（判定用旧值，更新只影响下一次扫描）。
    if (probe.ok) {
      const seq = finiteNumber(probe.seq)
      if (seq !== undefined) {
        if (session.lastSeq !== seq) {
          session.lastSeq = seq
          session.lastSeqChangeAt = now
          delete session.stuckNotifiedAt
        } else if (session.lastSeqChangeAt === undefined) {
          session.lastSeqChangeAt = now
        }
      }
    }
    if (verdict.kind === 'undecidable') {
      undecidable += 1
      continue
    }
    if (verdict.kind === 'inquiry') {
      sends.push({
        to: row.sessionId,
        kind: 'inquiry',
        text: inquiryText({
          title: titleOf(row),
          sessionId: row.sessionId,
          idleMinutes: verdict.idleMinutes,
          thresholdMinutes: config.idleMinutes,
          attempt: verdict.attempt,
          max: config.inquiryMaxPerSession,
        }),
        requestId: `progress-inquiry:${row.sessionId}:${verdict.attempt}`,
      })
      session.inquiryCount = verdict.attempt
      session.lastInquiryAt = now
      continue
    }
    if (verdict.kind === 'stalled') {
      const batchKey = batchKeyOf(row)
      const target = batchKey === '' ? '' : (dispatchers[batchKey] ?? '')
      // 解析不到派单方（或它就是自己）：不发、不计戳，下一轮再判。
      if (target === '' || target === row.sessionId) continue
      sends.push({
        to: target,
        kind: 'stall',
        text: stallText({
          title: titleOf(row),
          sessionId: row.sessionId,
          seq: verdict.seq,
          stillMinutes: verdict.stillMinutes,
          thresholdMinutes: config.stallMinutes,
        }),
        requestId: `progress-stall:${row.sessionId}:${verdict.seq}`,
      })
      session.stuckNotifiedAt = now
    }
  }

  // 批：未收口量 R 按「候选行」计（批键缺失的自派行不进批）。
  const byBatch = new Map<string, ProgressRecord[]>()
  for (const row of candidates) {
    const key = batchKeyOf(row)
    if (key === '') continue
    const list = byBatch.get(key) ?? []
    list.push(row)
    byBatch.set(key, list)
  }
  const remainingByBatch: Record<string, number> = {}
  for (const [key, list] of byBatch) remainingByBatch[key] = list.length

  for (const key of new Set<string>([...Object.keys(state.batches), ...byBatch.keys()])) {
    const batch = state.batches[key]
    const count = remainingByBatch[key] ?? 0
    if (batch === undefined) {
      if (count === 0) continue
      // 首见：R 就是基线，任何档位都没跨（threshold_1 恒小于 N）。
      state.batches[key] = { baselineN: count, maxN: count, baselineAt: now, tiersSent: [], summaryCount: 0 }
      continue
    }
    if (count === 0) {
      delete state.batches[key]
      continue
    }
    if (count > batch.baselineN) {
      // 重基线：R 涨回基线之上就重设档位；summaryCount / lastSummaryAt 保留（上限按 maxN 算）。
      batch.baselineN = count
      batch.maxN = Math.max(batch.maxN, count)
      batch.baselineAt = now
      batch.tiersSent = []
      continue
    }
    if (!config.summaryEnabled) continue
    const thresholds = tierThresholds(batch.baselineN)
    const crossed: number[] = []
    for (let k = 1; k <= thresholds.length; k += 1) {
      if (count <= thresholds[k - 1] && !batch.tiersSent.includes(k)) crossed.push(k)
    }
    if (crossed.length === 0) continue
    if (batch.summaryCount >= tierCap(batch.maxN)) continue
    const lastSummaryAt = finiteNumber(batch.lastSummaryAt)
    if (lastSummaryAt !== undefined && now - lastSummaryAt < config.summaryCooldownMinutes * MINUTE_MS) continue
    const target = dispatchers[key] ?? ''
    // 解析不到派单方：这条汇总发不出去，档位也不消费（D-5：消费了却没发会永久丢一档），下一轮再说。
    if (target === '') continue
    const items = (byBatch.get(key) ?? []).slice(0, config.summaryListLimit)
    const count0 = batch.summaryCount + 1
    sends.push({
      to: target,
      kind: 'summary',
      text: summaryText({
        remaining: count,
        baselineN: batch.baselineN,
        tiers: crossed,
        count: count0,
        cap: tierCap(batch.maxN),
        items: items.map(item => ({ title: titleOf(item), sessionId: item.sessionId })),
        listLimit: config.summaryListLimit,
      }),
      requestId: `progress-summary:${key}:${count0}`,
    })
    batch.tiersSent = [...batch.tiersSent, ...crossed].sort((a, b) => a - b)
    batch.summaryCount = count0
    batch.lastSummaryAt = now
  }

  const nextState = pruneProgressState(state, {
    liveSessionIds: rows.map(row => row.sessionId),
    remainingByBatch,
  })
  return { sends, nextState, candidates: candidates.length, settled, undecidable }
}

/** 台账上还有没有「无终态」的会话 —— 定时器该不该为进度扫描留一路就靠它。 */
export function hasUnsettled(input: {
  rows: ProgressRecord[]
  receipts: ProgressReceipt[]
  state: ProgressState
}): boolean {
  return input.rows.some(row => !hasTerminal(row, input.receipts, input.state.sessions[row.sessionId]))
}

// ---------------------------------------------------------------------------
// 三条文案：只拼盘上事实（标题、sessionId、分钟数、第几次、剩余/基线），不加推断
// ---------------------------------------------------------------------------

export function inquiryText(input: {
  title: string
  sessionId: string
  idleMinutes: number
  thresholdMinutes: number
  attempt: number
  max: number
}): string {
  return [
    `[进度问询 · ${input.title}] session ${input.sessionId} · 已闲置 ${input.idleMinutes} 分钟（阈值 ${input.thresholdMinutes}）· 第 ${input.attempt}/${input.max} 次`,
    '台账上这一单还没有终态：做完了请在最终答复末尾写 [DISPATCH DONE]；卡住了回一条说明卡在哪一步。',
  ].join('\n')
}

export function stallText(input: {
  title: string
  sessionId: string
  seq: number
  stillMinutes: number
  thresholdMinutes: number
}): string {
  return [
    `[疑似卡住 · ${input.title}] session ${input.sessionId} · 在跑，但 seq=${input.seq} 已连续 ${input.stillMinutes} 分钟没有新事件（阈值 ${input.thresholdMinutes}）`,
    '这一条只做标记、不插话：用 read_session_transcript 看它停在哪；要收口就续投或重派。',
  ].join('\n')
}

export function summaryText(input: {
  remaining: number
  baselineN: number
  tiers: number[]
  count: number
  cap: number
  items: { title: string; sessionId: string }[]
  listLimit: number
}): string {
  const lines = input.items.map(item => `- ${item.title} · session ${item.sessionId}`)
  const more = input.remaining > input.items.length ? `- …另有 ${input.remaining - input.items.length} 单未列（上限 ${input.listLimit}）` : ''
  return [
    `[未收口汇总] 剩余 ${input.remaining}/${input.baselineN} 单没有终态 · 本次跨过档位 ${input.tiers.join(',')} · 第 ${input.count}/${input.cap} 条`,
    ...lines,
    ...(more === '' ? [] : [more]),
  ].join('\n')
}
