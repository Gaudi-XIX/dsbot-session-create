// stat 键缓存层（src/file-cache.ts）与台账读缓存的失效面。
// 这一档钉的是「文件没变不重读、变了必须看见」两件事，以及三条外部写者形态：
// 追加（size+mtime 变）、整份替换（tmp+rename，ino 变）、删除重建（ENOENT → 再出现）。
import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { appendFile, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { TEST_TIMEOUT_MS, uniqueTmpRoot } from './helpers/tmp-root'

setDefaultTimeout(TEST_TIMEOUT_MS)
import { appendDispatch, readLedger, type DispatchRecord } from '../src/core'
import {
  FILE_CACHE_MAX_SLOTS,
  cacheStats,
  cachedSlots,
  clearCacheSlots,
  installSlot,
  readThrough,
  resetCacheStats,
} from '../src/file-cache'

const TMP_ROOT = uniqueTmpRoot('file-cache')

afterAll(async () => {
  await rm(TMP_ROOT, { recursive: true, force: true })
})

async function tempDir(): Promise<string> {
  await mkdir(TMP_ROOT, { recursive: true })
  return mkdtemp(join(TMP_ROOT, 'case-'))
}

function lineOf(sessionId: string, dispatchedAt: number): string {
  return JSON.stringify({ sessionId, title: sessionId, placement: 'p', dispatchedAt, promptHead: 'x' })
}

/** 每个用例一条独立路径：缓存按路径分槽，跨用例只有「同路径才算缓存」。 */
async function ledgerWith(dir: string, lines: string[]): Promise<string> {
  const path = join(dir, 'dispatched-sessions.jsonl')
  await writeFile(path, lines.join('\n') + '\n', 'utf8')
  return path
}

function readsOf(slot: string): number {
  return cacheStats().slots[slot]?.reads ?? 0
}

describe('读穿透：命中与失效', () => {
  test('同一文件连续 3 次 readLedger 只有 1 次真实读、2 次命中（AC2.2）', async () => {
    const dir = await tempDir()
    try {
      const ledger = await ledgerWith(dir, [lineOf('s1', 1), lineOf('s2', 2)])
      clearCacheSlots()
      resetCacheStats()
      const first = await readLedger(ledger)
      const second = await readLedger(ledger)
      const third = await readLedger(ledger)
      expect(first.map(record => record.sessionId)).toEqual(['s1', 's2'])
      expect(second.map(record => record.sessionId)).toEqual(['s1', 's2'])
      expect(third.map(record => record.sessionId)).toEqual(['s1', 's2'])
      expect(cacheStats().reads).toBe(1)
      expect(cacheStats().hits).toBe(2)
      expect(readsOf('ledger')).toBe(1)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('外部追加可见：绕过模块直接 appendFile 一行，下一次读见到且仍按 dispatchedAt 升序（AC3.1）', async () => {
    const dir = await tempDir()
    try {
      const ledger = await ledgerWith(dir, [lineOf('s2', 200), lineOf('s3', 300)])
      expect((await readLedger(ledger)).map(record => record.sessionId)).toEqual(['s2', 's3'])
      await appendFile(ledger, `${lineOf('s1', 100)}\n`, 'utf8')
      expect((await readLedger(ledger)).map(record => record.sessionId)).toEqual(['s1', 's2', 's3'])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('外部整份替换可见：tmp+rename 覆盖后下一次读返回新内容（AC3.2，ino 变化）', async () => {
    const dir = await tempDir()
    try {
      const ledger = await ledgerWith(dir, [lineOf('old', 100)])
      expect((await readLedger(ledger)).map(record => record.sessionId)).toEqual(['old'])
      const tmp = join(dir, 'replacement.tmp')
      await writeFile(tmp, `${lineOf('new-a', 200)}\n${lineOf('new-b', 300)}\n`, 'utf8')
      await rename(tmp, ledger)
      expect((await readLedger(ledger)).map(record => record.sessionId)).toEqual(['new-a', 'new-b'])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('删除重建可见：删掉台账读到空，重建后读到新行（AC3.3）', async () => {
    const dir = await tempDir()
    try {
      const ledger = await ledgerWith(dir, [lineOf('gone', 100)])
      expect(await readLedger(ledger)).toHaveLength(1)
      await rm(ledger, { force: true })
      expect(await readLedger(ledger)).toEqual([])
      await writeFile(ledger, `${lineOf('back', 100)}\n`, 'utf8')
      expect((await readLedger(ledger)).map(record => record.sessionId)).toEqual(['back'])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('坏 JSON 不粘槽：读到坏行跳过，整份坏不抛（台账是日志），修好文件后读到新内容（AC2.4 的台账侧）', async () => {
    const dir = await tempDir()
    try {
      const ledger = await ledgerWith(dir, [lineOf('ok', 100)])
      expect(await readLedger(ledger)).toHaveLength(1)
      // 追加一行坏 JSON：坏行跳过，其余照用（既有语义）。
      await appendFile(ledger, '{ 这不是 JSON\n', 'utf8')
      expect((await readLedger(ledger)).map(record => record.sessionId)).toEqual(['ok'])
      await writeFile(ledger, `${lineOf('fixed', 200)}\n`, 'utf8')
      expect((await readLedger(ledger)).map(record => record.sessionId)).toEqual(['fixed'])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('解析器抛异常不装槽、原样抛：坏 JSON 修好后下一次读返回正常值（AC2.4）', async () => {
    const dir = await tempDir()
    try {
      const path = join(dir, 'raw.json')
      await writeFile(path, '{ not json', 'utf8')
      const parse = (text: string): string[] => JSON.parse(text) as string[]
      await expect(readThrough('ac24', path, parse)).rejects.toThrow()
      // 槽里没有这份坏值：修好文件后第一次读就是真实读，能拿到新内容。
      await writeFile(path, '["ok"]', 'utf8')
      resetCacheStats()
      expect(await readThrough('ac24', path, parse)).toEqual(['ok'])
      // 上面那次失败没有装槽，所以这一次仍然是真实读（不是命中）。
      expect(readsOf('ac24')).toBe(1)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('返回值不污染缓存：调用方 push / sort 之后，下一次读仍是原内容', async () => {
    const dir = await tempDir()
    try {
      const ledger = await ledgerWith(dir, [lineOf('a', 100), lineOf('b', 200)])
      const first = await readLedger(ledger)
      first.push({ sessionId: 'injected' } as DispatchRecord)
      first.sort((left, right) => left.sessionId.localeCompare(right.sessionId))
      expect(first.map(record => record.sessionId)).toEqual(['a', 'b', 'injected'])
      expect((await readLedger(ledger)).map(record => record.sessionId)).toEqual(['a', 'b'])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('写者装槽与槽上限', () => {
  test('installSlot 按字节数校验：字节对得上才装槽，对不上就作废', async () => {
    const dir = await tempDir()
    try {
      const path = join(dir, 'value.json')
      await writeFile(path, 'abc', 'utf8')
      await installSlot('install-check', path, 'abc', 3)
      resetCacheStats()
      expect(await readThrough('install-check', path, text => text)).toBe('abc')
      expect(readsOf('install-check')).toBe(0)
      // 期望字节数写错（模拟外部写者插在中间）：装槽失败，槽作废。
      await installSlot('install-check', path, 'stale', 99)
      resetCacheStats()
      expect(await readThrough('install-check', path, text => text)).toBe('abc')
      expect(readsOf('install-check')).toBe(1)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('槽上限 64：塞 70 个路径后槽表不超过上限（超出清最早的一半）', async () => {
    const dir = await tempDir()
    try {
      clearCacheSlots()
      for (let index = 0; index < FILE_CACHE_MAX_SLOTS + 6; index += 1) {
        const path = join(dir, `slot-${index}.txt`)
        await writeFile(path, `value-${index}`, 'utf8')
        await readThrough('cap', path, text => text)
      }
      expect(cachedSlots().length).toBeLessThanOrEqual(FILE_CACHE_MAX_SLOTS)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('appendDispatch 走槽：槽在场时追加后就地更新，读取不重新解析整份文件', async () => {
    const dir = await tempDir()
    try {
      const ledger = join(dir, 'dispatched-sessions.jsonl')
      await appendDispatch(ledger, { sessionId: 'first', title: '一', placement: 'p', dispatchedAt: 1, promptHead: 'x' })
      expect(await readLedger(ledger)).toHaveLength(1)
      resetCacheStats()
      await appendDispatch(ledger, { sessionId: 'second', title: '二', placement: 'p', dispatchedAt: 2, promptHead: 'x' })
      const records = await readLedger(ledger)
      expect(records.map(record => record.sessionId)).toEqual(['first', 'second'])
      // 追加后就地更新槽：这一次读一次真实读都不用。
      expect(readsOf('ledger')).toBe(0)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
