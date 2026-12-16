// 设置面板（src/panel.ts）的路由装配与写盘行为。
// 用假 ctx：`inject(['webServer'], cb)` 直接把一个收集 register 的假 webServer 交给回调；
// 配置落点一律指到 .tmp 下的临时文件（DSH_SESSION_CREATE_LAUNCH_OPTIONS），跑完清理，
// 不许碰用户真实的 $DSH_HOME/session-create。
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { LAUNCH_OPTIONS_ENV, LAUNCH_OPTIONS_FILE, loadLaunchConfig } from '../src/config'
import { FALLBACK_PRESET_IDS, PANEL_PAGE_ROUTE, PANEL_ROUTE, installPanel } from '../src/panel'

const TMP_ROOT = join(import.meta.dir, '..', '.tmp', 'panel')
let caseRoot: string
const previousConfigPath = process.env[LAUNCH_OPTIONS_ENV]

type Route = {
  kind: 'exact' | 'prefix'
  path: string
  handler: (req: FakeReq, res: FakeRes) => void | Promise<void>
  auth: 'anonymous' | 'required' | 'deny'
}

type FakeReq = {
  method?: string
  on: (event: string, handler: (chunk?: unknown) => void) => void
}

type FakeRes = {
  statusCode: number
  setHeader: (name: string, value: string) => void
  end: (body?: string) => void
}

type Reply = { status: number; headers: Record<string, string>; text: string }

beforeAll(async () => {
  await mkdir(TMP_ROOT, { recursive: true })
  caseRoot = await mkdtemp(join(TMP_ROOT, 'case-'))
})

afterAll(async () => {
  await rm(caseRoot, { force: true, recursive: true })
  if (previousConfigPath === undefined) delete process.env[LAUNCH_OPTIONS_ENV]
  else process.env[LAUNCH_OPTIONS_ENV] = previousConfigPath
})

function fakeCtx(options: {
  registry?: { list: () => unknown } | undefined
  registerThrows?: boolean
  injectWithoutService?: boolean
} = {}): { ctx: { get: (name: string) => unknown; inject: (deps: string[], callback: (inner: unknown) => void) => void }; routes: Route[] } {
  const routes: Route[] = []
  const ctx = {
    get(name: string): unknown {
      return name === 'agentPresets' ? options.registry : undefined
    },
    inject(_deps: string[], callback: (inner: unknown) => void): void {
      // cordis 的真 inject 只在依赖就绪时回调；宿主没有 webServer 就永远不回调。
      if (options.injectWithoutService === true) {
        callback({})
        return
      }
      callback({
        webServer: {
          register(route: Route): () => void {
            if (options.registerThrows === true) throw new Error('duplicate (kind, path)')
            routes.push(route)
            return () => {}
          },
        },
      })
    },
  }
  return { ctx, routes }
}

// 跑一次路由：handler 在第一个 await 之前就把 body 监听挂好了（readBody 同步挂监听），
// 所以先拿到 promise、再喂数据、再等它结束。
async function callRoute(route: Route, method: string, body?: unknown): Promise<Reply> {
  const listeners: Record<string, ((chunk?: unknown) => void)[]> = {}
  const req: FakeReq = {
    method,
    on(event, handler) {
      const bucket = listeners[event] ?? []
      bucket.push(handler)
      listeners[event] = bucket
    },
  }
  const headers: Record<string, string> = {}
  let text = ''
  const res: FakeRes = {
    statusCode: 200,
    setHeader(name, value) {
      headers[name.toLowerCase()] = String(value)
    },
    end(payload) {
      text = payload ?? ''
    },
  }
  const done = Promise.resolve(route.handler(req, res))
  if (body !== undefined) {
    const payload = typeof body === 'string' ? body : JSON.stringify(body)
    for (const handler of listeners.data ?? []) handler(payload)
  }
  for (const handler of listeners.end ?? []) handler()
  await done
  return { status: res.statusCode, headers, text }
}

function routeOf(routes: Route[], path: string): Route {
  const found = routes.find(entry => entry.path === path)
  if (found === undefined) throw new Error(`route not registered: ${path}`)
  return found
}

async function tempConfig(label: string): Promise<{ dir: string; path: string }> {
  const dir = await mkdtemp(join(caseRoot, `${label}-`))
  const path = join(dir, LAUNCH_OPTIONS_FILE)
  process.env[LAUNCH_OPTIONS_ENV] = path
  return { dir, path }
}

function configText(overrides: Record<string, unknown> = {}): string {
  const body = {
    model: '',
    effort: '',
    permission: 'danger-full-access',
    preset: 'auto',
    team_mode: false,
    deadlineMinutes: '',
    ...overrides,
  }
  return `${JSON.stringify(body, null, 2)}\n`
}

