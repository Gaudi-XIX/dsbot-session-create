// 用假 ctx 跑，不需要宿主：验的是 fail-closed 口径与调用序（文档 §1.2 / §三）。
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { TEST_TIMEOUT_MS, uniqueTmpRoot } from './helpers/tmp-root'

setDefaultTimeout(TEST_TIMEOUT_MS)
import { SessionCreateError, TERMINAL_MARK_INSTRUCTION, appendDispatch, createSessionIn as coreCreateSessionIn, defaultLedgerPath, findOwningWorkspace, messageSessionIn, preflight, readLedger, resolveReturnTo, resolveServices, terminalMarkOf, trimLedger, withTerminalMarkInstruction, type DispatchRecord, type HostCtx, type SessionPage, type WorkspaceEntry } from '../src/core'
import { LAUNCH_OPTIONS_ENV } from '../src/config'
import { RECEIPT_OUTBOX_DISABLE_ENV, RECEIPT_OUTBOX_ENV, RECEIPT_OUTBOX_FILE, enqueueDeadline, readOutbox } from '../src/outbox'

type Calls = {
  create: Record<string, unknown>[]
  prompt: Record<string, unknown>[]
  rename: unknown[][]
  archive: unknown[][]
  signals: (AbortSignal | undefined)[]
  list: unknown[]
  command: unknown[][]
  /** auto 档写审批策略的调用：[[agent, policy]] */
  approval: unknown[][]
  /** 钉死派出去会话模型的调用（宿主 selectModel） */
  selectModel: Record<string, unknown>[]
  /** team_mode 的启用调用：[[agent, true]] */
  teamEnabled: unknown[][]
  /** 三个会互相影响顺序的调用按实际发生次序记下来（preset 必须在第一轮之前设好）。 */
  order: string[]
}

/** 派活人会话缺省的模型（免费池）；用例要考「与派活人一致」就自己传 dispatcherHeader。 */
const DISPATCHER_HEADER = { provider: 'magpie-gateway', model: 'group/pool', reasoningEffort: 'high' }
/** 派活人会话 id：生产路径上它来自工具执行上下文，永远有值。 */
const DISPATCHER_ID = 'session-bot-1'

// create_session 只从一个正在跑的 Bot 会话里调，所以这个前置在生产路径上必然成立；
// 这里统一补上它，用例只在要考它的时候自己传第三次参数。
const createSessionIn: typeof coreCreateSessionIn = (ctx, args, opts = {}) =>
  coreCreateSessionIn(ctx, args, { dispatcherSessionId: DISPATCHER_ID, ...opts })

function fakeCtx(options: {
  createResult?: { sessionId?: string }
  promptThrows?: Error
  /** true = prompt 挂到 signal 上直到被 abort（用于测超时路径） */
  promptWaitsForAbort?: boolean
  archiveThrows?: Error
  renameThrows?: Error
  resolveAgent?: (id?: string) => unknown
  workspaces?: Record<string, WorkspaceEntry>
  paths?: Record<string, WorkspaceEntry>
  /** true = 服务只挂在 ctx.get 上，不直接挂在 ctx 属性上（模拟真实宿主的宽容路径） */
  viaGetOnly?: boolean
  /** 宿主 agentPresets.list() 的回包；缺省给宿主那四个 */
  presets?: { id?: string; broken?: unknown }[]
  /** 宿主 agentPresets.defaultId（auto 档取它）；不给就是「宿主没有默认档」，auto 兜底 standard */
  hostDefaultPreset?: string
  /** 宿主 agentPresets.readDocument()；不给就是宿主没有 readDocument（requires 判不可读） */
  readDocument?: (id: string) => unknown
  /** commands.execute 的返回；缺省是 success */
  commandResult?: unknown
  /** true = 宿主没有 agentPresets / commands 这两个服务 */
  noOptionServices?: boolean
  /** true = 宿主没有 approval 服务（auto 档要用） */
  noApprovalService?: boolean
  /** session.append 抛这个错（测 auto 写策略的 fail-closed 归档路径） */
  appendThrows?: Error
  /**
   * 宿主 permissionPresets 服务的形态：'with-auto'（缺省，模拟本机四档）／
   * 'without-auto'（auto-review 没装或没启用，名单里没有 auto）／'absent'（服务根本取不到）。
   */
  autoPreset?: 'with-auto' | 'without-auto' | 'absent'
  /** 派活人会话的 request/header.config：测「与派任务的 bot 模型一致」用；缺省给一个免费池模型 */
  dispatcherHeader?: { provider?: string; model?: string; reasoningEffort?: string }
  /** true = 派活人会话读不到请求头（测「读不到就不建会话」） */
  dispatcherHeaderUnreadable?: boolean
  /** 宿主没有 selectModel（测「钉模型这重保护没生效时如实报出」） */
  noSelectModel?: boolean
  /** selectModel 抛这个错 */
  selectModelThrows?: Error
  /** 宿主 agentTeams 服务；不给就是「没有该服务」 */
  agentTeams?: { setEnabled?: (agent: unknown, enabled: boolean) => Promise<unknown> }
  /** sessionController.page 的假实现（测末条 assistant 文本 / fail-closed）；不传就完全没有 page */
  page?: (args: unknown, signal?: AbortSignal) => SessionPage
  /** 给 resolveAgent 返回值的 agent.session 补一个有限 seq，供读末条文本用 */
  sessionSeq?: number
} = {}) {
  const calls: Calls = { create: [], prompt: [], rename: [], archive: [], signals: [], list: [], command: [], approval: [], selectModel: [], teamEnabled: [], order: [] }
  let notifyPromptStarted: (() => void) | undefined
  const promptStarted = new Promise<void>(resolve => { notifyPromptStarted = resolve })
  const services = {
    tools: { register: () => undefined },
    sessionController: {
      async create(o: Record<string, unknown>) {
        calls.create.push(o)
        calls.order.push('create')
        return options.createResult ?? { sessionId: 'sess-1' }
      },
      async prompt(o: Record<string, unknown>, signal?: AbortSignal) {
        calls.prompt.push(o)
        calls.order.push('prompt')
        calls.signals.push(signal)
        notifyPromptStarted?.()
        if (options.promptThrows) throw options.promptThrows
        if (options.promptWaitsForAbort) {
          await new Promise((_resolve, reject) => {
            if (signal?.aborted) return reject(new Error('aborted'))
            signal?.addEventListener('abort', () => reject(new Error('aborted')))
          })
        }
        return true
      },
      async resolveAgent(id?: string) {
        const resolved = (options.resolveAgent
          ? options.resolveAgent(id)
          : {
              agent: {
                session: {
                  id: 'sess-1',
                  append(type: string, data: unknown) {
                    calls.approval.push([type, data])
                    calls.order.push('approval')
                    if (options.appendThrows) throw options.appendThrows
                  },
                  ...(options.dispatcherHeaderUnreadable === true
                    ? {}
                    : { requestHeader: () => ({ config: options.dispatcherHeader ?? DISPATCHER_HEADER }) }),
                },
              },
            })
        // 不传 sessionSeq 时逐字保持原来的返回；传了才往 agent.session 上补一个有限 seq。
        if (options.sessionSeq !== undefined) {
          const holder = resolved as { agent?: { session?: Record<string, unknown> } } | null | undefined
          if (holder?.agent?.session !== undefined) {
            holder.agent.session.seq = options.sessionSeq
          }
        }
        return resolved as never
      },
      ...(options.page === undefined ? {} : { page: options.page }),
      ...(options.noSelectModel
        ? {}
        : {
            async selectModel(o: Record<string, unknown>) {
              calls.selectModel.push(o)
              calls.order.push('selectModel')
              if (options.selectModelThrows) throw options.selectModelThrows
              return undefined
            },
          }),
    },
    sessionTitle: {
      async rename(session: unknown, title: string) {
        if (options.renameThrows) throw options.renameThrows
        calls.rename.push([session, title])
      },
    },
    workspaceRegistry: {
      get: (id: string) => {
        const entry = options.workspaces?.[id]
        if (!entry) return undefined
        return { id, path: entry.path ?? `F:\\workspaces\\${id}`, title: entry.title ?? id, ...entry }
      },
      resolveByPath: (path: string) => {
        const entry = options.paths?.[path]
        if (!entry) return undefined
        return { id: entry.id ?? 'ws-path', title: entry.title ?? 'ws-title', path, ...entry }
      },
      list: () => {
        const fromWorkspaces = Object.entries(options.workspaces ?? {}).map(([id, entry]) => ({
          id,
          path: entry.path ?? `F:\\workspaces\\${id}`,
          title: entry.title ?? id,
          ...entry,
        }))
        const fromPaths = Object.entries(options.paths ?? {}).map(([p, entry]) => ({
          id: (entry as WorkspaceEntry).id ?? 'ws-path',
          title: (entry as WorkspaceEntry).title ?? 'ws-title',
          path: p,
          ...entry,
        }))
        const seen = new Set<string>()
        const all: WorkspaceEntry[] = []
        for (const entry of [...fromWorkspaces, ...fromPaths]) {
          const key = String(entry.id ?? '')
          if (seen.has(key)) continue
          seen.add(key)
          all.push(entry)
        }
        return all
      },
      async archiveSession(id: string, o: unknown) {
        calls.archive.push([id, o])
        if (options.archiveThrows) throw options.archiveThrows
      },
    },
    ...(options.noOptionServices
      ? {}
      : {
          agentPresets: {
            defaultId: options.hostDefaultPreset,
            async list() {
              calls.list.push(undefined)
              calls.order.push('list')
              return options.presets ?? [{ id: 'standard' }, { id: 'minimal' }, { id: 'ptc' }, { id: 'creator' }]
            },
            ...(options.readDocument === undefined
              ? {}
              : { readDocument: async (id: string) => options.readDocument?.(id) }),
          },
          commands: {
            async execute(agent: unknown, line: string, attachments: unknown[], signal: AbortSignal) {
              calls.command.push([agent, line, attachments, signal])
              calls.order.push('execute')
              return options.commandResult ?? { commandId: 'cmd-1', result: { kind: 'success' } }
            },
          },
        }),
    ...(options.noApprovalService ? {} : { approval: {} }),
    ...(options.autoPreset === 'absent'
      ? {}
      : {
          permissionPresets: {
            names:
              options.autoPreset === 'without-auto'
                ? ['read-only', 'workspace-write', 'danger-full-access']
                : ['read-only', 'workspace-write', 'danger-full-access', 'auto'],
          },
        }),
    ...(options.agentTeams === undefined ? {} : { agentTeams: options.agentTeams }),
  }
  const ctx = (options.viaGetOnly
    ? { get: (name: string) => (services as Record<string, unknown>)[name] }
    : { ...services, get: (name: string) => (services as Record<string, unknown>)[name] }) as HostCtx
  return { ctx, calls, promptStarted }
}

// 沙箱只允许在插件目录下写（写系统临时目录会被拒 EPERM），所以临时目录放插件内。
const TMP_ROOT = uniqueTmpRoot('core')
const TEST_LEDGER = join(TMP_ROOT, 'core-test-ledger.jsonl')
const AMBIENT_LAUNCH_OPTIONS = join(TMP_ROOT, 'launch-options.json')

// 台账隔离（2026-10-26 补）：本文件多数用例不显式传 `ledger`，`defaultLedgerPath()` 会回落到
// `$DSH_HOME/session-create/dispatched-sessions.jsonl` —— 那是用户真实数据目录。此前缺这行，
// 实测把 49 条测试假记录（sessionId `sess-1`）写进了真台账。放在模块顶层而不是 beforeAll：
// hook 顺序不再影响隔离；下面 `台账隔离` 那条用例把这条隔离本身锁住。
process.env.DSH_SESSION_CREATE_LEDGER = TEST_LEDGER

async function tempFolder(): Promise<string> {
  await mkdir(TMP_ROOT, { recursive: true })
  return await mkdtemp(join(TMP_ROOT, 'dsc-'))
}

beforeAll(async () => {
  await mkdir(TMP_ROOT, { recursive: true })
  // 默认 allowVariableWorkspace=false；既有用例大量显式传 workspace/folder 来测别的语义，
  // 这里给它们一份开启可变工作区的环境配置。专测开关行为的用例自己写配置覆盖。
  await writeFile(AMBIENT_LAUNCH_OPTIONS, JSON.stringify({
    ...JSON.parse(JSON.stringify({
      model: '', effort: '', permission: 'danger-full-access', preset: 'auto',
      team_mode: false, workspace: '', folder: '', workDir: '', allowVariableWorkspace: true,
    })),
  }), 'utf8')
})

afterAll(async () => {
  // 自测自清：只删本文件这次运行取的临时根。
  await rm(TMP_ROOT, { force: true, recursive: true })
})

