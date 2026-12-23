// 设置面板（宿主半边）：把「新会话的默认启动参数」做成一张能整份改的表单。
//
// 表单本体在客户端半边（client/，挂在插件详情页的两个 slots 上），本文件只提供两条端点：
//   GET  /session-create/launch-options  → PanelSnapshot（当前值 + 模板初值 + 9 行字段视图 + 候选 + sources）
//   POST /session-create/launch-options  → 收 8 个可改字段的可选子集，写盘后回读校验，回同一份快照
// 同级路径上的旧 HTML 页面已移除（design D-5）：配置入口只有插件详情页一处。
//
// 为什么 GET 与 POST 是**一条** register 而不是两条：宿主 WebServer 的「重复 (kind, path)
// 直接抛异常」是路由契约（asar:dsh/node_modules/@deepseek-ai/dsh/docs/subsystems/web-server.zh.md
// cordis-catalog `register(route)` 注释与正文「重复的 (kind, path) 抛出异常」），
// 同一路径的 GET/POST 只能在 handler 里按 req.method 分派。
//
// 宿主没装 webServer（athlete 版宿主／精简 profile）时整块静默跳过：不注册、不抛、不影响
// 插件其余部分——派单工具本身照常工作。
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  LAUNCH_OPTIONS_ENV,
  LAUNCH_OPTIONS_FILE,
  PRESET_DEFAULT_MARK,
  PRESET_HOST_MARK,
  hostInitialConfig,
  loadLaunchConfig,
  validateLaunchConfig,
  type HostDefaultsSource,
  type LaunchConfig,
} from './config'
import { SessionCreateError, isFolder, sessionCreateDir } from './core'

export const PANEL_ROUTE = '/session-create/launch-options'

// 宿主 `agentPresets.list()` 拿不到时的已知档 id：随包五档
// （planning-context.md:19，出处 presets/ 目录与 compositions.md:7）。
export const FALLBACK_PRESET_IDS = ['standard', 'cordis', 'chat', 'ptc', 'minimal']

// 宿主没给权限档名单时的兜底：与 DEFAULT_LAUNCH_CONFIG.permission 同一档。
export const FALLBACK_PERMISSION = 'danger-full-access'

// 「未分组」不是魔法值：workspace 写空串，位置取 folder 那一列（design C-2）。
export const UNGROUPED_LABEL = '未分组'

// 表单能改的 9 个字段，顺序即快照里 fields 的顺序（第 10 行 title 只读，由 buildFields 追加）。
export const EDITABLE_FIELDS = [
  'model',
  'effort',
  'permission',
  'preset',
  'team_mode',
  'allowVariableWorkspace',
  'workspace',
  'folder',
  'workDir',
] as const

export type EditableField = (typeof EDITABLE_FIELDS)[number]
export type FieldName = EditableField | 'title'
export type FieldKind = 'text' | 'number' | 'boolean' | 'select'
export type SourceMark = 'host' | 'fallback'

export type FieldOption = { value: string; label: string; note?: string }

export type FieldView = {
  name: FieldName
  kind: FieldKind
  editable: boolean
  value: string | number | boolean | ''
  /** editable=false 时的原因，必填；editable=true 时缺省。 */
  reason?: string
  /** select 的候选，非空；text 的占位提示放 hint。 */
  options?: FieldOption[]
  hint?: string
}

export type CandidateSet = {
  presets: FieldOption[]
  permissions: FieldOption[]
  /** 第 0 项恒为「未分组」（value: ''）。 */
  workspaces: FieldOption[]
  /** value 形如 `provider/model`；目录拿不到时是空数组（客户端据此退化成文本输入）。 */
  models: FieldOption[]
  /** key = `provider/model`，值是那个模型的 reasoning efforts。 */
  efforts: Record<string, FieldOption[]>
}

/** 宿主 catalog() 的 failures[]：某个 provider 拉不到模型时逐条说明，不让整张下拉变空。 */
export type ModelFailure = { provider: string; message: string }

