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
  // 位置默认值（表单里的「工作会话落点目录」「工作区」与「未分组」）：
  //   workDir 非空 → 派出去的工作会话统一落到这里（须是已存在的目录），优先于 workspace/folder；
  //   workspace 非空 → 用这个工作区（id 或精确路径），会话真正挂进该工作区（出现在项目列表里），folder 忽略；
  //                    工作区须先在 DSH 里存在——要固定到某个工作区（如 work-session），先手动创建它；
  //   workspace 为空、folder 非空 → 用这个文件夹，作为工作会话位置；实际落位时必须映射到所属已注册工作区，不得生成未分组会话；
  //   三个都空 → 不提供默认位置，每单必须自己给。
  workspace: string
  folder: string
  workDir: string
  // false（默认）：create_session 不接受调用方显式传 workspace/folder，只使用本配置里的默认落点。
  // true：允许显式传入 workspace/folder，但 folder 必须解析到包含它的已注册工作区（最长路径前缀匹配），不得生成未分组会话。
  allowVariableWorkspace: boolean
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
  workspace: '',
  folder: '',
  workDir: '',
  allowVariableWorkspace: false,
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
    workspace: config.workspace,
    folder: config.folder,
    workDir: config.workDir,
    allowVariableWorkspace: config.allowVariableWorkspace,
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
// allowVariableWorkspace: false（默认）＝调用方不能显式传 workspace/folder，只能用本文件默认落点；
//            true＝允许显式传入，但 folder/workDir 实际落位时必须映射到所属已注册工作区（不建未分组会话）。
// workspace: 空串＝不指定工作区（位置取 folder/workDir）；非空＝工作区 id 或精确路径，
//            会话真正挂入该工作区（出现在项目列表里），folder/workDir 不生效。工作区须先手动建好；
//            要固定到某个工作区（如 work-session），先在 DSH 里创建它。
// folder: 只在 workspace/workDir 为空时生效；写一个已存在的目录路径，落位时会映射到包含它的已注册工作区。
// workDir: 工作会话落点目录；非空＝派出去的工作会话统一落到这里（已存在的目录），优先于 workspace/folder；
//          落位时会映射到包含它的已注册工作区。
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

// 后来才加进配置的字段（workspace / folder / workDir / allowVariableWorkspace）走这一条：缺省回落，写了就必须是对的类型。
// 老用户的 launch-options.json 只有 6 个键，升级后不能因为缺字段就整单 fail-closed。
function validateOptionalString(value: unknown, field: string): string {
  if (value === undefined) return ''
  if (typeof value !== 'string') throw invalid(`launch-options.json: ${field} 必须是字符串`)
  return value.trim()
}

function validateOptionalBoolean(value: unknown, field: string, fallback: boolean): boolean {
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') throw invalid(`launch-options.json: ${field} 必须是布尔值`)
  return value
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

  const workspaceValue = validateOptionalString(value.workspace, 'workspace')
  const folderValue = validateOptionalString(value.folder, 'folder')
  const workDirValue = validateOptionalString(value.workDir, 'workDir')
  const allowVariableWorkspace = validateOptionalBoolean(value.allowVariableWorkspace, 'allowVariableWorkspace', false)

  return {
    model,
    effort,
    permission,
    preset,
    team_mode: teamMode,
    workspace: workspaceValue,
    folder: folderValue,
    workDir: workDirValue,
    allowVariableWorkspace,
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


