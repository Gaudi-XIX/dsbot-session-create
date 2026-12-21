import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { SessionCreateError, sessionCreateDir } from './core'

export const LAUNCH_OPTIONS_ENV = 'DSH_SESSION_CREATE_LAUNCH_OPTIONS'
export const LAUNCH_OPTIONS_FILE = 'launch-options.json'

export type LaunchConfig = {
  model: string
  effort: string
  permission: string
  preset: string
  team_mode: boolean
  deadlineMinutes: number | ''
  // 位置默认值（表单里的「工作会话落点目录」「工作区」与「未分组」）：
  //   workDir 非空 → 派出去的工作会话统一落到这里（须是已存在的目录），优先于 workspace/folder；
  //   workspace 非空 → 用这个工作区（id 或精确路径），folder 忽略；
  //   workspace 为空、folder 非空 → 用这个文件夹，即「未分组」：会话不加入任何工作区；
  //   三个都空 → 不提供默认位置，每单必须自己给。
  workspace: string
  folder: string
  workDir: string
}

// preset 字段的两个特殊值（不是宿主里真有的预设名）：
//   auto（缺省）＝ 建会话时读宿主「新建会话」的默认预设（agentPresets.defaultId），读不到兜底 standard；
//   default      ＝ 不传 preset，让宿主按自己的默认走（与 auto 的区别只在宿主没有默认时的落点）。
// 其余写法＝档名，必须能在 agentPresets.list 里查到，否则整单失败（resolvePreset 的既有口径）。
export const PRESET_DEFAULT_MARK = 'auto'
export const PRESET_HOST_MARK = 'default'
export const PRESET_SPECIAL_MARKS = [PRESET_DEFAULT_MARK, PRESET_HOST_MARK]

export const DEFAULT_LAUNCH_CONFIG: LaunchConfig = {
  model: '',
  effort: '',
  permission: 'danger-full-access',
  preset: PRESET_DEFAULT_MARK,
  team_mode: false,
  deadlineMinutes: '',
  workspace: '',
  folder: '',
  workDir: '',
}

const CONFIG_KEYS = new Set(Object.keys(DEFAULT_LAUNCH_CONFIG))

// 首次生成模板用的「宿主当前默认参数」来源（全部可选、逐字段独立回落）。
// 证据链见 design.md：agentDefaultModel.currentSelection（dsh-agent-default-model/src/index.ts:67-73）、
// permissionPresets.defaultPreset / catalog（dsh-permission-presets/src/index.ts:323-324、288）、
// agentPresets.defaultId 不参与模板初值（preset 初值恒为 auto，运行时再解析宿主默认档）、
// agentTeams.defaultEnabled（TeamService 运行时属性，config 默认 false）。
export type HostDefaultsSource = {
  agentDefaultModel?: { currentSelection?: () => { provider: string; model: string; reasoningEffort?: string } }
  permissionPresets?: { defaultPreset?: string; catalog?: () => { defaultPreset?: string } }
  agentPresets?: { defaultId?: string }
  agentTeams?: { defaultEnabled?: boolean }
}

type LoadOptions = {
  env?: NodeJS.ProcessEnv
  home?: string
  host?: HostDefaultsSource
  log?: (message: string) => void
}

// 读宿主「新建会话」当前默认参数；任何一处拿不到/抛错都只回落该字段，不影响其余字段，更不许让会话创建失败。
export function hostInitialConfig(host: HostDefaultsSource | undefined): LaunchConfig {
  const initial: LaunchConfig = { ...DEFAULT_LAUNCH_CONFIG }
  if (!host) return initial
  try {
    const selection = host.agentDefaultModel?.currentSelection?.()
    if (selection && typeof selection.provider === 'string' && typeof selection.model === 'string'
      && selection.provider.trim() && selection.model.trim()) {
      initial.model = `${selection.provider.trim()}/${selection.model.trim()}`
    }
    if (selection && typeof selection.reasoningEffort === 'string' && selection.reasoningEffort.trim()) {
      initial.effort = selection.reasoningEffort.trim()
    }
  } catch { /* 回落默认 */ }
  try {
    const direct = host.permissionPresets?.defaultPreset
    const fromGetter = typeof direct === 'string' && direct.trim() ? direct.trim() : undefined
    const fromCatalog = fromGetter ?? host.permissionPresets?.catalog?.()?.defaultPreset
    if (typeof fromCatalog === 'string' && fromCatalog.trim()) initial.permission = fromCatalog.trim()
  } catch { /* 回落默认 */ }
  try {
    const team = (host.agentTeams as { defaultEnabled?: boolean } | undefined)?.defaultEnabled
    if (typeof team === 'boolean') initial.team_mode = team
  } catch { /* 回落默认 */ }
  return initial
}