export type PanelSnapshot = {
  current: LaunchConfig
  /** 首次生成模板时各字段会写什么（宿主「新建会话」的当前默认；与实际落盘无关时也不写盘）。 */
  template: LaunchConfig
  /** 10 行：9 个可改字段 + 只读的 title。 */
  fields: FieldView[]
  candidates: CandidateSet
  /** 逐字段标注候选是宿主给的还是内置兜底。 */
  sources: Record<EditableField, SourceMark>
  failures: ModelFailure[]
  /** 写入后若因找不到唯一行而整份重排，置 true。 */
  reordered?: boolean
}

export type PresetOption = { id: string; name?: string; description?: string; broken?: boolean }

type HttpRequest = {
  method?: string
  on: (event: 'data' | 'end' | 'error', handler: (chunk?: unknown) => void) => void
}

type HttpResponse = {
  statusCode: number
  setHeader: (name: string, value: string) => void
  end: (body?: string) => void
}

type PanelHostCtx = {
  get?: (name: string) => unknown
  inject?: (deps: string[], callback: (inner: unknown) => void) => unknown
}

type WebServerLike = {
  register?: (route: {
    kind: 'exact'
    path: string
    handler: (req: HttpRequest, res: HttpResponse) => void | Promise<void>
    // 0.3.0 起 auth 必填（宿主鉴权门）；匿名路由仍受 Connection 的来源策略约束。
    auth: 'anonymous' | 'required' | 'deny'
  }) => unknown
}

type PresetRegistryLike = { list?: () => unknown }
type PermissionRegistryLike = { names?: unknown }
type WorkspaceRegistryLike = { list?: () => unknown }
type ModelControllerLike = { catalog?: () => unknown }

type ModelState = {
  models: FieldOption[]
  efforts: Record<string, FieldOption[]>
  failures: ModelFailure[]
  defaultModel: string
  defaultEffort: string
  source: SourceMark
}

// 标了「宿主当前默认」的字段，其值必须来自宿主此刻的服务：
// preset 的模板初值恒为 auto（是哨兵，不是宿主默认档）；permission/team_mode 读不到时模板会回落内置默认。
// 这里单独读宿主真实默认；读不到/类型不对/抛错记 undefined，hint 不拿回落值冒充。
type HostDefaultsState = {
  preset?: string
  permission?: string
  teamMode?: boolean
}

// 表单只有一个字段子集，给 64 KiB 余量；超过即 413，不把请求体读进内存。
const BODY_LIMIT_BYTES = 64 * 1024

function serviceOf(host: PanelHostCtx, name: string): unknown {
  try {
    const get = host.get
    return typeof get === 'function' ? get.call(host, name) : undefined
  } catch {
    return undefined
  }
}

// 模板初值要的那几个宿主默认来源（src/config.ts 的 HostDefaultsSource）。
function hostSourceOf(host: PanelHostCtx): HostDefaultsSource {
  return {
    agentDefaultModel: serviceOf(host, 'agentDefaultModel'),
    permissionPresets: serviceOf(host, 'permissionPresets'),
    agentTeams: serviceOf(host, 'agentTeams'),
  } as HostDefaultsSource
}

function hostDefaultsOf(host: PanelHostCtx): HostDefaultsState {
  const state: HostDefaultsState = {}
  try {
    const registry = serviceOf(host, 'agentPresets') as { defaultId?: unknown } | undefined
    const value = registry?.defaultId
    if (typeof value === 'string' && value.trim() !== '') state.preset = value.trim()
  } catch {
    // 宿主 getter 抛错：按「读不到」处理
  }
  try {
    const registry = serviceOf(host, 'permissionPresets') as { defaultPreset?: unknown; catalog?: () => unknown } | undefined
    const direct = registry?.defaultPreset
    let value: string | undefined = typeof direct === 'string' && direct.trim() !== '' ? direct.trim() : undefined
    if (value === undefined && typeof registry?.catalog === 'function') {
      const catalog = asPlainObject(registry.catalog())
      if (typeof catalog?.defaultPreset === 'string' && catalog.defaultPreset.trim() !== '') value = catalog.defaultPreset.trim()
    }
    if (value !== undefined) state.permission = value
  } catch {
    // 读不到宿主默认权限档：hint 不给具体值
  }
  try {
    const teams = serviceOf(host, 'agentTeams') as { defaultEnabled?: unknown } | undefined
    if (typeof teams?.defaultEnabled === 'boolean') state.teamMode = teams.defaultEnabled
  } catch {
    // 读不到宿主默认 team 开关：hint 不给具体值
  }
  return state
}

