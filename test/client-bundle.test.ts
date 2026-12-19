// dist/client.js 是构建产物，测试只读它、不重写它：结构断言 + 假 __ModuleLoader__ 下真执行。
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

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