function renderTemplate(config: LaunchConfig): string {
  const body = JSON.stringify({
    model: config.model,
    effort: config.effort,
    permission: config.permission,
    preset: config.preset,
    team_mode: config.team_mode,
    deadlineMinutes: config.deadlineMinutes,
    workspace: config.workspace,
    folder: config.folder,
    workDir: config.workDir,
  }, null, 2)
  return `// launch-options.json — session.create 的本地启动选项
// 只改值；整行 // 是注释，loader 会剥掉。未知字段、错类型都会让派单失败。
// 本文件首次生成时各字段初值取自宿主「新建会话」的当前默认参数；生成后以本文件为准，宿主默认变化不回写。
//
// model: 空串＝不钉模型，跟随宿主全局默认；要钉就写 "provider/model"。
// effort: 空串＝跟随派活 Bot；模型未钉时该值不生效。
// permission: 权限档，默认 danger-full-access。
// preset: "auto"＝宿主当前默认预设（缺省）；"default"＝不传，让宿主自己决定；也可以直接写档名
//         （standard/cordis/…）。档名不存在、或被这一单的 required 判定缺能力，都不建会话。
// team_mode: true＝建会话后启用 agent teams。
// deadlineMinutes: 空串＝自动（按近期回执耗时估算）；正整数＝固定分钟数。
// workspace: 空串＝未分组（会话不加入任何工作区）；非空＝工作区 id 或精确路径，此时 folder 不生效。
// folder: 只在 workspace 为空时生效；写一个已存在的目录路径。
// workDir: 工作会话落点目录；非空＝派出去的工作会话统一落到这里（已存在的目录），优先于 workspace/folder。
//
// required 是 session.create 的单次参数（能力标签数组，如 ["files","bash","subagent"]），
// 它跟着「这一单要什么工具」走，不写进本文件。
${body}
`
}

