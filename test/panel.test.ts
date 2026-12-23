// 设置面板（src/panel.ts）的路由装配、快照与写盘行为。
// 用假 ctx：`inject(['webServer'], cb)` 直接把一个收集 register 的假 webServer 交给回调；
// 宿主服务一律走 `ctx.get()` 的宽容路径（与生产同形）。
// 配置落点一律指到 .tmp 下的临时文件（DSH_SESSION_CREATE_LAUNCH_OPTIONS），跑完清理，
// 不许碰用户真实的 $DSH_HOME/session-create。
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { TEST_TIMEOUT_MS, uniqueTmpRoot } from './helpers/tmp-root'

setDefaultTimeout(TEST_TIMEOUT_MS)
import { LAUNCH_OPTIONS_ENV, LAUNCH_OPTIONS_FILE, loadLaunchConfig } from '../src/config'
import { FALLBACK_PERMISSION, FALLBACK_PRESET_IDS, PANEL_ROUTE, installPanel } from '../src/panel'

const TMP_ROOT = uniqueTmpRoot('panel')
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

type Services = {
  agentPresets?: unknown
  permissionPresets?: unknown
  workspaceRegistry?: unknown
  modelController?: unknown
  agentDefaultModel?: unknown
  agentTeams?: unknown
}

type Snapshot = {
  current: { model: string; effort: string; permission: string; preset: string; team_mode: boolean; allowVariableWorkspace: boolean; workspace: string; folder: string; workDir: string }
  template: { model: string; preset: string; permission: string; allowVariableWorkspace: boolean }
  fields: { name: string; kind: string; editable: boolean; value: unknown; reason?: string; options?: { value: string; label: string }[]; hint?: string }[]
  candidates: {
    presets: { value: string; label: string; note?: string }[]
    permissions: { value: string; label: string }[]
    workspaces: { value: string; label: string }[]
    models: { value: string; label: string }[]
    efforts: Record<string, { value: string; label: string }[]>
  }
  sources: Record<string, string>
  failures: { provider: string; message: string }[]
  reordered?: boolean
}

beforeAll(async () => {
  await mkdir(TMP_ROOT, { recursive: true })
  caseRoot = await mkdtemp(join(TMP_ROOT, 'case-'))
})

afterAll(async () => {
  await rm(caseRoot, { force: true, recursive: true })
  await rm(TMP_ROOT, { force: true, recursive: true })
  if (previousConfigPath === undefined) delete process.env[LAUNCH_OPTIONS_ENV]
  else process.env[LAUNCH_OPTIONS_ENV] = previousConfigPath
})

