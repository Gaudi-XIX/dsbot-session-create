// 四项工具层防呆的单元测试（2026-12-23 治理报告 §四② 2-4）：
// ① 主 Bot 会话前台长 sleep 拦截（含复合命令、pwsh）；② 在途转录/台账限流；
// ③ DSH schedule_create 短定时器守卫。
// 直接测纯函数，再用假 ctx 驱动 installToolGuards 挂上的 tools/pre-execute 监听器。
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { TEST_TIMEOUT_MS, uniqueTmpRoot } from './helpers/tmp-root'

setDefaultTimeout(TEST_TIMEOUT_MS)

import {
  FOREGROUND_SLEEP_KIND,
  ReadThrottle,
  SCHEDULE_GUARD_KIND,
  THROTTLE_NOTICE_KIND,
  findLongSleep,
  installToolGuards,
  parseDtstart,
  scanLongSleeps,
  scheduleVerdict,
} from '../src/guards'

const TMP_ROOT = uniqueTmpRoot('guards')
const MAIN = 'session-main-1'
const WORK = 'session-work-1'

beforeAll(async () => {
  await mkdir(TMP_ROOT, { recursive: true })
})
afterAll(async () => {
  await rm(TMP_ROOT, { force: true, recursive: true })
})

let envSeq = 0
type LedgerRecord = {
  sessionId: string
  title: string
  placement: string
  dispatchedAt: number
  promptHead: string
  dispatcherSessionId: string
  notifiedAt?: number
}

function rec(sessionId: string, caller: string, extra: Partial<LedgerRecord> = {}): LedgerRecord {
  return { sessionId, title: 't', placement: 'p', dispatchedAt: 1, promptHead: 'h', dispatcherSessionId: caller, ...extra }
}

type Status = 'running' | 'idle'

async function makeEnv(
  botSessions: string[],
  records: LedgerRecord[] = [],
  status: Record<string, Status> = {},
  now: number = 1_000_000,
): Promise<{
  invoke: (tool: string, args: Record<string, unknown>, caller?: string) => Promise<{ result: unknown; allowed: boolean }>
  nowRef: { t: number }
}> {
  envSeq += 1
  const botStatePath = join(TMP_ROOT, `state-${envSeq}.json`)
  const ledgerPath = join(TMP_ROOT, `ledger-${envSeq}.jsonl`)
  const bots: Record<string, unknown> = {}
  botSessions.forEach((sessionId, index) => {
    bots[`bot-${index}`] = { id: `bot-${index}`, name: `b${index}`, sessionId }
  })
  await writeFile(botStatePath, JSON.stringify({ bots }), 'utf8')
  await writeFile(ledgerPath, records.map(line => JSON.stringify(line)).join('\n') + (records.length === 0 ? '' : '\n'), 'utf8')

  const handlers = new Map<string, (exec: unknown, next: () => unknown) => unknown>()
  const ctx = {
    on: (name: string, handler: (exec: unknown, next: () => unknown) => unknown) => handlers.set(name, handler),
    sessionController: {
      async resolveAgent(sessionId: string) {
        const st = status[sessionId]
        return { agent: { session: { id: sessionId, seq: 42 }, ...(st === undefined ? {} : { status: st }) } }
      },
    },
  }
  const nowRef = { t: now }
  installToolGuards(ctx as never, {
    botStatePath,
    ledgerPath,
    now: () => nowRef.t,
    throttle: new ReadThrottle(10 * 60 * 1000, () => nowRef.t),
  })
  const invoke = async (tool: string, args: Record<string, unknown>, caller = MAIN) => {
    const handler = handlers.get('tools/pre-execute')
    if (handler === undefined) throw new Error('no tools/pre-execute handler registered')
    let allowed = false
    const result = await handler({ name: tool, arguments: args, agent: { session: { id: caller } } }, () => {
      allowed = true
      return { kind: 'allow' }
    })
    return { result, allowed }
  }
  return { invoke, nowRef }
}