function invalid(message: string): SessionCreateError {
  return new SessionCreateError('config-invalid', message)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validateString(value: unknown, field: string, fallback: string): string {
  if (typeof value !== 'string') throw invalid(`launch-options.json: ${field} 必须是字符串`)
  const trimmed = value.trim()
  return trimmed || fallback
}

// 后来才加进配置的字段（workspace / folder / workDir）走这一条：缺省按空串读，写了就必须是字符串。
// 老用户的 launch-options.json 只有 6 个键，升级后不能因为缺字段就整单 fail-closed。
function validateOptionalString(value: unknown, field: string): string {
  if (value === undefined) return ''
  if (typeof value !== 'string') throw invalid(`launch-options.json: ${field} 必须是字符串`)
  return value.trim()
}

export function validateLaunchConfig(value: unknown): LaunchConfig {
  if (!isPlainObject(value)) throw invalid('launch-options.json: 顶层必须是对象')
  for (const key of Object.keys(value)) {
    if (!CONFIG_KEYS.has(key)) throw invalid(`launch-options.json: 未知字段 ${key}`)
  }

  const model = validateString(value.model, 'model', '')
  if (model) {
    const slash = model.indexOf('/')
    if (slash <= 0 || slash === model.length - 1) {
      throw invalid('launch-options.json: model 必须是 provider/model')
    }
    if (model.slice(0, slash).trim() !== model.slice(0, slash) || model.slice(slash + 1).trim() !== model.slice(slash + 1)) {
      throw invalid('launch-options.json: model 必须是 provider/model')
    }
  }

  const permission = validateString(value.permission, 'permission', DEFAULT_LAUNCH_CONFIG.permission)
  const preset = validateString(value.preset, 'preset', DEFAULT_LAUNCH_CONFIG.preset)
  const effort = validateString(value.effort, 'effort', '')

  let teamMode = DEFAULT_LAUNCH_CONFIG.team_mode
  if (value.team_mode !== undefined) {
    if (typeof value.team_mode !== 'boolean') throw invalid('launch-options.json: team_mode 必须是布尔值')
    teamMode = value.team_mode
  }

  let deadlineMinutes: number | '' = DEFAULT_LAUNCH_CONFIG.deadlineMinutes
  if (value.deadlineMinutes !== undefined && value.deadlineMinutes !== '') {
    if (typeof value.deadlineMinutes !== 'number' || !Number.isFinite(value.deadlineMinutes) || value.deadlineMinutes <= 0) {
      throw invalid('launch-options.json: deadlineMinutes 必须是空串或正有限数')
    }
    deadlineMinutes = value.deadlineMinutes
  }

  const workspaceValue = validateOptionalString(value.workspace, 'workspace')
  const folderValue = validateOptionalString(value.folder, 'folder')
  const workDirValue = validateOptionalString(value.workDir, 'workDir')

  return {
    model,
    effort,
    permission,
    preset,
    team_mode: teamMode,
    deadlineMinutes,
    workspace: workspaceValue,
    folder: folderValue,
    workDir: workDirValue,
  }
}

function configPath(options: LoadOptions): string {
  const env = options.env ?? process.env
  const override = env[LAUNCH_OPTIONS_ENV]?.trim()
  if (override) return override
  const home = options.home ?? homedir()
  return join(sessionCreateDir(env, home), LAUNCH_OPTIONS_FILE)
}

export function loadLaunchConfig(options: LoadOptions = {}): LaunchConfig {
  const path = configPath(options)
  const log = options.log ?? ((message: string) => console.warn(message))
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT') throw invalid(`读取 launch-options.json 失败: ${(error as Error).message}`)
    // 首次生成：初值读宿主「新建会话」当前默认参数（读不到逐字段回落内置默认）。
    // 只在写模板这一条路径上发生一次；此后一律以 JSON 文件为单一事实源，宿主默认变化不回写。
    const initial = hostInitialConfig(options.host)
    try {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, renderTemplate(initial), { encoding: 'utf8', flag: 'wx' })
      return initial
    } catch (writeError) {
      const writeCode = (writeError as NodeJS.ErrnoException).code
      if (writeCode === 'EEXIST') {
        try {
          text = readFileSync(path, 'utf8')
        } catch (readError) {
          throw invalid(`读取 launch-options.json 失败: ${(readError as Error).message}`)
        }
      } else {
        log(`launch-options.json 模板写入失败，本次用默认值: ${(writeError as Error).message}`)
        return { ...DEFAULT_LAUNCH_CONFIG }
      }
    }
  }

  const stripped = text
    .split(/\r?\n/)
    .filter(line => !line.trimStart().startsWith('//'))
    .join('\n')
  let parsed: unknown
  try {
    parsed = JSON.parse(stripped)
  } catch (error) {
    throw invalid(`launch-options.json 不是合法 JSON: ${(error as Error).message}`)
  }
  return validateLaunchConfig(parsed)
}

// ---------------------------------------------------------------------------
// 进度问询阈值（独立文件 progress-config.json）
// ---------------------------------------------------------------------------
// 为什么不并进 launch-options.json：那份文件的对外承诺是本文件模板注释里那句「未知字段、错类型都会让派单失败」，
// 而一段背景扫描的阈值不该具备让派单失败的能力；它的键集由 DEFAULT_LAUNCH_CONFIG 封闭（CONFIG_KEYS）、
// 由 validateLaunchConfig 校验，扩字段会连带改面板快照与 `client/types.ts` 的可改字段契约（那个 UI 另卡）。
// 所以阈值走独立文件：缺文件＝全默认；未知键或错类型＝整份判无效并关掉进度问询，**绝不抛**。
// 口径来源：design.md D-2 与 planning-context.md「LEAD 裁定（2026-12-20 10:27）」第 1 条。
export const PROGRESS_CONFIG_FILE = 'progress-config.json'