function fakeCtx(options: {
  services?: Services
  registerThrows?: boolean
  injectWithoutService?: boolean
} = {}): {
  ctx: { get: (name: string) => unknown; inject: (deps: string[], callback: (inner: unknown) => void) => void }
  routes: Route[]
} {
  const routes: Route[] = []
  const services = options.services ?? {}
  const ctx = {
    get(name: string): unknown {
      return (services as Record<string, unknown>)[name]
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
    workspace: '',
    folder: '',
    workDir: '',
    allowVariableWorkspace: false,
    ...overrides,
  }
  return `${JSON.stringify(body, null, 2)}\n`
}

function catalogFixture(): unknown {
  return {
    default: { provider: 'magpie-gateway', model: 'group/pool', reasoningEffort: 'high' },
    routableProviders: ['magpie-gateway', 'deepseek-account'],
    groups: [
      {
        id: 'magpie-gateway',
        name: '免费池',
        models: [
          {
            id: 'group/pool',
            name: 'Pool',
            reasoning: { efforts: [{ id: 'low', name: '低' }, { id: 'high', name: '高' }], defaultEffort: 'high' },
          },
          { id: 'group/alt', name: 'Alt' },
        ],
      },
      {
        id: 'deepseek-account',
        name: '按量',
        models: [
          { id: 'deepseek-flash', name: 'Flash', reasoning: { efforts: [{ id: 'medium', name: '中' }] } },
          { id: 'deepseek-pro', name: 'Pro' },
        ],
      },
    ],
    failures: [{ provider: 'agy', message: 'provider offline' }],
  }
}

function fullServices(): Services {
  return {
    agentPresets: {
      async list() {
        return [
          { id: 'standard', name: '标准', description: '日常档' },
          { id: 'cordis', description: '创造模式' },
        ]
      },
    },
    permissionPresets: { names: ['read-only', 'danger-full-access', 'auto'] },
    workspaceRegistry: {
      list() {
        return [
          { id: 'ws-1', title: '投标', path: 'D:\\defws' },
          { id: 'ws-2', path: 'F:\\AgentData' },
        ]
      },
    },
    modelController: {
      async catalog() {
        return catalogFixture()
      },
    },
    agentDefaultModel: { currentSelection: () => ({ provider: 'magpie-gateway', model: 'group/pool', reasoningEffort: 'high' }) },
  }
}

const EDITABLE = ['model', 'effort', 'permission', 'preset', 'team_mode', 'allowVariableWorkspace', 'workspace', 'folder', 'workDir']
const ALL_FIELDS = [...EDITABLE, 'title']

describe('设置面板路由', () => {
  test('只注册一条 exact 路由：GET+POST 同一路径，旧 HTML 页已移除', () => {
    const { ctx, routes } = fakeCtx()
    installPanel(ctx)
    expect(routes.map(entry => entry.path)).toEqual([PANEL_ROUTE])
    expect(routes.every(entry => entry.kind === 'exact' && entry.auth === 'anonymous')).toBe(true)
    expect(routes.every(entry => typeof entry.handler === 'function')).toBe(true)
    // 负向：旧页面路径不再注册（design D-5 的唯一终态）
    expect(routes.find(entry => entry.path === '/session-create/panel')).toBeUndefined()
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
  test('返回 9 行字段视图、五组候选与逐字段 sources', async () => {
    const { path } = await tempConfig('get-host')
    await writeFile(path, configText({ model: 'magpie-gateway/group/pool', preset: 'cordis' }), 'utf8')
    const { ctx, routes } = fakeCtx({ services: fullServices() })
    installPanel(ctx)
    const reply = await callRoute(routeOf(routes, PANEL_ROUTE), 'GET')
    expect(reply.status).toBe(200)
    expect(reply.headers['content-type']).toContain('application/json')
    const json = JSON.parse(reply.text) as Snapshot

    // 字段集恰为 9 个可改字段 ∪ {title}
    expect(json.fields.length).toBe(10)
    expect(json.fields.map(field => field.name)).toEqual(ALL_FIELDS)
    expect(json.fields.filter(field => field.editable).map(field => field.name)).toEqual(EDITABLE)
    expect(json.current.preset).toBe('cordis')
    expect(json.template.model).toBe('magpie-gateway/group/pool')

    // 候选来自宿主：preset 两档（auto/default 是字段选项里的特殊值，不在 candidates 里）
    expect(json.candidates.presets.map(option => option.value)).toEqual(['standard', 'cordis'])
    expect(json.candidates.permissions.map(option => option.value)).toEqual(['read-only', 'danger-full-access', 'auto'])
    expect(json.candidates.workspaces.map(option => option.value)).toEqual(['', 'ws-1', 'ws-2'])
    expect(json.candidates.models.length).toBe(4)
    expect(json.sources.preset).toBe('host')
    expect(json.sources.permission).toBe('host')
    expect(json.sources.workspace).toBe('host')
    expect(json.sources.model).toBe('host')
    expect(json.sources.effort).toBe('host')

    // 任何 select 行的候选都不许是空数组
    for (const field of json.fields) {
      if (field.kind === 'select') expect((field.options ?? []).length).toBeGreaterThan(0)
    }
  })

  test('model / effort 的 hint 取 catalog().default，目录拿不到时回落 template', async () => {
    const { path } = await tempConfig('get-hints')
    await writeFile(path, configText(), 'utf8')
    // 宿主「新建会话」默认与模型目录的 default 不同：hint 按 design 问 2 取 catalog().default。
    const services = fullServices()
    services.agentDefaultModel = {
      currentSelection: () => ({ provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'medium' }),
    }
    const { ctx, routes } = fakeCtx({ services })
    installPanel(ctx)
    const json = JSON.parse((await callRoute(routeOf(routes, PANEL_ROUTE), 'GET')).text) as Snapshot
    expect(json.fields.find(field => field.name === 'model')?.hint).toContain('magpie-gateway/group/pool')
    expect(json.fields.find(field => field.name === 'effort')?.hint).toContain('high')

    // 目录整块拿不到 → hint 回落 template（宿主当前默认）。
    const withoutCatalog = fullServices()
    withoutCatalog.agentDefaultModel = services.agentDefaultModel
    delete withoutCatalog.modelController
    const fallback = fakeCtx({ services: withoutCatalog })
    installPanel(fallback.ctx)
    const second = JSON.parse((await callRoute(routeOf(fallback.routes, PANEL_ROUTE), 'GET')).text) as Snapshot
    expect(second.fields.find(field => field.name === 'model')?.hint).toContain('deepseek-account/deepseek-flash')
  })

  test('preset 的 hint 取宿主 agentPresets.defaultId，不随保存值变化、不恒显 auto', async () => {
    const { path } = await tempConfig('get-preset-hint')
    // 保存了具体档名，且与宿主当前默认档不同：字段值仍是保存值，hint 报宿主真实默认档。
    await writeFile(path, configText({ preset: 'ops-ptc' }), 'utf8')
    const presetList = [
      { id: 'standard', name: '标准', description: '日常档' },
      { id: 'cordis', description: '创造模式' },
      { id: 'ops-ptc', name: 'OPS (PTC)', description: '代码驱动的 PTC 工具面' },
    ]
    const services = fullServices()
    services.agentPresets = {
      async list() { return presetList },
      defaultId: 'cordis',
    }
    const first = fakeCtx({ services })
    installPanel(first.ctx)
    const json = JSON.parse((await callRoute(routeOf(first.routes, PANEL_ROUTE), 'GET')).text) as Snapshot
    const row = json.fields.find(field => field.name === 'preset')
    expect(row?.value).toBe('ops-ptc')
    expect(row?.hint).toBe('宿主当前默认：cordis')
    expect(row?.hint).not.toContain('auto')

    // 宿主默认档换成与保存值相同的档：hint 每次现读宿主，不写死也不缓存旧值。
    const moved = fullServices()
    moved.agentPresets = {
      async list() { return presetList },
      defaultId: 'ops-ptc',
    }
    const second = fakeCtx({ services: moved })
    installPanel(second.ctx)
    const reread = JSON.parse((await callRoute(routeOf(second.routes, PANEL_ROUTE), 'GET')).text) as Snapshot
    expect(reread.fields.find(field => field.name === 'preset')?.value).toBe('ops-ptc')
    expect(reread.fields.find(field => field.name === 'preset')?.hint).toBe('宿主当前默认：ops-ptc')
  })

  test('preset 读不到宿主默认档时不冒充宿主默认', async () => {
    const { path } = await tempConfig('get-preset-hint-missing')
    await writeFile(path, configText({ preset: 'auto' }), 'utf8')
    const noDefault = fakeCtx({ services: fullServices() })
    installPanel(noDefault.ctx)
    const json = JSON.parse((await callRoute(routeOf(noDefault.routes, PANEL_ROUTE), 'GET')).text) as Snapshot
    const row = json.fields.find(field => field.name === 'preset')
    expect(row?.value).toBe('auto')
    expect(row?.hint).toBe('未读到宿主当前默认档（auto 时兜底 standard）')
    expect(row?.hint).not.toContain('宿主当前默认：')

    // defaultId getter 抛错：按未读到处理，不拖垮整份快照。
    const services = fullServices()
    services.agentPresets = {
      async list() { return [{ id: 'standard' }] },
      get defaultId(): string { throw new Error('boom') },
    }
    const throwing = fakeCtx({ services })
    installPanel(throwing.ctx)
    const reply = await callRoute(routeOf(throwing.routes, PANEL_ROUTE), 'GET')
    expect(reply.status).toBe(200)
    const fallback = JSON.parse(reply.text) as Snapshot
    expect(fallback.fields.find(field => field.name === 'preset')?.hint).toBe('未读到宿主当前默认档（auto 时兜底 standard）')
  })

  test('permission / team_mode 的 hint 只在真正读到宿主默认时显示具体值', async () => {
    const { path } = await tempConfig('get-default-hints')
    await writeFile(path, configText({ permission: 'danger-full-access', team_mode: true }), 'utf8')

    // 读到宿主默认：permission 走 defaultPreset getter，team_mode 取 agentTeams.defaultEnabled。
    const withDefaults = fullServices()
    withDefaults.permissionPresets = { names: ['read-only', 'danger-full-access'], defaultPreset: 'workspace-write' }
    withDefaults.agentTeams = { defaultEnabled: true }
    const first = fakeCtx({ services: withDefaults })
    installPanel(first.ctx)
    const a = JSON.parse((await callRoute(routeOf(first.routes, PANEL_ROUTE), 'GET')).text) as Snapshot
    expect(a.fields.find(field => field.name === 'permission')?.value).toBe('danger-full-access')
    expect(a.fields.find(field => field.name === 'permission')?.hint).toBe('宿主当前默认：workspace-write')
    expect(a.fields.find(field => field.name === 'team_mode')?.value).toBe(true)
    expect(a.fields.find(field => field.name === 'team_mode')?.hint).toBe('宿主当前默认：开')

    // permission 只有 catalog().defaultPreset 时也认（与 hostInitialConfig 的读法一致）；team_mode 读到关。
    const viaCatalog = fullServices()
    viaCatalog.permissionPresets = { names: ['read-only'], catalog: () => ({ defaultPreset: 'read-only' }) }
    viaCatalog.agentTeams = { defaultEnabled: false }
    const second = fakeCtx({ services: viaCatalog })
    installPanel(second.ctx)
    const b = JSON.parse((await callRoute(routeOf(second.routes, PANEL_ROUTE), 'GET')).text) as Snapshot
    expect(b.fields.find(field => field.name === 'permission')?.hint).toBe('宿主当前默认：read-only')
    expect(b.fields.find(field => field.name === 'team_mode')?.hint).toBe('宿主当前默认：关')

    // 服务在但读不到默认值（permission 只有 names、agentTeams 没有 defaultEnabled）：不拿内置回落值冒充宿主默认。
    const withoutDefaults = fullServices()
    const third = fakeCtx({ services: withoutDefaults })
    installPanel(third.ctx)
    const c = JSON.parse((await callRoute(routeOf(third.routes, PANEL_ROUTE), 'GET')).text) as Snapshot
    expect(c.fields.find(field => field.name === 'permission')?.hint).toBe('未读到宿主当前默认权限档')
    expect(c.fields.find(field => field.name === 'team_mode')?.hint).toBe('未读到宿主当前默认')

    // 宿主服务全缺：permission / preset / team_mode 都不冒充宿主默认。
    const bare = fakeCtx()
    installPanel(bare.ctx)
    const d = JSON.parse((await callRoute(routeOf(bare.routes, PANEL_ROUTE), 'GET')).text) as Snapshot
    expect(d.fields.find(field => field.name === 'permission')?.hint).toBe('未读到宿主当前默认权限档')
    expect(d.fields.find(field => field.name === 'preset')?.hint).toBe('未读到宿主当前默认档（auto 时兜底 standard）')
    expect(d.fields.find(field => field.name === 'team_mode')?.hint).toBe('未读到宿主当前默认')
  })

  test('「未分组」在数据层是空串而非 UI 文案（ungrouped）', async () => {
    const { path } = await tempConfig('get-ungrouped')
    await writeFile(path, configText({ workspace: '' }), 'utf8')
    const { ctx, routes } = fakeCtx({ services: fullServices() })
    installPanel(ctx)
    const json = JSON.parse((await callRoute(routeOf(routes, PANEL_ROUTE), 'GET')).text) as Snapshot
    expect(json.candidates.workspaces[0]?.value).toBe('')
    expect(json.candidates.workspaces[0]?.label).toBe('未分组')
    const workspaceRow = json.fields.find(field => field.name === 'workspace')
    expect(workspaceRow?.editable).toBe(true)
    expect(workspaceRow?.value).toBe('')
    expect(workspaceRow?.hint).toContain('所属已注册工作区')
  })

  test('只读行必带非空原因（readonly reason）', async () => {
    const { path } = await tempConfig('get-readonly')
    await writeFile(path, configText(), 'utf8')
    const { ctx, routes } = fakeCtx({ services: fullServices() })
    installPanel(ctx)
    const json = JSON.parse((await callRoute(routeOf(routes, PANEL_ROUTE), 'GET')).text) as Snapshot
    const readonly = json.fields.filter(field => !field.editable)
    expect(readonly.map(field => field.name)).toEqual(['title'])
    for (const field of readonly) {
      expect(typeof field.reason).toBe('string')
      expect((field.reason ?? '').length).toBeGreaterThan(0)
    }
  })

  test('宿主没有 workspaceRegistry 时工作区候选只有「未分组」（no workspaceRegistry）', async () => {
    const { path } = await tempConfig('get-no-workspace-registry')
    await writeFile(path, configText(), 'utf8')
    const services = fullServices()
    delete services.workspaceRegistry
    const { ctx, routes } = fakeCtx({ services })
    installPanel(ctx)
    const json = JSON.parse((await callRoute(routeOf(routes, PANEL_ROUTE), 'GET')).text) as Snapshot
    expect(json.candidates.workspaces.length).toBe(1)
    expect(json.candidates.workspaces[0]?.value).toBe('')
    expect(json.sources.workspace).toBe('fallback')
    // 工作区注册表缺失不该连累「文件夹」那一列：它是纯文本框，没有任何宿主来源可降级。
    expect(json.sources.folder).toBe('host')
  })

  test('模型候选由 catalog() 映射成 provider/model 两级（model catalog mapping）', async () => {
    const { path } = await tempConfig('get-model-mapping')
    await writeFile(path, configText({ model: 'magpie-gateway/group/pool' }), 'utf8')
    const { ctx, routes } = fakeCtx({ services: fullServices() })
    installPanel(ctx)
    const json = JSON.parse((await callRoute(routeOf(routes, PANEL_ROUTE), 'GET')).text) as Snapshot
    expect(json.candidates.models.map(option => option.value)).toEqual([
      'magpie-gateway/group/pool',
      'magpie-gateway/group/alt',
      'deepseek-account/deepseek-flash',
      'deepseek-account/deepseek-pro',
    ])
    expect(json.candidates.efforts['magpie-gateway/group/pool']?.map(option => option.value)).toEqual(['low', 'high'])
    expect(json.candidates.efforts['deepseek-account/deepseek-flash']?.map(option => option.value)).toEqual(['medium'])
    const effortRow = json.fields.find(field => field.name === 'effort')
    expect(effortRow?.kind).toBe('select')
    expect(effortRow?.options?.map(option => option.value)).toEqual(['low', 'high'])
    expect(json.failures).toEqual([{ provider: 'agy', message: 'provider offline' }])
  })

  test('模型目录三种拿不到形态都回落自由文本、绝不空下拉（model catalog unavailable）', async () => {
    const { path } = await tempConfig('get-model-unavailable')
    await writeFile(path, configText(), 'utf8')
    const cases: Services[] = [
      {}, // 服务未装
      { modelController: {} }, // catalog 非函数
      { modelController: { async catalog() { return { groups: [] } } } }, // groups 空
    ]
    for (const services of cases) {
      const { ctx, routes } = fakeCtx({ services: { ...fullServices(), ...services, modelController: services.modelController } })
      installPanel(ctx)
      const json = JSON.parse((await callRoute(routeOf(routes, PANEL_ROUTE), 'GET')).text) as Snapshot
      expect(json.sources.model).toBe('fallback')
      expect(json.candidates.models).toEqual([])
      const modelRow = json.fields.find(field => field.name === 'model')
      expect(modelRow?.kind).toBe('text')
      const effortRow = json.fields.find(field => field.name === 'effort')
      expect(effortRow?.kind).toBe('text')
    }
  })

  test('catalog 抛错不拖垮整份快照（catalog throws）', async () => {
    const { path } = await tempConfig('get-catalog-throws')
    await writeFile(path, configText(), 'utf8')
    const services = fullServices()
    services.modelController = {
      catalog() {
        throw new Error('llm registry offline')
      },
    }
    const { ctx, routes } = fakeCtx({ services })
    installPanel(ctx)
    const reply = await callRoute(routeOf(routes, PANEL_ROUTE), 'GET')
    expect(reply.status).toBe(200)
    const json = JSON.parse(reply.text) as Snapshot
    expect(json.sources.model).toBe('fallback')
    expect(json.sources.effort).toBe('fallback')
    for (const name of ['preset', 'permission', 'workspace', 'team_mode', 'allowVariableWorkspace', 'folder', 'workDir']) {
      expect(json.sources[name]).toBe('host')
    }
  })

  test('宿主注册表读不到时逐字段回落并如实标注', async () => {
    const { path } = await tempConfig('get-fallback')
    await writeFile(path, configText(), 'utf8')
    const { ctx, routes } = fakeCtx()
    installPanel(ctx)
    const json = JSON.parse((await callRoute(routeOf(routes, PANEL_ROUTE), 'GET')).text) as Snapshot
    expect(json.sources.preset).toBe('fallback')
    expect(json.candidates.presets.map(option => option.value)).toEqual(FALLBACK_PRESET_IDS)
    expect(json.sources.permission).toBe('fallback')
    expect(json.candidates.permissions.map(option => option.value)).toEqual([FALLBACK_PERMISSION])
  })
})

describe('POST /session-create/launch-options', () => {
  test('整份写入多个字段，注释与其余字段原样保留，回读全等', async () => {
    const { dir, path } = await tempConfig('post-write')
    const original = [
      '// launch-options.json — 手工写的头注释',
      '{',
      '  "model": "magpie-gateway/group/pool",',
      '  "effort": "high",',
      '  // 权限这一行是注释，不许被抹掉',
      '  "permission": "danger-full-access",',
      '  "preset": "auto",',
      '  "team_mode": false,',
      '  "workspace": "",',
      '  "folder": ""',
      '}',
      '',
    ].join('\n')
    await writeFile(path, original, 'utf8')
    const { ctx, routes } = fakeCtx({ services: fullServices() })
    installPanel(ctx)
    const reply = await callRoute(routeOf(routes, PANEL_ROUTE), 'POST', {
      preset: 'cordis',
      team_mode: true,
      folder: dir,
    })
    expect(reply.status).toBe(200)
    const json = JSON.parse(reply.text) as Snapshot
    expect(json.current.preset).toBe('cordis')
    expect(json.current.team_mode).toBe(true)
    expect(json.current.folder).toBe(dir)
    expect(json.reordered).toBeUndefined()

    const text = await readFile(path, 'utf8')
    // 注释行数写入前后相等
    expect(text.split('\n').filter(line => line.trimStart().startsWith('//')).length)
      .toBe(original.split('\n').filter(line => line.trimStart().startsWith('//')).length)
    expect(text).toContain('// launch-options.json — 手工写的头注释')
    expect(text).toContain('// 权限这一行是注释，不许被抹掉')
    expect(text).toContain('"preset": "cordis"')

    // 回读走生产 loader：只有这几个字段变，其余逐字段不变。
    expect(loadLaunchConfig({ env: { [LAUNCH_OPTIONS_ENV]: path }, log: () => {} })).toEqual({
      model: 'magpie-gateway/group/pool',
      effort: 'high',
      permission: 'danger-full-access',
      preset: 'cordis',
      team_mode: true,
      workspace: '',
      folder: dir,
      workDir: '',
      allowVariableWorkspace: false,
    })
  })

  test('workDir 落盘并可回读：POST 写工作会话落点目录，回读 confirm', async () => {
    const { dir, path } = await tempConfig('post-workdir')
    await writeFile(path, configText(), 'utf8')
    const { ctx, routes } = fakeCtx({ services: fullServices() })
    installPanel(ctx)
    const reply = await callRoute(routeOf(routes, PANEL_ROUTE), 'POST', { workDir: dir })
    expect(reply.status).toBe(200)
    const json = JSON.parse(reply.text) as Snapshot
    expect(json.current.workDir).toBe(dir)
    expect(loadLaunchConfig({ env: { [LAUNCH_OPTIONS_ENV]: path }, log: () => {} }).workDir).toBe(dir)
  })

  test('allowVariableWorkspace 开关可保存/回读/校验（UI 表单走同一 POST 通道）', async () => {
    const { path } = await tempConfig('post-allow')
    await writeFile(path, configText({ allowVariableWorkspace: false }), 'utf8')
    const { ctx, routes } = fakeCtx({ services: fullServices() })
    installPanel(ctx)
    const route = routeOf(routes, PANEL_ROUTE)

    const on = await callRoute(route, 'POST', { allowVariableWorkspace: true })
    expect(on.status).toBe(200)
    const onJson = JSON.parse(on.text) as Snapshot
    expect(onJson.current.allowVariableWorkspace).toBe(true)
    expect(loadLaunchConfig({ env: { [LAUNCH_OPTIONS_ENV]: path }, log: () => {} }).allowVariableWorkspace).toBe(true)

    const off = await callRoute(route, 'POST', { allowVariableWorkspace: false })
    expect(off.status).toBe(200)
    expect((JSON.parse(off.text) as Snapshot).current.allowVariableWorkspace).toBe(false)

    const bad = await callRoute(route, 'POST', { allowVariableWorkspace: 'yes' })
    expect(bad.status).toBe(400)
    expect((JSON.parse(bad.text) as { error: string }).error).toContain('allowVariableWorkspace 必须是布尔值')
    // 写盘未被坏请求污染
    expect(loadLaunchConfig({ env: { [LAUNCH_OPTIONS_ENV]: path }, log: () => {} }).allowVariableWorkspace).toBe(false)
  })

  test('文件不存在时先按模板生成，再写字段', async () => {
    const { path } = await tempConfig('post-template')
    const { ctx, routes } = fakeCtx({ services: fullServices() })
    installPanel(ctx)
    const reply = await callRoute(routeOf(routes, PANEL_ROUTE), 'POST', { preset: 'default' })
    expect(reply.status).toBe(200)
    const text = await readFile(path, 'utf8')
    expect(text.startsWith('//')).toBe(true)
    expect(text).toContain('"workspace": ""')
    expect(loadLaunchConfig({ env: { [LAUNCH_OPTIONS_ENV]: path }, log: () => {} }).preset).toBe('default')
  })

  test('接受宿主注册表里的档 id（不只随包五档）', async () => {
    const { path } = await tempConfig('post-host-preset')
    await writeFile(path, configText(), 'utf8')
    const services = fullServices()
    services.agentPresets = { async list() { return [{ id: 'research' }] } }
    const { ctx, routes } = fakeCtx({ services })
    installPanel(ctx)
    const reply = await callRoute(routeOf(routes, PANEL_ROUTE), 'POST', { preset: 'research' })
    expect(reply.status).toBe(200)
    expect(loadLaunchConfig({ env: { [LAUNCH_OPTIONS_ENV]: path }, log: () => {} }).preset).toBe('research')
  })

  test('找不到唯一命中行时整份重排，并在响应里明示 reordered', async () => {
    const { path } = await tempConfig('post-reorder')
    await writeFile(path, '{"model":"","effort":"","permission":"danger-full-access","preset":"auto","team_mode":false,"workspace":"","folder":""}', 'utf8')
    const { ctx, routes } = fakeCtx({ services: fullServices() })
    installPanel(ctx)
    const reply = await callRoute(routeOf(routes, PANEL_ROUTE), 'POST', { preset: 'cordis' })
    expect(reply.status).toBe(200)
    const json = JSON.parse(reply.text) as Snapshot
    expect(json.reordered).toBe(true)
    expect(json.current.preset).toBe('cordis')
    const text = await readFile(path, 'utf8')
    expect(text).toContain('"preset": "cordis"')
    expect(text.split('\n').length).toBeGreaterThan(2)
  })

  test('非法值一律 400 且一个字节都不写', async () => {
    const { path } = await tempConfig('post-reject')
    const original = configText({ preset: 'standard' })
    await writeFile(path, original, 'utf8')
    const { ctx, routes } = fakeCtx({ services: fullServices() })
    installPanel(ctx)
    const route = routeOf(routes, PANEL_ROUTE)

    const cases: { body: unknown; hint: string }[] = [
      { body: { nope: 1 }, hint: '未知字段' },
      { body: { team_mode: 'yes' }, hint: 'team_mode 必须是布尔值' },
      { body: { preset: 'nope' }, hint: '未知的 preset' },
      { body: { workspace: 'ws-missing' }, hint: '未知的 workspace' },
      { body: { workDir: 'no-such-work-dir-9f3a' }, hint: '不是已存在的目录' },
      { body: { folder: 'C:\\definitely\\not\\a\\folder' }, hint: '不是已存在的目录' },
      { body: { model: 'not-a-model-ref' }, hint: 'provider/model' },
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
