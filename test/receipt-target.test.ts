// 回执投递目标（2026-12-05）：派单期记 Bot 身份、投递期分层解析、权威才结清、ghost 挂账。
// 这里直接测 src/core.ts 的 createDispatchNotifier / createSessionIn 与两个解析助手；
// bot/state.json 一律用本文件自造的夹具（test/../.tmp/receipt-target-*），不读真盘。
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { TEST_TIMEOUT_MS, uniqueTmpRoot } from './helpers/tmp-root'

setDefaultTimeout(TEST_TIMEOUT_MS)
import {
  QUIET_WINDOW_MS,
  appendDispatch,
  createDispatchNotifier,
  createSessionIn,
  readLedger,
  resolveBotOfSession,
  resolveDispatcherTarget,
  resolveReturnTo,
  type DispatchRecord,
  type HostCtx,
} from '../src/core'
import {
  enqueueDeadline,
  enqueueEntry,
  readOutbox,
  receiptIdOf,
  writeOutbox,
  type ReceiptEntry,
} from '../src/outbox'

const TMP_ROOT = uniqueTmpRoot('receipt-target')

type Timer = { ms: number; fn: () => void | Promise<void>; cancelled: boolean }

type Scenario = {
  /** 按会话 id 指定宿主报的状态（缺省 idle）。 */
  statuses?: Record<string, unknown>
  /** 这些会话在宿主那里已经解析不出来。 */
  gone?: string[]
  /** 末条 assistant 文本（缺省带 [DISPATCH DONE]）。 */
  lastText?: string
  /** 本用例自己的 bot/state.json 夹具。 */
  botStatePath?: string
  /** 一条账最多试几次（缺省 RECEIPT_MAX_ATTEMPTS）。 */
  maxAttempts?: number
}

function statePathFor(name: string): string {
  return join(TMP_ROOT, `receipt-target-${name}.state.json`)
}

function ledgerFor(name: string): string {
  return join(TMP_ROOT, `receipt-target-${name}.jsonl`)
}

function outboxFor(name: string): string {
  return join(TMP_ROOT, `receipt-target-${name}.outbox.json`)
}

type BotFixture = { name?: string; sessionId?: string; segments?: { sessionId?: string }[] }

function writeState(path: string, bots: Record<string, BotFixture> | string): void {
  mkdirSync(TMP_ROOT, { recursive: true })
  writeFileSync(path, typeof bots === 'string' ? bots : JSON.stringify({ bots }), 'utf8')
}

async function seed(ledgerPath: string, overrides: Partial<DispatchRecord> = {}): Promise<void> {
  await appendDispatch(ledgerPath, {
    sessionId: 'sess-1',
    title: '投标跟进',
    placement: 'workspace ws-1 (投标)',
    dispatchedAt: 1_000_000,
    promptHead: '接着做投标第三章',
    dispatcherSessionId: 'chief-1',
    ...overrides,
  })
}

function receiptEntry(overrides: Partial<ReceiptEntry> = {}): ReceiptEntry {
  return {
    receiptId: receiptIdOf('sess-1', 10),
    sessionId: 'sess-1',
    headSeq: 10,
    dispatcherSessionId: 'chief-1',
    mark: '[DISPATCH DONE]',
    endTime: 2_000_000,
    status: 'pending',
    attempts: 0,
    createdAt: 2_000_000,
    ...overrides,
  }
}

function deadlineEntry(overrides: Partial<ReceiptEntry> = {}): ReceiptEntry {
  return enqueueDeadline([], {
    sessionId: 'sess-1',
    dispatcherSessionId: 'chief-1',
    mark: '',
    endTime: 1_940_000,
    status: 'pending',
    attempts: 0,
    createdAt: 1_900_000,
    deadline: { dueAt: 1_940_000, intervalMs: 60_000 },
    ...overrides,
  })[0]
}