// 与 src/config.ts 的 configPath 同一套解析（那边是模块私有函数，本文件不改它）；
// env 覆盖优先，否则 <sessionCreateDir>/launch-options.json。改解析口径要两边同批改。
function launchOptionsPath(env: NodeJS.ProcessEnv, home: string): string {
  const override = env[LAUNCH_OPTIONS_ENV]?.trim()
  if (override) return override
  return join(sessionCreateDir(env, home), LAUNCH_OPTIONS_FILE)
}

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function toPresetOption(raw: unknown): PresetOption | undefined {
  const record = raw as { id?: unknown; name?: unknown; description?: unknown; broken?: unknown } | undefined
  if (typeof record?.id !== 'string' || record.id.trim() === '') return undefined
  const option: PresetOption = { id: record.id.trim() }
  if (typeof record.name === 'string' && record.name.trim() !== '') option.name = record.name
  if (typeof record.description === 'string' && record.description.trim() !== '') option.description = record.description
  if (typeof record.broken === 'boolean') option.broken = record.broken
  return option
}

// 档 id 只从宿主注册表取；拿不到/抛错/空表一律回落到随包五档，并如实标注 source。
async function listPresets(host: PanelHostCtx): Promise<{ presets: PresetOption[]; source: SourceMark }> {
  try {
    const registry = serviceOf(host, 'agentPresets') as PresetRegistryLike | undefined
    const listed = typeof registry?.list === 'function' ? await registry.list() : undefined
    if (Array.isArray(listed)) {
      const presets = listed
        .map(toPresetOption)
        .filter((option): option is PresetOption => option !== undefined)
      if (presets.length > 0) return { presets, source: 'host' }
    }
  } catch {
    // 落到已知五档
  }
  return { presets: FALLBACK_PRESET_IDS.map(id => ({ id })), source: 'fallback' }
}

function presetOptionsOf(presets: PresetOption[]): FieldOption[] {
  return presets.map((preset) => {
    const option: FieldOption = { value: preset.id, label: preset.name ?? preset.id }
    if (preset.description !== undefined) option.note = preset.description
    else if (preset.broken === true) option.note = '（宿主标记该档已损坏）'
    return option
  })
}

// 权限档名单（src/core.ts:366 同款 `Array.isArray` 三态守卫）；拿不到回落单档并标 fallback。
function permissionCandidates(host: PanelHostCtx): { options: FieldOption[]; source: SourceMark } {
  try {
    const registry = serviceOf(host, 'permissionPresets') as PermissionRegistryLike | undefined
    const names = registry?.names
    if (Array.isArray(names)) {
      const values = names
        .filter((name): name is string => typeof name === 'string' && name.trim() !== '')
        .map(name => name.trim())
      if (values.length > 0) {
        return { options: values.map(value => ({ value, label: value })), source: 'host' }
      }
    }
  } catch {
    // 落到单档兜底
  }
  return { options: [{ value: FALLBACK_PERMISSION, label: FALLBACK_PERMISSION }], source: 'fallback' }
}

function workspaceOptionOf(raw: unknown): FieldOption | undefined {
  const record = asPlainObject(raw)
  if (record === undefined) return undefined
  const id = typeof record.id === 'string' ? record.id.trim() : ''
  if (id === '') return undefined
  const title = typeof record.title === 'string' && record.title.trim() !== '' ? record.title.trim() : undefined
  const path = typeof record.path === 'string' && record.path.trim() !== '' ? record.path.trim() : undefined
  const option: FieldOption = { value: id, label: title ?? path ?? id }
  if (path !== undefined && path !== option.label) option.note = path
  return option
}