export type ProgressConfig = {
  scanMinutes: number
  idleMinutes: number
  stallMinutes: number
  inquiryCooldownMinutes: number
  inquiryMaxPerSession: number
  summaryCooldownMinutes: number
  summaryEnabled: boolean
  summaryListLimit: number
}

// 默认值出处：planning-context.md「用户已确认的规则」（用户 2026-12-19 17:30 口径）——
// 30 分钟节拍、空闲 30 分钟/在跑 60 分钟两条阈值、同会话探询冷却 60 分钟与最多 2 次、同批汇总冷却 60 分钟；
// summaryListLimit=5 见 design.md「Data Model」表。
export const DEFAULT_PROGRESS_CONFIG: ProgressConfig = {
  scanMinutes: 30,
  idleMinutes: 30,
  stallMinutes: 60,
  inquiryCooldownMinutes: 60,
  inquiryMaxPerSession: 2,
  summaryCooldownMinutes: 60,
  summaryEnabled: true,
  summaryListLimit: 5,
}

export const PROGRESS_CONFIG_KEYS = [
  'scanMinutes',
  'idleMinutes',
  'stallMinutes',
  'inquiryCooldownMinutes',
  'inquiryMaxPerSession',
  'summaryCooldownMinutes',
  'summaryEnabled',
  'summaryListLimit',
] as const

/** 加载结果：disabled 时 config 恒为默认值（调用方整条扫描旁路，只用 reason 记一行日志）。 */
export type ProgressConfigLoad = { disabled: boolean; reason?: string; config: ProgressConfig }

function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : undefined
}

export function validateProgressConfig(value: unknown): ProgressConfigLoad {
  const fallback: ProgressConfigLoad = { disabled: true, config: { ...DEFAULT_PROGRESS_CONFIG } }
  if (!isPlainObject(value)) return { ...fallback, reason: 'progress-config.json: 顶层必须是对象' }
  for (const key of Object.keys(value)) {
    if (!(PROGRESS_CONFIG_KEYS as readonly string[]).includes(key)) {
      return { ...fallback, reason: `progress-config.json: 未知字段 ${key}` }
    }
  }
  const config: ProgressConfig = { ...DEFAULT_PROGRESS_CONFIG }
  for (const key of PROGRESS_CONFIG_KEYS) {
    if (value[key] === undefined) continue
    if (key === 'summaryEnabled') {
      if (typeof value[key] !== 'boolean') return { ...fallback, reason: 'progress-config.json: summaryEnabled 必须是布尔值' }
      config.summaryEnabled = value[key] as boolean
      continue
    }
    const parsed = positiveInteger(value[key])
    if (parsed === undefined) return { ...fallback, reason: `progress-config.json: ${key} 必须是正整数` }
    config[key] = parsed
  }
  if (config.summaryListLimit > 20) {
    return { ...fallback, reason: 'progress-config.json: summaryListLimit 必须是 1–20 的整数' }
  }
  return { disabled: false, config }
}

/** 读阈值文件。缺文件／读不出来／空文件一律按全默认继续（fail-open：它管的是背景扫描，不是派单主链路）。 */
export function loadProgressConfig(path: string, log?: (line: string) => void): ProgressConfigLoad {
  const defaults: ProgressConfigLoad = { disabled: false, config: { ...DEFAULT_PROGRESS_CONFIG } }
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code !== 'ENOENT') log?.(`progress-config.json 读不出来，进度问询按全默认继续: ${(error as Error).message}`)
    return defaults
  }
  if (text.trim() === '') return defaults
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    return { disabled: true, reason: `progress-config.json 不是合法 JSON: ${(error as Error).message}`, config: { ...DEFAULT_PROGRESS_CONFIG } }
  }
  return validateProgressConfig(parsed)
}