function harness(name: string, scenario: Scenario = {}) {
  const ledgerPath = ledgerFor(name)
  const outboxPath = outboxFor(name)
  const timers: Timer[] = []
  const prompts: Record<string, unknown>[] = []
  const logs: string[] = []
  let clock = 2_000_000

  const page = async () => ({
    records: [
      {
        event: {
          type: 'assistant/message',
          seq: 10,
          time: 1,
          data: {
            turn: 1,
            step: 1,
            message: { role: 'assistant', content: [{ type: 'text', text: scenario.lastText ?? '结论行\n[DISPATCH DONE]' }] },
          },
        },
      },
      { event: { type: 'turn/end', seq: 12, time: 1, data: { turn: 1, reason: { kind: 'completed' } } } },
    ],
    hasMore: false,
  })

  const controller = {
    async resolveAgent(sessionId: string) {
      if (scenario.gone?.includes(sessionId) === true) return { error: { message: 'no such Session' } }
      const status = scenario.statuses !== undefined && sessionId in scenario.statuses ? scenario.statuses[sessionId] : 'idle'
      return { agent: { session: { id: sessionId, seq: 1 }, status } }
    },
    async prompt(options: Record<string, unknown>) {
      prompts.push(options)
      return true
    },
    page,
  }

  const notifier = createDispatchNotifier({
    ledger: ledgerPath,
    outboxPath,
    ...(scenario.botStatePath === undefined ? {} : { botStatePath: scenario.botStatePath }),
    ...(scenario.maxAttempts === undefined ? {} : { maxAttempts: scenario.maxAttempts }),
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
    ledgerPath,
    outboxPath,
    notifier,
    timers,
    prompts,
    logs,
    clock: () => clock,
    tick: (ms: number) => {
      clock += ms
    },
  }
}

function promptText(prompt: Record<string, unknown> | undefined): string {
  const content = prompt?.content as { type: string; text: string }[] | undefined
  return content?.[0]?.text ?? ''
}

beforeAll(() => {
  mkdirSync(TMP_ROOT, { recursive: true })
})

afterAll(async () => {
  await rm(TMP_ROOT, { force: true, recursive: true })
})

describe('解析：回执目标四层与 Bot 反查', () => {
  test('解析：dispatcherBotId 命中 → 投给该 Bot 此刻的会话（source bot-id）', async () => {
    const path = statePathFor('resolve-bot-id')
    writeState(path, { 'bot-dev': { name: '开发', sessionId: 'chief-new' } })
    const target = await resolveDispatcherTarget(
      { dispatcherSessionId: 'chief-old', dispatcherBotId: 'bot-dev' },
      { botStatePath: path },
    )
    expect(target).toEqual({
      sessionId: 'chief-new',
      botId: 'bot-dev',
      botName: '开发',
      botKnown: true,
      authoritative: true,
      source: 'bot-id',
    })
    // 该 Bot 已不存在 → 仍认这一单归它（botKnown），但目标退回台账 id、判非权威。
    const missing = await resolveDispatcherTarget({ dispatcherSessionId: 'chief-old', dispatcherBotId: 'bot-gone' }, { botStatePath: path })
    expect(missing).toEqual({ sessionId: 'chief-old', botId: 'bot-gone', botKnown: true, authoritative: false, source: 'bot-id' })
  })

  test('解析：无 bot 字段时反查当前会话（source current-session）', async () => {
    const path = statePathFor('resolve-current')
    writeState(path, { 'bot-design': { name: '设计', sessionId: 'chief-1' } })
    const target = await resolveDispatcherTarget({ dispatcherSessionId: 'chief-1' }, { botStatePath: path })
    expect(target).toEqual({
      sessionId: 'chief-1',
      botId: 'bot-design',
      botName: '设计',
      botKnown: true,
      authoritative: true,
      source: 'current-session',
    })
  })

  test('解析：历史段唯一命中才认（source segments）；两个 Bot 同时命中 → legacy', async () => {
    const path = statePathFor('resolve-segments')
    writeState(path, {
      'bot-dev': { name: '开发', sessionId: 'chief-new', segments: [{ sessionId: 'chief-old' }] },
      'bot-design': { name: '设计', sessionId: 'chief-design', segments: [{ sessionId: 'chief-other' }] },
    })
    const target = await resolveDispatcherTarget({ dispatcherSessionId: 'chief-old' }, { botStatePath: path })
    expect(target.source).toBe('segments')
    expect(target.sessionId).toBe('chief-new')
    expect(target.botId).toBe('bot-dev')
    expect(target.authoritative).toBe(true)

    // 两个 Bot 的 segments 都含同一个旧段 id ⇒ 证据不成立，退回台账 id。
    const shared = statePathFor('resolve-segments-shared')
    writeState(shared, {
      'bot-a': { sessionId: 'chief-a', segments: [{ sessionId: 'chief-old' }] },
      'bot-b': { sessionId: 'chief-b', segments: [{ sessionId: 'chief-old' }] },
    })
    const ambiguous = await resolveDispatcherTarget({ dispatcherSessionId: 'chief-old' }, { botStatePath: shared })
    expect(ambiguous).toEqual({ sessionId: 'chief-old', botKnown: false, authoritative: false, source: 'legacy' })
    expect(await resolveBotOfSession('chief-old', { botStatePath: shared })).toBeUndefined()
  })

  test('解析：state 读不出 / 坏 JSON / bots 不是对象 → 一律 legacy，不抛（fail-open）', async () => {
    const missingPath = statePathFor('resolve-missing')
    const brokenPath = statePathFor('resolve-broken')
    writeState(brokenPath, '{not json')
    const shapePath = statePathFor('resolve-shape')
    writeState(shapePath, JSON.stringify({ bots: ['nope'] }))
    for (const path of [missingPath, brokenPath, shapePath]) {
      const target = await resolveDispatcherTarget({ dispatcherSessionId: 'chief-1' }, { botStatePath: path })
      expect(target).toEqual({ sessionId: 'chief-1', botKnown: false, authoritative: false, source: 'legacy' })
    }
  })

  test('解析：resolveReturnTo 命中 Bot 时带 botId；按名字命中取该 Bot 当前会话', async () => {
    const path = statePathFor('resolve-return-to')
    writeState(path, { 'bot-design': { name: '设计', sessionId: 'chief-design' } })
    const resolved = await resolveReturnTo('设计', { botStatePath: path })
    expect(resolved.sessionId).toBe('chief-design')
    expect(resolved.botId).toBe('bot-design')
    expect(resolved.botName).toBe('设计')
  })
})

describe('四态投递：权威结清与 ghost 挂账', () => {
  test('投递：派单方 id 未变 → 照旧投台账 id、delivered 结清、写 notifiedAt', async () => {
    const name = 'deliver-same'
    const h = harness(name, { botStatePath: statePathFor('deliver-same') })
    writeState(statePathFor('deliver-same'), { 'bot-a': { name: '设计', sessionId: 'chief-1' } })
    await seed(h.ledgerPath, { dispatcherBotId: 'bot-a' })
    await writeOutbox(h.outboxPath, enqueueEntry([], receiptEntry()))

    const report = await h.notifier.reconcile()
    expect(report.delivered).toBe(1)
    expect(h.prompts).toHaveLength(1)
    expect(h.prompts[0].sessionId).toBe('chief-1')
    expect(h.prompts[0].mode).toBe('queue')
    const entry = (await readOutbox(h.outboxPath))[0]
    expect(entry.status).toBe('delivered')
    expect(entry.deliveredTo).toBe('chief-1')
    expect(entry.dispatcherBotId).toBe('bot-a')
    const line = (await readLedger(h.ledgerPath)).find(record => record.sessionId === 'sess-1')
    expect(typeof line?.notifiedAt).toBe('number')
    expect(h.logs.some(text => text.includes('receipt for sess-1 delivered to the dispatching Session chief-1.'))).toBe(true)
  })

  test('投递：Bot 会话轮换 → 投新段并记 deliveredTo；日志写明 re-addressed', async () => {
    const name = 'deliver-rotated'
    const h = harness(name, { botStatePath: statePathFor('deliver-rotated') })
    writeState(statePathFor('deliver-rotated'), { 'bot-a': { name: '设计', sessionId: 'chief-new' } })
    await seed(h.ledgerPath, { dispatcherSessionId: 'chief-old', dispatcherBotId: 'bot-a' })
    await writeOutbox(h.outboxPath, enqueueEntry([], receiptEntry({ dispatcherSessionId: 'chief-old' })))

    const report = await h.notifier.reconcile()
    expect(report.delivered).toBe(1)
    expect(h.prompts[0].sessionId).toBe('chief-new')
    const entry = (await readOutbox(h.outboxPath))[0]
    expect(entry.status).toBe('delivered')
    expect(entry.deliveredTo).toBe('chief-new')
    expect(h.logs.some(text => text.includes('was re-addressed from chief-old to chief-new'))).toBe(true)
  })

  test('投递：Bot 已不存在、旧会话仍活 → 只投一次，账上留 delivered-to-ghost，不写 notifiedAt', async () => {
    const name = 'deliver-ghost'
    const h = harness(name, { botStatePath: statePathFor('deliver-ghost') })
    writeState(statePathFor('deliver-ghost'), { 'bot-other': { name: '治理', sessionId: 'chief-other' } })
    await seed(h.ledgerPath, { dispatcherSessionId: 'chief-1', dispatcherBotId: 'bot-gone' })
    await writeOutbox(h.outboxPath, enqueueEntry([], receiptEntry({ dispatcherBotId: 'bot-gone' })))

    const report = await h.notifier.reconcile()
    expect(report.pending).toBe(1)
    expect(h.prompts).toHaveLength(1)
    expect(h.prompts[0].sessionId).toBe('chief-1')
    const entry = (await readOutbox(h.outboxPath))[0]
    expect(entry.status).toBe('pending')
    expect(entry.deliveredTo).toBe('chief-1')
    expect(typeof entry.ghostDeliveredAt).toBe('number')
    expect(entry.notifiedAt).toBeUndefined()
    const line = (await readLedger(h.ledgerPath)).find(record => record.sessionId === 'sess-1')
    expect(line?.notifiedAt).toBeUndefined()
    expect(h.logs.some(text => text.includes('delivered-to-ghost'))).toBe(true)

    // 同一个 ghost 目标只投一次：再跑一轮 reconcile 不再发 prompt，债仍 pending。
    await h.notifier.reconcile()
    expect(h.prompts).toHaveLength(1)
    expect((await readOutbox(h.outboxPath))[0].status).toBe('pending')
  })

  test('投递：returnTo 兜底命中的是 Bot 当前会话 → 按权威结清，不被打成 ghost', async () => {
    const name = 'deliver-return-to'
    const h = harness(name, { gone: ['chief-dead'], botStatePath: statePathFor('deliver-return-to') })
    writeState(statePathFor('deliver-return-to'), { 'bot-design': { name: '设计', sessionId: 'chief-design' } })
    await seed(h.ledgerPath, { dispatcherSessionId: 'chief-dead', returnTo: '设计' })
    await writeOutbox(h.outboxPath, enqueueEntry([], receiptEntry({ dispatcherSessionId: 'chief-dead', returnTo: '设计' })))

    const report = await h.notifier.reconcile()
    expect(report.delivered).toBe(1)
    expect(h.prompts[0].sessionId).toBe('chief-design')
    const entry = (await readOutbox(h.outboxPath))[0]
    expect(entry.status).toBe('delivered')
    expect(entry.deliveredTo).toBe('chief-design')
    expect(entry.ghostDeliveredAt).toBeUndefined()
  })
})

describe('deadline：与回执同源、权威才升级', () => {
  test('deadline：派单方会话轮换 → 升级投给 Bot 当前会话，记 escalated 与 deliveredTo', async () => {
    const name = 'deadline-rotated'
    const h = harness(name, { botStatePath: statePathFor('deadline-rotated') })
    writeState(statePathFor('deadline-rotated'), { 'bot-a': { name: '设计', sessionId: 'chief-new' } })
    await seed(h.ledgerPath, { dispatcherSessionId: 'chief-old', dispatcherBotId: 'bot-a' })
    await writeOutbox(h.outboxPath, [deadlineEntry({ dispatcherSessionId: 'chief-old', dispatcherBotId: 'bot-a' })])

    const report = await h.notifier.reconcile()
    expect(report.delivered).toBe(1)
    expect(h.prompts).toHaveLength(1)
    expect(h.prompts[0].sessionId).toBe('chief-new')
    expect(promptText(h.prompts[0])).toContain('超时请人介入')
    const entry = (await readOutbox(h.outboxPath))[0]
    expect(entry.status).toBe('delivered')
    expect(entry.deadline?.escalated).toBe(true)
    expect(entry.deliveredTo).toBe('chief-new')
  })

  test('deadline：Bot 已不存在 → 一次都不投，计次到上限后以 dispatcher-gone 关账', async () => {
    const name = 'deadline-ghost'
    const h = harness(name, { maxAttempts: 2, botStatePath: statePathFor('deadline-ghost') })
    writeState(statePathFor('deadline-ghost'), { 'bot-other': { name: '治理', sessionId: 'chief-other' } })
    await seed(h.ledgerPath, { dispatcherSessionId: 'chief-1', dispatcherBotId: 'bot-gone' })
    await writeOutbox(h.outboxPath, [deadlineEntry({ dispatcherBotId: 'bot-gone' })])

    const first = await h.notifier.reconcile()
    expect(first.pending).toBe(1)
    expect(h.prompts).toHaveLength(0)
    expect((await readOutbox(h.outboxPath))[0].status).toBe('pending')
    expect((await readOutbox(h.outboxPath))[0].attempts).toBe(1)

    const second = await h.notifier.reconcile()
    expect(second.pending).toBe(1)
    expect((await readOutbox(h.outboxPath))[0].attempts).toBe(2)
    expect(h.prompts).toHaveLength(0)

    const third = await h.notifier.reconcile()
    expect(third.closed).toBe(1)
    const entry = (await readOutbox(h.outboxPath))[0]
    expect(entry.status).toBe('abandoned')
    expect(entry.abandonedReason).toBe('dispatcher-gone')
    expect(h.logs.some(text => text.includes('kept having no authoritative target'))).toBe(true)
  })
})

describe('目标不 idle：派活方在跑也照投（既有行为）', () => {
  test('派活方会话在宿主报 running → 仍按 queue 投递并结清', async () => {
    const name = 'target-running'
    const h = harness(name, { statuses: { 'chief-1': 'running' }, botStatePath: statePathFor('target-running') })
    writeState(statePathFor('target-running'), { 'bot-a': { name: '设计', sessionId: 'chief-1' } })
    await seed(h.ledgerPath, { dispatcherBotId: 'bot-a' })
    await writeOutbox(h.outboxPath, enqueueEntry([], receiptEntry()))

    const report = await h.notifier.reconcile()
    expect(report.delivered).toBe(1)
    expect(h.prompts).toHaveLength(1)
    expect(h.prompts[0].sessionId).toBe('chief-1')
    expect(h.prompts[0].mode).toBe('queue')
    expect((await readOutbox(h.outboxPath))[0].status).toBe('delivered')
  })
})

describe('老账回归：没有 bot 字段且反查不命中', () => {
  test('老账投台账 id 并 delivered 结清（与今天一致）', async () => {
    const name = 'legacy'
    const h = harness(name, { botStatePath: statePathFor('legacy') })
    writeState(statePathFor('legacy'), { 'bot-other': { name: '治理', sessionId: 'chief-other' } })
    await seed(h.ledgerPath)
    await writeOutbox(h.outboxPath, enqueueEntry([], receiptEntry()))

    const report = await h.notifier.reconcile()
    expect(report.delivered).toBe(1)
    expect(h.prompts).toHaveLength(1)
    expect(h.prompts[0].sessionId).toBe('chief-1')
    const entry = (await readOutbox(h.outboxPath))[0]
    expect(entry.status).toBe('delivered')
    expect(entry.deliveredTo).toBe('chief-1')
  })
})

describe('派单期记账：Bot 身份写进台账与 deadline 条目', () => {
  const ctx = {
    sessionController: {
      async create() {
        return { sessionId: 'sess-new' }
      },
      async prompt() {
        return true
      },
      async resolveAgent(sessionId: string) {
        return { agent: { session: { id: sessionId, seq: 1, requestHeader: () => ({ config: { provider: 'magpie-gateway', model: 'group/pool' } }) }, status: 'idle' } }
      },
    },
    tools: { register() {} },
    sessionTitle: { async rename() {} },
    workspaceRegistry: { get: () => ({ id: 'ws-1', title: '投标', path: 'F:\\workspaces\\ws-1' }), async archiveSession() {} },
  } as unknown as HostCtx

  function optionsFor(name: string, statePath: string | undefined) {
    return {
      ledger: ledgerFor(name),
      env: { DSH_HOME: join(TMP_ROOT, `receipt-target-${name}`), DSH_SESSION_CREATE_OUTBOX: outboxFor(name) },
      home: TMP_ROOT,
      ...(statePath === undefined ? {} : { botStatePath: statePath }),
      dispatcherSessionId: 'chief-1',
    }
  }

  test('派单期记账：state.json 命中时台账行与 deadline 条目都写 dispatcherBotId', async () => {
    const name = 'accounting-hit'
    const statePath = statePathFor(name)
    writeState(statePath, { 'bot-dev': { name: '开发', sessionId: 'chief-1' } })
    const opts = optionsFor(name, statePath)
    const result = await createSessionIn(ctx, { title: '复核单', prompt: '跑一下第三章', workspace: 'ws-1', deadlineMinutes: 10 }, opts)
    expect(result.sessionId).toBe('sess-new')
    const line = (await readLedger(opts.ledger)).find(record => record.sessionId === 'sess-new')
    expect(line?.dispatcherBotId).toBe('bot-dev')
    const watch = (await readOutbox(outboxFor(name))).find(entry => entry.kind === 'deadline')
    expect(watch?.dispatcherBotId).toBe('bot-dev')
  })

  test('派单期记账：state.json 不存在时派单照常成功，台账行不写该键', async () => {
    const name = 'accounting-miss'
    const opts = optionsFor(name, statePathFor(name))
    const result = await createSessionIn(ctx, { title: '复核单', prompt: '跑一下第三章', workspace: 'ws-1', deadlineMinutes: 10 }, opts)
    expect(result.sessionId).toBe('sess-new')
    const line = (await readLedger(opts.ledger)).find(record => record.sessionId === 'sess-new')
    expect(line).toBeDefined()
    expect(Object.hasOwn(line as object, 'dispatcherBotId')).toBe(false)
  })
})
