// dist/client.js 是构建产物，测试只读它、不重写它：结构断言 + 假 __ModuleLoader__ 下真执行。
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createClientBundle,
  buildProgressFields,
  progressValueOf,
  buildProgressPatch,
  buildLaunchPatch,
  renderProgressTree,
  renderLaunchTree,
  PROGRESS_FIELD_ORDER,
  type ClientDeps,
} from '../client/config-form'
import { PROGRESS_CONFIG_KEYS, DEFAULT_PROGRESS_CONFIG } from '../src/config'
import type { PanelSnapshot, ProgressSnapshot } from '../client/types'

const here = dirname(fileURLToPath(import.meta.url))
const bundlePath = join(here, '..', 'dist', 'client.js')

function readBundle(): string {
  try {
    return readFileSync(bundlePath, 'utf8')
  } catch (error) {
    throw new Error(`dist/client.js 读不到（先跑 F:/Env/bun/bin/bun.exe run build:client）: ${(error as Error).message}`)
  }
}

const source = readBundle()

type Registration = { name: string; key: string; locale?: string; component: (seat?: unknown) => unknown }

type Exports = { name?: unknown; inject?: unknown; apply?: (ctx: unknown) => void }

type Loaded = { id: string; exports: Exports }

function reactStub(): Record<string, unknown> {
  return {
    // 返回真值哨兵：detail 视图要能断言「非 null」，而组件本身不在测试里真的渲染。
    createElement: (...args: unknown[]) => ({ type: 'stub', args }),
    useState: (initial: unknown) => [ typeof initial === 'function' ? (initial as () => unknown)() : initial, () => {} ],
    useEffect: () => {},
  }
}

function primitivesStub(): Record<string, unknown> {
  const stub = (): null => null
  return { Button: stub, Input: stub, SegmentedControl: stub }
}

function requireStub(specifier: string): unknown {
  if (specifier === 'react') return reactStub()
  if (specifier.startsWith('@deepseek-ai/')) return primitivesStub()
  throw new Error('unexpected require: ' + specifier)
}

/** 在假 window 下求值产物；`window: undefined` 表示宿主连 window 都没有。 */
function loadClient(options: { window?: unknown } = {}): { loads: Loaded[] } {
  const loads: Loaded[] = []
  const loader = {
    load: (definition: { id: string; factory: (require: (specifier: string) => unknown) => Exports }) => {
      loads.push({ id: definition.id, exports: definition.factory(requireStub) })
    },
  }
  const win = 'window' in options ? options.window : { __ModuleLoader__: loader }
  new Function('window', 'require', source)(win, requireStub)
  return { loads }
}

function makeSlots(registrations: Registration[], throwing = new Set<string>()): Record<string, unknown> {
  const slots: Record<string, unknown> = {
    inject: (name: string, register: () => unknown) => {
      if (throwing.has(name)) throw new Error('unknown slot: ' + name)
      register()
    },
    register: (definition: Registration, component: unknown) => {
      registrations.push({ ...definition, component: component as Registration['component'] })
    },
  }
  return slots
}

function makeCtx(registrations: Registration[], options: { slots?: unknown; throwingSlots?: string[]; injectThrows?: boolean } = {}): unknown {
  const ctx: Record<string, unknown> = {
    slots: 'slots' in options ? options.slots : makeSlots(registrations, new Set(options.throwingSlots ?? [])),
    inject: (_names: string[], callback: (scoped?: unknown) => void) => {
      if (options.injectThrows === true) throw new Error('inject unavailable')
      callback(ctx)
    },
  }
  return ctx
}