describe('设置面板路由', () => {
  test('安装后注册两条 exact 路由：一个 GET+POST 端点 + 一张页面', () => {
    const { ctx, routes } = fakeCtx()
    installPanel(ctx)
    expect(routes.map(entry => entry.path)).toEqual([PANEL_ROUTE, PANEL_PAGE_ROUTE])
    expect(routes.every(entry => entry.kind === 'exact' && entry.auth === 'anonymous')).toBe(true)
    expect(routes.every(entry => typeof entry.handler === 'function')).toBe(true)
  })

  test('宿主没有 webServer / 没有 inject / register 抛错时都不抛', () => {
    expect(() => installPanel(undefined)).not.toThrow()
    expect(() => installPanel({})).not.toThrow()
    const { ctx: missing, routes: none } = fakeCtx({ injectWithoutService: true })
    expect(() => installPanel(missing)).not.toThrow()
    expect(none.length).toBe(0)
    const { ctx: broken } = fakeCtx({ registerThrows: true })
    expect(() => installPanel(broken)).not.toThrow()
  })
})

describe('GET /session-create/launch-options', () => {
  test('返回当前配置、模板初值与宿主档列表', async () => {
    const { path } = await tempConfig('get-host')
    await writeFile(path, configText({ model: 'magpie-gateway/group/pool', preset: 'cordis' }), 'utf8')
    const { ctx, routes } = fakeCtx({
      registry: {
        async list() {
          return [
            { id: 'standard', name: '标准', description: '日常档' },
            { id: 'cordis', description: '创造模式' },
          ]
        },
      },
    })
    installPanel(ctx)
    const reply = await callRoute(routeOf(routes, PANEL_ROUTE), 'GET')
    expect(reply.status).toBe(200)
    expect(reply.headers['content-type']).toContain('application/json')
    const json = JSON.parse(reply.text) as {
      current: { model: string; preset: string }
      template: { preset: string; model: string }
      presets: { id: string; description?: string }[]
      source: string
    }
    expect(json.current.preset).toBe('cordis')
    expect(json.current.model).toBe('magpie-gateway/group/pool')
    expect(json.presets.map(option => option.id)).toEqual(['standard', 'cordis'])
    expect(json.presets[1]?.description).toBe('创造模式')
    expect(json.source).toBe('host')
    // 模板初值：宿主没给 agentDefaultModel / permissionPresets 时逐字段回落内置默认。
    expect(json.template.preset).toBe('auto')
    expect(json.template.model).toBe('')
  })

  test('宿主注册表读不到或抛错时回落到随包五档，并标 source=fallback', async () => {
    const { path } = await tempConfig('get-fallback')
    await writeFile(path, configText(), 'utf8')
    const missingRegistry = fakeCtx()
    installPanel(missingRegistry.ctx)
    const first = JSON.parse((await callRoute(routeOf(missingRegistry.routes, PANEL_ROUTE), 'GET')).text) as { presets: { id: string }[]; source: string }
    expect(first.source).toBe('fallback')
    expect(first.presets.map(option => option.id)).toEqual(FALLBACK_PRESET_IDS)

    const throwingRegistry = fakeCtx({
      registry: {
        list() {
          throw new Error('registry offline')
        },
      },
    })
    installPanel(throwingRegistry.ctx)
    const second = JSON.parse((await callRoute(routeOf(throwingRegistry.routes, PANEL_ROUTE), 'GET')).text) as { presets: { id: string }[]; source: string }
    expect(second.source).toBe('fallback')
    expect(second.presets.map(option => option.id)).toEqual(FALLBACK_PRESET_IDS)
  })
})