describe('台账隔离', () => {
  test('默认落点必须被指到 .tmp，不得碰用户真实 $DSH_HOME', () => {
    // 若将来有人删掉文件顶部那行 env，或 defaultLedgerPath 改成不再读 env，这条会红。
    // 只断言「等于 .tmp 下那个路径」——不拿本机目录名或盘符当判据（2026-11-02 用户定）。
    expect(defaultLedgerPath()).toBe(TEST_LEDGER)
  })
})

describe('preflight', () => {
  test('全齐时报空', () => {
    const { ctx } = fakeCtx()
    expect(preflight(ctx)).toEqual([])
  })

  test('缺哪个报哪个', () => {
    const missing = preflight({ tools: {} } as HostCtx)
    expect(missing).toContain('sessionController.create')
    expect(missing).toContain('sessionController.prompt')
    expect(missing).toContain('workspaceRegistry.get')
  })

  test('宿主缺能力时不建会话', async () => {
    await expect(createSessionIn({ tools: {} } as HostCtx, { title: 't', prompt: 'p', workspace: 'w' })).rejects.toMatchObject({
      code: 'host-missing',
    })
  })
})

describe('服务获取（ctx.get 宽容路径 · 不写 inject 硬声明）', () => {
  const services: Record<string, unknown> = {
    tools: { register: () => undefined },
    sessionController: { create: () => undefined, prompt: () => undefined, resolveAgent: () => undefined },
    sessionTitle: { rename: () => undefined },
    workspaceRegistry: { get: () => undefined, archiveSession: () => undefined },
  }

  test('服务只挂在 ctx.get 上也全齐（真实宿主形态）', async () => {
    const { ctx, calls } = fakeCtx({ viaGetOnly: true, workspaces: { w: { id: 'w' } } })
    const host = resolveServices(ctx)
    expect(preflight(host)).toEqual([])
    const result = await createSessionIn(host, { title: 't', prompt: 'p', workspace: 'w' })
    expect(calls.create).toEqual([{ workspaceId: 'w', agentPreset: 'standard' }])
    expect(calls.create[0]).not.toHaveProperty('cwd')
    expect(result.sessionId).toBe('sess-1')
  })

  test('直接取服务抛错（未 inject 的宿主语义）→ 降级走 ctx.get，不炸', () => {
    const ctx = { get: (n: string) => services[n] } as HostCtx
    for (const key of ['tools', 'sessionController', 'sessionTitle', 'workspaceRegistry']) {
      Object.defineProperty(ctx, key, {
        get() {
          throw new Error(`cannot read ${key} without inject`)
        },
        configurable: true,
      })
    }
    expect(preflight(resolveServices(ctx))).toEqual([])
  })

  test('ctx.get 也没有 → preflight 如实报缺，且不建会话', async () => {
    const host = resolveServices({ get: () => undefined } as HostCtx)
    expect(preflight(host)).toContain('sessionController.create')
    await expect(createSessionIn(host, { title: 't', prompt: 'p', workspace: 'w' })).rejects.toMatchObject({ code: 'host-missing' })
  })
})

describe('参数校验 fail-closed', () => {
  const base = { title: 't', prompt: 'p' }

  test('folder 与 workspace 都给 → 报错', async () => {
    const { ctx, calls } = fakeCtx()
    await expect(createSessionIn(ctx, { ...base, folder: 'C:\\x', workspace: 'w' })).rejects.toMatchObject({ code: 'two-placements' })
    expect(calls.create).toHaveLength(0)
  })

  test('两个都不给 → 报错（不猜默认位置）', async () => {
    const { ctx, calls } = fakeCtx()
    await expect(createSessionIn(ctx, base)).rejects.toMatchObject({ code: 'no-placement' })
    expect(calls.create).toHaveLength(0)
  })

  test('缺 title / 缺 prompt → 报错', async () => {
    const { ctx } = fakeCtx()
    await expect(createSessionIn(ctx, { prompt: 'p', workspace: 'w' })).rejects.toMatchObject({ code: 'missing-title' })
    await expect(createSessionIn(ctx, { title: 't', workspace: 'w' })).rejects.toMatchObject({ code: 'missing-prompt' })
  })
})

