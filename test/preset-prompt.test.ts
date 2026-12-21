// preset-prompt：选档提示词的纯逻辑（格式化清单 / 读宿主 list 的失败回退）。
import { describe, expect, test } from 'bun:test'
import { fallbackPresetPrompt, formatPresetPrompt, loadPresetPrompt, toPresetEntries } from '../src/preset-prompt'

describe('formatPresetPrompt', () => {
  test('列出每个可用档的 id、名称、说明，并点明 auto 取宿主默认、由派单方自选', () => {
    const text = formatPresetPrompt([
      { id: 'standard', name: '标准档', description: '日常够用' },
      { id: 'cordis', name: '创造模式', description: '改 DSH 本身' },
      { id: 'minimal' },
    ])
    expect(text).toContain('standard（标准档）：日常够用')
    expect(text).toContain('cordis（创造模式）：改 DSH 本身')
    expect(text).toContain('- minimal')
    expect(text).toContain('由派单方自己判断')
    expect(text).toContain('不传 `preset`（或传 `auto`）＝不替你选，取宿主当前默认档。')
  })

  test('剔除损坏档并单独点名，不让派单方选到跑不起来的档', () => {
    const text = formatPresetPrompt([
      { id: 'standard' },
      { id: 'broken-one', broken: 'missing plugin' },
    ])
    expect(text).toContain('- standard')
    expect(text).not.toContain('- broken-one')
    expect(text).toContain('不要选：broken-one')
  })

  test('清单为空时给出可读提示，而不是空段', () => {
    expect(formatPresetPrompt([])).toContain('（宿主此刻没有报告任何可用的档）')
  })
})

describe('toPresetEntries', () => {
  test('只保留有 id 的项，空串字段丢弃', () => {
    const entries = toPresetEntries([
      { id: 'a', name: '', description: '  ' },
      { name: 'no-id' },
      null,
      { id: ' b ', name: 'B' },
    ])
    expect(entries).toEqual([{ id: 'a' }, { id: 'b', name: 'B' }])
  })

  test('非数组一律空', () => {
    expect(toPresetEntries(undefined)).toEqual([])
    expect(toPresetEntries('x')).toEqual([])
  })
})

describe('loadPresetPrompt', () => {
  test('宿主有 list 且回非空清单 → source=host，提示词含档名', async () => {
    const out = await loadPresetPrompt({ agentPresets: { async list() { return [{ id: 'standard', name: '标准' }, { id: 'cordis' }] } } })
    expect(out.source).toBe('host')
    expect(out.prompt).toContain('standard（标准）')
    expect(out.prompt).toContain('cordis')
  })

  test('宿主没有 list → 回退通用文案（不含任何档名判断）', async () => {
    const out = await loadPresetPrompt({})
    expect(out.source).toBe('fallback')
    expect(out.prompt).toContain('由派单方自己判断')
    expect(out.prompt).not.toContain('cordis')
    expect(out.prompt).not.toContain('standard')
  })

  test('list 抛错 → 回退并在括号里带原因', async () => {
    const out = await loadPresetPrompt({ agentPresets: { async list() { throw new Error('boom') } } })
    expect(out.source).toBe('fallback')
    expect(out.prompt).toContain('boom')
  })

  test('list 回空数组 → 回退', async () => {
    const out = await loadPresetPrompt({ agentPresets: { async list() { return [] } } })
    expect(out.source).toBe('fallback')
  })
})

describe('fallbackPresetPrompt', () => {
  test('无原因时是纯通用文案；有原因时附在括号里', () => {
    expect(fallbackPresetPrompt()).not.toContain('读取失败')
    expect(fallbackPresetPrompt('读不到')).toContain('读取失败：读不到')
  })
})