// 工作区候选恒含「未分组」在第 0 项：宿主没装 workspace 注册表时下拉只剩它，
// 绝不出现空下拉（design b23 豁免格）。
function workspaceCandidates(host: PanelHostCtx): { options: FieldOption[]; source: SourceMark } {
  const ungrouped: FieldOption = { value: '', label: UNGROUPED_LABEL, note: '会话不加入任何工作区，位置取文件夹那一列' }
  try {
    const registry = serviceOf(host, 'workspaceRegistry') as WorkspaceRegistryLike | undefined
    const listed = typeof registry?.list === 'function' ? registry.list() : undefined
    if (Array.isArray(listed)) {
      const options = listed
        .map(workspaceOptionOf)
        .filter((option): option is FieldOption => option !== undefined)
        .filter(option => option.value !== '')
      if (options.length > 0) return { options: [ungrouped, ...options], source: 'host' }
    }
  } catch {
    // 只留「未分组」
  }
  return { options: [ungrouped], source: 'fallback' }
}

function effortOptionsOf(model: Record<string, unknown>): FieldOption[] {
  const reasoning = asPlainObject(model.reasoning)
  if (reasoning === undefined || !Array.isArray(reasoning.efforts)) return []
  const options: FieldOption[] = []
  for (const raw of reasoning.efforts) {
    const effort = asPlainObject(raw)
    if (effort === undefined || typeof effort.id !== 'string' || effort.id.trim() === '') continue
    const id = effort.id.trim()
    const label = typeof effort.name === 'string' && effort.name.trim() !== '' ? effort.name.trim() : id
    const option: FieldOption = { value: id, label }
    if (typeof effort.description === 'string' && effort.description.trim() !== '') option.note = effort.description.trim()
    options.push(option)
  }
  return options
}

// 模型目录映射（design 问 2 的映射式，结构正本 dsh-api-settings-controller/src/models.ts:27-75）：
// 候选 model = groups[].id × models[].id；effort 取该 model 的 reasoning.efforts[]。
// 服务未装 / catalog 非函数 / 抛错 / groups 为空，一律回落空候选并标 fallback（客户端退化成文本输入）。
async function modelCandidates(host: PanelHostCtx): Promise<ModelState> {
  const empty: ModelState = { models: [], efforts: {}, failures: [], defaultModel: '', defaultEffort: '', source: 'fallback' }
  try {
    const controller = serviceOf(host, 'modelController') as ModelControllerLike | undefined
    if (typeof controller?.catalog !== 'function') return empty
    const catalog = await controller.catalog()
    const record = asPlainObject(catalog)
    if (record === undefined) return empty
    const models: FieldOption[] = []
    const efforts: Record<string, FieldOption[]> = {}
    if (Array.isArray(record.groups)) {
      for (const rawGroup of record.groups) {
        const group = asPlainObject(rawGroup)
        if (group === undefined || typeof group.id !== 'string' || group.id.trim() === '') continue
        if (!Array.isArray(group.models)) continue
        const groupName = typeof group.name === 'string' && group.name.trim() !== '' ? group.name.trim() : undefined
        for (const rawModel of group.models) {
          const model = asPlainObject(rawModel)
          if (model === undefined || typeof model.id !== 'string' || model.id.trim() === '') continue
          const value = `${group.id.trim()}/${model.id.trim()}`
          const label = typeof model.name === 'string' && model.name.trim() !== '' ? model.name.trim() : model.id.trim()
          const option: FieldOption = { value, label }
          if (groupName !== undefined) option.note = groupName
          models.push(option)
          efforts[value] = effortOptionsOf(model)
        }
      }
    }
    if (models.length === 0) return empty
    const failures: ModelFailure[] = []
    if (Array.isArray(record.failures)) {
      for (const rawFailure of record.failures) {
        const failure = asPlainObject(rawFailure)
        if (failure === undefined) continue
        failures.push({
          provider: typeof failure.provider === 'string' ? failure.provider : '',
          message: typeof failure.message === 'string' ? failure.message : String(failure.message ?? ''),
        })
      }
    }
    const selection = asPlainObject(record.default)
    const defaultModel = selection !== undefined
      && typeof selection.provider === 'string' && selection.provider.trim() !== ''
      && typeof selection.model === 'string' && selection.model.trim() !== ''
      ? `${selection.provider.trim()}/${selection.model.trim()}`
      : ''
    const defaultEffort = selection !== undefined && typeof selection.reasoningEffort === 'string'
      ? selection.reasoningEffort
      : ''
    return { models, efforts, failures, defaultModel, defaultEffort, source: 'host' }
  } catch {
    return empty
  }
}