describe('POST /session-create/launch-options', () => {
  test('写 preset，其余字段与整行注释原样保留', async () => {
    const { path } = await tempConfig('post-write')
    const original = [
      '// launch-options.json — 手工写的头注释',
      '{',
      '  "model": "magpie-gateway/group/pool",',
      '  "effort": "high",',
      '  // 权限这一行是注释，不许被抹掉',
      '  "permission": "danger-full-access",',
      '  "preset": "auto",',
      '  "team_mode": true,',
      '  "deadlineMinutes": 12',
      '}',
      '',
    ].join('\n')
    await writeFile(path, original, 'utf8')
    const { ctx, routes } = fakeCtx()
    installPanel(ctx)
    const reply = await callRoute(routeOf(routes, PANEL_ROUTE), 'POST', { preset: 'cordis' })
    expect(reply.status).toBe(200)
    const written = JSON.parse(reply.text) as { current: { preset: string; team_mode: boolean; deadlineMinutes: number } }
    expect(written.current.preset).toBe('cordis')

    const text = await readFile(path, 'utf8')
    expect(text).toContain('// launch-options.json — 手工写的头注释')
    expect(text).toContain('// 权限这一行是注释，不许被抹掉')
    expect(text).toContain('"preset": "cordis"')
    expect(text).not.toContain('"preset": "auto"')

    // 回读走生产 loader：只该 preset 变，其余字段逐字段不变。
    expect(loadLaunchConfig({ env: { [LAUNCH_OPTIONS_ENV]: path }, log: () => {} })).toEqual({
      model: 'magpie-gateway/group/pool',
      effort: 'high',
      permission: 'danger-full-access',
      preset: 'cordis',
      team_mode: true,
      deadlineMinutes: 12,
    })
  })

  test('文件不存在时先按模板生成，再写 preset', async () => {
    const { path } = await tempConfig('post-template')
    const { ctx, routes } = fakeCtx()
    installPanel(ctx)
    const reply = await callRoute(routeOf(routes, PANEL_ROUTE), 'POST', { preset: 'default' })
    expect(reply.status).toBe(200)
    const text = await readFile(path, 'utf8')
    expect(text.startsWith('//')).toBe(true)
    expect(loadLaunchConfig({ env: { [LAUNCH_OPTIONS_ENV]: path }, log: () => {} }).preset).toBe('default')
  })

  test('接受宿主注册表里的档 id（不只随包五档）', async () => {
    const { path } = await tempConfig('post-host-preset')
    await writeFile(path, configText(), 'utf8')
    const { ctx, routes } = fakeCtx({ registry: { async list() { return [{ id: 'research' }] } } })
    installPanel(ctx)
    const reply = await callRoute(routeOf(routes, PANEL_ROUTE), 'POST', { preset: 'research' })
    expect(reply.status).toBe(200)
    expect(loadLaunchConfig({ env: { [LAUNCH_OPTIONS_ENV]: path }, log: () => {} }).preset).toBe('research')
  })

  test('非法档名、多余字段、非字符串、坏 JSON 一律 400 且一个字节都不写', async () => {
    const { path } = await tempConfig('post-reject')
    const original = configText({ preset: 'standard' })
    await writeFile(path, original, 'utf8')
    const { ctx, routes } = fakeCtx()
    installPanel(ctx)
    const route = routeOf(routes, PANEL_ROUTE)

    const cases: { body: unknown; hint: string }[] = [
      { body: { preset: 'nope' }, hint: '未知的 preset' },
      { body: { preset: 'auto', model: 'x/y' }, hint: '只接受 preset' },
      { body: { preset: 42 }, hint: 'preset 必须是非空字符串' },
      { body: '{', hint: '请求体不是合法 JSON' },
      { body: '[]', hint: '请求体必须是 JSON 对象' },
    ]
    for (const item of cases) {
      const reply = await callRoute(route, 'POST', item.body)
      expect(reply.status).toBe(400)
      const parsed = JSON.parse(reply.text) as { error: string }
      expect(parsed.error).toContain(item.hint)
      expect(await readFile(path, 'utf8')).toBe(original)
    }
  })

  test('不支持的方法 405', async () => {
    const { path } = await tempConfig('post-method')
    await writeFile(path, configText(), 'utf8')
    const { ctx, routes } = fakeCtx()
    installPanel(ctx)
    const reply = await callRoute(routeOf(routes, PANEL_ROUTE), 'DELETE')
    expect(reply.status).toBe(405)
    expect(reply.headers.allow).toBe('GET, POST')
  })
})

describe('GET /session-create/panel', () => {
  test('返回自包含 HTML 单列表单：选项含 auto/default 与各档，且不泄露文件路径', async () => {
    const { dir, path } = await tempConfig('page')
    await writeFile(path, configText({ preset: 'cordis' }), 'utf8')
    const { ctx, routes } = fakeCtx({
      registry: { async list() { return [{ id: 'standard', name: '标准' }, { id: 'cordis' }] } },
    })
    installPanel(ctx)
    const reply = await callRoute(routeOf(routes, PANEL_PAGE_ROUTE), 'GET')
    expect(reply.status).toBe(200)
    expect(reply.headers['content-type']).toContain('text/html')
    expect(reply.text).toContain('派工会话的默认 preset')
    expect(reply.text).toContain('按任务自动判定')
    expect(reply.text).toContain('value="auto"')
    expect(reply.text).toContain('value="default"')
    expect(reply.text).toContain('value="standard"')
    expect(reply.text).toContain('value="cordis" checked')
    // 表单提交到 JSON 端点
    expect(reply.text).toContain(`action="${PANEL_ROUTE}"`)
    // 不引外部资源
    expect(reply.text).not.toContain('http://')
    expect(reply.text).not.toContain('https://')
    // 不把配置落盘路径打印到 HTML（文件名本身不敏感，只断言整条路径不出现）
    expect(reply.text).not.toContain(dir)
  })
})