describe('前台长 sleep 识别', () => {
  test('短 sleep（<20s）不命中，≥20s 命中', () => {
    expect(findLongSleep('sleep 5')).toBeUndefined()
    expect(findLongSleep('sleep 19')).toBeUndefined()
    expect(findLongSleep('sleep 20')?.seconds).toBe(20)
    expect(findLongSleep('sleep 240')?.seconds).toBe(240)
  })

  test('复合命令里的 sleep 照样命中', () => {
    const hit = findLongSleep('sleep 240; cd /d/DSBOT; tail -n 20 run.log')
    expect(hit?.seconds).toBe(240)
    expect(findLongSleep('cd /x && sleep 10 && sleep 25')?.seconds).toBe(25)
    expect(findLongSleep('sleep 10 && sleep 15')).toBeUndefined()
  })

  test('带单位与 PowerShell Start-Sleep', () => {
    expect(findLongSleep('sleep 30s')?.seconds).toBe(30)
    expect(findLongSleep('sleep 0.5m')?.seconds).toBe(30)
    expect(findLongSleep('Start-Sleep -Seconds 30')?.kind).toBe('start-sleep')
    expect(findLongSleep('Start-Sleep -Milliseconds 25000')?.seconds).toBe(25)
    expect(findLongSleep('Start-Sleep -s 20')?.seconds).toBe(20)
    expect(findLongSleep('Start-Sleep 5')).toBeUndefined()
    expect(findLongSleep('Start-Sleep -Milliseconds 5000')).toBeUndefined()
  })

  test('认不出的时长/无关命令放行', () => {
    expect(scanLongSleeps('echo hi')).toEqual([])
    expect(findLongSleep('sleep $DURATION')).toBeUndefined()
    expect(findLongSleep('timeout /t 60')).toBeUndefined()
  })
})

describe('pre-execute：前台长 sleep 只拦主 Bot 会话', () => {
  test('主会话 sleep 240 → 拒绝并给出口', async () => {
    const env = await makeEnv([MAIN])
    const { result, allowed } = await env.invoke('ops_bash', { command: 'sleep 240; cd x; tail -f y' })
    expect(allowed).toBe(false)
    expect((result as { kind: string }).kind).toBe('deny')
    expect((result as { info: { name: string } }).info.name).toBe(FOREGROUND_SLEEP_KIND)
    expect((result as { reason: string }).reason).toContain('job_output({wait:true})')
  })

  test('主会话短 sleep / 无 sleep 放行', async () => {
    const env = await makeEnv([MAIN])
    expect((await env.invoke('ops_bash', { command: 'sleep 5' })).allowed).toBe(true)
    expect((await env.invoke('bash', { command: 'ls -la' })).allowed).toBe(true)
  })

  test('主会话 pwsh Start-Sleep 30 → 拒绝', async () => {
    const env = await makeEnv([MAIN])
    const { allowed, result } = await env.invoke('pwsh', { command: 'Start-Sleep -Seconds 30; Get-Process' })
    expect(allowed).toBe(false)
    expect((result as { info: { name: string } }).info.name).toBe(FOREGROUND_SLEEP_KIND)
  })

  test('工作会话 sleep 240 不受限', async () => {
    const env = await makeEnv([MAIN])
    expect((await env.invoke('ops_bash', { command: 'sleep 240' }, WORK)).allowed).toBe(true)
  })

  test('script_path 内部 sleep 属未覆盖残留：放行', async () => {
    const env = await makeEnv([MAIN])
    expect((await env.invoke('ops_bash', { command: 'sleep 240', script_path: '/tmp/x.sh' })).allowed).toBe(true)
  })
})

