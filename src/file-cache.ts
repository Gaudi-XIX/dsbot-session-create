// 文件读缓存：只做「stat 键 + 上次解析结果」这一件事，台账、回执账、bot/state.json 三个消费者共用。
//
// 为什么是 stat 键而不是「读一次就永远用」：这些文件有外部写者（另一个进程实例、手工排查、
// 整份重写的 trim）。键取 `dev:ino:size:mtimeNs:ctimeNs` 五值全等（bigint stat 的纳秒字段）——
// 追加/原地截断改 size 与 mtimeNs，`tmp`+`rename` 整份重写换 ino（本机 NTFS 实测 rename 后
// ino +1），同尺寸原地改写由纳秒 ctimeNs 兜底，三类写者都能检出。
//
// 本机实测（2026-12-22，NTFS）：dev/ino 为 bigint（ino=562949953771666），mtimeNs/ctimeNs
// 为纳秒整数；两次写间隔 ≥0.5 ms 即取到不同纳秒值，零间隔背靠背写仍可能落在同一时间戳刻度，
// 属已知极端边界。退化面：落在 ino 恒 0 或时间戳只有秒级分辨率的文件系统（FAT / 部分网络盘）
// 上时，谓词退到 size 单格——本模块不为它加兜底分支，边界写进 README。
//
// 解析器抛异常时**不装槽**、原样抛出：一次瞬时坏读不许被缓存粘住（否则坏 JSON 会被当成
// 「没有账」静默丢债）；解析器返回 undefined 同样不装槽（调用方按「暂时没有」处理，下次重试）。
import { readFile, stat } from 'node:fs/promises'

export type StatKey = { dev: bigint; ino: bigint; size: number; mtimeNs: bigint; ctimeNs: bigint }

type SlotRecord = { path: string; key: StatKey; value: unknown }

/** 槽上限：生产实际 ≤ 4 个（台账 / 回执账 / bot 状态 / 测试临时路径），64 只是兜住测试与多路径。 */
export const FILE_CACHE_MAX_SLOTS = 64

const slots = new Map<string, SlotRecord>()

type SlotCounters = { reads: number; hits: number; misses: number; parses: number }
const counters = new Map<string, SlotCounters>()
const totals: SlotCounters = { reads: 0, hits: 0, misses: 0, parses: 0 }

/** 槽的物理键 = 命名空间 + 路径：同一个命名空间下多个路径（测试、多工作区）不会互相覆盖。 */
function slotKey(slot: string, path: string): string {
  return `${slot}\u0000${path}`
}

function counterOf(slot: string): SlotCounters {
  let entry = counters.get(slot)
  if (entry === undefined) {
    entry = { reads: 0, hits: 0, misses: 0, parses: 0 }
    counters.set(slot, entry)
  }
  return entry
}

function bump(slot: string, field: keyof SlotCounters): void {
  counterOf(slot)[field] += 1
  totals[field] += 1
}

type BigIntStatFields = { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }

function keyOf(stats: BigIntStatFields): StatKey {
  return {
    dev: stats.dev,
    ino: stats.ino,
    size: Number(stats.size),
    mtimeNs: stats.mtimeNs,
    ctimeNs: stats.ctimeNs,
  }
}

function sameKey(a: StatKey, b: StatKey): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  )
}

function put(slot: string, path: string, key: StatKey, value: unknown): void {
  const physical = slotKey(slot, path)
  slots.delete(physical)
  slots.set(physical, { path, key, value })
  if (slots.size <= FILE_CACHE_MAX_SLOTS) return
  // 超出上限：清掉插入最早的一半（Map 保住插入顺序），不让测试里的临时路径把槽撑爆。
  const drop = Math.ceil(FILE_CACHE_MAX_SLOTS / 2)
  let removed = 0
  for (const oldest of slots.keys()) {
    slots.delete(oldest)
    removed += 1
    if (removed >= drop) break
  }
}

export type CacheStatSnapshot = {
  reads: number
  hits: number
  misses: number
  parses: number
  slots: Record<string, SlotCounters>
}

/** 读计数快照。`reads` = 真正 readFile 的次数（缓存命中不增）；`slots` 按命名空间分开数。 */
export function cacheStats(): CacheStatSnapshot {
  const bySlot: Record<string, SlotCounters> = {}
  for (const [name, entry] of counters) bySlot[name] = { ...entry }
  return { ...totals, slots: bySlot }
}

export function resetCacheStats(): void {
  counters.clear()
  totals.reads = 0
  totals.hits = 0
  totals.misses = 0
  totals.parses = 0
}

/** 取槽里当前的值（不 stat、不读盘）：写者就地维护自己那份解析结果时用。 */
export function peekSlot<T>(slot: string, path: string): T | undefined {
  return slots.get(slotKey(slot, path))?.value as T | undefined
}

/** 取槽里当前的键（不 stat）：写者追加后按「旧 size + 字节数」校验期望体量时用。 */
export function peekSlotKey(slot: string, path: string): StatKey | undefined {
  return slots.get(slotKey(slot, path))?.key
}

/** 当前槽表快照（只给测试与排障看名称，不暴露值）。 */
export function cachedSlots(): string[] {
  return [...slots.values()].map(record => record.path)
}

/**
 * 读穿透：stat 命中槽就直返上次解析值（0 次 readFile、0 次 parse）；否则 readFile + parse + 装槽。
 * ENOENT ⇒ 清槽并返回 undefined（调用方映射成各自的「空账」语义）；其它 stat/read 错误原样抛。
 */
export async function readThrough<T>(slot: string, path: string, parse: (text: string) => T): Promise<T | undefined> {
  let stats: BigIntStatFields
  try {
    stats = await stat(path, { bigint: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
      invalidateSlot(slot, path)
      bump(slot, 'misses')
      return undefined
    }
    throw error
  }
  const key = keyOf(stats)
  const existing = slots.get(slotKey(slot, path))
  if (existing !== undefined && sameKey(existing.key, key)) {
    bump(slot, 'hits')
    return existing.value as T
  }
  bump(slot, 'misses')
  const text = await readFile(path, 'utf8')
  bump(slot, 'reads')
  const value = parse(text)
  bump(slot, 'parses')
  if (value !== undefined) put(slot, path, key, value)
  return value
}

/**
 * 写者装槽：刚写完这条路时用。再 stat 一次，字节数与写者算出的期望值相等才装——
 * 防「外部写者插在我们的写与 stat 之间」，那时键已经不是我们写下的那份内容了。
 */
export async function installSlot<T>(slot: string, path: string, value: T, expectedBytes: number): Promise<void> {
  let stats: BigIntStatFields
  try {
    stats = await stat(path, { bigint: true })
  } catch {
    invalidateSlot(slot, path)
    return
  }
  if (Number(stats.size) !== expectedBytes) {
    invalidateSlot(slot, path)
    return
  }
  put(slot, path, keyOf(stats), value)
}

/** 让一个槽失效。给了 path 就只失效那一个路径的槽；不给就清掉该命名空间下全部。 */
export function invalidateSlot(slot: string, path?: string): void {
  if (path !== undefined) {
    slots.delete(slotKey(slot, path))
    return
  }
  for (const physical of [...slots.keys()]) {
    if (physical.startsWith(`${slot}\u0000`)) slots.delete(physical)
  }
}

/** 测试用：清空槽表（不动计数）。 */
export function clearCacheSlots(): void {
  slots.clear()
}