describe('dist/client.js', () => {
  test('产物结构：守卫 + 唯一一处 __toCommonJS + 尾部形状 + 外部依赖未内联', () => {
    const lines = source.split('\n')
    expect(lines[0]).toContain('typeof window === "undefined" || !window.__ModuleLoader__')
    expect(lines[1]).toBe('window.__ModuleLoader__.load({ id: "dsbot-session-create", factory: (require) => {')

    const occurrences = source.split('module.exports = __toCommonJS(').length - 1
    expect(occurrences).toBe(1)

    expect(source.split('window.__ModuleLoader__.load({ id: "dsbot-session-create').length - 1).toBe(1)
    expect(source.trimEnd().endsWith('return module.exports; } });\n}')).toBe(true)
    expect(source).toContain('require("react")')
    expect(source).toContain('require("@deepseek-ai/dsh-client-ui-primitives")')
  })

  test('执行后导出 name / inject / apply 三键且 apply 可调用（execute）', () => {
    const { loads } = loadClient()
    expect(loads.length).toBe(1)
    expect(loads[0].id).toBe('dsbot-session-create')
    expect(loads[0].exports.name).toBe('dsbot-session-create')
    expect(Array.isArray(loads[0].exports.inject)).toBe(true)
    expect(loads[0].exports.inject).toContain('slots')
    expect(typeof loads[0].exports.apply).toBe('function')
  })

  test('双槽注册：bundle 用裸包名、row 用 #row id，且是同一个组件', () => {
    const { loads } = loadClient()
    const registrations: Registration[] = []
    loads[0].exports.apply?.(makeCtx(registrations))

    expect(registrations.length).toBe(2)
    expect(registrations[0].name).toBe('plugins.bundle.config')
    expect(registrations[0].key).toBe('dsbot-session-create')
    expect(registrations[1].name).toBe('plugins.row.config')
    expect(registrations[1].key).toBe('dsbot-session-create#dsbot-session-create')
    expect(registrations[0].component).toBe(registrations[1].component)

    // 一条槽位注册抛错只跳过这一条，另一条照常。
    const survivor: Registration[] = []
    loads[0].exports.apply?.(makeCtx(survivor, { throwingSlots: ['plugins.bundle.config'] }))
    expect(survivor.length).toBe(1)
    expect(survivor[0].name).toBe('plugins.row.config')
  })

  test('summary 视图返回 null，detail 与缺省 seat 返回非 null', () => {
    const { loads } = loadClient()
    const registrations: Registration[] = []
    loads[0].exports.apply?.(makeCtx(registrations))
    const component = registrations[0].component

    expect(component({ view: 'summary' })).toBeNull()
    expect(component({ view: 'detail' })).not.toBeNull()
    expect(component()).not.toBeNull()
  })

  test('degrade：无 slots 服务 / 无 slots.register 时不注册也不抛', () => {
    const { loads } = loadClient()
    const apply = loads[0].exports.apply

    const noSlots: Registration[] = []
    expect(() => apply?.(makeCtx(noSlots, { slots: undefined }))).not.toThrow()
    expect(noSlots.length).toBe(0)

    const noRegister: Registration[] = []
    expect(() => apply?.(makeCtx(noRegister, { slots: { inject: () => {} } }))).not.toThrow()
    expect(noRegister.length).toBe(0)
  })

  test('degrade：ctx.inject 抛错时不注册也不抛', () => {
    const { loads } = loadClient()
    const apply = loads[0].exports.apply

    const injectThrows: Registration[] = []
    expect(() => apply?.(makeCtx(injectThrows, { injectThrows: true }))).not.toThrow()
    expect(injectThrows.length).toBe(0)
  })

  test('degrade：无 __ModuleLoader__ / 无 window 时产物整块不执行', () => {
    // 宿主没有装载器时产物整块不执行：零次 load。
    const withoutLoader = loadClient({ window: {} })
    expect(withoutLoader.loads.length).toBe(0)
    const withoutWindow = loadClient({ window: undefined })
    expect(withoutWindow.loads.length).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// 注入式 stub 测试（依赖注入版）：直接 import 源码，测渲染与「只发脏字段」。
// 这层不依赖 node_modules——React / primitives 由测试注入 stub。
// ---------------------------------------------------------------------------

type Tree = { type: unknown; props: Record<string, unknown>; children: unknown[] }

function reactStubForTree(): Record<string, unknown> {
  return {
    createElement: (type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): Tree => ({
      type,
      props: props ?? {},
      children,
    }),
    useState: (initial: unknown) => [typeof initial === 'function' ? (initial as () => unknown)() : initial, () => {}],
    useEffect: () => {},
  }
}

function injectStubDeps(): ClientDeps {
  const primitive = (): null => null
  return { React: reactStubForTree() as unknown as ClientDeps['React'], Button: primitive, Input: primitive }
}

function collectIds(node: unknown, out: string[]): void {
  if (node === null || node === undefined || typeof node !== 'object') return
  const tree = node as Tree
  if (typeof tree.props?.id === 'string') out.push(tree.props.id)
  const children = Array.isArray(tree.children) ? tree.children : []
  for (const child of children) {
    if (Array.isArray(child)) {
      for (const inner of child) collectIds(inner, out)
    } else {
      collectIds(child, out)
    }
  }
}

const launchSnapshot: PanelSnapshot = {
  current: { model: '', effort: '', permission: 'danger-full-access', preset: 'auto', team_mode: false, deadlineMinutes: '', workspace: '', folder: '', workDir: '' },
  template: { model: '', effort: '', permission: 'danger-full-access', preset: 'auto', team_mode: false, deadlineMinutes: '', workspace: '', folder: '', workDir: '' },
  fields: [
    { name: 'model', kind: 'text', editable: true, value: '' },
    { name: 'effort', kind: 'text', editable: true, value: '' },
    { name: 'permission', kind: 'select', editable: true, value: 'danger-full-access', options: [{ value: 'danger-full-access', label: 'danger-full-access' }] },
    { name: 'preset', kind: 'select', editable: true, value: 'auto', options: [{ value: 'auto', label: 'auto' }] },
    { name: 'team_mode', kind: 'boolean', editable: true, value: false },
    { name: 'deadlineMinutes', kind: 'number', editable: true, value: '' },
    { name: 'workspace', kind: 'select', editable: true, value: '', options: [{ value: '', label: '未分组' }] },
    { name: 'folder', kind: 'text', editable: true, value: '' },
    { name: 'workDir', kind: 'text', editable: true, value: '' },
    { name: 'title', kind: 'text', editable: false, value: '', reason: '由每单显式给定' },
  ],
  candidates: {
    presets: [{ value: 'auto', label: 'auto' }],
    permissions: [{ value: 'danger-full-access', label: 'danger-full-access' }],
    workspaces: [{ value: '', label: '未分组' }],
    models: [],
    efforts: {},
  },
  sources: {
    model: 'fallback', effort: 'fallback', permission: 'fallback', preset: 'fallback',
    team_mode: 'host', deadlineMinutes: 'host', workspace: 'fallback', folder: 'host', workDir: 'host',
  },
  failures: [],
}

describe('注入式 stub：表单渲染与只发脏字段', () => {
  test('进度表单键集与 PROGRESS_CONFIG_KEYS 逐键对齐，恒 8 项、顺序一致', () => {
    expect(PROGRESS_FIELD_ORDER).toEqual([...PROGRESS_CONFIG_KEYS])
    const names = buildProgressFields().map((field) => field.name)
    expect(names).toEqual([...PROGRESS_CONFIG_KEYS])
    expect(names.length).toBe(8)
    const kinds = buildProgressFields().map((field) => field.kind)
    expect(kinds.filter((kind) => kind === 'boolean').length).toBe(1)
    expect(kinds.filter((kind) => kind === 'number').length).toBe(7)
  })

  test('进度阈值缺字段回落默认不动，且不计入脏字段', () => {
    const snapshot: ProgressSnapshot = { current: {}, defaults: DEFAULT_PROGRESS_CONFIG }
    expect(progressValueOf(snapshot, 'scanMinutes')).toBe(DEFAULT_PROGRESS_CONFIG.scanMinutes)
    expect(progressValueOf(snapshot, 'summaryEnabled')).toBe(DEFAULT_PROGRESS_CONFIG.summaryEnabled)
    // current 有值时以 current 为准
    expect(progressValueOf({ current: { scanMinutes: 99 }, defaults: DEFAULT_PROGRESS_CONFIG }, 'scanMinutes')).toBe(99)
    // 初始 draft 为空 → 不发任何字段（缺字段回落默认但不动）
    expect(buildProgressPatch({})).toEqual({})
  })

  test('只发脏字段：进度阈值 patch 只含已改键', () => {
    expect(buildProgressPatch({ idleMinutes: 45 })).toEqual({ idleMinutes: 45 })
    expect(buildProgressPatch({ idleMinutes: 45, summaryEnabled: false })).toEqual({ idleMinutes: 45, summaryEnabled: false })
  })

  test('只发脏字段：launch patch 只含已改键', () => {
    expect(buildLaunchPatch({ model: 'p/m' })).toEqual({ model: 'p/m' })
    expect(buildLaunchPatch({})).toEqual({})
  })

  test('渲染：进度表单 8 个字段节点，id 逐键对应 PROGRESS_CONFIG_KEYS', () => {
    const snapshot: ProgressSnapshot = { current: {}, defaults: DEFAULT_PROGRESS_CONFIG }
    const tree = renderProgressTree(injectStubDeps(), snapshot, {}, { failed: '', saved: false, saving: false, stage: () => {}, onSave: () => {} })
    const ids: string[] = []
    collectIds(tree, ids)
    const prefix = 'dsbot-session-create-progress-'
    const names = ids.filter((id) => id.startsWith(prefix)).map((id) => id.slice(prefix.length))
    expect(names).toEqual([...PROGRESS_CONFIG_KEYS])
  })

  test('渲染：launch 表单 9 个字段节点（8 可改 + 只读 title）', () => {
    const tree = renderLaunchTree(injectStubDeps(), launchSnapshot, {}, { failed: '', saved: false, reordered: false, saving: false, stage: () => {}, onSave: () => {} })
    const ids: string[] = []
    collectIds(tree, ids)
    const prefix = 'dsbot-session-create-'
    const names = ids.filter((id) => id.startsWith(prefix)).map((id) => id.slice(prefix.length))
    expect(names).toEqual(['model', 'effort', 'permission', 'preset', 'team_mode', 'deadlineMinutes', 'workspace', 'folder', 'workDir', 'title'])
  })

  test('renderSeat：summary 返回 null，detail 与缺省返回非 null；组件可执行不抛', () => {
    const bundle = createClientBundle(injectStubDeps())
    expect(bundle.renderSeat({ view: 'summary' })).toBeNull()
    expect(bundle.renderSeat({ view: 'detail' })).not.toBeNull()
    expect(bundle.renderSeat()).not.toBeNull()
    expect(bundle.ProgressConfigForm()).not.toBeNull()
    expect(bundle.SessionCreateForm()).not.toBeNull()
  })
})