function presetFieldOptions(presets: FieldOption[]): FieldOption[] {
  const specials: FieldOption[] = [
    {
      value: PRESET_DEFAULT_MARK,
      label: 'auto（缺省：不预设固定档）',
      note: '不预设固定档：由派单方读 create_session 工具描述里宿主提供的各档名称与说明，自行选择（插件不替你判定选哪档）；缺省或 auto＝取宿主当前默认档。',
    },
    {
      value: PRESET_HOST_MARK,
      label: '不跟随宿主默认（default）',
      note: '不读宿主默认档，直接按 standard 落座（与显式写 standard 等价，仅在回执里记成 default）。',
    },
  ]
  const taken = new Set(specials.map(option => option.value))
  return [...specials, ...presets.filter(option => !taken.has(option.value))]
}

function buildFields(
  current: LaunchConfig,
  template: LaunchConfig,
  candidates: CandidateSet,
  modelState: ModelState,
  hostDefaults: HostDefaultsState,
): FieldView[] {
  const effortOptions = candidates.efforts[current.model] ?? []
  // 模型/强度的「宿主当前默认」按 design 问 2 取 catalog().default；目录拿不到时才回落 template。
  const defaultModel = modelState.defaultModel !== '' ? modelState.defaultModel : template.model
  const defaultEffort = modelState.defaultEffort !== '' ? modelState.defaultEffort : template.effort
  return [
    {
      name: 'model',
      kind: candidates.models.length > 0 ? 'select' : 'text',
      editable: true,
      value: current.model,
      ...(candidates.models.length > 0 ? { options: candidates.models } : {}),
      hint: defaultModel === ''
        ? '空＝跟随宿主全局默认'
        : `宿主当前默认：${defaultModel}`,
    },
    {
      name: 'effort',
      kind: effortOptions.length > 0 ? 'select' : 'text',
      editable: true,
      value: current.effort,
      ...(effortOptions.length > 0 ? { options: effortOptions } : {}),
      hint: defaultEffort === ''
        ? '空＝跟随派活 Bot；模型未钉时不生效'
        : `宿主当前默认：${defaultEffort}`,
    },
    {
      name: 'permission',
      kind: 'select',
      editable: true,
      value: current.permission,
      options: candidates.permissions,
      hint: hostDefaults.permission === undefined
        ? '未读到宿主当前默认权限档'
        : `宿主当前默认：${hostDefaults.permission}`,
    },
    {
      name: 'preset',
      kind: 'select',
      editable: true,
      value: current.preset,
      options: presetFieldOptions(candidates.presets),
      hint: hostDefaults.preset === undefined
        ? '未读到宿主当前默认档（auto 时兜底 standard）'
        : `宿主当前默认：${hostDefaults.preset}`,
    },
    {
      name: 'team_mode',
      kind: 'boolean',
      editable: true,
      value: current.team_mode,
      hint: hostDefaults.teamMode === undefined
        ? '未读到宿主当前默认'
        : `宿主当前默认：${hostDefaults.teamMode ? '开' : '关'}`,
    },
    {
      name: 'allowVariableWorkspace',
      kind: 'boolean',
      editable: true,
      value: current.allowVariableWorkspace,
      hint: current.allowVariableWorkspace
        ? '开：允许显式传入 workspace/folder；folder/workDir 落位时必须映射到所属已注册工作区（不建未分组会话）'
        : '关（默认）：禁止显式传入 workspace/folder，只使用本页默认落点',
    },
    {
      name: 'workspace',
      kind: 'select',
      editable: true,
      value: current.workspace,
      options: candidates.workspaces,
      hint: current.workspace === ''
        ? '未指定工作区：位置取下面的 folder/workDir（落位时仍须映射到所属已注册工作区）'
        : `工作区 id：${current.workspace}（会话真正挂入该工作区，出现在项目列表里）`,
    },
    {
      name: 'folder',
      kind: 'text',
      editable: true,
      value: current.folder,
      hint: current.workspace === ''
        ? 'workspace/workDir 为空时用这个目录；落位时映射到包含它的已注册工作区（须是已存在目录）'
        : 'workspace 非空时本字段不生效',
    },
    {
      name: 'workDir',
      kind: 'text',
      editable: true,
      value: current.workDir,
      hint: current.workDir === ''
        ? '工作会话落点目录：填一个已存在的目录，没显式给位置的工作会话优先落到这里（落位时映射到所属已注册工作区）'
        : `工作会话落点目录：${current.workDir}（落位时映射到所属已注册工作区）`,
    },
    {
      name: 'title',
      kind: 'text',
      editable: false,
      value: '',
      reason: '由每单显式给定（工具 schema 里 title 是 required），不写进 launch-options.json',
    },
  ]
}