describe('在途转录/台账限流', () => {
  test('running 且无终态回执：同目标 10 分钟只放行第一次，full:true 放行', async () => {
    const env = await makeEnv([MAIN], [rec('session-target-1', MAIN)], { 'session-target-1': 'running' })
    expect((await env.invoke('read_session_transcript', { sessionId: 'session-target-1' })).allowed).toBe(true)
    const second = await env.invoke('read_session_transcript', { sessionId: 'session-target-1' })
    expect(second.allowed).toBe(false)
    expect((second.result as { info: { name: string } }).info.name).toBe(THROTTLE_NOTICE_KIND)
    expect((second.result as { reason: string }).reason).toContain('end this turn')
    expect((await env.invoke('read_session_transcript', { sessionId: 'session-target-1', full: true })).allowed).toBe(true)
  })

  test('目标 idle / 终态回执已到 / 非本插件派单 → 放行', async () => {
    const idleEnv = await makeEnv([MAIN], [rec('session-target-idle', MAIN)], { 'session-target-idle': 'idle' })
    expect((await idleEnv.invoke('read_session_transcript', { sessionId: 'session-target-idle' })).allowed).toBe(true)
    expect((await idleEnv.invoke('read_session_transcript', { sessionId: 'session-target-idle' })).allowed).toBe(true)

    const notifiedEnv = await makeEnv([MAIN], [rec('session-target-done', MAIN, { notifiedAt: 2 })], { 'session-target-done': 'running' })
    expect((await notifiedEnv.invoke('read_session_transcript', { sessionId: 'session-target-done' })).allowed).toBe(true)
    expect((await notifiedEnv.invoke('read_session_transcript', { sessionId: 'session-target-done' })).allowed).toBe(true)

    const notDispatched = await makeEnv([MAIN], [], { 'session-external': 'running' })
    expect((await notDispatched.invoke('read_session_transcript', { sessionId: 'session-external' })).allowed).toBe(true)
  })

  test('10 分钟窗口过后再次放行', async () => {
    const env = await makeEnv([MAIN], [rec('session-target-2', MAIN)], { 'session-target-2': 'running' })
    const nowRef = env.nowRef
    expect((await env.invoke('read_session_transcript', { sessionId: 'session-target-2' })).allowed).toBe(true)
    expect((await env.invoke('read_session_transcript', { sessionId: 'session-target-2' })).allowed).toBe(false)
    nowRef.t += 11 * 60 * 1000
    expect((await env.invoke('read_session_transcript', { sessionId: 'session-target-2' })).allowed).toBe(true)
  })

  test('list_dispatched_sessions 同样限流，工作会话与 full:true 放行', async () => {
    const env = await makeEnv([MAIN], [rec('session-target-3', MAIN)], { 'session-target-3': 'running' })
    expect((await env.invoke('list_dispatched_sessions', {})).allowed).toBe(true)
    const second = await env.invoke('list_dispatched_sessions', {})
    expect(second.allowed).toBe(false)
    expect((second.result as { info: { name: string } }).info.name).toBe(THROTTLE_NOTICE_KIND)
    expect((await env.invoke('list_dispatched_sessions', { full: true })).allowed).toBe(true)
    expect((await env.invoke('list_dispatched_sessions', {}, WORK)).allowed).toBe(true)
  })
})

describe('schedule_create 守卫', () => {
  const NOW = Date.parse('2026-12-24T01:12:59+08:00')

  test('parseDtstart：TZID 按 +08:00，Z 按 UTC', () => {
    expect(parseDtstart('DTSTART;TZID=Asia/Shanghai:20261224T012000')).toBe(Date.parse('2026-12-24T01:20:00+08:00'))
    expect(parseDtstart('DTSTART:20261224T012000Z')).toBe(Date.parse('2026-12-24T01:20:00Z'))
  })

  test('一次性 10 分钟内 / 高频 → 拒绝；远期 / 非 this_session → 放行', () => {
    const near = 'DTSTART;TZID=Asia/Shanghai:20261224T012000\nRRULE:FREQ=DAILY;COUNT=1'
    expect(scheduleVerdict({ target: 'this_session', rrule: near }, NOW).deny).toBe(true)
    const far = 'DTSTART;TZID=Asia/Shanghai:20261224T030000\nRRULE:FREQ=DAILY;COUNT=1'
    expect(scheduleVerdict({ target: 'this_session', rrule: far }, NOW).deny).toBe(false)
    const everyMinute = 'DTSTART;TZID=Asia/Shanghai:20261224T020000\nRRULE:FREQ=MINUTELY'
    expect(scheduleVerdict({ target: 'this_session', rrule: everyMinute }, NOW).deny).toBe(true)
    expect(scheduleVerdict({ target: 'new_once', rrule: near }, NOW).deny).toBe(false)
    // 省略 target 时宿主默认 this_session，同样要拦。
    expect(scheduleVerdict({ rrule: near }, NOW).deny).toBe(true)
  })

  test('pre-execute：有在途 running 派单才拦，无在途放行', async () => {
    const busy = await makeEnv([MAIN], [rec('session-target-4', MAIN)], { 'session-target-4': 'running' }, NOW)
    const near = 'DTSTART;TZID=Asia/Shanghai:20261224T012000\nRRULE:FREQ=DAILY;COUNT=1'
    const denied = await busy.invoke('schedule_create', { target: 'this_session', rrule: near })
    expect(denied.allowed).toBe(false)
    expect((denied.result as { info: { name: string } }).info.name).toBe(SCHEDULE_GUARD_KIND)
    expect((denied.result as { reason: string }).reason).toContain('arrives by itself')

    const idle = await makeEnv([MAIN], [rec('session-target-5', MAIN)], { 'session-target-5': 'idle' }, NOW)
    expect((await idle.invoke('schedule_create', { target: 'this_session', rrule: near })).allowed).toBe(true)

    const work = await makeEnv([MAIN], [rec('session-target-6', MAIN)], { 'session-target-6': 'running' }, NOW)
    expect((await work.invoke('schedule_create', { target: 'this_session', rrule: near }, WORK)).allowed).toBe(true)
  })
})