// launch-options.json 里的 workspace/folder/workDir 是「这一单没给位置时」的默认值。
// 定序固定：显式参数 > 配置 workDir > 配置 workspace > 配置 folder；都没给才 no-placement。
// 配置 folder/workDir 只要作为会话位置使用，就必须映射到所属已注册工作区（不得生成 ungrouped）。
describe('位置默认值：配置补位置，显式压过默认', () => {
  const base = { title: 't', prompt: 'p' }
  const ws = { workspaces: { 'ws-1': { id: 'ws-1', title: '投标', path: 'F:\\workspaces\\ws-1' } } }

  async function withConfig(
    config: Record<string, unknown>,
    run: (path: string) => Promise<void>,
  ): Promise<void> {
    const dir = await tempFolder()
    const path = join(dir, 'launch-options.json')
    await writeFile(path, JSON.stringify({
      model: '',
      effort: '',
      permission: 'danger-full-access',
      preset: 'auto',
      team_mode: false,
      workspace: '',
      folder: '',
      workDir: '',
      allowVariableWorkspace: false,
      ...config,
    }), 'utf8')
    try {
      await run(path)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  test('config supplies placement：workspace 优先，folder/workDir 映射到所属工作区，双空才 no-placement', async () => {
    // 1) 配置 workspace 非空 → 用该工作区
    await withConfig({ workspace: 'ws-1' }, async (path) => {
      const { ctx, calls } = fakeCtx({ workspaces: { 'ws-1': { id: 'ws-1', title: '投标', path: 'F:\\workspaces\\ws-1' } } })
      const result = await createSessionIn(ctx, base, {
        env: { [LAUNCH_OPTIONS_ENV]: path, DSH_SESSION_CREATE_OUTBOX_DISABLE: '1' },
      })
      expect(calls.create[0]?.workspaceId).toBe('ws-1')
      expect(result.placement).toContain('投标')
    })

    // 2) 配置 workspace 空、folder 非空 → 映射到包含它的已注册工作区（不再 ungrouped）
    const folderDir = await tempFolder()
    try {
      await withConfig({ folder: folderDir }, async (path) => {
        const { ctx, calls } = fakeCtx({ workspaces: { 'ws-f': { id: 'ws-f', title: '文件夹所属', path: folderDir } } })
        const result = await createSessionIn(ctx, base, {
          env: { [LAUNCH_OPTIONS_ENV]: path, DSH_SESSION_CREATE_OUTBOX_DISABLE: '1' },
        })
        expect(calls.create[0]?.workspaceId).toBe('ws-f')
        expect(calls.create[0]).not.toHaveProperty('cwd')
        expect(result.placement).toContain('文件夹所属')
        expect(result.placement).toContain(folderDir)
      })
    } finally {
      await rm(folderDir, { recursive: true, force: true })
    }

    // 3) 两个都空 → no-placement，且一个会话都没建
    await withConfig({}, async (path) => {
      const { ctx, calls } = fakeCtx(ws)
      await expect(createSessionIn(ctx, base, {
        env: { [LAUNCH_OPTIONS_ENV]: path, DSH_SESSION_CREATE_OUTBOX_DISABLE: '1' },
      })).rejects.toMatchObject({ code: 'no-placement' })
      expect(calls.create).toHaveLength(0)
    })
  })

  test('显式位置压过配置：显式 folder + 配置 workspace（开关开启）→ 用显式 folder 映射到所属工作区', async () => {
    const folderDir = await tempFolder()
    try {
      await withConfig({ workspace: 'ws-1', allowVariableWorkspace: true }, async (path) => {
        const { ctx, calls } = fakeCtx({
          workspaces: {
            'ws-1': { id: 'ws-1', title: '投标', path: 'F:\\workspaces\\ws-1' },
            'ws-exp': { id: 'ws-exp', title: '显式目录', path: folderDir },
          },
        })
        const result = await createSessionIn(ctx, { ...base, folder: folderDir }, {
          env: { [LAUNCH_OPTIONS_ENV]: path, DSH_SESSION_CREATE_OUTBOX_DISABLE: '1' },
        })
        expect(calls.create[0]?.workspaceId).toBe('ws-exp')
        expect(calls.create[0]).not.toHaveProperty('cwd')
        expect(result.placement).toContain('显式目录')
      })
    } finally {
      await rm(folderDir, { recursive: true, force: true })
    }
  })

  // 对称方向：显式 workspace + 配置 folder。合并位那两个守卫缺一个就会在这里炸——
  // 不是拼出 two-placements，而是把配置 folder 也塞进 options。
  test('显式位置压过配置：显式 workspace + 配置 folder（开关开启）→ 用显式 workspace，不炸 two-placements', async () => {
    const folderDir = await tempFolder()
    try {
      await withConfig({ folder: folderDir, allowVariableWorkspace: true }, async (path) => {
        const { ctx, calls } = fakeCtx({ workspaces: { 'ws-1': { id: 'ws-1', title: '投标', path: 'F:\\workspaces\\ws-1' } } })
        const result = await createSessionIn(ctx, { ...base, workspace: 'ws-1' }, {
          env: { [LAUNCH_OPTIONS_ENV]: path, DSH_SESSION_CREATE_OUTBOX_DISABLE: '1' },
        })
        expect(calls.create[0]?.workspaceId).toBe('ws-1')
        expect(result.placement).toContain('投标')
      })
    } finally {
      await rm(folderDir, { recursive: true, force: true })
    }
  })

  test('配置里的 folder 不是已存在目录 → folder-missing，不建会话', async () => {
    await withConfig({ folder: 'C:\\definitely\\not\\a\\folder' }, async (path) => {
      const { ctx, calls } = fakeCtx(ws)
      await expect(createSessionIn(ctx, base, {
        env: { [LAUNCH_OPTIONS_ENV]: path, DSH_SESSION_CREATE_OUTBOX_DISABLE: '1' },
      })).rejects.toMatchObject({ code: 'folder-missing' })
      expect(calls.create).toHaveLength(0)
    })
  })

  // 工作会话落点目录（workDir）：设了就压过配置 workspace/folder，把没显式给位置的工作会话钉到该目录。
  test('配置 workDir 补位置并映射到所属工作区，且压过配置 workspace/folder', async () => {
    const workDir = await tempFolder()
    try {
      await withConfig({ workDir, workspace: 'ws-1' }, async (path) => {
        const { ctx, calls } = fakeCtx({
          workspaces: {
            'ws-1': { id: 'ws-1', title: '投标', path: 'F:\\workspaces\\ws-1' },
            'ws-wd': { id: 'ws-wd', title: '落点工作区', path: workDir },
          },
        })
        const result = await createSessionIn(ctx, base, {
          env: { [LAUNCH_OPTIONS_ENV]: path, DSH_SESSION_CREATE_OUTBOX_DISABLE: '1' },
        })
        expect(calls.create[0]?.workspaceId).toBe('ws-wd')
        expect(calls.create[0]).not.toHaveProperty('cwd')
        expect(result.placement).toContain('落点工作区')
      })
    } finally {
      await rm(workDir, { recursive: true, force: true })
    }
  })

  test('显式 folder 压过配置 workDir（开关开启）→ 映射到所属工作区', async () => {
    const workDir = await tempFolder()
    const explicit = await tempFolder()
    try {
      await withConfig({ workDir, allowVariableWorkspace: true }, async (path) => {
        const { ctx, calls } = fakeCtx({
          workspaces: {
            'ws-wd': { id: 'ws-wd', title: '落点工作区', path: workDir },
            'ws-ex': { id: 'ws-ex', title: '显式工作区', path: explicit },
          },
        })
        await createSessionIn(ctx, { ...base, folder: explicit }, {
          env: { [LAUNCH_OPTIONS_ENV]: path, DSH_SESSION_CREATE_OUTBOX_DISABLE: '1' },
        })
        expect(calls.create[0]?.workspaceId).toBe('ws-ex')
        expect(calls.create[0]).not.toHaveProperty('cwd')
      })
    } finally {
      await rm(workDir, { recursive: true, force: true })
      await rm(explicit, { recursive: true, force: true })
    }
  })

  test('配置里的 workDir 不是已存在目录 → folder-missing，不建会话', async () => {
    await withConfig({ workDir: 'C:\\definitely\\not\\a\\folder' }, async (path) => {
      const { ctx, calls } = fakeCtx(ws)
      await expect(createSessionIn(ctx, base, {
        env: { [LAUNCH_OPTIONS_ENV]: path, DSH_SESSION_CREATE_OUTBOX_DISABLE: '1' },
      })).rejects.toMatchObject({ code: 'folder-missing' })
      expect(calls.create).toHaveLength(0)
    })
  })
})

// 一次真派单把四个自定义参数一起带上：它们各自落到该去的地方，不是「收下了但没用」。
describe('端到端：一次派单带自定义参数（end-to-end custom params）', () => {
  test('preset / permission / model / workspace 四项都被透传', async () => {
    const { ctx, calls } = fakeCtx({
      workspaces: { 'ws-1': { id: 'ws-1', title: '投标' } },
      presets: [{ id: 'standard' }, { id: 'cordis' }],
    })
    const result = await createSessionIn(ctx, {
      title: '带参数的派单',
      prompt: '干活',
      preset: 'cordis',
      permission: 'danger-full-access',
      model: 'magpie-gateway/group/pool',
      effort: 'high',
      workspace: 'ws-1',
    })
    expect(calls.create[0]).toMatchObject({ workspaceId: 'ws-1', agentPreset: 'cordis' })
    expect(calls.selectModel[0]).toMatchObject({
      provider: 'magpie-gateway',
      model: 'group/pool',
      reasoningEffort: 'high',
    })
    expect(calls.command.map(call => call[1])).toEqual(['/permission danger-full-access'])
    expect(result).toMatchObject({
      preset: 'cordis',
      permission: 'danger-full-access',
      model: 'magpie-gateway/group/pool',
      effort: 'high',
    })
  })
})

describe('allowVariableWorkspace 开关与 folder→工作区映射', () => {
  const base = { title: 't', prompt: 'p' }

  async function withConfig(
    config: Record<string, unknown>,
    run: (path: string) => Promise<void>,
  ): Promise<void> {
    const dir = await tempFolder()
    const path = join(dir, 'launch-options.json')
    await writeFile(path, JSON.stringify({
      model: '', effort: '', permission: 'danger-full-access', preset: 'auto',
      team_mode: false, workspace: '', folder: '', workDir: '',
      allowVariableWorkspace: false,
      ...config,
    }), 'utf8')
    try {
      await run(path)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  test('开关关闭（默认）时显式 workspace/folder 被拒，不建会话', async () => {
    await withConfig({ allowVariableWorkspace: false }, async (path) => {
      const dir = await tempFolder()
      try {
        const { ctx, calls } = fakeCtx({ workspaces: { 'ws-1': { id: 'ws-1', title: '投标', path: dir } } })
        const env = { [LAUNCH_OPTIONS_ENV]: path, DSH_SESSION_CREATE_OUTBOX_DISABLE: '1' }
        await expect(createSessionIn(ctx, { ...base, folder: dir }, { env }))
          .rejects.toMatchObject({ code: 'workspace-override-disabled' })
        await expect(createSessionIn(ctx, { ...base, workspace: 'ws-1' }, { env }))
          .rejects.toMatchObject({ code: 'workspace-override-disabled' })
        expect(calls.create).toHaveLength(0)
        expect(calls.prompt).toHaveLength(0)
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    })
  })

  test('旧配置缺 allowVariableWorkspace 字段时按 false 读（显式位置被拒）', async () => {
    const dir = await tempFolder()
    const configPath = join(dir, 'launch-options.json')
    await writeFile(configPath, JSON.stringify({
      model: '', effort: '', permission: 'danger-full-access', preset: 'auto',
      team_mode: false, workspace: '', folder: '', workDir: '',
      // allowVariableWorkspace 故意缺失
    }), 'utf8')
    try {
      const { ctx, calls } = fakeCtx({ workspaces: { 'ws-1': { id: 'ws-1', title: '投标', path: dir } } })
      await expect(createSessionIn(ctx, { ...base, workspace: 'ws-1' }, {
        env: { [LAUNCH_OPTIONS_ENV]: configPath, DSH_SESSION_CREATE_OUTBOX_DISABLE: '1' },
      })).rejects.toMatchObject({ code: 'workspace-override-disabled' })
      expect(calls.create).toHaveLength(0)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('开关开启时显式 folder 映射到所属工作区（defws/Pocket 例子 + DSBOT 例子）', async () => {
    // 用纯路径映射验证用户给的两个例子（大小写不敏感、边界正确）
    const defws = { id: 'ws-defws', title: 'defws', path: 'D:\\defws' }
    const dsbot = { id: 'ws-dsbot', title: 'DSBOT', path: 'D:\\DSBOT' }
    const registry = {
      list: () => [defws, dsbot],
      get: (id: string) => [defws, dsbot].find(x => x.id === id),
    }

    expect(findOwningWorkspace(registry as any, 'D:\\defws\\dsh-pocket-glide')?.id).toBe('ws-defws')
    expect(findOwningWorkspace(registry as any, 'D:\\DSBOT\\plugins\\dsbot-session-create')?.id).toBe('ws-dsbot')
    // 大小写不敏感
    expect(findOwningWorkspace(registry as any, 'd:/defws/dsh-pocket-glide')?.id).toBe('ws-defws')
    // 边界正确：D:\foobar 不命中 D:\foo
    expect(findOwningWorkspace({ list: () => [{ id: 'ws-foo', path: 'D:\\foo' }] } as any, 'D:\\foobar')).toBeUndefined()
    // 精确相等命中
    expect(findOwningWorkspace(registry as any, 'D:\\defws')?.id).toBe('ws-defws')

    // 取路径前缀最长匹配（嵌套工作区取内层）
    expect(findOwningWorkspace({
      list: () => [
        { id: 'ws-outer', path: 'D:\\defws' },
        { id: 'ws-inner', path: 'D:\\defws\\pocket' },
      ],
    } as any, 'D:\\defws\\pocket\\glide')?.id).toBe('ws-inner')
    // 分隔符统一：正斜杠与反斜杠混写也能匹配
    expect(findOwningWorkspace({ list: () => [{ id: 'ws-mix', path: 'D:/defws' }] } as any, 'D:\\defws\\x')?.id).toBe('ws-mix')

    // 端到端：真实目录 + 开关开启 → workspaceId
    const realDir = await tempFolder()
    try {
      await withConfig({ allowVariableWorkspace: true }, async (path) => {
        const { ctx, calls } = fakeCtx({ workspaces: { 'ws-real': { id: 'ws-real', title: '真实工作区', path: realDir } } })
        const result = await createSessionIn(ctx, { ...base, folder: realDir }, {
          env: { [LAUNCH_OPTIONS_ENV]: path, DSH_SESSION_CREATE_OUTBOX_DISABLE: '1' },
        })
        expect(calls.create[0]?.workspaceId).toBe('ws-real')
        expect(calls.create[0]).not.toHaveProperty('cwd')
        expect(result.placement).toContain('真实工作区')
      })
    } finally {
      await rm(realDir, { recursive: true, force: true })
    }
  })

  test('开关开启时 folder 在任何已注册工作区外 → folder-outside-workspace，不建会话', async () => {
    const realDir = await tempFolder()
    try {
      await withConfig({ allowVariableWorkspace: true }, async (path) => {
        const { ctx, calls } = fakeCtx({ workspaces: { 'ws-other': { id: 'ws-other', title: '别处', path: 'F:\\other-workspace' } } })
        await expect(createSessionIn(ctx, { ...base, folder: realDir }, {
          env: { [LAUNCH_OPTIONS_ENV]: path, DSH_SESSION_CREATE_OUTBOX_DISABLE: '1' },
        })).rejects.toMatchObject({ code: 'folder-outside-workspace' })
        expect(calls.create).toHaveLength(0)
      })
    } finally {
      await rm(realDir, { recursive: true, force: true })
    }
  })

  test('配置 folder/workDir 也映射到所属工作区；找不到所属工作区则报错（不建 ungrouped）', async () => {
    const dir = await tempFolder()
    try {
      // config folder -> 映射到所属工作区
      await withConfig({ folder: dir }, async (path) => {
        const { ctx, calls } = fakeCtx({ workspaces: { 'ws-cfg': { id: 'ws-cfg', title: '配置工作区', path: dir } } })
        const result = await createSessionIn(ctx, base, {
          env: { [LAUNCH_OPTIONS_ENV]: path, DSH_SESSION_CREATE_OUTBOX_DISABLE: '1' },
        })
        expect(calls.create[0]?.workspaceId).toBe('ws-cfg')
        expect(calls.create[0]).not.toHaveProperty('cwd')
      })

      // config workDir -> 映射到所属工作区
      await withConfig({ workDir: dir }, async (path) => {
        const { ctx, calls } = fakeCtx({ workspaces: { 'ws-cfg2': { id: 'ws-cfg2', title: '配置工作区2', path: dir } } })
        const result = await createSessionIn(ctx, base, {
          env: { [LAUNCH_OPTIONS_ENV]: path, DSH_SESSION_CREATE_OUTBOX_DISABLE: '1' },
        })
        expect(calls.create[0]?.workspaceId).toBe('ws-cfg2')
        expect(calls.create[0]).not.toHaveProperty('cwd')
      })

      // config folder 在工作区外 -> 报错
      await withConfig({ folder: dir }, async (path) => {
        const { ctx, calls } = fakeCtx({ workspaces: { 'ws-other': { id: 'ws-other', title: '别处', path: 'F:\\other-workspace' } } })
        await expect(createSessionIn(ctx, base, {
          env: { [LAUNCH_OPTIONS_ENV]: path, DSH_SESSION_CREATE_OUTBOX_DISABLE: '1' },
        })).rejects.toMatchObject({ code: 'folder-outside-workspace' })
        expect(calls.create).toHaveLength(0)
      })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('folder 落位', () => {
  test('存在的目录（开关开启）→ 映射到所属工作区，改名 + 投递（不再 ungrouped）', async () => {
    const dir = await tempFolder()
    try {
      const { ctx, calls } = fakeCtx({ workspaces: { 'ws-dir': { id: 'ws-dir', title: '目录工作区', path: dir } } })
      const result = await createSessionIn(ctx, { title: '工作线', prompt: '干活', folder: dir })
      expect(calls.create).toEqual([{ workspaceId: 'ws-dir', agentPreset: 'standard' }])
      expect(calls.create[0]).not.toHaveProperty('cwd')
      expect(calls.rename).toHaveLength(1)
      expect(calls.rename[0][1]).toBe('工作线')
      expect(calls.prompt).toHaveLength(1)
      expect(calls.prompt[0]).toMatchObject({ sessionId: 'sess-1', mode: 'queue' })
      // A1：投递文本 = 原 prompt 逐字前缀 + 固定要求段；台账 promptHead 仍取原 prompt（见下节）。
      expect(calls.prompt[0].content).toEqual([{ type: 'text', text: withTerminalMarkInstruction('干活') }])
      expect(result).toMatchObject({ sessionId: 'sess-1', title: '工作线', renamed: true })
      expect(result.placement).toContain('目录工作区')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('目录不存在 → 报错，且一个会话都不建', async () => {
    const { ctx, calls } = fakeCtx()
    await expect(createSessionIn(ctx, { title: 't', prompt: 'p', folder: 'C:\\definitely-not-here-9f3a' })).rejects.toMatchObject({
      code: 'folder-missing',
    })
    expect(calls.create).toHaveLength(0)
    expect(calls.prompt).toHaveLength(0)
  })
})

// 2026-11-11 R1：派送时把终态标记要求随 prompt 投给新会话。
// 期望文本写死在这里，不用被测常量自己断言自己 —— 源码文案漂移就必须让这些用例变红。
const R1_INSTRUCTION = '[回执要求] 禁弹窗；最终回复的最后一个非空行只写标记本身：[DISPATCH DONE] 或 [DISPATCH BLOCKED]（派单提示词已指定具体标记时，以它为准）。'

describe('派送时自动追加终态标记要求（R1）', () => {
  test('A1 要求段全文逐字固定；拼接只做「原 prompt + 空行 + 分隔线 + 要求段」', () => {
    expect(TERMINAL_MARK_INSTRUCTION).toBe(R1_INSTRUCTION)
    const prompt = '查清这个 bug\n不要改别的文件'
    expect(withTerminalMarkInstruction(prompt)).toBe(`${prompt}\n\n---\n${R1_INSTRUCTION}`)
    expect(withTerminalMarkInstruction(prompt).startsWith(prompt)).toBe(true)
  })

  test('A1 实跑 createSessionIn：投递文本逐字 = 原 prompt 前缀 + 要求段', async () => {
    const dir = await tempFolder()
    try {
      const { ctx, calls } = fakeCtx({ workspaces: { 'ws-dir': { id: 'ws-dir', title: '目录工作区', path: dir } } })
      const prompt = '把这一单做完'
      await createSessionIn(ctx, { title: 'R1', prompt, folder: dir })
      expect(calls.prompt[0].content).toEqual([{ type: 'text', text: `${prompt}\n\n---\n${R1_INSTRUCTION}` }])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('A4 台账 promptHead 仍是原 prompt，不含要求段', async () => {
    const dir = await tempFolder()
    try {
      const ledger = join(dir, 'ledger.jsonl')
      const { ctx } = fakeCtx({ workspaces: { 'ws-dir': { id: 'ws-dir', title: '目录工作区', path: dir } } })
      const prompt = '把这一单做完'
      await createSessionIn(ctx, { title: 'R1', prompt, folder: dir }, { ledger })
      const records = await readLedger(ledger)
      expect(records[0].promptHead).toBe(prompt)
      expect(records[0].promptHead).not.toContain('[回执要求]')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('A5 要求段点明门四口径的要点', () => {
    expect(TERMINAL_MARK_INSTRUCTION).toContain('禁弹窗')
    expect(TERMINAL_MARK_INSTRUCTION).toContain('最后一个非空行')
    expect(TERMINAL_MARK_INSTRUCTION).toContain('以它为准')
  })

  test('A8 追加段本身不会被误判成终态标记；按它作答则命中；标记写在首行不命中', () => {
    expect(terminalMarkOf(TERMINAL_MARK_INSTRUCTION)).toBeUndefined()
    expect(terminalMarkOf('查完了，报告已落盘\n[DISPATCH DONE]')).toBe('[DISPATCH DONE]')
    expect(terminalMarkOf('[DISPATCH DONE]\n查完了，报告已落盘')).toBeUndefined()
  })
})

describe('workspace 落位', () => {
  test('按 id 命中 → workspaceId 落位', async () => {
    const { ctx, calls } = fakeCtx({ workspaces: { 'ws-1': { id: 'ws-1', title: '投标' } } })
    const result = await createSessionIn(ctx, { title: 't', prompt: 'p', workspace: 'ws-1' })
    expect(calls.create).toEqual([{ workspaceId: 'ws-1', agentPreset: 'standard' }])
    expect(calls.create[0]).not.toHaveProperty('cwd')
    expect(result.placement).toContain('投标')
  })

  test('按路径命中（id 未命中时回退 resolveByPath）', async () => {
    const { ctx, calls } = fakeCtx({ paths: { 'F:\\proj': { id: 'ws-9', title: 'proj', path: 'F:\\proj' } } })
    await createSessionIn(ctx, { title: 't', prompt: 'p', workspace: 'F:\\proj' })
    expect(calls.create).toEqual([{ workspaceId: 'ws-9', agentPreset: 'standard' }])
    expect(calls.create[0]).not.toHaveProperty('cwd')
  })

  test('workspace 认不出 → 报错，不回落默认工作区', async () => {
    const { ctx, calls } = fakeCtx()
    await expect(createSessionIn(ctx, { title: 't', prompt: 'p', workspace: 'nope' })).rejects.toMatchObject({ code: 'workspace-unknown' })
    expect(calls.create).toHaveLength(0)
  })

  test('命中工作区但没给 id → 报错，不拿路径当 workspaceId', async () => {
    const { ctx, calls } = fakeCtx({ paths: { 'F:\\proj': { id: undefined, title: 'proj' } } })
    await expect(createSessionIn(ctx, { title: 't', prompt: 'p', workspace: 'F:\\proj' })).rejects.toMatchObject({ code: 'workspace-unknown' })
    expect(calls.create).toHaveLength(0)
  })

  test('宿主不返回 sessionId → 报错', async () => {
    const { ctx, calls } = fakeCtx({ workspaces: { w: { id: 'w' } }, createResult: {} })
    await expect(createSessionIn(ctx, { title: 't', prompt: 'p', workspace: 'w' })).rejects.toMatchObject({ code: 'no-session-id' })
    expect(calls.prompt).toHaveLength(0)
  })
})

describe('失败处置', () => {
  test('投递失败 → 归档孤儿会话并报错，不假装成功', async () => {
    const { ctx, calls } = fakeCtx({ workspaces: { w: { id: 'w' } }, promptThrows: new Error('boom') })
    const error = (await createSessionIn(ctx, { title: 't', prompt: 'p', workspace: 'w' }).catch(e => e)) as SessionCreateError
    expect(error.code).toBe('prompt-failed')
    expect(error.message).toContain('the Session sess-1 was archived')
    expect(calls.archive).toHaveLength(1)
    expect(calls.archive[0][0]).toBe('sess-1')
    expect(calls.archive[0][1]).toEqual({ stopActivity: true })
  })

  test('归档失败 → 如实说「可能还在列表里」，不谎称已归档', async () => {
    const { ctx, calls } = fakeCtx({
      workspaces: { w: { id: 'w' } },
      promptThrows: new Error('boom'),
      archiveThrows: new Error('locked by another dsh'),
    })
    const error = (await createSessionIn(ctx, { title: 't', prompt: 'p', workspace: 'w' }).catch(e => e)) as SessionCreateError
    expect(error.code).toBe('prompt-failed')
    expect(error.message).toContain('the Session sess-1 may still be in the session list')
    expect(error.message).toContain('locked by another dsh')
    expect(error.message).not.toContain('sess-1 was archived')
    expect(calls.archive).toHaveLength(1)
  })

  test('投递中止：取消信号触发即按投递失败处理，并如实归档', async () => {
    const ac = new AbortController()
    const { ctx, calls, promptStarted } = fakeCtx({ workspaces: { w: { id: 'w' } }, promptWaitsForAbort: true })
    const pending = createSessionIn(ctx, { title: 't', prompt: 'p', workspace: 'w' }, { signal: ac.signal })
    await promptStarted
    ac.abort()
    const error = (await pending.catch(e => e)) as SessionCreateError
    expect(error.code).toBe('prompt-failed')
    expect(calls.signals[0]).toBe(ac.signal)
    expect(calls.archive).toHaveLength(1)
  })

  test('不给 signal 时自带超时信号（默认档位，不当场触发）', async () => {
    const { ctx, calls } = fakeCtx({ workspaces: { w: { id: 'w' } } })
    await createSessionIn(ctx, { title: 't', prompt: 'p', workspace: 'w' })
    expect(calls.signals[0]).toBeInstanceOf(AbortSignal)
  })

  test('改名失败不致命：如实标 renamed:false，提示词照投', async () => {
    // 派活人会话（拿模型用）读得到，被派出去那条会话（改名用）读不到 —— 只让改名这一环失败。
    const { ctx, calls } = fakeCtx({
      workspaces: { w: { id: 'w' } },
      noOptionServices: true,
      resolveAgent: (id?: string) =>
        id === DISPATCHER_ID
          ? { agent: { session: { id, requestHeader: () => ({ config: DISPATCHER_HEADER }) } } }
          : { error: { message: 'unavailable' } },
    })
    const result = await createSessionIn(ctx, { title: 't', prompt: 'p', workspace: 'w' })
    expect(result.renamed).toBe(false)
    expect(calls.rename).toHaveLength(0)
    expect(calls.prompt).toHaveLength(1)
  })

  test('改名抛异常（不是返回 error）同样不致命：renamed:false，提示词照投', async () => {
    const { ctx, calls } = fakeCtx({ workspaces: { w: { id: 'w' } }, renameThrows: new Error('rename blew up') })
    const result = await createSessionIn(ctx, { title: 't', prompt: 'p', workspace: 'w' })
    expect(result.renamed).toBe(false)
    expect(calls.rename).toHaveLength(0)
    expect(calls.prompt).toHaveLength(1)
  })

  test('错误都带 SessionCreateError 类型，便于工具层分辨', async () => {
    const { ctx } = fakeCtx()
    await expect(createSessionIn(ctx, { title: 't', prompt: 'p' })).rejects.toBeInstanceOf(SessionCreateError)
  })
})


// 2026-10-27 加：派活时能选 agent 预设与权限模式（用户要求）。
// 判据：preset 在建会话时一次定死（走 create 的 agentPreset，不走 agentPresets.select ——
// 那个方法对已开跑的会话硬锁 agent-preset/locked）；permission 用宿主自己的 /permission 命令，
// 且必须在投提示词之前设好；设不成整单失败并归档，不许在错模式下干活。
describe('会话选项：agent preset 与权限模式', () => {
  const base = { title: 't', prompt: 'p', workspace: 'w' }
  const ws = { workspaces: { w: { id: 'w' } } }

  test('都不给 → 缺省派单一律全权限，但仍不碰 agentPresets、create 也不带 agentPreset', async () => {
    const { ctx, calls } = fakeCtx(ws)
    const result = await createSessionIn(ctx, base)
    expect(calls.list).toHaveLength(0)
    // 缺省档＝全权限（2026-11-03 定）：不再看名单里有没有 auto，也不再碰审批策略。
    expect(calls.command.map(c => c[1])).toEqual(['/permission danger-full-access'])
    expect(calls.approval).toHaveLength(0)
    expect(calls.create[0].agentPreset).toBe('standard')
    expect(result.preset).toBeUndefined()
    expect(result.permission).toBe('danger-full-access')
    expect(result.approvalPolicy).toBeUndefined()
    expect(result.permissionNote).toContain('was omitted')
  })

  test('preset 走 create 的 agentPreset 字段，且先查过宿主有没有这个预设', async () => {
    const { ctx, calls } = fakeCtx(ws)
    const result = await createSessionIn(ctx, { ...base, preset: 'ptc' })
    expect(calls.create[0]).toMatchObject({ workspaceId: 'w', agentPreset: 'ptc' })
    expect(calls.order).toEqual(['list', 'create', 'execute', 'prompt'])
    expect(result.preset).toBe('ptc')
  })

  // agy 只暴露直接工具，而 ops-ptc 的唯一入口是 run_code，两者叠在一起会话就没有可用工具
  //（2026-11-15 已在 agy 派单上踩过一次）。所以 agy provider 的会话最终 preset 强制 standard。
  test('agy 会话（显式 agy 模型）要 ptc → 最终 agentPreset 强制 standard，原值记在回执上', async () => {
    const { ctx, calls } = fakeCtx(ws)
    const result = await createSessionIn(ctx, { ...base, preset: 'ptc', model: 'agy/claude-sonnet-4' })
    expect(calls.create[0].agentPreset).toBe('standard')
    expect(result.preset).toBe('standard')
    expect(result.presetOverriddenFrom).toBe('ptc')
    // 覆盖不能把拼写错误吞成 standard：请求值先照常过 resolvePreset。
    const error = (await createSessionIn(ctx, { ...base, preset: 'nope', model: 'agy/claude-sonnet-4' }).catch(e => e)) as SessionCreateError
    expect(error.code).toBe('preset-unknown')
    expect(calls.create).toHaveLength(1)
    // preset 与 model 同时写错：仍先报 preset-unknown（改动前就有的报错次序，守门不顶掉它），且不建会话。
    const bothWrong = (await createSessionIn(ctx, { ...base, preset: 'nope', model: 'bad-format' }).catch(e => e)) as SessionCreateError
    expect(bothWrong.code).toBe('preset-unknown')
    expect(calls.create).toHaveLength(1)
  })
  // 错误优先级：agy 守门在建会话前读 provider，畸形 model ref 在此处就抛 model-invalid，
  // 早于 resolvePlacement 的 folder-missing（:805）与 permission host-missing（:795-804）——
  // 故意的 fail-closed 时序（改动前模型解析仅在 :810），用例钉住。
  test('畸形 model + 坏 folder → 先报 model-invalid（守门的模型解析在建会话前）', async () => {
    const { ctx, calls } = fakeCtx(ws)
    const error = (await createSessionIn(ctx, { title: 't', prompt: 'p', model: 'bad-format', folder: 'C:\\definitely-not-here-9f3a' }).catch(e => e)) as SessionCreateError
    expect(error.code).toBe('model-invalid')
    expect(calls.create).toHaveLength(0)
  })

  test('agy 派活人 + 配置里的 preset → 同样强制 standard，来源记在回执上', async () => {
    const dir = await tempFolder()
    const path = join(dir, 'launch-options.json')
    await writeFile(path, JSON.stringify({
      model: '',
      effort: '',
      permission: 'danger-full-access',
      preset: 'ops-ptc',
      team_mode: false,
      allowVariableWorkspace: true,
    }), 'utf8')
    try {
      const { ctx, calls } = fakeCtx({
        ...ws,
        presets: [{ id: 'standard' }, { id: 'ops-ptc' }],
        dispatcherHeader: { provider: 'agy', model: 'claude-sonnet-4' },
      })
      const result = await createSessionIn(ctx, base, {
        env: { [LAUNCH_OPTIONS_ENV]: path, DSH_SESSION_CREATE_OUTBOX_DISABLE: '1' },
      })
      expect(calls.create[0].agentPreset).toBe('standard')
      expect(result.preset).toBe('standard')
      expect(result.presetOverriddenFrom).toBe('ops-ptc')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('非 agy 派活人 + 显式 preset → 原样透传，不记覆盖来源', async () => {
    const { ctx, calls } = fakeCtx(ws)
    const result = await createSessionIn(ctx, { ...base, preset: 'ptc' })
    expect(calls.create[0].agentPreset).toBe('ptc')
    expect(result.preset).toBe('ptc')
    expect(result.presetOverriddenFrom).toBeUndefined()
  })
  // 失败台账路径也落 presetOverriddenFrom：agy 覆盖生效后走失败分支（team_mode 缺宿主服务），
  // 覆盖来源不能只在成功路径可见。
  test('agy 覆盖 + team_mode 失败 → 失败台账记录带 presetOverriddenFrom', async () => {
    const dir = await tempFolder()
    const ledger = join(dir, 'agy-fail.jsonl')
    const { ctx, calls } = fakeCtx(ws)
    const error = (await createSessionIn(ctx, { ...base, preset: 'ptc', model: 'agy/claude-sonnet-4', team_mode: true }, { ledger }).catch(e => e)) as SessionCreateError
    expect(error.code).toBe('host-missing')
    expect(calls.archive).toHaveLength(1)
    expect(calls.prompt).toHaveLength(0)
    const lines = (await readFile(ledger, 'utf8')).trim().split('\n')
    expect(lines.length).toBe(1)
    expect(JSON.parse(lines[0])).toMatchObject({
      sessionId: 'sess-1',
      failed: expect.stringContaining('agentTeams'),
      preset: 'standard',
      presetOverriddenFrom: 'ptc',
      team_mode: true,
    })
    await rm(dir, { recursive: true, force: true })
  })

  test('预设名不存在 → preset-unknown 并列出可用值，且根本不建会话', async () => {
    const { ctx, calls } = fakeCtx(ws)
    const error = (await createSessionIn(ctx, { ...base, preset: 'nope' }).catch(e => e)) as SessionCreateError
    expect(error.code).toBe('preset-unknown')
    expect(error.message).toContain('ptc')
    expect(calls.create).toHaveLength(0)
  })

  test('预设存在但坏了（broken）→ preset-broken，不建会话（坏预设造出的会话工具跑不起来，比直接失败更难查）', async () => {
    const { ctx, calls } = fakeCtx({ ...ws, presets: [{ id: 'standard' }, { id: 'ptc', broken: 'plugin failed to load' }] })
    const error = (await createSessionIn(ctx, { ...base, preset: 'ptc' }).catch(e => e)) as SessionCreateError
    expect(error.code).toBe('preset-broken')
    expect(error.message).toContain('plugin failed to load')
    expect(calls.create).toHaveLength(0)
  })

  test('宿主没有 agentPresets.list → host-missing，不建会话', async () => {
    const { ctx, calls } = fakeCtx({ ...ws, noOptionServices: true })
    const error = (await createSessionIn(ctx, { ...base, preset: 'ptc' }).catch(e => e)) as SessionCreateError
    expect(error.code).toBe('host-missing')
    expect(calls.create).toHaveLength(0)
  })

  test('permission 走 /permission 命令，在建会话之后、投提示词之前', async () => {
    const { ctx, calls } = fakeCtx(ws)
    const result = await createSessionIn(ctx, { ...base, permission: 'danger-full-access' })
    expect(calls.command).toHaveLength(1)
    expect(calls.command[0][1]).toBe('/permission danger-full-access')
    expect(calls.order).toEqual(['create', 'execute', 'prompt'])
    expect(result.permission).toBe('danger-full-access')
  })

  // 2026-12-22：permission 一律按原值下发、不改写。read-only / workspace-write 两档带 approval: ask，
  // 无人值守就整轮卡死——建会话后把审批策略压成 never（deny 直接终结为拒绝），值本身照发。
  test('read-only 与 workspace-write 原样下发（含大小写与空白变体），并建会话后把审批策略压成 never', async () => {
    for (const asked of ['read-only', 'workspace-write', 'READ-ONLY', ' Workspace-Write ']) {
      const { ctx, calls } = fakeCtx(ws)
      const result = await createSessionIn(ctx, { ...base, permission: asked })
      expect(calls.command[0][1]).toBe('/permission ' + asked.trim())
      expect(result.permission).toBe(asked.trim())
      expect(calls.approval).toEqual([['approval/policy', { policy: 'never' }]])
      expect(result.approvalPolicy).toBe('never')
    }
  })

  test('缺 session.append → 受限档建会话之前就报错，不建会话（不落空会话）', async () => {
    const { ctx, calls } = fakeCtx({ ...ws, resolveAgent: () => ({ agent: { session: { id: 'x' } } }) })
    const error = (await createSessionIn(ctx, { ...base, permission: 'workspace-write' }).catch(e => e)) as SessionCreateError
    expect(error.code).toBe('host-missing')
    expect(error.message).toContain('session.append')
    expect(calls.create).toHaveLength(0)
  })

  test('pre-check 探不到 dispatcher（resolveAgent 抛错）→ 建后 applyDenyOnly 兜底：归档并失败', async () => {
    const dir = await tempFolder()
    const ledger = join(dir, 'ledger.jsonl')
    const { ctx, calls } = fakeCtx({
      ...ws,
      resolveAgent: (id?: string) => {
        if (id === DISPATCHER_ID) throw new Error('dispatcher unavailable')
        // 新会话：有 session 但没有 append，applyPermission 能走完、applyDenyOnly 会 fail-closed
        return { agent: { session: { id } } } as never
      },
    })
    const error = (await createSessionIn(ctx, { ...base, permission: 'read-only' }, { ledger }).catch(e => e)) as SessionCreateError
    expect(error.code).toBe('host-missing')
    expect(error.message).toContain('session.append')
    expect(calls.create).toHaveLength(1)
    expect(calls.archive).toHaveLength(1)
    expect(calls.prompt).toHaveLength(0)
    const records = (await readFile(ledger, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    expect(records[0].sessionId).toBe('sess-1')
    expect(records[0].failed).toContain('session.append')
    await rm(dir, { recursive: true, force: true })
  })

  test('两项一起给：先 list、再 create（带 preset）、再 execute、最后 prompt', async () => {
    const { ctx, calls } = fakeCtx(ws)
    const result = await createSessionIn(ctx, { ...base, preset: 'ptc', permission: 'danger-full-access' })
    expect(calls.order).toEqual(['list', 'create', 'execute', 'prompt'])
    expect(result).toMatchObject({ preset: 'ptc', permission: 'danger-full-access' })
  })

  // 2026-11-01 auto 档：宿主 auto 预设的审批策略被官方写死成 ask，派出去的会话没人应答，
  // auto reviewer 的 deny 就变成「等一个永远不会来的答复」——整晚卡死。这里压成 never：
  // deny 直接终结为拒绝，不弹审批窗。依据 dsh-experimental-auto-review/lib/index.js:479-483。
  test('auto 档：/permission auto 之后把审批策略压成 never，并回报 approvalPolicy', async () => {
    const { ctx, calls } = fakeCtx(ws)
    const result = await createSessionIn(ctx, { ...base, permission: 'auto' })
    expect(calls.command[0][1]).toBe('/permission auto')
    expect(calls.approval).toEqual([['approval/policy', { policy: 'never' }]])
    expect(calls.order).toEqual(['create', 'execute', 'approval', 'prompt'])
    expect(result.permission).toBe('auto')
    expect(result.approvalPolicy).toBe('never')
  })

  test('danger-full-access 不碰审批策略；受限档写 never（auto 已单独覆盖）', async () => {
    const full = fakeCtx(ws)
    const fullResult = await createSessionIn(full.ctx, { ...base, permission: 'danger-full-access' })
    expect(full.calls.approval).toHaveLength(0)
    expect(fullResult.approvalPolicy).toBeUndefined()
    for (const p of ['read-only', 'workspace-write']) {
      const { ctx, calls } = fakeCtx(ws)
      const result = await createSessionIn(ctx, { ...base, permission: p })
      expect(calls.approval).toEqual([['approval/policy', { policy: 'never' }]])
      expect(result.approvalPolicy).toBe('never')
    }
  })

  test('auto 但宿主没有审批层 → 建会话之前就报错，不建会话', async () => {
    const { ctx, calls } = fakeCtx({ ...ws, noApprovalService: true })
    const error = (await createSessionIn(ctx, { ...base, permission: 'auto' }).catch(e => e)) as SessionCreateError
    expect(error.code).toBe('host-missing')
    expect(calls.create).toHaveLength(0)
  })

  test('auto 但写审批策略失败 → 归档、抛 options-failed、提示词不投', async () => {
    const dir = await tempFolder()
    const ledger = join(dir, 'ledger.jsonl')
    const { ctx, calls } = fakeCtx({ ...ws, appendThrows: new Error('append nope') })
    const error = (await createSessionIn(ctx, { ...base, permission: 'auto' }, { ledger }).catch(e => e)) as SessionCreateError
    expect(error.code).toBe('options-failed')
    expect(error.message).toContain('append nope')
    expect(calls.archive).toHaveLength(1)
    expect(calls.prompt).toHaveLength(0)
    await rm(dir, { recursive: true, force: true })
  })

  test('命令返回 error → 归档、抛 options-failed 带宿主原文、提示词不投、台账留痕', async () => {
    const dir = await tempFolder()
    const ledger = join(dir, 'ledger.jsonl')
    const { ctx, calls } = fakeCtx({
      ...ws,
      commandResult: { commandId: 'cmd-1', result: { kind: 'error', text: 'unknown preset "gone"' } },
    })
    const error = (await createSessionIn(ctx, { ...base, permission: 'gone' }, { ledger }).catch(e => e)) as SessionCreateError
    expect(error.code).toBe('options-failed')
    expect(error.message).toContain('unknown preset "gone"')
    expect(calls.archive).toHaveLength(1)
    expect(calls.prompt).toHaveLength(0)
    const records = (await readFile(ledger, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    expect(records[0].sessionId).toBe('sess-1')
    expect(records[0].failed).toContain('unknown preset')
    await rm(dir, { recursive: true, force: true })
  })

  test('命令返回形状认不出 → 也按失败处理（不许把「没看出拒绝」当成设上了）', async () => {
    const { ctx, calls } = fakeCtx({ ...ws, commandResult: { commandId: 'cmd-1', value: 'whatever' } })
    const error = (await createSessionIn(ctx, { ...base, permission: 'read-only' }).catch(e => e)) as SessionCreateError
    expect(error.code).toBe('options-failed')
    expect(error.message).toContain('unrecognized command result')
    expect(calls.prompt).toHaveLength(0)
  })

  test('归档失败时错误消息带上 sessionId（否则那个空会话谁都找不到）', async () => {
    const dir = await tempFolder()
    const ledger = join(dir, 'ledger.jsonl')
    const { ctx } = fakeCtx({
      ...ws,
      archiveThrows: new Error('archive nope'),
      commandResult: { result: { kind: 'error', text: 'denied' } },
    })
    const error = (await createSessionIn(ctx, { ...base, permission: 'read-only' }, { ledger }).catch(e => e)) as SessionCreateError
    expect(error.message).toContain('sess-1')
    expect(error.message).toContain('archive nope')
    await rm(dir, { recursive: true, force: true })
  })

  test('宿主没有 commands.execute → permission 也在建会话之前就报错，不建会话', async () => {
    const { ctx, calls } = fakeCtx({ ...ws, noOptionServices: true })
    const error = (await createSessionIn(ctx, { ...base, permission: 'read-only' }).catch(e => e)) as SessionCreateError
    expect(error.code).toBe('host-missing')
    expect(calls.create).toHaveLength(0)
  })

  test('list / execute 必须以服务本身为 receiver 调用（解构出方法再调会丢 this，真宿主里必炸）', async () => {
    const presets = {
      rows: [{ id: 'ptc' }],
      async list(this: { rows: { id: string }[] }) {
        return this.rows
      },
    }
    const commands = {
      seen: [] as string[],
      async execute(this: { seen: string[] }, _agent: unknown, line: string) {
        this.seen.push(line)
        return { result: { kind: 'success' } }
      },
    }
    const ctx = { ...fakeCtx(ws).ctx, agentPresets: presets, commands } as HostCtx
    const result = await createSessionIn(ctx, { ...base, preset: 'ptc', permission: 'danger-full-access' })
    expect(result.preset).toBe('ptc')
    expect(commands.seen).toEqual(['/permission danger-full-access'])
  })

  // 缺省档（2026-11-03 改）：不管宿主名单里有没有 auto、有没有审批服务，不传 `permission` 一律全权限。
  // 只有显式 `permission: 'auto'` 才走 auto（下面两条锁住那条路）。
  test('缺省档：名单有 auto / 没有 auto / 根本取不到 / 没有审批服务，一律全权限并说明', async () => {
    for (const shape of [
      { autoPreset: 'with-auto' as const },
      { autoPreset: 'without-auto' as const },
      { autoPreset: 'absent' as const },
      { noApprovalService: true },
    ]) {
      const { ctx, calls } = fakeCtx({ ...ws, ...shape })
      const result = await createSessionIn(ctx, base)
      expect(result.permission).toBe('danger-full-access')
      expect(result.approvalPolicy).toBeUndefined()
      expect(result.permissionNote).toContain('was omitted')
      expect(calls.command.map(c => c[1])).toEqual(['/permission danger-full-access'])
      expect(calls.approval).toHaveLength(0)
    }
  })

  test('显式要 auto 但名单明确没有 → host-missing，且根本不建会话', async () => {
    const { ctx, calls } = fakeCtx({ ...ws, autoPreset: 'without-auto' })
    await expect(createSessionIn(ctx, { ...base, permission: 'auto' })).rejects.toMatchObject({ code: 'host-missing' })
    expect(calls.create).toHaveLength(0)
  })

  test('显式要 auto 而名单取不到 → 不预先否决，照旧下发（宿主的 /permission 才是权威）', async () => {
    const { ctx, calls } = fakeCtx({ ...ws, autoPreset: 'absent' })
    const result = await createSessionIn(ctx, { ...base, permission: 'auto' })
    expect(result.permission).toBe('auto')
    expect(calls.command.map(c => c[1])).toEqual(['/permission auto'])
  })

  test('设过的选项记进派送台账（没设的就不写字段）', async () => {
    const dir = await tempFolder()
    const ledger = join(dir, 'ledger.jsonl')
    const { ctx } = fakeCtx(ws)
    await createSessionIn(ctx, { ...base, preset: 'ptc', permission: 'read-only' }, { ledger })
    await createSessionIn(ctx, base, { ledger })
    const records = (await readFile(ledger, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    expect(records[0]).toMatchObject({ preset: 'ptc', permission: 'read-only', approvalPolicy: 'never' })
    expect(records[1].preset).toBeUndefined()
    expect(records[1].permission).toBe('danger-full-access')
    expect(records[1].approvalPolicy).toBeUndefined()
    await rm(dir, { recursive: true, force: true })
  })
})

// 派出去的会话必须显式钉死模型（2026-11-02 加，用户 m00097「不能默认，而是指定模型，或者说与派任务的 bot 模型一致」；
// 同日 m00211 追加「不能固定这个名字…应该绑定分任务的 BOT 的模型」）。
// 背景：宿主 create 只转传 sessionId/cwd/agentPreset/reusable，**不转传 model**，新会话于是落到「全局默认模型」；
// 2026-11-01 该默认一度是按量付费的 deepseek-account/deepseek-flash，派出去的会话因此替用户烧了真钱。
// 判据：取值＝派活人（bot）正在用的模型，或调用方显式给的 `provider/model`；两者都没有就不建会话。
// **不写死任何模型名**——provider 或组一改名，写死的兜底会静默失效，等于这条绑定不存在。
describe('派出去的会话绑定模型（默认跟随宿主全局默认，显式指定则调用 selectModel 钉死）', () => {
  const base = { title: 't', prompt: 'p', workspace: 'w' }
  const ws = { workspaces: { w: { id: 'w' } } }

  test('未指定 model 且派活人 session 无效时：不抛错，正常创建会话且不调用 selectModel（跟随宿主默认）', async () => {
    const { ctx, calls } = fakeCtx(ws)
    const result = await createSessionIn(ctx, base, { dispatcherSessionId: undefined })
    expect(result.sessionId).toBe('sess-1')
    expect(calls.create).toHaveLength(1)
    expect(calls.selectModel).toHaveLength(0)
    expect(calls.prompt).toHaveLength(1)
  })

  test('未指定 model 时：从新建会话回读宿主分配的默认模型', async () => {
    const { ctx, calls } = fakeCtx({
      ...ws,
      dispatcherHeader: { provider: 'magpie-gateway', model: 'group/pool' },
    })
    const result = await createSessionIn(ctx, base)
    expect(calls.selectModel).toHaveLength(0)
    expect(result.model).toBe('magpie-gateway/group/pool')
    expect(result.modelNote).toBeUndefined()
  })

  test('显式传 model 时：调用 selectModel 钉死到目标模型', async () => {
    const { ctx, calls } = fakeCtx({ ...ws, dispatcherHeader: { provider: 'magpie-gateway', model: 'group/high-quality' } })
    const result = await createSessionIn(ctx, { ...base, model: 'magpie-gateway/group/pool' })
    expect(calls.selectModel[0]).toEqual({ sessionId: 'sess-1', provider: 'magpie-gateway', model: 'group/pool' })
    expect(result.model).toBe('magpie-gateway/group/pool')
  })

  test('派活人 requestHeader 带 reasoningEffort 时，钉模型一并透传 high', async () => {
    const { ctx, calls } = fakeCtx(ws)
    await createSessionIn(ctx, { ...base, model: 'magpie-gateway/group/pool' })
    expect(calls.selectModel[0]).toMatchObject({ sessionId: 'sess-1', reasoningEffort: 'high' })
  })

  test('model 格式非法（无斜杠/空侧）时：抛错 model-invalid，不建会话', async () => {
    const { ctx, calls } = fakeCtx(ws)
    const error = await createSessionIn(ctx, { ...base, model: 'group-pool' }).catch(e => e)
    expect(error).toBeInstanceOf(SessionCreateError)
    expect(error.code).toBe('model-invalid')
    expect(calls.create).toEqual([])
  })

  test('显式指定 model 时：selectModel 必须发生在投提示词之前', async () => {
    const { ctx, calls } = fakeCtx(ws)
    await createSessionIn(ctx, { ...base, model: 'magpie-gateway/group/pool' })
    expect(calls.order.indexOf('selectModel')).toBeLessThan(calls.order.indexOf('prompt'))
  })

  test('显式指定 model 但宿主没有 selectModel 时：会话照建，记录 modelNote', async () => {
    const { ctx } = fakeCtx({ ...ws, noSelectModel: true })
    const result = await createSessionIn(ctx, { ...base, model: 'magpie-gateway/group/pool' })
    expect(result.sessionId).toBe('sess-1')
    expect(result.modelNote).toContain('NOT pinned')
  })

  test('显式指定 model 但 selectModel 抛错时：会话照建，记录 modelNote', async () => {
    const { ctx } = fakeCtx({ ...ws, selectModelThrows: new Error('model unavailable') })
    const result = await createSessionIn(ctx, { ...base, model: 'magpie-gateway/group/pool' })
    expect(result.sessionId).toBe('sess-1')
    expect(result.modelNote).toContain('model unavailable')
  })
})

describe('launch options：effort 只在钉模型时透传；team_mode 失败 fail-closed', () => {
  const base = { title: 't', prompt: 'p', workspace: 'w' }
  const ws = { workspaces: { w: { id: 'w' } } }

  test('显式 effort 覆盖 dispatcher header，并作为 reasoningEffort 进 selectModel', async () => {
    const { ctx, calls } = fakeCtx(ws)
    await createSessionIn(ctx, { ...base, model: 'magpie-gateway/group/pool', effort: 'medium' })
    expect(calls.selectModel[0]).toMatchObject({ provider: 'magpie-gateway', model: 'group/pool', reasoningEffort: 'medium' })
  })

  test('没钉模型时即使给了 effort 也不调 selectModel（不会把模型钉到付费档）', async () => {
    const { ctx, calls } = fakeCtx(ws)
    await createSessionIn(ctx, { ...base, effort: 'high' })
    expect(calls.selectModel).toEqual([])
  })

  test('team_mode=true：建会话后、投提示词前调 agentTeams.setEnabled', async () => {
    const enabled: unknown[][] = []
    const { ctx, calls } = fakeCtx({
      ...ws,
      agentTeams: {
        async setEnabled(agent, on) {
          enabled.push([agent, on])
        },
      },
    })
    await createSessionIn(ctx, { ...base, team_mode: true })
    expect(enabled).toEqual([[expect.anything(), true]])
    expect(calls.order.indexOf('teamEnabled')).toBe(-1)
    expect(calls.order[calls.order.length - 1]).toBe('prompt')
  })

  test('team_mode=true 但宿主没有 agentTeams：归档、写失败台账、不投提示词', async () => {
    const dir = await tempFolder()
    const ledger = join(dir, 'team-fail.jsonl')
    const { ctx, calls } = fakeCtx(ws)
    const error = (await createSessionIn(ctx, { ...base, team_mode: true }, { ledger }).catch(e => e)) as SessionCreateError
    expect(error.code).toBe('host-missing')
    expect(error.message).toContain('agentTeams')
    expect(calls.archive).toHaveLength(1)
    expect(calls.prompt).toHaveLength(0)
    const lines = (await readFile(ledger, 'utf8')).trim().split('\n')
    expect(lines.length).toBe(1)
    expect(JSON.parse(lines[0])).toMatchObject({ sessionId: 'sess-1', failed: expect.stringContaining('agentTeams'), team_mode: true })
    await rm(dir, { recursive: true, force: true })
  })

  test('team_mode=true 且 setEnabled 抛错：同样归档、写失败台账、不投提示词', async () => {
    const dir = await tempFolder()
    const ledger = join(dir, 'team-throw.jsonl')
    const { ctx, calls } = fakeCtx({
      ...ws,
      agentTeams: {
        async setEnabled() {
          throw new Error('teams down')
        },
      },
    })
    const error = (await createSessionIn(ctx, { ...base, team_mode: true }, { ledger }).catch(e => e)) as SessionCreateError
    expect(error.code).toBe('options-failed')
    expect(error.message).toContain('teams down')
    expect(calls.archive).toHaveLength(1)
    expect(calls.prompt).toHaveLength(0)
    await rm(dir, { recursive: true, force: true })
  })

  test('team_mode=true：setEnabled 必须带接收者调用（宿主实现读 this.ctx，摘下来裸调即 TypeError），连发两单都成立', async () => {
    const seen: unknown[][] = []
    const selfRef: unknown[] = []
    const teams = {
      ctx: { subagents: { rootOf: (agent: unknown) => agent } },
      async setEnabled(agent: unknown, on: boolean) {
        selfRef.push(this === teams)
        const root = this.ctx.subagents.rootOf(agent)
        seen.push([root, on])
      },
    }
    const { ctx, calls } = fakeCtx({ ...ws, agentTeams: teams })
    await createSessionIn(ctx, { ...base, team_mode: true })
    await createSessionIn(ctx, { ...base, team_mode: true })
    expect(selfRef).toEqual([true, true])
    expect(seen).toEqual([[expect.anything(), true], [expect.anything(), true]])
    expect(calls.order[calls.order.length - 1]).toBe('prompt')
  })
})

// 配置里的 permission 原样生效：配置档位与工具参数走同一条下发路径，都不改写。
// read-only / workspace-write 来自配置时同样建会话后把审批策略压成 never。
describe('launch options：配置里的 permission 原样生效', () => {
  const base = { title: 't', prompt: 'p', workspace: 'w' }
  const ws = { workspaces: { w: { id: 'w' } } }

  async function configWith(permission: string): Promise<{ dir: string; path: string }> {
    const dir = await tempFolder()
    const path = join(dir, 'launch-options.json')
    await writeFile(path, JSON.stringify({
      model: '',
      effort: '',
      permission,
      preset: 'standard',
      team_mode: false,
      allowVariableWorkspace: true,
    }), 'utf8')
    return { dir, path }
  }

  test('配置写 read-only：原样下发，建会话后审批策略压 never', async () => {
    const { dir, path } = await configWith('read-only')
    try {
      const { ctx, calls } = fakeCtx(ws)
      const result = await createSessionIn(ctx, base, {
        env: { [LAUNCH_OPTIONS_ENV]: path, DSH_SESSION_CREATE_OUTBOX_DISABLE: '1' },
      })
      expect(calls.command.map(c => c[1])).toEqual(['/permission read-only'])
      expect(result.permission).toBe('read-only')
      expect(result.approvalPolicy).toBe('never')
      expect(calls.approval).toEqual([['approval/policy', { policy: 'never' }]])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('配置写 workspace-write：同样原样下发并压 never', async () => {
    const { dir, path } = await configWith('workspace-write')
    try {
      const { ctx, calls } = fakeCtx(ws)
      const result = await createSessionIn(ctx, base, {
        env: { [LAUNCH_OPTIONS_ENV]: path, DSH_SESSION_CREATE_OUTBOX_DISABLE: '1' },
      })
      expect(calls.command.map(c => c[1])).toEqual(['/permission workspace-write'])
      expect(result.permission).toBe('workspace-write')
      expect(result.approvalPolicy).toBe('never')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('工具参数压过配置：显式给 danger-full-access 时配置里的 read-only 不生效', async () => {
    const { dir, path } = await configWith('read-only')
    try {
      const { ctx, calls } = fakeCtx(ws)
      const result = await createSessionIn(ctx, { ...base, permission: 'danger-full-access' }, {
        env: { [LAUNCH_OPTIONS_ENV]: path, DSH_SESSION_CREATE_OUTBOX_DISABLE: '1' },
      })
      expect(calls.command.map(c => c[1])).toEqual(['/permission danger-full-access'])
      expect(result.permission).toBe('danger-full-access')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

// 补话通道的分流口径：running 是「这一轮在跑」，用 steer 插进当前回合；
// idle 是这一轮停下了，不管末条有没有终态标记、台账里在不在途，
// 一律用 mode 'queue' 把原话排回本会话接续（不另开会话，重开会重放整段历史）。
// 终态标记只决定要不要向派活方发回执，不决定会话能不能继续。
// 不认识的会话拒投、不冒充「它在跑」这两项口径不变。
describe('补话分流：running 走 steer；idle 一律 queue 续投同一会话（终态标记与台账不拦）', () => {
  const opts = { ledger: TEST_LEDGER }
  let caseNo = 0
  // 台账 append-only、跨用例累积（本文件的 afterAll 只删临时根，用例之间仍累积）：每条用唯一 sessionId，
  // readLedger 按 sessionId 去重只认最后一条，避免历史行互相干扰。
  const uniq = (tag: string) => `idle-resume-${tag}-${Date.now()}-${caseNo++}`
  const seed = (sessionId: string, extra: Partial<DispatchRecord> = {}) =>
    appendDispatch(TEST_LEDGER, {
      sessionId, title: 'idle resume', placement: 'work', dispatchedAt: Date.now(), promptHead: 'test', ...extra,
    })
  // 末条 assistant/message 的 text 块；blockText 只认 content 数组里的 type:'text' + text:string。
  const pageOf = (text: string): SessionPage => ({
    records: [{ event: { type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } } }],
  })
  const idleAgent = (sessionId: string) => ({ agent: { session: { id: sessionId }, status: 'idle' } })
  const expectIdleRejected = async (ctx: HostCtx, calls: Calls, sessionId: string, ledger = TEST_LEDGER) => {
    const error = await messageSessionIn(ctx, { sessionId, message: '继续' }, { ledger }).catch(e => e)
    expect(error).toBeInstanceOf(SessionCreateError)
    expect(error.code).toBe('session-idle')
    expect(error.message).toContain('create_session')
    expect(calls.prompt).toEqual([])
  }

  test('A1 idle + 台账在途 + 末条无终态标记 → queue 续投原话，targetState 如实标 unreported', async () => {
    const sessionId = uniq('a1')
    await seed(sessionId)
    const message = '继续把上一轮没做完的做完'
    const { ctx, calls } = fakeCtx({
      resolveAgent: () => idleAgent(sessionId),
      sessionSeq: 10,
      page: () => pageOf('还在查，未收口'),
    })
    const result = await messageSessionIn(ctx, { sessionId, message }, opts)
    expect(result.targetState).toBe('unreported')
    expect(calls.prompt).toHaveLength(1)
    expect(calls.prompt[0]).toMatchObject({ sessionId, mode: 'queue' })
    expect(calls.prompt[0].content).toEqual([{ type: 'text', text: message }])
  })

  test('A2 末条以 [DISPATCH DONE] 收口 → 仍支持 queue 追加后续调研与追问', async () => {
    const sessionId = uniq('a2')
    await seed(sessionId)
    const { ctx, calls } = fakeCtx({
      resolveAgent: () => idleAgent(sessionId),
      sessionSeq: 10,
      page: () => pageOf('[DISPATCH DONE]。'),
    })
    const result = await messageSessionIn(ctx, { sessionId, message: '继续调研第二阶段' }, opts)
    expect(result.targetState).toBe('unreported')
    expect(calls.prompt).toHaveLength(1)
    expect(calls.prompt[0]).toMatchObject({ sessionId, mode: 'queue' })
  })

  test('A3 已完成且有 notifiedAt 记录 → 仍可直接 queue 续投同一会话', async () => {
    const sessionId = uniq('a3')
    await seed(sessionId, { notifiedAt: Date.now() })
    const { ctx, calls } = fakeCtx({
      resolveAgent: () => idleAgent(sessionId),
      sessionSeq: 10,
      page: () => pageOf('已完成上一轮'),
    })
    const result = await messageSessionIn(ctx, { sessionId, message: '追问一个技术细节' }, opts)
    expect(calls.prompt).toHaveLength(1)
    expect(calls.prompt[0]).toMatchObject({ sessionId, mode: 'queue' })
  })

  test('A4 未知 session id 仍然拒投 (session-unknown)', async () => {
    const { ctx, calls } = fakeCtx({
      resolveAgent: () => ({ error: { message: 'no such session' } }),
    })
    const error = await messageSessionIn(ctx, { sessionId: 'unknown-sess', message: 'test' }, opts).catch(e => e)
    expect(error).toBeInstanceOf(SessionCreateError)
    expect(error.code).toBe('session-unknown')
  })

  test('宿主报 running → 照投，回执写清是投给在飞那一轮', async () => {
    const { ctx, calls } = fakeCtx({
      resolveAgent: () => ({ agent: { session: { id: 'session-live' }, status: 'running' } }),
    })
    const result = await messageSessionIn(ctx, { sessionId: 'session-live', message: '别动 E:/sample-repo 那个分支' }, opts)
    expect(result.targetState).toBe('running')
    expect(calls.prompt).toHaveLength(1)
    expect(calls.prompt[0]).toMatchObject({ sessionId: 'session-live', mode: 'steer' })
  })

  test('宿主没报状态 → 照投，但如实标 unreported（不冒充「它在跑」）', async () => {
    const { ctx } = fakeCtx({ resolveAgent: () => ({ agent: { session: { id: 'session-x' } } }) })
    const result = await messageSessionIn(ctx, { sessionId: 'session-x', message: 'm' }, opts)
    expect(result.targetState).toBe('unreported')
  })

  test('宿主不认识的会话 → 拒投', async () => {
    const { ctx, calls } = fakeCtx({ resolveAgent: () => ({ error: { message: 'not found' } }) })
    await expect(messageSessionIn(ctx, { sessionId: 'nope', message: 'm' }, opts)).rejects.toMatchObject({ code: 'session-unknown' })
    expect(calls.prompt).toEqual([])
  })
})


describe('return_to 跨 Bot 直投回执', () => {
  const fakeState = {
    bots: {
      'bot-router': { id: 'bot-router', name: '路由', role: '路由', aliases: ['router', 'Chief'], sessionId: 'sess-router-act' },
      'bot-design': { id: 'bot-design', name: '设计', role: '设计', aliases: ['design', 'Pixel'], sessionId: 'sess-design-act' },
      'bot-repo': { id: 'bot-repo', name: '仓库', role: '仓库', aliases: ['repo', '程序'], sessionId: 'sess-repo-act' },
    },
  }

  test('resolveReturnTo: 按中文名、英文标识、别名及直接 session id 解析', async () => {
    const tmpDir = await mkdtemp(join(TMP_ROOT, 'ret-state-'))
    const stateFile = join(tmpDir, 'state.json')
    await writeFile(stateFile, JSON.stringify(fakeState), 'utf8')

    // 中文名
    const r1 = await resolveReturnTo('设计', { botStatePath: stateFile })
    expect(r1.sessionId).toBe('sess-design-act')
    expect(r1.botName).toBe('设计')

    // 英文标准名
    const r2 = await resolveReturnTo('design', { botStatePath: stateFile })
    expect(r2.sessionId).toBe('sess-design-act')

    // 历史代称
    const r3 = await resolveReturnTo('Pixel', { botStatePath: stateFile })
    expect(r3.sessionId).toBe('sess-design-act')

    // 直接 session id
    const r4 = await resolveReturnTo('session-custom-direct', { botStatePath: stateFile })
    expect(r4.sessionId).toBe('session-custom-direct')

    // 未知且不是 session- 开头 -> 报错
    await expect(resolveReturnTo('nonexistent', { botStatePath: stateFile })).rejects.toThrow('unknown return_to Bot')
  })

  test('createSessionIn 指定 return_to 时台账记录目标 Bot 的 sessionId 并记下 returnTo 标记', async () => {
    const tmpDir = await mkdtemp(join(TMP_ROOT, 'ret-ledger-'))
    const stateFile = join(tmpDir, 'state.json')
    const ledgerFile = join(tmpDir, 'dispatched.jsonl')
    await writeFile(stateFile, JSON.stringify(fakeState), 'utf8')

    const { ctx } = fakeCtx({ workspaces: { 'ws-ret': { id: 'ws-ret', title: '回执工作区', path: tmpDir } } })
    const result = await createSessionIn(
      ctx,
      { title: '测试直投设计', prompt: '抓取产物', folder: tmpDir, return_to: '设计' },
      { ledger: ledgerFile, botStatePath: stateFile, dispatcherSessionId: 'sess-router-act' },
    )

    expect(result.returnTo).toBe('设计')
    expect(result.returnToSessionId).toBe('sess-design-act')

    const records = await readLedger(ledgerFile)
    expect(records).toHaveLength(1)
    expect(records[0].dispatcherSessionId).toBe('sess-design-act')
    expect(records[0].returnTo).toBe('设计')
  })
})

describe('deadline watch：已移除', () => {
  test('台账够 5 条样本时派单也不再写 deadline 条目、不再返回 deadlineNote', async () => {
    const previousOutbox = process.env.DSH_SESSION_CREATE_OUTBOX
    const watchOutbox = join(TMP_ROOT, 'core-watch.outbox.json')
    process.env.DSH_SESSION_CREATE_OUTBOX = watchOutbox
    try {
      await rm(watchOutbox, { force: true })
      for (const [index, value] of [10, 20, 30, 40, 100].entries()) {
        const at = 1_000_000 + index * 1_000
        await appendDispatch(TEST_LEDGER, {
          sessionId: `sess-old-${index}`,
          title: `t${index}`,
          placement: { folder: `/f/w${index}` },
          dispatchedAt: at,
          promptHead: 'p',
          preset: undefined,
          permission: 'danger-full-access',
          dispatcherSessionId: DISPATCHER_ID,
          notifiedAt: at + value * 60_000,
        } as DispatchRecord)
      }

      const result = await createSessionIn(resolveServices(fakeCtx({ workspaces: { 'ws-1': { id: 'ws-1' } } }).ctx), { title: '单', prompt: '跑', workspace: 'ws-1' })
      expect((result as { deadlineNote?: string }).deadlineNote).toBeUndefined()
      expect(await readOutbox(watchOutbox)).toHaveLength(0)
    } finally {
      if (previousOutbox === undefined) delete process.env.DSH_SESSION_CREATE_OUTBOX
      else process.env.DSH_SESSION_CREATE_OUTBOX = previousOutbox
    }
  })
})

describe('修剪记废：台账修剪丢掉的欠回执行补写 abandoned/record-gone 终态账', () => {
  const base = 1_700_000_000_000

  /** 用例自建台账与 outbox 路径（不复用 TEST_LEDGER，不触碰 :202-217 的兄弟卡写域）。 */
  async function ledgerIn(dir: string, records: DispatchRecord[]): Promise<string> {
    const ledger = join(dir, 'dispatched-sessions.jsonl')
    await writeFile(ledger, records.map(record => JSON.stringify(record)).join('\n') + '\n', 'utf8')
    return ledger
  }

  function rec(sessionId: string, dispatchedAt: number, extra: Partial<DispatchRecord> = {}): DispatchRecord {
    return { sessionId, title: '活-' + sessionId, placement: 'folder F:/x', dispatchedAt, promptHead: '把这件事做完', ...extra } as DispatchRecord
  }

  test('修剪记废：超限丢弃的欠回执行在 outbox 恰补一条 abandoned/record-gone，receiptId=sessionId@dispatchedAt', async () => {
    const dir = await tempFolder()
    try {
      delete process.env[RECEIPT_OUTBOX_ENV]
      const ledger = await ledgerIn(dir, [
        rec('s-old', base, { dispatcherSessionId: DISPATCHER_ID }),
        rec('s-mid', base + 60_000),
        rec('s-new', base + 120_000),
      ])
      const outcome = await trimLedger(ledger, { maxSessions: 2, minDeadlineSamples: 0 })
      expect(outcome.outcome).toBe('trimmed')
      const entries = await readOutbox(join(dir, RECEIPT_OUTBOX_FILE))
      expect(entries).toHaveLength(1)
      expect(entries[0].receiptId).toBe(`s-old@${base}`)
      expect(entries[0].sessionId).toBe('s-old')
      expect(entries[0].status).toBe('abandoned')
      expect(entries[0].abandonedReason).toBe('record-gone')
      expect(entries[0].headSeq).toBe(base)
      expect(entries[0].endTime).toBe(base)
      expect(entries[0].dispatcherSessionId).toBe(DISPATCHER_ID)
      expect(entries[0].mark).toBe('')
      expect(entries[0].attempts).toBe(0)
      expect(typeof entries[0].createdAt).toBe('number')
      expect(entries[0].createdAt).toBe(entries[0].closedAt)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('修剪记废：已回执 / 无派活方 / 自派自的被丢行不补账', async () => {
    const dir = await tempFolder()
    try {
      delete process.env[RECEIPT_OUTBOX_ENV]
      const ledger = await ledgerIn(dir, [
        rec('s-notified', base, { dispatcherSessionId: DISPATCHER_ID, notifiedAt: base + 30_000 }),
        rec('s-nodispatcher', base + 60_000),
        rec('s-self', base + 120_000, { dispatcherSessionId: 's-self' }),
        rec('s-new', base + 180_000),
      ])
      const outcome = await trimLedger(ledger, { maxSessions: 1, minDeadlineSamples: 0 })
      expect(outcome.outcome).toBe('trimmed')
      expect((await readLedger(ledger)).map(record => record.sessionId)).toEqual(['s-new'])
      expect(await readOutbox(join(dir, RECEIPT_OUTBOX_FILE))).toEqual([])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('修剪记废：同台账仍被保留且无 notifiedAt 的行不补账（补账只给被丢行）', async () => {
    const dir = await tempFolder()
    try {
      delete process.env[RECEIPT_OUTBOX_ENV]
      const ledger = await ledgerIn(dir, [
        rec('s-dropped', base, { dispatcherSessionId: DISPATCHER_ID }),
        rec('s-kept', base + 60_000, { dispatcherSessionId: DISPATCHER_ID }),
      ])
      const outcome = await trimLedger(ledger, { maxSessions: 1, minDeadlineSamples: 0 })
      expect(outcome.outcome).toBe('trimmed')
      expect((await readLedger(ledger)).map(record => record.sessionId)).toEqual(['s-kept'])
      const entries = await readOutbox(join(dir, RECEIPT_OUTBOX_FILE))
      expect(entries.map(entry => entry.sessionId)).toEqual(['s-dropped'])
      expect(entries.some(entry => entry.sessionId === 's-kept')).toBe(false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('修剪记废：DSH_SESSION_CREATE_OUTBOX_DISABLE=1 时修剪照常但不写账', async () => {
    const dir = await tempFolder()
    const previous = process.env[RECEIPT_OUTBOX_DISABLE_ENV]
    try {
      const ledger = await ledgerIn(dir, [rec('s-old', base, { dispatcherSessionId: DISPATCHER_ID }), rec('s-new', base + 60_000)])
      process.env[RECEIPT_OUTBOX_DISABLE_ENV] = '1'
      const outcome = await trimLedger(ledger, { maxSessions: 1, minDeadlineSamples: 0 })
      expect(outcome.outcome).toBe('trimmed')
      expect((await readLedger(ledger)).map(record => record.sessionId)).toEqual(['s-new'])
      expect(await readOutbox(join(dir, RECEIPT_OUTBOX_FILE))).toEqual([])
    } finally {
      if (previous === undefined) delete process.env[RECEIPT_OUTBOX_DISABLE_ENV]
      else process.env[RECEIPT_OUTBOX_DISABLE_ENV] = previous
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('修剪记废：DSH_SESSION_CREATE_OUTBOX 覆盖路径时条目落覆盖路径', async () => {
    const dir = await tempFolder()
    const previous = process.env[RECEIPT_OUTBOX_ENV]
    try {
      const ledger = await ledgerIn(dir, [rec('s-old', base, { dispatcherSessionId: DISPATCHER_ID }), rec('s-new', base + 60_000)])
      const elsewhere = join(dir, 'elsewhere-outbox.json')
      process.env[RECEIPT_OUTBOX_ENV] = elsewhere
      const outcome = await trimLedger(ledger, { maxSessions: 1, minDeadlineSamples: 0 })
      expect(outcome.outcome).toBe('trimmed')
      const entries = await readOutbox(elsewhere)
      expect(entries).toHaveLength(1)
      expect(entries[0].sessionId).toBe('s-old')
      expect(await readOutbox(join(dir, RECEIPT_OUTBOX_FILE))).toEqual([])
    } finally {
      if (previous === undefined) delete process.env[RECEIPT_OUTBOX_ENV]
      else process.env[RECEIPT_OUTBOX_ENV] = previous
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('修剪记废：同一台账第二次 trim 回 skipped 且条目数不变（幂等）', async () => {
    const dir = await tempFolder()
    try {
      delete process.env[RECEIPT_OUTBOX_ENV]
      const ledger = await ledgerIn(dir, [rec('s-old', base, { dispatcherSessionId: DISPATCHER_ID }), rec('s-new', base + 60_000)])
      const options = { maxSessions: 1, minDeadlineSamples: 0 }
      expect((await trimLedger(ledger, options)).outcome).toBe('trimmed')
      const outbox = join(dir, RECEIPT_OUTBOX_FILE)
      expect(await readOutbox(outbox)).toHaveLength(1)
      expect((await trimLedger(ledger, options)).outcome).toBe('skipped')
      expect(await readOutbox(outbox)).toHaveLength(1)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

// 2026-12-16 加：preset 三种写法（auto / default / 档名）与 requires 的能力核对。
// 判据：auto 取宿主当前默认档、读不到兜底 standard；default 不替你选、落座 standard；
// requires 在建会话之前核对档位声明面，缺一项整单失败，不留空会话。
describe('选档：auto / default / 档名，以及依据回传', () => {
  const base = { title: 't', prompt: 'p', workspace: 'w' }
  const ws = { workspaces: { w: { id: 'w' } } }

  test('auto（不写 preset）+ 宿主有默认档 → 用宿主默认档，依据写 auto', async () => {
    const { ctx, calls } = fakeCtx({ ...ws, hostDefaultPreset: 'ptc' })
    const result = await createSessionIn(ctx, base)
    expect(calls.create[0].agentPreset).toBe('ptc')
    expect(result.preset).toBe('ptc')
    expect(result.presetNote).toContain('auto，取宿主当前默认档')
  })

  test('auto + 宿主没有默认档 → 落座 standard，依据写兜底', async () => {
    const { ctx, calls } = fakeCtx(ws)
    const result = await createSessionIn(ctx, base)
    expect(calls.create[0].agentPreset).toBe('standard')
    expect(result.preset).toBeUndefined()
    expect(result.presetNote).toContain('宿主默认档未设置，兜底 standard')
  })

  test("'default' → 不读宿主默认档、落座 standard，依据写「宿主自决」", async () => {
    const { ctx, calls } = fakeCtx({ ...ws, hostDefaultPreset: 'ptc' })
    const result = await createSessionIn(ctx, { ...base, preset: 'default' })
    expect(calls.create[0].agentPreset).toBe('standard')
    expect(result.preset).toBe('standard')
    expect(result.presetNote).toContain('未传 preset，宿主自决，落座 standard')
    // default 不是宿主里真有的档名，不该被送去查名单（查了就会 preset-unknown）。
    expect(calls.list).toHaveLength(0)
  })

  test('显式档名 → 依据写「本次调用显式传入」', async () => {
    const { ctx } = fakeCtx(ws)
    const result = await createSessionIn(ctx, { ...base, preset: 'ptc' })
    expect(result.presetNote).toContain('本次调用显式传入')
  })

  test('配置里的档名 → 依据写 launch-options.json，且台账记该档', async () => {
    const dir = await tempFolder()
    const path = join(dir, 'launch-options.json')
    await writeFile(path, JSON.stringify({
      model: '',
      effort: '',
      permission: 'danger-full-access',
      preset: 'cordis',
      team_mode: false,
      allowVariableWorkspace: true,
    }), 'utf8')
    try {
      const { ctx, calls } = fakeCtx({ ...ws, presets: [{ id: 'standard' }, { id: 'cordis' }] })
      const result = await createSessionIn(ctx, base, { env: { [LAUNCH_OPTIONS_ENV]: path, DSH_SESSION_CREATE_OUTBOX_DISABLE: '1' } })
      expect(calls.create[0].agentPreset).toBe('cordis')
      expect(result.presetNote).toContain('launch-options.json 的 preset')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('requires：建会话之前核对档位声明面', () => {
  const base = { title: 't', prompt: 'p', workspace: 'w' }
  const ws = { workspaces: { w: { id: 'w' } } }
  // 宿主 readDocument 的真实形状是 `{ content: <plugins YAML 文本> }`；这里给最小两档。
  const standardDoc = { content: "- id: fs\n  name: '@deepseek-ai/dsh-tool-fs'\n- id: bash\n  name: '@deepseek-ai/dsh-tool-bash'\n" }
  const cordisDoc = { content: "- id: fs\n  name: '@deepseek-ai/dsh-tool-fs'\n- id: cordis\n  name: '@deepseek-ai/dsh-tool-cordis'\n" }
  const docs = (id: string) => (id === 'cordis' ? cordisDoc : standardDoc)

  test('要求的能力都在声明面里 → 照常建会话', async () => {
    const { ctx, calls } = fakeCtx({ ...ws, presets: [{ id: 'standard' }, { id: 'cordis' }], readDocument: docs })
    await createSessionIn(ctx, { ...base, preset: 'standard', requires: ['files', 'read', 'bash'] })
    expect(calls.create).toHaveLength(1)
  })

  test('缺一项 → preset-surface-missing，报错列出缺什么、该档声明了哪些、可用能力标签，且不建会话', async () => {
    const { ctx, calls } = fakeCtx({ ...ws, presets: [{ id: 'standard' }, { id: 'cordis' }], readDocument: docs })
    const error = (await createSessionIn(ctx, { ...base, preset: 'standard', requires: ['files', 'cordis'] }).catch(e => e)) as SessionCreateError
    expect(error.code).toBe('preset-surface-missing')
    expect(error.message).toContain('"cordis"')
    expect(error.message).toContain('@deepseek-ai/dsh-tool-fs')
    expect(error.message).toContain('Capability labels')
    expect(error.message).toContain('No Session was made')
    expect(calls.create).toHaveLength(0)
  })

  test('MCP 工具名任何档都判缺失，文案说明它不属声明面', async () => {
    const { ctx, calls } = fakeCtx({ ...ws, presets: [{ id: 'cordis' }], readDocument: docs })
    const error = (await createSessionIn(ctx, { ...base, preset: 'cordis', requires: ['mcp__context7__query-docs'] }).catch(e => e)) as SessionCreateError
    expect(error.code).toBe('preset-surface-missing')
    expect(error.message).toContain('mcp__context7__query-docs')
    expect(error.message).toContain('profile level')
    expect(calls.create).toHaveLength(0)
  })

  test('宿主没有 readDocument → preset-surface-unreadable，不拿 id 冒充检查过', async () => {
    const { ctx, calls } = fakeCtx({ ...ws, presets: [{ id: 'standard' }] })
    const error = (await createSessionIn(ctx, { ...base, preset: 'standard', requires: ['files'] }).catch(e => e)) as SessionCreateError
    expect(error.code).toBe('preset-surface-unreadable')
    expect(calls.create).toHaveLength(0)
  })

  test('未知条目 → requires-unknown，且不建会话', async () => {
    const { ctx, calls } = fakeCtx({ ...ws, presets: [{ id: 'standard' }], readDocument: docs })
    const error = (await createSessionIn(ctx, { ...base, preset: 'standard', requires: ['filez'] }).catch(e => e)) as SessionCreateError
    expect(error.code).toBe('requires-unknown')
    expect(error.message).toContain('"filez"')
    expect(calls.create).toHaveLength(0)
  })

  test('requires 不是字符串数组 → requires-invalid，不建会话', async () => {
    const { ctx, calls } = fakeCtx(ws)
    const error = (await createSessionIn(ctx, { ...base, requires: 'files' as unknown as string[] }).catch(e => e)) as SessionCreateError
    expect(error.code).toBe('requires-invalid')
    expect(calls.create).toHaveLength(0)
  })
})
