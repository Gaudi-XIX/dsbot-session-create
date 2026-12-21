// 接线验证：apply() 注册 create_session 时先放通用文案，随后异步读宿主 agentPresets.list()，
// 把可用档（id/名称/说明）回填进工具描述；损坏档剔除。走的是构建产物 index.js。
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { apply } from '../index.js'

const TMP = join(tmpdir(), 'dsc-preset-wire-' + Date.now())
const prev = {
  ledger: process.env.DSH_SESSION_CREATE_LEDGER,
  outbox: process.env.DSH_SESSION_CREATE_OUTBOX,
  launch: process.env.DSH_SESSION_CREATE_LAUNCH_OPTIONS,
  autoresume: process.env.DSH_AUTORESUME_DISABLE,
}

beforeAll(async () => {
  await mkdir(TMP, { recursive: true })
  process.env.DSH_SESSION_CREATE_LEDGER = join(TMP, 'ledger.jsonl')
  process.env.DSH_SESSION_CREATE_OUTBOX = join(TMP, 'outbox.json')
  process.env.DSH_SESSION_CREATE_LAUNCH_OPTIONS = join(TMP, 'launch-options.json')
  process.env.DSH_AUTORESUME_DISABLE = '1'
})

afterAll(async () => {
  const restore = (key: string, value: string | undefined) => { if (value === undefined) delete process.env[key]; else process.env[key] = value }
  restore('DSH_SESSION_CREATE_LEDGER', prev.ledger)
  restore('DSH_SESSION_CREATE_OUTBOX', prev.outbox)
  restore('DSH_SESSION_CREATE_LAUNCH_OPTIONS', prev.launch)
  restore('DSH_AUTORESUME_DISABLE', prev.autoresume)
  await rm(TMP, { recursive: true, force: true })
})

function load(agentPresets?: unknown): { description: string } {
  const tools = new Map<string, { name: string; description: string }>()
  const services: Record<string, unknown> = { tools: { register: (tool: { name: string; description: string }) => { tools.set(tool.name, tool) } } }
  if (agentPresets !== undefined) services.agentPresets = agentPresets
  apply({ tools: services.tools, get: (n: string) => services[n], on: () => undefined } as never)
  const spec = tools.get('create_session')
  if (spec === undefined) throw new Error('apply registered no create_session')
  return spec
}

describe('create_session 工具描述的动态选档提示', () => {
  test('注册时是通用文案；异步读到宿主清单后回填 id/名称/说明，损坏档被剔除并点名', async () => {
    const spec = load({
      async list() {
        return [
          { id: 'standard', name: '标准档', description: '日常够用' },
          { id: 'cordis', name: '创造模式', description: '改 DSH 本身' },
          { id: 'bad', broken: 'missing plugin' },
        ]
      },
    })
    expect(spec.description).toContain('由派单方自己判断')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(spec.description).toContain('standard（标准档）：日常够用')
    expect(spec.description).toContain('cordis（创造模式）：改 DSH 本身')
    expect(spec.description).not.toContain('- bad')
    expect(spec.description).toContain('不要选：bad')
    expect(spec.description).toContain('不传 `preset`（或传 `auto`）＝不替你选，取宿主当前默认档。')
  })

  test('宿主 list 抛错 → 保留通用文案，不含任何档名', async () => {
    const spec = load({ async list() { throw new Error('boom') } })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(spec.description).toContain('由派单方自己判断')
    expect(spec.description).not.toContain('cordis')
  })

  test('宿主根本没有 agentPresets → 保留通用文案', async () => {
    const spec = load()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(spec.description).toContain('由派单方自己判断')
  })
})