async function readSnapshot(host: PanelHostCtx, extra: { reordered?: boolean } = {}): Promise<PanelSnapshot> {
  const env = process.env
  const home = homedir()
  const defaults = hostSourceOf(host)
  const current = loadLaunchConfig({ env, home, host: defaults })
  const template = hostInitialConfig(defaults)
  const presetState = await listPresets(host)
  const permissionState = permissionCandidates(host)
  const workspaceState = workspaceCandidates(host)
  const modelState = await modelCandidates(host)
  const hostDefaults = hostDefaultsOf(host)
  const candidates: CandidateSet = {
    presets: presetOptionsOf(presetState.presets),
    permissions: permissionState.options,
    workspaces: workspaceState.options,
    models: modelState.models,
    efforts: modelState.efforts,
  }
  const sources: Record<EditableField, SourceMark> = {
    model: modelState.source,
    effort: modelState.source,
    permission: permissionState.source,
    preset: presetState.source,
    team_mode: 'host',
    allowVariableWorkspace: 'host',
    workspace: workspaceState.source,
    // folder 是纯文本框：它不查任何宿主注册表，所以永远是 host（工作区注册表缺失只影响 workspace 那一列）。
    folder: 'host',
    // workDir 同 folder：纯文本框，不查宿主注册表。
    workDir: 'host',
  }
  const snapshot: PanelSnapshot = {
    current,
    template,
    fields: buildFields(current, template, candidates, modelState, hostDefaults),
    candidates,
    sources,
    failures: modelState.failures,
  }
  if (extra.reordered === true) snapshot.reordered = true
  return snapshot
}

function sendJson(res: HttpResponse, status: number, body: unknown): void {
  const text = `${JSON.stringify(body, null, 2)}\n`
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(text)
}

function statusOf(error: unknown): number {
  if (error instanceof SessionCreateError) {
    if (error.code === 'config-invalid' || error.code === 'preset-invalid') return 400
    return 500
  }
  return 500
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function readBody(req: HttpRequest): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: string[] = []
    let size = 0
    let settled = false
    const fail = (error: Error) => {
      if (settled) return
      settled = true
      reject(error)
    }
    req.on('data', (chunk) => {
      if (settled) return
      const text = typeof chunk === 'string' ? chunk : String(chunk ?? '')
      size += Buffer.byteLength(text, 'utf8')
      if (size > BODY_LIMIT_BYTES) {
        fail(new SessionCreateError('body-too-large', `请求体超过 ${BODY_LIMIT_BYTES} 字节上限`))
        return
      }
      chunks.push(text)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      resolve(chunks.join(''))
    })
    req.on('error', (error) => fail(error instanceof Error ? error : new Error(String(error))))
  })
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// 逐字段按行找**唯一**命中行、只换值：保留整行注释与字段顺序，不做重排——
// 用户在文件里写下的注释与排布是他们的东西，表单没有理由抹掉。
// 任一字段找不到唯一命中行时（手写文件压成一行、键名带转义）退化成整体重排：
// 宁可丢注释也不留一份坏文件，并在响应里 reordered:true 明示。
function rewriteFields(text: string, patch: Record<string, unknown>): { text: string; reordered: boolean } {
  const lines = text.split(/\r?\n/)
  const next = [...lines]
  let rewroteAll = true
  for (const key of Object.keys(patch)) {
    const pattern = new RegExp(`^(\\s*"${escapeRegExp(key)}"\\s*:\\s*)(.*?)(,?)\\s*$`)
    const hits: number[] = []
    for (let index = 0; index < next.length; index += 1) {
      const line = next[index] as string
      if (line.trimStart().startsWith('//')) continue
      if (pattern.test(line)) hits.push(index)
    }
    if (hits.length !== 1) {
      rewroteAll = false
      break
    }
    const index = hits[0] as number
    const line = next[index] as string
    next[index] = line.replace(pattern, (_match, head: string, _old: string, comma: string) =>
      `${head}${JSON.stringify(patch[key])}${comma}`)
  }
  if (rewroteAll) return { text: next.join('\n'), reordered: false }
  const stripped = lines
    .filter(line => !line.trimStart().startsWith('//'))
    .join('\n')
  const parsed = asPlainObject(JSON.parse(stripped))
  if (parsed === undefined) throw new SessionCreateError('config-invalid', 'launch-options.json: 顶层必须是对象')
  for (const key of Object.keys(patch)) parsed[key] = patch[key]
  return { text: `${JSON.stringify(parsed, null, 2)}\n`, reordered: true }
}

// 原子替换：先写同目录 `<path>.<pid>.tmp` 再 rename（照 src/outbox.ts:12-13 的既有口径）。
function writeAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, text, 'utf8')
  try {
    renameSync(tmp, path)
  } catch (error) {
    try {
      unlinkSync(tmp)
    } catch {
      // 临时文件已经不在了：无需处置
    }
    throw error
  }
}

// 请求体 → 字段子集。所有 400 面都在这里：未知字段、错类型、未知 preset、未知 workspace、
// folder 不是已存在目录——一律在写盘之前拒绝，一个字节都不写。
async function readPatch(host: PanelHostCtx, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const unknownKeys = Object.keys(body).filter(key => !(EDITABLE_FIELDS as readonly string[]).includes(key))
  if (unknownKeys.length > 0) {
    throw new SessionCreateError(
      'config-invalid',
      `未知字段：${unknownKeys.join(', ')}；只接受 ${EDITABLE_FIELDS.join(', ')}`,
    )
  }
  const patch: Record<string, unknown> = {}
  for (const field of EDITABLE_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(body, field)) continue
    const value = body[field]
    if (field === 'team_mode' || field === 'allowVariableWorkspace') {
      if (typeof value !== 'boolean') throw new SessionCreateError('config-invalid', `launch-options.json: ${field} 必须是布尔值`)
      patch[field] = value
      continue
    }
    if (typeof value !== 'string') {
      throw new SessionCreateError('config-invalid', `launch-options.json: ${field} 必须是字符串`)
    }
    patch[field] = value.trim()
  }
  const { presets } = await listPresets(host)
  if (typeof patch.preset === 'string') {
    const allowed = new Set<string>([PRESET_DEFAULT_MARK, PRESET_HOST_MARK, ...presets.map(option => option.id)])
    if (!allowed.has(patch.preset)) {
      throw new SessionCreateError(
        'config-invalid',
        `未知的 preset：${JSON.stringify(patch.preset)}；可用值：${[...allowed].join(', ')}`,
      )
    }
  }
  if (typeof patch.workspace === 'string' && patch.workspace !== '') {
    const { options } = workspaceCandidates(host)
    if (!options.some(option => option.value === patch.workspace)) {
      throw new SessionCreateError('config-invalid', `未知的 workspace：${JSON.stringify(patch.workspace)}`)
    }
  }
  if (typeof patch.folder === 'string' && patch.folder !== '') {
    if (!(await isFolder(patch.folder))) {
      throw new SessionCreateError('config-invalid', `folder 不是已存在的目录：${patch.folder}`)
    }
  }
  if (typeof patch.workDir === 'string' && patch.workDir !== '') {
    if (!(await isFolder(patch.workDir))) {
      throw new SessionCreateError('config-invalid', `workDir 不是已存在的目录：${patch.workDir}`)
    }
  }
  return patch
}

// 写字段并回读校验：expected = 写前配置 + 本单字段子集，回读后逐字段全等才算写成功。
async function writePatch(host: PanelHostCtx, patch: Record<string, unknown>): Promise<PanelSnapshot> {
  const env = process.env
  const home = homedir()
  const defaults = hostSourceOf(host)
  const path = launchOptionsPath(env, home)
  // 先读一遍：顺带在建模板（文件不存在时）、并让坏配置在这里 fail-closed，一个字节都不写。
  const before = loadLaunchConfig({ env, home, host: defaults })
  const expected = validateLaunchConfig({ ...before, ...patch })
  const next = rewriteFields(readFileSync(path, 'utf8'), patch)
  writeAtomic(path, next.text)
  const after = loadLaunchConfig({ env, home, host: defaults })
  if (JSON.stringify(after) !== JSON.stringify(expected)) {
    throw new SessionCreateError(
      'write-verify-failed',
      '写入后回读的配置与预期不一致；文件已原子替换，请检查 launch-options.json',
    )
  }
  return readSnapshot(host, { reordered: next.reordered })
}

async function handleRead(host: PanelHostCtx, res: HttpResponse): Promise<void> {
  sendJson(res, 200, await readSnapshot(host))
}

async function handleWrite(host: PanelHostCtx, req: HttpRequest, res: HttpResponse): Promise<void> {
  let raw: string
  try {
    raw = await readBody(req)
  } catch (error) {
    if (error instanceof SessionCreateError && error.code === 'body-too-large') {
      sendJson(res, 413, { error: error.message })
      return
    }
    sendJson(res, 400, { error: `读取请求体失败: ${reasonOf(error)}` })
    return
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    sendJson(res, 400, { error: `请求体不是合法 JSON: ${reasonOf(error)}` })
    return
  }
  const body = asPlainObject(parsed)
  if (body === undefined) {
    sendJson(res, 400, { error: '请求体必须是 JSON 对象' })
    return
  }
  try {
    const patch = await readPatch(host, body)
    sendJson(res, 200, await writePatch(host, patch))
  } catch (error) {
    sendJson(res, statusOf(error), { error: reasonOf(error) })
  }
}

/**
 * 把面板挂到宿主 webServer 上。宿主没有 webServer（或没有 inject）时静默跳过——
 * 不注册、不抛、不影响插件其余部分。
 */
export function installPanel(ctx: unknown): void {
  const host = (ctx ?? {}) as PanelHostCtx
  const inject = host.inject
  if (typeof inject !== 'function') return
  try {
    inject.call(host, ['webServer'], (inner: unknown) => {
      const webServer = (inner as { webServer?: WebServerLike } | undefined)?.webServer
      if (webServer === undefined || typeof webServer.register !== 'function') return
      // 端点按匿名准入：表单是给人用的，没有凭据也打得开。能写的东西只有配置里那 9 个字段，
      // 不含凭据与路径。重复 (kind, path) 会抛（同一插件被加载两次），吞掉即可：路由是幂等的。
      try {
        webServer.register?.({
          kind: 'exact',
          path: PANEL_ROUTE,
          auth: 'anonymous',
          handler: async (req, res) => {
            try {
              const method = (req.method ?? 'GET').toUpperCase()
              if (method === 'GET') {
                await handleRead(host, res)
                return
              }
              if (method === 'POST') {
                await handleWrite(host, req, res)
                return
              }
              res.setHeader('allow', 'GET, POST')
              sendJson(res, 405, { error: `不支持的方法 ${method}` })
            } catch (error) {
              sendJson(res, statusOf(error), { error: reasonOf(error) })
            }
          },
        })
      } catch {
        // 同路径已有人注册（插件被加载两次／宿主版本换了路由契约）：跳过，不影响插件其余部分。
      }
    })
  } catch {
    // 注入这一步本身失败（宿主没有 webServer、或 inject 契约不同）：静默跳过。
  }
}
